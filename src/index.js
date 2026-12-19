import {
  abortCompression,
  abortError,
  enqueueTurnCompression,
  maybeStartCatchup,
  memoryIsCurrent,
  reconcileCompressionForSettings,
  runActiveCompaction,
} from './compression.js'
import { makeController, normalizeState } from './controller.js'
import { captureEffective } from './effective.js'
import { installRequestView } from './request-view.js'
import { estimateMessagesTokens, estimateToolsTokens, promptBudgetForRoute, reducePromptPressure } from './guard.js'
import { buildSlimPolicyText } from './prompts.js'
import { effectiveDigests, SlimStore } from './store.js'
import { resolveStorageDir } from './storage-dir.js'
import { CompressionHistoryRecorder, SlimHistoryService } from './compression-history.js'
import { registerSlimTools } from './tools.js'
import { buildSlimMessages } from './context.js'
import { isDelayCompressionEnabled } from './settings.js'

export const name = 'dsh-slim'
export const inject = ['llm', 'tools', 'systemPrompt']

// Enforce a single active Slim controller per Session across all mounted Slim
// preset instances (e.g. slim-ptc and slim-standard coexisting in one host).
const activeOwner = new WeakMap()

const CONFIG_DEFAULTS = {
  presetId: '',
  mode: 'ptc',
  programToolName: 'run_code',
  storageDir: '',
  thresholdRatio: 0.82,
  safetyTokens: 1024,
  reserveOutputTokens: undefined,
  coldStartToolsReserveTokens: 6000,
  summaryMaxTokens: undefined,
  compressionMaxOutputTokens: undefined,
  maxMemoryChars: undefined,
  compressionRetries: 1,
  compressionRetryDelayMs: 500,
  catchupBackoffMs: 15000,
  compressionWaitMs: 300000,
  maxOverflowRetries: 2,
  compressionInputChars: undefined,
  maxCompressionInputChars: 1500000,
  summarizationProvider: '',
  summarizationModel: '',
  delayCompressionByOneTurn: false,
}

function integerOr(value, fallback, minimum = 0) {
  return Number.isFinite(value) && Number.isInteger(value) && value >= minimum ? value : fallback
}

export function normalizeConfig(input = {}) {
  const raw = input && typeof input === 'object' ? input : {}
  const config = { ...CONFIG_DEFAULTS, ...raw }
  config.presetId = typeof config.presetId === 'string' ? config.presetId.trim() : ''
  config.mode = config.mode === 'standard' ? 'standard' : 'ptc'
  config.programToolName = typeof config.programToolName === 'string' && config.programToolName.trim()
    ? config.programToolName.trim()
    : CONFIG_DEFAULTS.programToolName
  config.storageDir = typeof config.storageDir === 'string' ? config.storageDir.trim() : ''
  config.thresholdRatio = Number.isFinite(config.thresholdRatio) && config.thresholdRatio > 0 && config.thresholdRatio <= 1
    ? config.thresholdRatio
    : CONFIG_DEFAULTS.thresholdRatio
  config.safetyTokens = integerOr(config.safetyTokens, CONFIG_DEFAULTS.safetyTokens, 0)
  config.coldStartToolsReserveTokens = integerOr(config.coldStartToolsReserveTokens, CONFIG_DEFAULTS.coldStartToolsReserveTokens, 0)
  config.summaryMaxTokens = integerOr(config.summaryMaxTokens, CONFIG_DEFAULTS.summaryMaxTokens, 256)
  config.compressionMaxOutputTokens = integerOr(config.compressionMaxOutputTokens, undefined, 256)
  if (config.compressionMaxOutputTokens && config.summaryMaxTokens) {
    config.compressionMaxOutputTokens = Math.max(config.summaryMaxTokens, config.compressionMaxOutputTokens)
  }
  config.maxMemoryChars = integerOr(config.maxMemoryChars, CONFIG_DEFAULTS.maxMemoryChars, 4000)
  config.compressionRetries = integerOr(config.compressionRetries, CONFIG_DEFAULTS.compressionRetries, 0)
  config.compressionRetryDelayMs = integerOr(config.compressionRetryDelayMs, CONFIG_DEFAULTS.compressionRetryDelayMs, 0)
  config.catchupBackoffMs = integerOr(config.catchupBackoffMs, CONFIG_DEFAULTS.catchupBackoffMs, 0)
  config.compressionWaitMs = Math.min(2147483647, integerOr(config.compressionWaitMs, CONFIG_DEFAULTS.compressionWaitMs))
  config.maxOverflowRetries = integerOr(config.maxOverflowRetries, CONFIG_DEFAULTS.maxOverflowRetries, 0)
  config.maxCompressionInputChars = integerOr(config.maxCompressionInputChars, CONFIG_DEFAULTS.maxCompressionInputChars, 4000)
  if (config.reserveOutputTokens !== undefined && !(Number.isInteger(config.reserveOutputTokens) && config.reserveOutputTokens > 0)) {
    config.reserveOutputTokens = undefined
  }
  if (config.compressionInputChars !== undefined && !(Number.isInteger(config.compressionInputChars) && config.compressionInputChars >= 1000)) {
    config.compressionInputChars = undefined
  }
  const provider = typeof config.summarizationProvider === 'string' ? config.summarizationProvider.trim() : ''
  const model = typeof config.summarizationModel === 'string' ? config.summarizationModel.trim() : ''
  config.summarizationProvider = provider
  config.summarizationModel = model
  config.delayCompressionByOneTurn = config.delayCompressionByOneTurn === true
  return config
}

async function waitWithAbort(promise, signal, timeoutMs) {
  if (signal.aborted) throw abortError(signal)
  let timer, onAbort
  try {
    const stop = new Promise((resolve, reject) => {
      onAbort = () => reject(abortError(signal))
      signal.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => resolve(false), timeoutMs)
    })
    return await Promise.race([promise.then(() => true), stop])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

// DSH has claimed the input, but has not built the model request yet.
// Only the caller waits. Cancelling the new turn must not cancel the previous one.
async function waitForPreviousMemory(ctl, pending, signal, turn) {
  const timeout = ctl.config.compressionWaitMs
  if (!timeout || ctl.waitedWorker === pending || memoryIsCurrent(ctl)) return
  if (ctl.state.compression?.retry?.exhausted === true) return
  const untilDetached = AbortSignal.any([signal, ctl.detached.signal])
  const clearNotice = ctl.ctx.get?.('slimWaitStatus')?.begin(ctl.session.id, turn)
  const deadline = Date.now() + timeout
  let current = pending
  try {
    while (current && !ctl.disposed && !memoryIsCurrent(ctl)) {
      if (ctl.waitedWorker === current || ctl.state.compression?.retry?.exhausted === true) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        ctl.waitedWorker = current
        ctl.logger.warn?.(`dsh-slim: compression wait timed out after ${timeout} ms, using last committed memory`)
        break
      }
      const settled = await waitWithAbort(current, untilDetached, remaining)
      if (!settled) {
        // A stalled adapter must not impose the same delay on every subsequent turn.
        ctl.waitedWorker = current
        ctl.logger.warn?.(`dsh-slim: compression wait timed out after ${timeout} ms, using last committed memory`)
        break
      }
      if (ctl.disposed || memoryIsCurrent(ctl)) break
      const nextPending = ctl.worker.running
      if (!nextPending || nextPending === current) break
      current = nextPending
    }
  } finally {
    clearNotice?.()
  }
}

export function apply(ctx, inputConfig = {}) {
  const config = normalizeConfig(inputConfig)
  const storageDirectory = resolveStorageDir(ctx, config)
  const store = new SlimStore(storageDirectory)
  const fallbackHistory = new SlimHistoryService(storageDirectory)
  const getHistory = () => {
    const shared = ctx.get?.('slimHistory')
    if (shared && typeof shared.setDirectory === 'function' && shared.store) {
      shared.setDirectory(storageDirectory)
      return shared
    }
    return fallbackHistory
  }
  const controllers = new Map()
  const bySession = new WeakMap()

  const getController = session => session ? bySession.get(session) ?? controllers.get(session.id) : undefined

  async function rollbackOverflowTrial(ctl) {
    const trial = ctl?.overflowTrial
    if (!trial) return
    ctl.overflowTrial = null
    if (ctl.disposed) return
    try {
      await ctl.mutate((current) => {
        if (current.archive === trial.baseArchive && current.spill === trial.baseSpill) return current
        return { ...current, archive: trial.baseArchive, spill: trial.baseSpill }
      })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-slim: could not roll back tentative overflow reduction: ${String(error)}`)
    }
  }

  function isSlimAgent(agent) {
    const presets = ctx.get?.('agentPresets')
    if (!presets) return true
    let composed
    try { composed = presets.composedPreset?.(agent.ctx) } catch { composed = undefined }
    if (composed === undefined || composed === null) {
      // A registry that reports live compositions is authoritative: an agent
      // that is not bound to Slim must not get Slim's controller. Only older
      // registries without composedPreset fall back to the recorded selection.
      if (typeof presets.composedPreset === 'function') return false
      try { composed = presets.presetForSession?.(agent.session) } catch { composed = undefined }
    }
    if (composed === undefined || composed === null) return true
    if (config.presetId) return composed === config.presetId
    return composed === 'slim' || composed === 'slim-standard'
  }

  function agentForSession(session) {
    try {
      return ctx.get?.('agents')?.get?.(session.id) ?? bySession.get(session)?.agent
    } catch {
      return bySession.get(session)?.agent
    }
  }

  /**
   * Reconcile the live controller with the agent's current preset. Called on
   * creation, on every committed selection (including switching away from
   * Slim), and again before each step's request is derived.
   */
  function reconcileAgent(agent) {
    if (!agent?.session) return
    const ctl = bySession.get(agent.session)
    if (isSlimAgent(agent)) {
      if (!ctl || ctl.disposed) attachAgent(agent)
    } else if (ctl) {
      detachController(ctl)
    }
  }

  function detachController(ctl) {
    if (!ctl || ctl.disposed) return
    ctl.disposed = true
    ctl.history?.dispose?.()
    ctl.detached.abort()
    ctl.unregisterHistoryLive?.()
    ctl.unregisterHistoryLive = null
    ctl.restoreRequestView?.()
    abortCompression(ctl)
    if (controllers.get(ctl.session.id) === ctl) controllers.delete(ctl.session.id)
    bySession.delete(ctl.session)
    if (activeOwner.get(ctl.session)?.ctl === ctl) activeOwner.delete(ctl.session)
  }

  function attachAgent(agent) {
    if (!isSlimAgent(agent)) return
    const session = agent.session
    if (bySession.has(session)) return
    // Synchronously detach any previous Slim preset instance owning this session
    // (for example during a direct slim-ptc <-> slim-standard switch before the
    // previous instance's global session/event listener runs).
    const previousOwner = activeOwner.get(session)
    if (previousOwner) previousOwner.detach()
    const { events, transcript } = captureEffective(session, config.programToolName, session.deriveMessages())
    let raw = store.load(session.id)
    let adopted = false
    if (!raw && session.header?.isSeeded && session.header?.parentSession) {
      raw = store.load(session.header.parentSession)
      adopted = raw !== null
    }
    const state = normalizeState(raw, session.id, events, transcript.openRound, effectiveDigests(transcript))
    const existing = controllers.get(session.id)
    if (existing) detachController(existing)
    const ctl = makeController({
      agent, session, store, config, logger: ctx.logger, state,
      rejectedMemorySeq: !adopted && !state.memory ? raw?.memory?.coversThroughSeq : undefined,
    })
    ctl.ctx = ctx
    const history = getHistory()
    ctl.detached = new AbortController()
    ctl.restoreRequestView = installRequestView(ctl)
    ctl.history = new CompressionHistoryRecorder(
      history.store,
      session.id,
      ctx.logger,
      () => ctl.refresh().memory,
      () => ctl.digests(),
      () => ctl.refresh().compaction,
    )
    if (!adopted && raw?.memory && !state.memory) ctl.refresh()
    ctl.unregisterHistoryLive = history.registerLive(session.id, {
      snapshot: () => ctl.history.snapshot(),
    })
    ctl.lastGeneration = session.surface.contentGeneration
    ctl.overflowRetries = 0
    ctl.overflowTrial = null
    controllers.set(session.id, ctl)
    bySession.set(session, ctl)
    activeOwner.set(session, { ctl, detach: () => detachController(ctl) })
    if ((adopted && (state.compaction || state.memory || state.archive))
      || (!adopted && raw && ((raw.compaction && !ctl.state.compaction)
        || (raw.memory && !ctl.state.memory)
        || (raw.archive && !ctl.state.archive)
        || (raw.compression?.retry && !ctl.state.compression.retry)))) {
      void ctl.mutate(current => ({ ...current })).catch((error) => {
        ctx.logger?.warn?.(`dsh-slim: validated state could not be saved for ${session.id}: ${String(error)}`)
      })
    }
    queueMicrotask(() => {
      if (!ctl.disposed) void maybeStartCatchup(ctl, { ignoreThrottle: true })
    })
  }

  ctx.systemPrompt.section({
    name: 'dsh-slim:context-policy',
    order: 6000,
    text: buildSlimPolicyText(config.mode),
    interpolate: false,
  })

  registerSlimTools(ctx, config, getController)

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: 'compact',
      description: '主动将已积累的历史对话整合为固定历史摘要，释放上下文空间（原始对话与工具记录完整保留）',
      recordInput: true,
      async handler(invocation) {
        if (invocation.rawInput.trim().length > 0) return { kind: 'error', text: '用法：/compact（不接受参数）' }
        const ctl = getController(invocation.agent.session)
        if (!ctl) return { kind: 'error', text: 'Slim 主动压缩命令只能用于 Slim 会话。' }
        const signal = invocation.signal
        try {
          const result = await runActiveCompaction(ctl, signal)
          if (result.noop) {
            if (result.reason === 'no-closed-rounds') {
              return { kind: 'success', text: '当前还没有已完成的轮次，无需执行主动压缩。' }
            }
            return {
              kind: 'success',
              text: `当前历史摘要已覆盖至第 ${result.coversThroughTurn} 轮，没有新的已完成轮次需要整合；原始对话与工具记录均完整保留。`,
            }
          }
          return {
            kind: 'success',
            text: `已完成主动压缩，历史摘要已覆盖至第 ${result.coversThroughTurn} 轮；后续对话将基于该摘要继续，自动压缩记忆将从下一轮重新累积，原始对话与工具记录完整保留。`,
          }
        } catch (error) {
          if (error?.code === 'AGENT_BUSY') {
            return { kind: 'error', text: '当前对话正在运行或已有主动压缩正在执行，请等待当前操作完成后再执行 /compact。' }
          }
          if (signal.aborted || error?.code === 'CANCELLED' || error?.name === 'AbortError') {
            return { kind: 'error', text: '主动压缩已取消，原有历史摘要、有效记忆和历史问答原文均保留，可以继续对话。' }
          }
          const compactionTurn = ctl.state.compaction?.coversThroughTurn
          const memoryTurn = ctl.state.memory?.coversThroughTurn
          const coverageParts = []
          if (compactionTurn) coverageParts.push(`已有历史摘要覆盖至第 ${compactionTurn} 轮`)
          if (memoryTurn) coverageParts.push(`已有自动记忆覆盖至第 ${memoryTurn} 轮`)
          const progress = coverageParts.length ? coverageParts.join('，') : '当前尚无已提交的摘要或记忆'
          const reason = error?.message?.trim() || (error?.code ? `错误码：${error.code}` : '')
          const detail = reason ? `原因：${reason}。` : ''
          return {
            kind: 'error',
            text: `主动压缩失败。${detail}${progress}；原有有效上下文、历史摘要、自动记忆及完整原始记录均保留，不影响继续正常对话。`,
          }
        }
      },
    })
  })

  ctx.on('agent/created', ({ agent }) => {
    try {
      reconcileAgent(agent)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-slim: could not attach to agent ${agent?.id ?? '?'}: ${String(error)}`)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const ctl = bySession.get(agent.session)
    if (ctl) detachController(ctl)
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const ctl = bySession.get(agent.session)
    if (!ctl) return
    ctl.overflowRetries = 0
    if (ctl.overflowTrial) void rollbackOverflowTrial(ctl)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'agent-preset/selected') {
      // The registry rebinds the agent's scope before appending this event.
      // Listen globally so a switch away from Slim still reaches this plugin,
      // and a switch from another preset to Slim attaches before the turn.
      try {
        reconcileAgent(agentForSession(session))
      } catch (error) {
        ctx.logger?.warn?.(`dsh-slim: could not reconcile preset for session ${session?.id ?? '?'}: ${String(error)}`)
      }
      return
    }
    const ctl = bySession.get(session)
    if (!ctl || ctl.disposed) return
    // rc.3 increments this for a replace or a message projection, not for
    // ordinary appended messages. Do not wait for the next user prompt to
    // revoke a published summary or the lease of an in-flight compressor.
    const generation = session.surface.contentGeneration
    if (generation !== ctl.lastGeneration) {
      ctl.lastGeneration = generation
      ctl.refresh()
      queueMicrotask(() => {
        if (!ctl.disposed) void maybeStartCatchup(ctl)
      })
    }
    if (event.type === 'assistant/message') {
      ctl.overflowRetries = 0
      ctl.overflowTrial = null
    } else if (event.type === 'turn/end') {
      ctl.overflowRetries = 0
      void enqueueTurnCompression(ctl, event.data.turn, event.seq)
    }
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, signal, modelSelection, turn, step }, next) => {
    try {
      reconcileAgent(agent)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-slim: could not reconcile preset before step for agent ${agent?.id ?? '?'}: ${String(error)}`)
    }
    const decision = await next()
    const ctl = bySession.get(agent.session)
    if (!ctl || ctl.disposed || decision.kind !== 'enter' || signal.aborted) return decision
    const pending = maybeStartCatchup(ctl)
    if (step === 1 && pending) {
      await waitForPreviousMemory(ctl, pending, signal, turn)
      if (signal.aborted) throw abortError(signal)
      if (ctl.disposed) return decision
    }
    try {
      const info = await ctx.llm.resolveModelInfo(modelSelection.provider, modelSelection.model, signal)
      const header = agent.session.requestHeader()
      const sameRoute = header?.config?.provider === modelSelection.provider
        && header?.config?.model === modelSelection.model
      const routeBudget = promptBudgetForRoute(info, config, sameRoute ? header?.config?.maxTokens : undefined)
      if (!routeBudget) return decision
      const toolsKnown = sameRoute && Array.isArray(header?.tools)
      const toolsTokens = toolsKnown ? estimateToolsTokens(header.tools) : config.coldStartToolsReserveTokens
      const extraTokens = estimateMessagesTokens(decision.messages) + toolsTokens
      const snapshot = captureEffective(agent.session, config.programToolName)
      const projected = buildSlimMessages({ view: snapshot, state: ctl.refresh(snapshot), sessionId: agent.session.id, mode: config.mode, delayCompressionByOneTurn: isDelayCompressionEnabled(ctl) })
      const promptEstimate = estimateMessagesTokens(projected) + extraTokens
      if (promptEstimate <= routeBudget.budget) return decision
      const result = await reducePromptPressure(ctl, {
        snapshot,
        targetSlimTokens: routeBudget.budget - extraTokens,
      })
      if (result.changed) {
        ctx.logger?.info?.(`dsh-slim: context pressure guard reduced projected prompt ${promptEstimate}→${result.tokensAfter + extraTokens} tokens (budget ${routeBudget.budget})`)
      }
    } catch (error) {
      if (signal.aborted) throw abortError(signal)
      ctx.logger?.warn?.(`dsh-slim: pressure guard skipped: ${String(error)}`)
    }
    return decision
  })

  ctx.on('agent/request-error', async ({ agent, failure, provider, signal }, next) => {
    const ctl = bySession.get(agent.session)
    if (!ctl || ctl.disposed) return next()
    // The previous recovery was only a trial. If its retry did not produce an
    // assistant message, undo its archive/spill before deciding anything else;
    // a failed retry must never leave a permanent Q&A archive behind.
    if (ctl.overflowTrial) {
      await rollbackOverflowTrial(ctl)
      return next()
    }
    if (failure?.code !== 'CONTEXT_WINDOW_EXCEEDED' || signal.aborted) return next()
    if (ctl.overflowRetries >= config.maxOverflowRetries) return next()
    try {
      const header = agent.session.requestHeader()
      const route = { provider: provider ?? header?.config?.provider, model: header?.config?.model ?? agent.options?.model }
      let info
      try { info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal) } catch { info = undefined }
      const window = info?.context?.contextWindow ?? agent.session.requestContext?.()?.contextWindow
      const reserve = header?.config?.maxTokens ?? info?.defaultMaxTokens ?? 4096
      const toolsTokens = estimateToolsTokens(header?.tools) + (header?.tools ? 0 : config.coldStartToolsReserveTokens)
      // A provider-confirmed overflow needs a retry that fits the actual
      // window, not a more aggressive soft threshold. If the window is unknown
      // there is no safe fit calculation, so do not guess or retry blindly.
      const fullPromptTarget = Number.isFinite(window)
        ? Math.max(0, Math.floor(window) - reserve - config.safetyTokens)
        : 0
      const snapshot = captureEffective(agent.session, config.programToolName)
      const before = ctl.refresh(snapshot)
      const result = await reducePromptPressure(ctl, {
        snapshot,
        targetSlimTokens: fullPromptTarget - toolsTokens,
        minimalCut: true,
      })
      // Retry only when the resulting estimated prompt actually fits the
      // available window budget. If an irreducible item (often the single user
      // message that caused the overflow) still exceeds it, a retry cannot help
      // and any new permanent archive would only hide still-useful Q&A.
      if (!result.changed || !result.fit) {
        if (!result.fit) {
          ctx.logger?.warn?.(`dsh-slim: context overflow cannot be resolved locally (estimated ${result.tokensAfter + toolsTokens} prompt tokens for a ${window ?? 'unknown'}-token window); leaving history and memory unchanged and not retrying`)
        }
        return next()
      }
      ctl.overflowTrial = { baseArchive: before.archive, baseSpill: before.spill }
      ctl.overflowRetries += 1
      ctx.logger?.warn?.(`dsh-slim: context overflow recovery applied a tentative local reduction (${ctl.overflowRetries}/${config.maxOverflowRetries}); retrying with ${result.tokensAfter + toolsTokens} estimated prompt tokens`)
      return { kind: 'retry' }
    } catch (error) {
      if (signal.aborted) throw abortError(signal)
      ctx.logger?.warn?.(`dsh-slim: overflow guard skipped: ${String(error)}`)
      return next()
    }
  })

  ctx.inject(['slimSettings'], settingsCtx => {
    const unsubscribe = settingsCtx.slimSettings.subscribe(() => {
      for (const ctl of controllers.values()) {
        if (!ctl.disposed) void reconcileCompressionForSettings(ctl)
      }
    })
    settingsCtx.effect(() => unsubscribe, 'dsh-slim.settings-watch')
  })

  ctx.effect(() => () => {
    for (const ctl of [...controllers.values()]) detachController(ctl)
  }, 'dsh-slim.controllers')
}

export default { name, inject, apply, normalizeConfig }
