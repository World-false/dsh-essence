import { isValidDelay, MAX_COMPRESSION_DELAY_TURNS } from './settings.js'
import {
  abortCompression,
  abortError,
  cancelCompactionPreview,
  commitCompactionPreview,
  discardCompactionPreview,
  enqueueTurnCompression,
  getCompactionPreview,
  inspectCompactionRuler,
  isCurrentUnitExhausted,
  maybeStartCatchup,
  memoryIsCurrent,
  resolveCompressionRoute,
  currentCompressionReasoningEffort,
  runActiveCompaction,
  startCompactionPreview,
} from './compression.js'
import { getCompactionSegments, makeController, normalizeState } from './controller.js'
import { captureEffective } from './effective.js'
import { installRequestView } from './request-view.js'
import { capOutputBudgetTokens, estimateMessagesTokens, estimateToolsTokens, promptBudgetForRoute, reducePromptPressure } from './guard.js'
import { buildSlimPolicyText } from './prompts.js'
import { effectiveDigests, SlimStore } from './store.js'
import { resolveStorageDir } from './storage-dir.js'
import { CompressionHistoryRecorder, SlimHistoryService } from './compression-history.js'
import { registerSlimTools } from './tools.js'
import { buildSlimMessages } from './context.js'
import { createGitBashManager } from './git-bash.js'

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
  memoryConsolidationThresholdChars: 24000,
  compressionRetries: 1,
  compressionRetryDelayMs: 500,
  catchupBackoffMs: 15000,
  compressionWaitMs: 300000,
  maxOverflowRetries: 2,
  compressionInputChars: undefined,
  maxCompressionInputChars: 1500000,
  summarizationProvider: '',
  summarizationModel: '',
  compressionDelayTurns: 0,
}

function integerOr(value, fallback, minimum = 0) {
  return Number.isFinite(value) && Number.isInteger(value) && value >= minimum ? value : fallback
}

export function normalizeConfig(input = {}, logger = undefined) {
  const raw = input && typeof input === 'object' ? input : {}
  const warnInvalid = (key, reason) => {
    if (raw[key] !== undefined) logger?.warn?.(`dsh-slim: ignoring config.${key}=${JSON.stringify(raw[key])} (${reason})`)
  }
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
  if (raw.summaryMaxTokens !== undefined && config.summaryMaxTokens === CONFIG_DEFAULTS.summaryMaxTokens) {
    warnInvalid('summaryMaxTokens', 'must be an integer >= 256')
  }
  config.compressionMaxOutputTokens = integerOr(config.compressionMaxOutputTokens, undefined, 256)
  if (raw.compressionMaxOutputTokens !== undefined && config.compressionMaxOutputTokens === undefined) {
    warnInvalid('compressionMaxOutputTokens', 'must be an integer >= 256')
  }
  if (config.compressionMaxOutputTokens && config.summaryMaxTokens) {
    config.compressionMaxOutputTokens = Math.max(config.summaryMaxTokens, config.compressionMaxOutputTokens)
  }
  config.maxMemoryChars = integerOr(config.maxMemoryChars, CONFIG_DEFAULTS.maxMemoryChars, 4000)
  if (raw.maxMemoryChars !== undefined && config.maxMemoryChars === CONFIG_DEFAULTS.maxMemoryChars) {
    warnInvalid('maxMemoryChars', 'must be an integer >= 4000')
  }
  config.memoryConsolidationThresholdChars = integerOr(
    config.memoryConsolidationThresholdChars,
    CONFIG_DEFAULTS.memoryConsolidationThresholdChars,
    0,
  )
  if (raw.memoryConsolidationThresholdChars !== undefined
    && raw.memoryConsolidationThresholdChars !== config.memoryConsolidationThresholdChars) {
    warnInvalid('memoryConsolidationThresholdChars', 'must be an integer >= 0')
  }
  config.compressionRetries = integerOr(config.compressionRetries, CONFIG_DEFAULTS.compressionRetries, 0)
  config.compressionRetryDelayMs = integerOr(config.compressionRetryDelayMs, CONFIG_DEFAULTS.compressionRetryDelayMs, 0)
  config.catchupBackoffMs = integerOr(config.catchupBackoffMs, CONFIG_DEFAULTS.catchupBackoffMs, 0)
  config.compressionWaitMs = Math.min(2147483647, integerOr(config.compressionWaitMs, CONFIG_DEFAULTS.compressionWaitMs))
  config.maxOverflowRetries = integerOr(config.maxOverflowRetries, CONFIG_DEFAULTS.maxOverflowRetries, 0)
  config.maxCompressionInputChars = integerOr(config.maxCompressionInputChars, CONFIG_DEFAULTS.maxCompressionInputChars, 4000)
  if (raw.maxCompressionInputChars !== undefined && raw.maxCompressionInputChars !== CONFIG_DEFAULTS.maxCompressionInputChars && config.maxCompressionInputChars === CONFIG_DEFAULTS.maxCompressionInputChars) {
    warnInvalid('maxCompressionInputChars', 'must be an integer >= 4000')
  }
  if (config.reserveOutputTokens !== undefined && !(Number.isInteger(config.reserveOutputTokens) && config.reserveOutputTokens > 0)) {
    warnInvalid('reserveOutputTokens', 'must be a positive integer')
    config.reserveOutputTokens = undefined
  }
  if (config.compressionInputChars !== undefined && !(Number.isInteger(config.compressionInputChars) && config.compressionInputChars >= 1000)) {
    warnInvalid('compressionInputChars', 'must be an integer >= 1000')
    config.compressionInputChars = undefined
  }
  const provider = typeof config.summarizationProvider === 'string' ? config.summarizationProvider.trim() : ''
  const model = typeof config.summarizationModel === 'string' ? config.summarizationModel.trim() : ''
  config.summarizationProvider = provider
  config.summarizationModel = model
  if (!isValidDelay(config.compressionDelayTurns)) config.compressionDelayTurns = 0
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

async function waitForPreviousMemory(ctl, pending, signal, turn) {
  const timeout = ctl.config.compressionWaitMs
  if (!timeout || ctl.waitedWorker === pending || memoryIsCurrent(ctl)) return
  if (isCurrentUnitExhausted(ctl)) return
  const untilDetached = AbortSignal.any([signal, ctl.detached.signal])
  const clearNotice = ctl.ctx.get?.('slimWaitStatus')?.begin(ctl.session.id, turn)
  const deadline = Date.now() + timeout
  let current = pending
  try {
    while (current && !ctl.disposed && !memoryIsCurrent(ctl)) {
      if (ctl.waitedWorker === current || isCurrentUnitExhausted(ctl)) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        ctl.waitedWorker = current
        ctl.logger.warn?.(`dsh-slim: compression wait timed out after ${timeout} ms, using last committed memory`)
        break
      }
      let settled
      try {
        settled = await waitWithAbort(current, untilDetached, remaining)
      } catch (error) {
        if (ctl.detached.signal.aborted && !signal.aborted) return
        throw error
      }
      if (!settled) {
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
  const config = normalizeConfig(inputConfig, ctx.logger)
  const storageDirectory = resolveStorageDir(ctx, config)
  const store = new SlimStore(storageDirectory, ctx.logger)
  const fallbackHistory = new SlimHistoryService(storageDirectory)
  // Both Essence presets share one slimHistory service. Key global tool-name
  // registrations by preset instance so the standard preset's default name
  // never clobbers the PTC preset's custom name (and vice versa), while a
  // preset switching back to the default name is still honored.
  const programToolSource = config.presetId?.trim() ? config.presetId.trim() : config.mode
  const getHistory = () => {
    const shared = ctx.get?.('slimHistory')
    if (shared && typeof shared.setDirectory === 'function' && shared.store) {
      shared.setDirectory(storageDirectory)
      shared.setProgramToolName?.(config.programToolName, undefined, programToolSource)
      return shared
    }
    return fallbackHistory
  }
  ctx.effect?.(() => () => {
    ctx.get?.('slimHistory')?.clearProgramToolName?.(programToolSource)
  }, 'dsh-slim.program-tool-name')
  getHistory()
  const controllers = new Map()
  const bySession = new WeakMap()
  const gitBash = createGitBashManager(ctx)

  function syncShellTool(ctl) {
    if (!ctl || ctl.disposed) return
    try {
      gitBash.syncAgent(ctl.agent)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-slim: could not sync Git Bash tool state for ${ctl.session?.id ?? '?'}: ${String(error)}`)
    }
  }

  function syncAllShellTools() {
    for (const ctl of controllers.values()) syncShellTool(ctl)
  }

  // Only include the dynamic Git Bash registry on Windows; on POSIX hosts
  // native tool-bash is already mounted and unscoped inclusion would conflict.
  if (gitBash.platform === 'win32' && typeof ctx.tools?.include === 'function') {
    const disposeInclude = ctx.tools.include(gitBash.registry)
    ctx.effect(() => disposeInclude, 'dsh-slim.git-bash-tools')
    ctx.inject(['jobs'], (jobCtx) => {
      gitBash.setJobs(jobCtx.jobs)
      syncAllShellTools()
      jobCtx.effect(() => () => {
        gitBash.setJobs(ctx.get?.('jobs'))
        syncAllShellTools()
      }, 'dsh-slim.git-bash-jobs')
    })
    ctx.inject(['slimSettings'], (settingsCtx) => {
      const store = settingsCtx.slimSettings
      const unsub = typeof store?.subscribe === 'function'
        ? store.subscribe(() => syncAllShellTools())
        : null
      const unsubShellRefresh = typeof store?.onShellRefresh === 'function'
        ? store.onShellRefresh(() => gitBash.invalidateBashInfo())
        : null
      syncAllShellTools()
      if (unsub || unsubShellRefresh) {
        settingsCtx.effect(() => () => {
          unsub?.()
          unsubShellRefresh?.()
        }, 'dsh-slim.git-bash-settings')
      }
    })
    ctx.inject(['subprocess'], (subCtx) => {
      syncAllShellTools()
      subCtx.effect(() => () => {
        syncAllShellTools()
      }, 'dsh-slim.git-bash-subprocess')
    })
  }

  // When the settings-page automatic compression route changes, lift the
  // old route's failure backoff on every live controller (mirroring the
  // model/selection handler) so paused exhausted units can retry at once
  // on the new route instead of staying throttled.
  ctx.inject(['slimSettings'], (settingsCtx) => {
    const store = settingsCtx.slimSettings
    if (typeof store?.subscribe !== 'function') return
    const routeKeyOf = snapshot => `${snapshot?.compressionProvider ?? ''}\u0000${snapshot?.compressionModel ?? ''}\u0000${snapshot?.compressionReasoningEffort ?? ''}`
    let lastRouteKey = routeKeyOf(store.get?.())
    const unsub = store.subscribe(snapshot => {
      const nextKey = routeKeyOf(snapshot)
      if (nextKey === lastRouteKey) return
      lastRouteKey = nextKey
      for (const ctl of controllers.values()) {
        if (!ctl || ctl.disposed) continue
        ctl.worker.lastFailureAt = 0
        try {
          ctl.refresh()
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not refresh state after compression route change for ${ctl.session?.id ?? '?'}: ${String(error)}`)
        }
        scheduleCatchup(ctl, { ignoreThrottle: true })
      }
    })
    settingsCtx.effect(() => () => { unsub?.() }, 'dsh-slim.compression-route-settings')
  })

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
    ctl.unregisterCompactBridge?.()
    ctl.unregisterCompactBridge = null
    ctl.restoreRequestView?.()
    gitBash.releaseAgent(ctl.agent)
    abortCompression(ctl)
    if (controllers.get(ctl.session.id) === ctl) controllers.delete(ctl.session.id)
    bySession.delete(ctl.session)
    if (activeOwner.get(ctl.session)?.ctl === ctl) activeOwner.delete(ctl.session)
  }

  function attachAgent(agent) {
    if (!isSlimAgent(agent)) return
    const session = agent.session
    if (bySession.has(session)) return
    const previousOwner = activeOwner.get(session)
    if (previousOwner) previousOwner.detach()
    const { events, transcript } = captureEffective(session, config.programToolName, session.deriveMessages())
    // This session's own file is being taken over, so a damaged original is
    // backed up now (before any save can overwrite it). The parent file read
    // below stays read-only and is never renamed as a side effect.
    const ownLoad = typeof store.loadDetailed === 'function'
      ? store.loadDetailed(session.id, { backupOnCorrupt: true })
      : { state: store.load(session.id), status: null }
    let raw = ownLoad.state
    // Snapshot before looking up a seeded parent's memory. Each child owns its delay.
    const rawDelay = raw?.compressionDelayTurns
    const hasDelay = isValidDelay(rawDelay)
      || (Number.isSafeInteger(rawDelay) && rawDelay > MAX_COMPRESSION_DELAY_TURNS)
    const delay = hasDelay ? Math.min(rawDelay, MAX_COMPRESSION_DELAY_TURNS)
      : ctx.get?.('slimSettings')?.captureSession(session) ?? config.compressionDelayTurns
    const delayCapped = hasDelay && rawDelay !== delay
    let adopted = false
    // Only a genuinely absent own file may inherit the parent. A present but
    // corrupt own state must not be silently treated as a fresh session.
    if (!raw && ownLoad.status !== 'corrupt' && session.header?.isSeeded && session.header?.parentSession) {
      raw = store.load(session.header.parentSession)
      adopted = raw !== null
    }
    const state = normalizeState(raw, session.id, events, transcript.openRound, effectiveDigests(transcript), transcript)
    state.compressionDelayTurns = delay
    const existing = controllers.get(session.id)
    if (existing) detachController(existing)
    const ctl = makeController({
      agent, session, store, config, logger: ctx.logger, state,
      rejectedMemorySeq: !adopted && !state.memory ? raw?.memory?.coversThroughSeq : undefined,
    })
    ctl.ctx = ctx
    const history = getHistory()
    history.setProgramToolName?.(config.programToolName, session.id)
    ctl.detached = new AbortController()
    try {
      ctl.restoreRequestView = installRequestView(ctl)
      ctl.history = new CompressionHistoryRecorder(
        history.store,
        session.id,
        ctx.logger,
        () => ctl.refresh().memory,
        () => ctl.digests(),
        () => ctl.refresh().compaction,
        () => getCompactionSegments(ctl.refresh(), ctl.view().transcript),
        () => ctl.view().transcript,
        () => ctl.refresh().compression?.retry,
      )
      if (!adopted && raw?.memory && !state.memory) ctl.refresh()
      ctl.unregisterHistoryLive = history.registerLive(session.id, {
        snapshot: () => {
          const snap = ctl.history.snapshot()
          let route = null
          let currentReasoningEffort = null
          try {
            const liveView = ctl.view()
            const resolved = resolveCompressionRoute(ctl.session, ctl.config, liveView, { ctx }) ?? null
            route = resolved
            if (resolved) {
              const setting = ctx.get?.('slimSettings')?.get?.()?.compressionReasoningEffort
              currentReasoningEffort = currentCompressionReasoningEffort(ctl, liveView, setting)
            }
          } catch { route = null; currentReasoningEffort = null }
          return { ...snap, route, currentReasoningEffort }
        },
        contextSnapshot: () => {
          const view = ctl.view()
          const state = ctl.refresh(view)
          return {
            view,
            state,
            sessionId: session.id,
            mode: config.mode === 'standard' ? 'standard' : 'ptc',
          }
        },
      })
      ctl.unregisterCompactBridge = ctx.get?.('slimCompactBridge')?.register(session.id, {
        inspect: () => inspectCompactionRuler(ctl),
        generate: (options) => startCompactionPreview(ctl, options),
        progress: (previewId) => getCompactionPreview(ctl, previewId),
        cancel: (previewId) => cancelCompactionPreview(ctl, previewId),
        discard: (previewId) => discardCompactionPreview(ctl, previewId),
        commit: (options) => commitCompactionPreview(ctl, options),
      }) ?? null
      ctl.lastGeneration = session.surface.contentGeneration
      ctl.overflowRetries = 0
      ctl.overflowTrial = null
      controllers.set(session.id, ctl)
      bySession.set(session, ctl)
      activeOwner.set(session, { ctl, detach: () => detachController(ctl) })
      syncShellTool(ctl)
    } catch (error) {
      detachController(ctl)
      throw error
    }
    if (!hasDelay
      || delayCapped
      || (!adopted && raw && ((raw.compaction && !ctl.state.compaction)
        || (Array.isArray(raw.compactions) && raw.compactions.length !== ctl.state.compactions.length)
        || (raw.memory && !ctl.state.memory)
        || (raw.archive && !ctl.state.archive)
        || (raw.compression?.retry && !ctl.state.compression.retry)))) {
      void ctl.mutate(current => ({ ...current })).catch((error) => {
        ctx.logger?.warn?.(`dsh-slim: validated state could not be saved for ${session.id}: ${String(error)}`)
      })
    }
    scheduleCatchup(ctl, { ignoreThrottle: true })
  }

  function scheduleCatchup(ctl, options) {
    queueMicrotask(() => {
      if (ctl.disposed) return
      try {
        const pending = maybeStartCatchup(ctl, options)
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error) => {
            ctx.logger?.warn?.(`dsh-slim: background catch-up failed for ${ctl.session?.id ?? '?'}: ${String(error)}`)
          })
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-slim: background catch-up threw for ${ctl.session?.id ?? '?'}: ${String(error)}`)
      }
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
        if (!ctl) return { kind: 'error', text: 'Essence 主动压缩命令只能用于 Essence 会话。' }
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
          const segments = getCompactionSegments(ctl.state)
          const compactionTurn = ctl.state.compaction?.coversThroughTurn
            ?? segments.reduce((max, seg) => Number.isInteger(seg?.endTurn) ? Math.max(max, seg.endTurn) : max, null)
          const memoryTurn = ctl.state.memory?.coversThroughTurn
          const coverageParts = []
          if (compactionTurn) {
            const hasFull = Boolean(ctl.state.compaction?.coversThroughTurn) || segments.some(seg => seg?.mode === 'full')
            coverageParts.push(hasFull
              ? `已有历史摘要覆盖至第 ${compactionTurn} 轮`
              : `已有分段历史摘要（最高至第 ${compactionTurn} 轮）`)
          }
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
    try {
      if (event.type === 'agent-preset/selected') {
        try {
          reconcileAgent(agentForSession(session))
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not reconcile preset for session ${session?.id ?? '?'}: ${String(error)}`)
        }
        return
      }
      if (event.type === 'sandbox/mode') {
        const ctl = bySession.get(session)
        if (ctl && !ctl.disposed) {
          try {
            syncShellTool(ctl)
          } catch (error) {
            ctx.logger?.warn?.(`dsh-slim: could not sync shell tool for session ${session?.id ?? '?'}: ${String(error)}`)
          }
        }
        return
      }
      const ctl = bySession.get(session)
      if (!ctl || ctl.disposed) return
      const generation = session.surface.contentGeneration
      if (generation !== ctl.lastGeneration) {
        ctl.lastGeneration = generation
        try {
          ctl.refresh()
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not refresh state for session ${session?.id ?? '?'}: ${String(error)}`)
        }
        scheduleCatchup(ctl)
      }
      if (event.type === 'model/selection') {
        ctl.worker.lastFailureAt = 0
        try {
          ctl.refresh()
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not refresh state after model selection for session ${session?.id ?? '?'}: ${String(error)}`)
        }
        scheduleCatchup(ctl, { ignoreThrottle: true })
      } else if (event.type === 'assistant/message') {
        ctl.overflowRetries = 0
        ctl.overflowTrial = null
      } else if (event.type === 'turn/end') {
        ctl.overflowRetries = 0
        try {
          const pending = enqueueTurnCompression(ctl, event.data.turn, event.seq)
          if (pending && typeof pending.catch === 'function') {
            pending.catch((error) => {
              ctx.logger?.warn?.(`dsh-slim: could not enqueue turn compression for session ${session?.id ?? '?'}: ${String(error)}`)
            })
          }
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not enqueue turn compression for session ${session?.id ?? '?'}: ${String(error)}`)
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-slim: session/event handler failed for session ${session?.id ?? '?'}: ${String(error)}`)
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
    try {
      const pending = maybeStartCatchup(ctl)
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => {
          ctx.logger?.warn?.(`dsh-slim: background compression check skipped: ${String(error)}`)
        })
      }
      if (step === 1 && pending) {
        await waitForPreviousMemory(ctl, pending, signal, turn)
        if (signal.aborted) throw abortError(signal)
        if (ctl.disposed) return decision
      }
    } catch (error) {
      if (signal.aborted) throw abortError(signal)
      if (ctl.disposed) return decision
      ctx.logger?.warn?.(`dsh-slim: background compression check skipped: ${String(error)}`)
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
      const projected = buildSlimMessages({ view: snapshot, state: ctl.refresh(snapshot), sessionId: agent.session.id, mode: config.mode })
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

  ctx.on('agent/request-finish', async ({ agent, config: callConfig, reason, signal }, next) => {
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
    const ctl = bySession.get(agent.session)
    if (!ctl || ctl.disposed) return next()
    if (ctl.overflowTrial) {
      await rollbackOverflowTrial(ctl)
      return next()
    }
    const failure = reason.failure
    const provider = callConfig?.provider
    if (failure?.code !== 'CONTEXT_WINDOW_EXCEEDED' || signal.aborted) return next()
    if (ctl.overflowRetries >= config.maxOverflowRetries) return next()
    try {
      const header = agent.session.requestHeader()
      const route = { provider: provider ?? header?.config?.provider, model: header?.config?.model ?? agent.options?.model }
      let info
      try { info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal) } catch { info = undefined }
      const window = info?.context?.contextWindow ?? agent.session.requestContext?.()?.contextWindow
      const preferredMaxTokens = Number.isInteger(header?.config?.maxTokens) && header.config.maxTokens > 0
        ? header.config.maxTokens
        : undefined
      const rawReserve = config.reserveOutputTokens ?? preferredMaxTokens ?? info?.defaultMaxTokens ?? 4096
      const cappedReserve = capOutputBudgetTokens(rawReserve)
      const reserve = Number.isFinite(window) && window > config.safetyTokens && cappedReserve >= Math.floor(window) - config.safetyTokens
        ? Math.max(0, Math.min(cappedReserve, Math.floor(Math.floor(window) * 0.5), Math.floor(window) - config.safetyTokens - 1))
        : cappedReserve
      const toolsTokens = estimateToolsTokens(header?.tools) + (header?.tools ? 0 : config.coldStartToolsReserveTokens)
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

  ctx.effect(() => () => {
    for (const ctl of [...controllers.values()]) detachController(ctl)
    gitBash.dispose()
  }, 'dsh-slim.controllers')
}

export default { name, inject, apply, normalizeConfig }
