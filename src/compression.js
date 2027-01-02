import { randomUUID } from 'node:crypto'
import { captureEffective } from './effective.js'
import {
  autoEligibleUnits,
  buildSlimContextView,
  buildSlimMessages,
  compactionDialogue,
  compactionDialogueBySeq,
  compactionDialogueForSeqs,
  compactionMessage,
  compressionUnitForEnd,
  compressionHistory,
  deferredRoundSeqs,
  formatTurnRangeLabel,
  mainMessagesForRound,
  memoryMessage,
  roundFirstUserPreview,
  uncoveredRoundsInUnit,
} from './context.js'
import {
  compactedSeqSet,
  fullCompactionAnchor,
  getCompactionSegments,
  isRoundCompacted,
  legacyCompactionFromSegments,
} from './controller.js'
import { estimateMessagesTokens, estimateTextTokens, MAX_OUTPUT_BUDGET_TOKENS } from './guard.js'
import { isValidCompressionMode, isValidCompressionReasoningEffort, REASONING_EFFORT_LEVELS } from './settings.js'
import { buildCompressionMaterial, createCompressionQueue, packCompressionFragments, takeCompressionChunk } from './history.js'
import {
  buildActiveCompactionSystemPrompt,
  buildActiveCompactionUserPrompt,
  buildCompressionSystemPrompt,
  buildCompressionUserPrompt,
  escapeMaterial,
  formatActiveContextBlock,
  isEmptyMemory,
} from './prompts.js'
import { computeRangeDigest, historyChangedError, matchesDigest, matchesRangeDigest } from './store.js'
import {
  collectMemoryStream,
  MEMORY_EDIT_TOOLS,
  MEMORY_EDIT_TOOLS_JSON_CHARS,
  normalizeMemoryNewlines,
  runMemoryEditTool,
} from './memory-editor.js'

function routeFrom(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return undefined
  const provider = value.provider.trim()
  const model = value.model.trim()
  if (provider.length === 0 || model.length === 0) return undefined
  return { provider, model }
}

function modelSelectionFrom(value) {
  const route = routeFrom(value)
  if (!route) return undefined
  const reasoningEffort = typeof value?.reasoningEffort === 'string' && value.reasoningEffort.trim().length > 0
    ? value.reasoningEffort.trim()
    : undefined
  return { ...route, reasoningEffort }
}

function sameSelection(left, right) {
  return Boolean(left && right
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}

function selectionMatchesHeader(pending, header) {
  if (!pending || !header) return false
  if (pending.provider !== header.provider || pending.model !== header.model) return false
  return pending.reasoningEffort === undefined || sameSelection(pending, header)
}

/** Project the session's current { provider, model, reasoningEffort } matching DSH's modelSelection rule. */
export function resolveSessionModelSelection(session, config = {}, view) {
  const effective = view ?? captureEffective(session, config.programToolName)
  const events = effective?.events ?? session.snapshotEvents?.() ?? []
  let pending = null
  let lastUsed = null
  for (let i = 0; i < events.length; ++i) {
    const event = events[i]
    if (event?.type === 'model/selection') {
      const selection = modelSelectionFrom(event.data)
      if (selection) pending = selection
    } else if (event?.type === 'request/header') {
      const selection = modelSelectionFrom(event.data?.header?.config)
      if (selection) {
        lastUsed = selection
        if (selectionMatchesHeader(pending, selection)) {
          pending = null
        }
      }
    }
  }
  if (pending) return pending
  if (lastUsed) return lastUsed
  return modelSelectionFrom(session.requestHeader?.()?.config)
}

/** Match a desired reasoningEffort against info.reasoning.efforts without ever downgrading non-'off' to 'off'. */
export function matchReasoningEffort(target, info) {
  if (typeof target !== 'string' || target.length === 0) return undefined
  const rawEfforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
  if (rawEfforts.length === 0) return undefined
  const supported = new Set()
  for (const item of rawEfforts) {
    const id = typeof item === 'string' ? item : item?.id
    if (typeof id === 'string' && id.trim().length > 0) supported.add(id.trim())
  }
  if (supported.size === 0) return undefined
  if (supported.has(target)) return target
  if (target === 'off') return REASONING_EFFORT_LEVELS.find(level => supported.has(level))
  const targetIndex = REASONING_EFFORT_LEVELS.indexOf(target)
  if (targetIndex === -1) return undefined
  let bestLevel
  let bestDistance = Infinity
  for (let i = 0; i < REASONING_EFFORT_LEVELS.length; ++i) {
    const candidate = REASONING_EFFORT_LEVELS[i]
    if (!supported.has(candidate)) continue
    const distance = Math.abs(i - targetIndex)
    // Strict '<' preserves the lower level when two candidates are equidistant.
    if (distance < bestDistance) {
      bestDistance = distance
      bestLevel = candidate
    }
  }
  return bestLevel
}

/** Resolve the effective reasoningEffort string to pass to ctx.llm.stream, or undefined to omit. */
export function resolveCompressionReasoningEffort({ setting, info, session, config = {}, view }) {
  const normalized = isValidCompressionReasoningEffort(setting) ? setting : 'default'
  if (normalized === 'default') return undefined
  const target = normalized === 'follow'
    ? resolveSessionModelSelection(session, config, view)?.reasoningEffort
    : normalized
  if (!target) return undefined
  return matchReasoningEffort(target, info)
}

function invalidModelOverrideError(message) {
  const error = new Error(message)
  error.code = 'invalid-request'
  return error
}

/**
 * Validate a one-off model override from the active-compaction dialog.
 * Returns undefined when absent, `{ mode: 'follow' }` to force the session
 * model over any configured route, or `{ mode: 'custom', provider, model }`.
 */
export function normalizeModelOverride(value) {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidModelOverrideError('模型覆盖参数格式无效')
  }
  if (value.mode === 'follow') {
    if ('provider' in value || 'model' in value) {
      throw invalidModelOverrideError('跟随当前会话模式不能同时携带 provider/model')
    }
    return { mode: 'follow' }
  }
  if (value.mode === 'custom') {
    const route = routeFrom({ provider: value.provider, model: value.model })
    if (!route) throw invalidModelOverrideError('自定义压缩模型必须同时包含 provider 与 model')
    return { mode: 'custom', provider: route.provider, model: route.model }
  }
  throw invalidModelOverrideError('模型覆盖模式必须是 follow 或 custom')
}

export function normalizeReasoningEffortOverride(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !isValidCompressionReasoningEffort(value)) {
    throw invalidModelOverrideError('思考努力程度覆盖值无效')
  }
  return value
}

export function slimSettingsFromCtx(ctx) {
  try {
    const settings = ctx?.get?.('slimSettings')?.get?.()
    return settings && typeof settings === 'object' ? settings : undefined
  } catch {
    return undefined
  }
}

function sessionRoute(session, config, effective) {
  const selected = resolveSessionModelSelection(session, config, effective)
  if (selected) return { provider: selected.provider, model: selected.model }
  const rounds = effective?.transcript?.rounds ?? []
  for (let i = rounds.length - 1; i >= 0; --i) {
    const round = rounds[i]
    for (let j = round.events.length - 1; j >= 0; --j) {
      const event = round.events[j]
      if (event.type !== 'assistant/message') continue
      const source = event.data?.message?.source
      const route = routeFrom({ provider: source?.provider, model: source?.model })
      if (route) return route
    }
  }
  return undefined
}

/**
 * Route priority: explicit dialog override, then the Essence settings page
 * route, then static plugin config, then the session's current model
 * (matching DSH's modelSelection projection), then the latest assistant reply.
 * A `follow` override forces the session route and skips every configured route.
 */
export function resolveCompressionRoute(session, config = {}, view, options = {}) {
  const override = normalizeModelOverride(options?.modelOverride)
  if (override?.mode === 'custom') return { provider: override.provider, model: override.model }
  const effective = override?.mode === 'follow' ? (view ?? captureEffective(session, config.programToolName)) : undefined
  if (override?.mode === 'follow') return sessionRoute(session, config, effective)
  const slimSettings = options?.slimSettings && typeof options.slimSettings === 'object'
    ? options.slimSettings
    : (options?.ctx ? slimSettingsFromCtx(options.ctx) : undefined)
    ?? (config?.slimSettings && typeof config.slimSettings === 'object' ? config.slimSettings : undefined)
  const fromSettings = slimSettings
    ? routeFrom({ provider: slimSettings.compressionProvider, model: slimSettings.compressionModel })
    : undefined
  if (fromSettings) return fromSettings
  const configured = routeFrom({
    provider: config.summarizationProvider,
    model: config.summarizationModel,
  })
  if (configured) return configured
  return sessionRoute(session, config, effective ?? view ?? captureEffective(session, config.programToolName))
}

/**
 * The effective static-config fallback route (summarizationProvider +
 * summarizationModel), or null when no complete static pair is configured.
 * Mirrors the configured branch of resolveCompressionRoute so the settings
 * API can report exactly what would take effect when the settings page is
 * left blank.
 */
export function staticCompressionRoute(config = {}) {
  return routeFrom({
    provider: config?.summarizationProvider,
    model: config?.summarizationModel,
  }) ?? null
}

function routeForCtl(ctl, view) {
  try {
    return resolveCompressionRoute(ctl.session, ctl.config, view, { ctx: ctl.ctx })
  } catch {
    return undefined
  }
}

const DEFERRED_BY_SETTING_MESSAGE = '有效历史已变化，本轮暂缓压缩'

function deferredBySettingError() {
  return Object.assign(new Error(DEFERRED_BY_SETTING_MESSAGE), { code: 'DEFERRED_BY_SETTING' })
}

function activeCompactionChangedError() {
  return Object.assign(new Error('主动压缩已覆盖本组部分轮次，自动压缩将按剩余内容重试'), { code: 'ACTIVE_COMPACTION', partial: true })
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('compression aborted')
  error.name = 'AbortError'
  return error
}

export async function collectStreamText(stream, signal, usageOut = null) {
  const partials = new Map()
  const order = []
  let finish
  let outputTokens
  const ensure = (index) => {
    let entry = partials.get(index)
    if (!entry) {
      entry = { type: 'text', text: '', final: undefined }
      partials.set(index, entry)
      order.push(index)
    }
    return entry
  }
  const measureText = () => order.map(index => partials.get(index)).filter(Boolean).map(entry => entry.final ?? entry.text ?? '').join('')
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw abortError(signal)
      if (!chunk || typeof chunk !== 'object') continue
      switch (chunk.type) {
        case 'block-start': {
          ensure(chunk.index)
          break
        }
        case 'text-delta': {
          const entry = ensure(chunk.index)
          if (entry.final === undefined) entry.text += chunk.text ?? ''
          break
        }
        case 'block-end': {
          const entry = ensure(chunk.index)
          if (entry.final === undefined && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
            entry.final = chunk.block.text
            entry.text = chunk.block.text
          }
          break
        }
        case 'usage': {
          const u = chunk.usage ?? {}
          outputTokens = u.outputTokens ?? outputTokens
          if (usageOut) {
            // Host rule: one stream contributes only its last usage chunk.
            if (Number.isFinite(u.inputTokens)) usageOut.inputTokens = u.inputTokens
            if (Number.isFinite(u.outputTokens)) usageOut.outputTokens = u.outputTokens
            if (Number.isFinite(u.cacheReadTokens)) usageOut.cacheReadTokens = u.cacheReadTokens
            if (Number.isFinite(u.cacheWriteTokens)) usageOut.cacheWriteTokens = u.cacheWriteTokens
          }
          break
        }
        case 'finish': {
          finish = chunk.reason
          break
        }
        default:
          break
      }
    }
  } finally {
    if (usageOut) usageOut.outputChars = measureText().length
  }
  if (signal?.aborted) throw abortError(signal)
  if (finish === undefined) {
    const error = new Error('压缩模型流在正常结束信号前中断，未提交不完整记忆')
    error.code = 'INCOMPLETE_STREAM'
    throw error
  }
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    const failure = finish.failure ?? {}
    const error = new Error(`压缩模型调用失败${failure.code ? `（${failure.code}）` : ''}：${failure.message ?? '未知错误'}`)
    error.code = failure.code
    throw error
  }
  if (finish?.kind === 'max-tokens') {
    const error = new Error('压缩模型输出达到长度上限，未提交不完整记忆')
    error.code = 'MAX_TOKENS'
    error.outputTokens = outputTokens
    throw error
  }
  if (finish?.kind !== 'stop') {
    const error = new Error(`压缩模型未正常结束（${String(finish?.kind ?? '未知')}），未提交不完整记忆`)
    error.code = 'INCOMPLETE_STREAM'
    throw error
  }
  return order.map(index => partials.get(index)).filter(Boolean).map(entry => entry.final ?? entry.text).join('')
}

export function cleanSummary(raw) {
  let text = String(raw ?? '').trim()
  for (;;) {
    const collapsed = collapseDuplicatedSummary(text)
    if (collapsed !== text) {
      text = collapsed
      continue
    }
    const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text)
    if (!fenced) return text
    const inner = fenced[1].trim()
    if (inner === text) return text
    text = inner
  }
}

const WHITESPACE = /\s/
// A compression memory is a Markdown body beginning with a level-2 heading
// (optionally wrapped in one code fence). Requiring this shape keeps a plain
// symmetric list or repeated table rows from looking like two whole memories.
const WHOLE_SUMMARY_SHAPE = /^(?:```[^\n]*\r?\n)?##[ \t]+\S[^\n]*\r?\n\s*\S/

/**
 * Collapse a memory that is exactly the same complete summary twice.
 */
export function collapseDuplicatedSummary(raw) {
  const original = String(raw ?? '')
  let text = original.trim()
  let changed = false
  for (;;) {
    if (!WHOLE_SUMMARY_SHAPE.test(text)) return changed ? text : original
    let collapsed = false
    if (text.length > 0 && text.length % 2 === 0) {
      const half = text.slice(0, text.length / 2)
      if (half === text.slice(text.length / 2)) {
        text = half.trim()
        collapsed = true
      }
    }
    if (!collapsed) {
      for (let start = 0; start < text.length;) {
        if (!WHITESPACE.test(text[start])) {
          start += 1
          continue
        }
        let end = start + 1
        while (end < text.length && WHITESPACE.test(text[end])) end += 1
        if (start === text.length - end) {
          const left = text.slice(0, start)
          const right = text.slice(end)
          if (left.length > 0 && left === right) {
            text = left.trim()
            collapsed = true
            break
          }
        }
        start = end
      }
    }
    if (!collapsed) return changed ? text : original
    changed = true
  }
}

function compressorMessages({ systemPrompt, historySummary, historySummaries, history, workingMemory, records, startTurn, endTurn, batchIndex, batchCount, consolidationNudge = false }) {
  const currentMemoryRead = runMemoryEditTool('read', '{}', { text: workingMemory }).content
  const userText = buildCompressionUserPrompt({ historySummary, historySummaries, history, currentMemoryRead, records, startTurn, endTurn, batchIndex, batchCount, mode: 'tools', consolidationNudge })
  return [
    {
      role: 'system',
      id: 'slim-compressor-system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: systemPrompt }],
    },
    {
      role: 'user',
      id: `slim-compressor-input-${batchIndex}`,
      source: { kind: 'slim-compressor' },
      content: [{
        type: 'text',
        text: userText,
      }],
    },
  ]
}

function textCompressorMessages({ systemPrompt, historySummary, historySummaries, history, previousMemory, records, startTurn, endTurn, batchIndex, batchCount }) {
  return [
    {
      role: 'system',
      id: 'slim-compressor-system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: systemPrompt }],
    },
    {
      role: 'user',
      id: `slim-compressor-input-${batchIndex}`,
      source: { kind: 'slim-compressor' },
      content: [{
        type: 'text',
        text: buildCompressionUserPrompt({
          historySummary, historySummaries, history, previousMemory, records, startTurn, endTurn, batchIndex, batchCount, mode: 'text',
        }),
      }],
    },
  ]
}

function activeCompactionMessages({ systemPrompt, userPrompt }) {
  return [
    {
      role: 'system',
      id: 'slim-active-compaction-system',
      source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: systemPrompt }],
    },
    {
      role: 'user',
      id: 'slim-active-compaction-input',
      source: { kind: 'slim-active-compaction' },
      content: [{ type: 'text', text: userPrompt }],
    },
  ]
}

function messageChars(messages) {
  let sum = 0
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (typeof block.text === 'string') sum += block.text.length
      if (typeof block.arguments === 'string') sum += block.arguments.length + (block.name?.length ?? 0)
    }
  }
  return sum
}

function compressorRequestChars(messages) {
  return messageChars(messages) + MEMORY_EDIT_TOOLS_JSON_CHARS
}

function textCompressorRequestChars(messages) {
  return messageChars(messages)
}

function memoryEditAssistantMessage(text, toolCalls, route, result) {
  const content = Array.isArray(result?.orderedBlocks)
    ? result.orderedBlocks.map(block => ({ ...block }))
    : []
  if (!Array.isArray(result?.orderedBlocks)) {
    if (text) content.push({ type: 'text', text })
    for (const call of toolCalls) content.push(call)
  }
  return {
    role: 'assistant',
    source: {
      kind: 'model',
      provider: route.provider,
      model: route.model,
      ...(result?.replayState ? { replayState: result.replayState } : {}),
    },
    content,
  }
}

function memoryToolResultMessage(call, result) {
  return {
    role: 'tool',
    toolCallId: call.id,
    source: { kind: 'tool', callId: call.id },
    ...(result.isError ? { isError: true } : {}),
    content: [{ type: 'text', text: result.content }],
  }
}

async function abortableDelay(ms, signal) {
  if (ms <= 0) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export const MAX_RECOVERY_LEVELS = 6
export const DEFAULT_MEMORY_CONSOLIDATION_THRESHOLD_CHARS = 24000
export const MEMORY_CONSOLIDATION_STREAK_ROUNDS = 6
const MIN_CHUNK_CHARS = 1200

/**
 * Decide whether to append a soft consolidation nudge in `tools` mode.
 * Counts consecutive valid successful auto-compression records after the latest
 * full active compaction whose memory length did not shrink relative to the
 * previous record. Resets on shrink, full compaction, or invalid history, and
 * uses modulo throttling (`streak >= rounds && streak % rounds === 0`) so a
 * non-shrinking run after a nudge never triggers back-to-back rewrites across
 * restarts.
 */
export function shouldConsolidateMemory({
  workingMemory = '',
  records = [],
  fullAnchor = -1,
  targetSeq = Infinity,
  digests = null,
  thresholdChars = DEFAULT_MEMORY_CONSOLIDATION_THRESHOLD_CHARS,
  streakRounds = MEMORY_CONSOLIDATION_STREAK_ROUNDS,
} = {}) {
  if (!Number.isSafeInteger(thresholdChars) || thresholdChars <= 0) return false
  if (!Number.isSafeInteger(streakRounds) || streakRounds < 1) return false
  const text = String(workingMemory ?? '')
  if (text.length <= thresholdChars || isEmptyMemory(text)) return false
  if (!Array.isArray(records) || records.length === 0) return false

  const autoAsc = records
    .filter(r => r && r.kind !== 'active' && r.status === 'success'
      && Number.isSafeInteger(r.seq) && r.seq > fullAnchor && r.seq < targetSeq
      && Number.isSafeInteger(r.memoryChars))
    .sort((a, b) => a.seq - b.seq || (a.turn ?? 0) - (b.turn ?? 0))

  let streak = 0
  let prevChars = null
  for (const rec of autoAsc) {
    if (digests && !matchesDigest(digests, rec.seq, rec.historyDigest)) {
      streak = 0
      prevChars = null
      continue
    }
    if (prevChars !== null && rec.memoryChars < prevChars) {
      streak = 0
    } else {
      streak += 1
    }
    prevChars = rec.memoryChars
  }
  return streak >= streakRounds && streak % streakRounds === 0
}

export function coverageAnchor(state) {
  return Math.max(fullCompactionAnchor(state), state?.memory?.coversThroughSeq ?? -1)
}

function nextUncoveredUnit(state, eligibleUnits, closedRounds) {
  return eligibleUnits.find(unit => uncoveredRoundsInUnit(unit, state, closedRounds).length > 0) ?? null
}

// The optional reference gets only the space left by the previous memory
// and this batch. Drop complete older turns, never half of a question/reply.
function historyWithin(lines, budget) {
  let start = lines.length
  while (start > 0) {
    const turn = lines[start - 1].turn
    let i = start
    while (i > 0 && lines[i - 1].turn === turn) {
      budget -= lines[--i].chars
    }
    if (budget < 0) break
    start = i
  }
  return lines.slice(start).map(line => line.text).join('\n')
}

function failureCode(error) {
  return typeof error?.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.code)
    ? error.code
    : 'COMPRESSION_FAILED'
}

function modelOutputLimit(info) {
  const cap = info?.maxOutputTokens
  return Number.isSafeInteger(cap) && cap > 0 ? cap : Infinity
}

function nextPlan(plan, chunks, outputLimit) {
  if (plan.level >= MAX_RECOVERY_LEVELS) return null
  const level = plan.level + 1
  if (plan.maxTokens < outputLimit && plan.level <= 2 && !plan.chunkBudget) {
    return { ...plan, level, maxTokens: Math.min(outputLimit, plan.maxTokens * 2) }
  }
  const largest = chunks.reduce((size, chunk) => Math.max(size, chunk.length), 0)
  if (largest <= MIN_CHUNK_CHARS) return null
  return { ...plan, level, chunkBudget: Math.max(MIN_CHUNK_CHARS, Math.floor(largest / 2)) }
}

function nextOverflowPlan(plan, chunks, includedHistory) {
  if (plan.level >= MAX_RECOVERY_LEVELS) return null
  const level = plan.level + 1
  if (includedHistory && !plan.omitHistory) {
    return { ...plan, level, omitHistory: true }
  }
  const largest = chunks.reduce((size, chunk) => Math.max(size, chunk.length), 0)
  if (largest <= MIN_CHUNK_CHARS) return null
  return {
    ...plan,
    level,
    omitHistory: true,
    chunkBudget: Math.max(MIN_CHUNK_CHARS, Math.floor(largest / 2)),
  }
}

function matchesRetry(retry, targetSeq, route, reasoningEffort) {
  if (retry?.targetSeq !== targetSeq || retry.provider !== route?.provider || retry.model !== route?.model) return false
  if (arguments.length < 4) return true
  const storedEffort = retry.reasoningEffort ?? null
  // Legacy retries persisted before the reasoning effort was recorded have
  // no stored effort: they pause only while the current effort setting is
  // the default (nothing was ever sent), so any explicit effort change —
  // including lowering back to default — lifts the pause and retries.
  if (storedEffort === null) {
    // Known-null (new records whose requested effort was default/none):
    // matches only the default setting. Legacy unknown-null: pausing is unknowable, so it
    // also holds only under the default setting — an explicit non-default
    // effort lifts it (the run that paused it sent either that effort or
    // nothing; retrying with the new effort is correct either way).
    return reasoningEffort == null
  }
  return storedEffort === (reasoningEffort ?? null)
}

function retryReasoningEffortForRoute(ctl, view) {
  const setting = slimSettingsFromCtx(ctl?.ctx)?.compressionReasoningEffort
  return currentCompressionReasoningEffort(ctl, view, setting)
}

// The requested reasoning effort normalized from a setting, BEFORE
// model-info matching (matchReasoningEffort): 'default' -> null, 'follow'
// -> the session selection's effort, anything else -> the setting itself.
// Retry records store this value and every pause comparison reads this
// same口径. Storing the matched value actually sent instead broke the
// round-trip: a model that downgrades xhigh to high (or drops the effort
// entirely for a non-reasoning model) would keep an exhausted pause from
// ever matching the unchanged setting, so the pause and its banner
// vanished immediately. Matching itself needs an async resolveModelInfo
// call and drifts with catalog data, while the setting is what changes.
function requestedCompressionReasoningEffort({ setting, session, config = {}, view }) {
  const normalized = isValidCompressionReasoningEffort(setting) ? setting : 'default'
  if (normalized === 'default') return null
  if (normalized === 'follow') {
    return resolveSessionModelSelection(session, config, view)?.reasoningEffort ?? null
  }
  return normalized
}

// The effective reasoning effort the *next* run on this route would
// request: the current setting normalized exactly as retry records store
// it (see requestedCompressionReasoningEffort), so pause comparisons in
// matchesRetry and the paused banner compare like with like.
export function currentCompressionReasoningEffort(ctl, view, setting) {
  return requestedCompressionReasoningEffort({
    setting, session: ctl?.session, config: ctl?.config ?? {}, view,
  })
}

function compressionConfigKey(ctl, view) {
  const route = routeForCtl(ctl, view)
  const effort = retryReasoningEffortForRoute(ctl, view)
  return `${route?.provider ?? ''}\u0000${route?.model ?? ''}\u0000${effort ?? ''}`
}

// Active compaction changes the material of the retry's unit when it covers the
// unit end or any member round (or a full prefix crossing into the unit). The
// old retry plan and exhaustion state no longer describe the remaining work.
function retryOverlapsCompaction(retry, closedRounds, committedSeqs = null, fullThroughSeq = -1) {
  if (!retry) return false
  if (committedSeqs?.has(retry.targetSeq)) return true
  if (retry.targetSeq <= fullThroughSeq) return true
  const unit = compressionUnitForEnd(closedRounds, retry.targetSeq)
  return Boolean(unit && unit.roundEndSeqs.some(seq => committedSeqs?.has(seq) || seq <= fullThroughSeq))
}

// Identity of the base memory an auto-compression run started from. A full
// active compaction that clears/replaces that memory invalidates any
// in-flight run built on the old base.
function memoryBaseKey(memory) {
  return memory ? `${memory.coversThroughSeq}:${memory.historyDigest}:${memory.updatedAt}` : null
}

function fullCompactionTurn(state) {
  if (Number.isInteger(state?.compaction?.coversThroughTurn)) return state.compaction.coversThroughTurn
  let bestSeq = -1
  let bestTurn = null
  for (const seg of state?.compactions ?? []) {
    if (seg?.mode === 'full' && Number.isInteger(seg.endSeq) && seg.endSeq > bestSeq) {
      bestSeq = seg.endSeq
      bestTurn = Number.isInteger(seg.endTurn) ? seg.endTurn : (Number.isInteger(seg.coversThroughTurn) ? seg.coversThroughTurn : bestTurn)
    }
  }
  return bestTurn
}

async function recordFailure(ctl, diagnostic, error, retry) {
  const buildLast = state => ({
    ...diagnostic, status: 'failed', errorCode: failureCode(error), updatedAt: Date.now(),
    coveredThroughTurn: state.memory?.coversThroughTurn ?? fullCompactionTurn(state) ?? null,
    coveredThroughSeq: coverageAnchor(state) >= 0 ? coverageAnchor(state) : null,
  })
  try {
    await ctl.mutate(state => ({
      ...state,
      compression: {
        last: buildLast(state),
        retry,
      },
    }))
  } catch (saveError) {
    if (!ctl.disposed && ctl.state && typeof ctl.state === 'object') {
      ctl.state = {
        ...ctl.state,
        compression: {
          last: buildLast(ctl.state),
          retry,
        },
      }
    }
    ctl.logger.warn?.(`dsh-slim: could not save compression diagnostics: ${failureCode(saveError)}`)
  }
}

/**
 * Compress the earliest eligible uncovered unit. Always choosing the oldest
 * uncovered unit keeps memory coverage a real prefix: a later success can
 * never skip a failed earlier unit. Rounds already covered by active summaries
 * are skipped, while the remaining rounds of their unit stay eligible.
 */
async function compressOnce(ctl, task, signal) {
  const { config, session, ctx, logger } = ctl
  const view = ctl.view()
  const { transcript } = view
  const state = ctl.refresh(view)
  const previous = state.memory
  const closedRounds = transcript.closedRounds
  const eligibleUnits = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
  const targetUnit = nextUncoveredUnit(state, eligibleUnits, closedRounds)
  if (!targetUnit || targetUnit.endSeq > (task.throughSeq ?? task.targetSeq)) return { noop: true }
  const targetSeq = targetUnit.endSeq
  const targetTurn = targetUnit.endTurn
  const materialRounds = uncoveredRoundsInUnit(targetUnit, state, closedRounds)
  if (materialRounds.length === 0) return { noop: true }
  const materialSeqs = materialRounds.map(round => round.endSeq)
  const historyDigest = ctl.digests(view).get(targetSeq)
  const baseMemoryKey = memoryBaseKey(previous)
  const baseFullAnchor = fullCompactionAnchor(state)
  ctl.worker.input = {
    targetTurn, targetSeq, startTurn: targetUnit.startTurn, endTurn: targetUnit.endTurn, historyDigest,
    baseMemoryKey, baseFullAnchor,
  }
  const route = resolveCompressionRoute(session, config, view, { ctx })
  if (!route) throw new Error('没有可用的压缩模型路由：会话尚无模型回复，且未配置自动压缩模型或 summarizationProvider/summarizationModel')
  // Snapshot the whole compression config (route + effort setting) with the
  // route, before the resolveModelInfo await: every attempt of this run
  // uses one config, so a mid-run settings change cannot pair the old
  // route with the new effort (or vice versa).
  const settingsAtStart = slimSettingsFromCtx(ctx)
  const reasoningSettingAtStart = isValidCompressionReasoningEffort(settingsAtStart?.compressionReasoningEffort)
    ? settingsAtStart.compressionReasoningEffort
    : 'default'
  // Pause identity uses the requested (pre-match) effort snapshot, the
  // same口径 the compare side recomputes from the live setting.
  const requestedReasoningEffortAtStart = requestedCompressionReasoningEffort({
    setting: reasoningSettingAtStart, session, config, view,
  })
  const checkCurrent = (live, currentState) => {
    if (signal.aborted) throw abortError(signal)
    if (!matchesDigest(ctl.digests(live), targetSeq, historyDigest)) {
      ctl.refresh(live)
      throw historyChangedError()
    }
    const liveClosed = live.transcript.closedRounds
    const liveUnit = compressionUnitForEnd(liveClosed, targetSeq)
    if (!liveUnit || !autoEligibleUnits(liveClosed, ctl.state.compressionDelayTurns).some(unit => unit.endSeq === targetSeq)) {
      throw deferredBySettingError()
    }
    const liveMaterial = uncoveredRoundsInUnit(liveUnit, currentState, liveClosed).map(round => round.endSeq)
    if (liveMaterial.length !== materialSeqs.length || liveMaterial.some((seq, index) => seq !== materialSeqs[index])) {
      throw activeCompactionChangedError()
    }
    // The material of this unit may be unchanged while its base changed: a
    // full active compaction confirmed in the meantime (possibly covering
    // only earlier units) cleared or replaced the memory this run started
    // from. Publishing now would resurrect the pre-full memory under a
    // later anchor. Invalidate so the unit recompresses from latest state.
    // The full anchor is recorded alongside the base key, but an anchor
    // advance alone does not invalidate a run whose base memory is still
    // the live memory: a memory that landed before that confirmation is
    // preserved by the commit itself, so successor runs built on it remain
    // legitimate and keep their (matching) base key.
    if (memoryBaseKey(currentState.memory) !== baseMemoryKey) {
      throw Object.assign(
        new Error('全量主动压缩已更新，自动压缩将按最新摘要重新生成'),
        { code: 'ACTIVE_COMPACTION', partial: false },
      )
    }
  }
  const assertCurrent = () => checkCurrent(ctl.view(), ctl.state)
  const saved = ctl.state.compression?.retry
  let retry = matchesRetry(saved, targetSeq, route, requestedReasoningEffortAtStart) && saved.historyDigest === historyDigest ? saved : null

  let info
  try {
    info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
  } catch (error) {
    if (signal.aborted) throw abortError(signal)
  }
  const header = session.requestHeader?.()?.config
  const sameRoute = header?.provider === route.provider && header?.model === route.model
  const preferred = config.summaryMaxTokens ?? info?.defaultMaxTokens ?? (sameRoute ? header.maxTokens : undefined)
  const window = info?.context?.contextWindow
  const knownWindow = Number.isFinite(window) && window > 0

  const segmentsBeforeTarget = getCompactionSegments(state, transcript)
    .filter(seg => seg.endSeq <= targetSeq)
  const historySummary = segmentsBeforeTarget.length === 1 && segmentsBeforeTarget[0].mode === 'full'
    ? segmentsBeforeTarget[0].summary.trim()
    : ''
  const historySummaries = segmentsBeforeTarget.length > 0 && !historySummary
    ? segmentsBeforeTarget
    : null
  const summaryBudgetText = historySummaries
    ? historySummaries.map(seg => seg.summary.trim()).join('\n')
    : historySummary
  const historySummaryTokens = summaryBudgetText ? Math.ceil(estimateTextTokens(escapeMaterial(summaryBudgetText))) : 0

  const previousTokens = Math.ceil(estimateTextTokens(escapeMaterial(previous?.summary ?? '')))
  const initial = preferred ?? config.compressionMaxOutputTokens
  const hiddenThrough = Math.max(ctl.state.archive?.throughSeq ?? -1, fullCompactionAnchor(ctl.state))
  const compactedSeqs = compactedSeqSet(ctl.state, transcript.closedRounds)
  const historyLines = compressionHistory(view, targetUnit.startSeq, hiddenThrough, compactedSeqs)
    .map(line => ({ ...line, chars: escapeMaterial(line.text).length + 1 }))
  const fragments = buildCompressionMaterial(materialRounds, { delimited: true })
  const materialInputChars = fragments.reduce((sum, fragment) => sum + fragment.length, 0)
  const attempts = retry?.exhausted ? 1 : config.compressionRetries + 1
  let plan = retry?.plan ?? { level: 1, maxTokens: initial ?? null, chunkBudget: null, omitHistory: false }
  const usageTotals = { inputChars: 0, maxInputChars: 0, outputChars: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, hasTokens: false }
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    assertCurrent()
    const attemptUsageStart = { ...usageTotals }
    const currentSettings = ctx.get?.('slimSettings')?.get?.()
    const currentMode = currentSettings?.compressionMode
    const compressionMode = isValidCompressionMode(currentMode) ? currentMode : 'tools'
    const reasoningEffort = resolveCompressionReasoningEffort({
      setting: reasoningSettingAtStart,
      info,
      session,
      config,
      view: ctl.view(),
    })
    const isTextMode = compressionMode === 'text'
    const systemPrompt = buildCompressionSystemPrompt(compressionMode)
    const room = knownWindow ? Math.floor(window * 0.9 - estimateTextTokens(systemPrompt) - historySummaryTokens - 256) : Infinity
    const remaining = Math.max(1, room - previousTokens)
    const outputLimit = Math.min(config.compressionMaxOutputTokens ?? Infinity,
      modelOutputLimit(info),
      MAX_OUTPUT_BUDGET_TOKENS,
      Math.max(Math.floor(remaining / 2), remaining - MIN_CHUNK_CHARS, 1))
    const maxTokens = plan.maxTokens ? Math.min(plan.maxTokens, outputLimit) : undefined
    const reserve = maxTokens ?? Math.min(outputLimit, Math.max(4096, Math.ceil(previousTokens * 1.25)))
    const inputBudget = config.compressionInputChars ?? (knownWindow ? config.maxCompressionInputChars : Math.min(100000, config.maxCompressionInputChars))
    const chunkBudget = Math.max(MIN_CHUNK_CHARS, Math.min(inputBudget, remaining - reserve, plan.chunkBudget ?? Infinity))
    const initialChunks = packCompressionFragments(fragments, chunkBudget)
    if (initialChunks.length === 0) throw new Error('没有可送入压缩模型的新记录')
    const diagnostic = {
      targetTurn, targetSeq, startTurn: targetUnit.startTurn, endTurn: targetUnit.endTurn,
      historyDigest, reason: task.reason, attempts: attempt,
      maxTokens, inputChars: materialInputChars, chunkCount: initialChunks.length, level: plan.level,
      compressionMode,
      reasoningEffort: reasoningEffort ?? null,
    }
    ctl.history?.beginAttempt(targetTurn, targetSeq, task.reason, {
      kind: 'auto', inputChars: materialInputChars, maxTokens, chunkCount: initialChunks.length,
      compressionMode,
      reasoningEffort: reasoningEffort ?? null, generator: route,
      startTurn: targetUnit.startTurn, endTurn: targetUnit.endTurn,
    })
    const consolidationThreshold = config.memoryConsolidationThresholdChars ?? DEFAULT_MEMORY_CONSOLIDATION_THRESHOLD_CHARS
    const shouldConsolidate = !isTextMode && shouldConsolidateMemory({
      workingMemory: previous?.summary ?? '',
      records: ctl.history?.history?.records ?? [],
      fullAnchor: baseFullAnchor,
      targetSeq,
      digests: ctl.digests(view),
      thresholdChars: consolidationThreshold,
    })
    let includedHistory = false
    const sentChunks = []
    const remainingQueue = createCompressionQueue(fragments)
    let lastBatchLimit = chunkBudget
    try {
      let workingMemory = previous?.summary ?? ''
      let calls = 0
      while (remainingQueue.length > 0) {
        assertCurrent()
        const batchIndex = sentChunks.length + 1
        const memoryTokens = batchIndex === 1 ? previousTokens : Math.ceil(estimateTextTokens(escapeMaterial(workingMemory)))
        const available = Math.min(inputBudget, room - reserve - memoryTokens)
        const batchLimit = Math.max(MIN_CHUNK_CHARS, Math.min(available, plan.chunkBudget ?? Infinity))
        lastBatchLimit = batchLimit
        const batchCount = sentChunks.length + packCompressionFragments(remainingQueue, batchLimit).length
        diagnostic.chunkCount = batchCount
        const records = takeCompressionChunk(remainingQueue, batchLimit)
        if (!records) break
        sentChunks.push(records)
        const history = plan.omitHistory ? '' : historyWithin(historyLines, available - escapeMaterial(records).length)
        includedHistory = Boolean(history)
        if (isTextMode) {
          const messages = textCompressorMessages({
            systemPrompt,
            historySummary,
            historySummaries,
            history,
            previousMemory: workingMemory,
            records,
            startTurn: targetUnit.startTurn,
            endTurn: targetUnit.endTurn,
            batchIndex,
            batchCount,
          })
          const reqChars = textCompressorRequestChars(messages)
          usageTotals.inputChars += reqChars
          usageTotals.maxInputChars = Math.max(usageTotals.maxInputChars, reqChars)
          diagnostic.totalInputChars = usageTotals.inputChars
          const stream = ctx.llm.stream({
            provider: route.provider,
            model: route.model,
            messages,
            ...(maxTokens && { maxTokens }),
            ...(reasoningEffort && { reasoningEffort }),
            sessionId: session.id,
            purpose: 'compaction',
            signal,
          })
          calls += 1
          const textUsage = {}
          let rawText
          try {
            rawText = await collectStreamText(stream, signal, textUsage)
          } finally {
            if (Number.isFinite(textUsage.inputTokens) || Number.isFinite(textUsage.outputTokens) || Number.isFinite(textUsage.cacheReadTokens) || Number.isFinite(textUsage.cacheWriteTokens)) {
              usageTotals.hasTokens = true
              usageTotals.inputTokens += textUsage.inputTokens ?? 0
              usageTotals.outputTokens += textUsage.outputTokens ?? 0
              usageTotals.cacheReadTokens += textUsage.cacheReadTokens ?? 0
              usageTotals.cacheWriteTokens += textUsage.cacheWriteTokens ?? 0
            }
            if (rawText === undefined && Number.isFinite(textUsage.outputChars)) {
              usageTotals.outputChars += textUsage.outputChars
            }
          }
          workingMemory = cleanSummary(rawText)
          usageTotals.outputChars += workingMemory.length
          if (workingMemory.length === 0) throw new Error('压缩模型没有返回文本记忆')
          if (config.maxMemoryChars && workingMemory.length > config.maxMemoryChars) {
            throw new Error(`压缩记忆超过 ${config.maxMemoryChars} 字符上限，未提交本次结果`)
          }
          continue
        }
        const initialMessages = compressorMessages({
          systemPrompt,
          historySummary,
          historySummaries,
          history,
          startTurn: targetUnit.startTurn,
          endTurn: targetUnit.endTurn,
          workingMemory,
          records,
          batchIndex,
          batchCount,
          consolidationNudge: shouldConsolidate && batchIndex === batchCount && workingMemory.length > consolidationThreshold,
        })
        const editorState = { text: normalizeMemoryNewlines(workingMemory) }
        let loopMessages = initialMessages
        let noProgressRounds = 0
        let textOnlyRounds = 0
        let batchDone = false
        for (let editRound = 1; ; editRound += 1) {
          assertCurrent()
          const requestMessages = [...loopMessages]
          const reqChars = compressorRequestChars(requestMessages)
          usageTotals.inputChars += reqChars
          usageTotals.maxInputChars = Math.max(usageTotals.maxInputChars, reqChars)
          diagnostic.totalInputChars = usageTotals.inputChars
          const stream = ctx.llm.stream({
            provider: route.provider,
            model: route.model,
            messages: requestMessages,
            tools: MEMORY_EDIT_TOOLS,
            ...(maxTokens && { maxTokens }),
            ...(reasoningEffort && { reasoningEffort }),
            sessionId: session.id,
            purpose: 'compaction',
            signal,
          })
          calls += 1
          const callUsage = {}
          let result
          try {
            result = await collectMemoryStream(stream, signal, callUsage)
          } finally {
            if (Number.isFinite(callUsage.inputTokens) || Number.isFinite(callUsage.outputTokens) || Number.isFinite(callUsage.cacheReadTokens) || Number.isFinite(callUsage.cacheWriteTokens)) {
              usageTotals.hasTokens = true
              usageTotals.inputTokens += callUsage.inputTokens ?? 0
              usageTotals.outputTokens += callUsage.outputTokens ?? 0
              usageTotals.cacheReadTokens += callUsage.cacheReadTokens ?? 0
              usageTotals.cacheWriteTokens += callUsage.cacheWriteTokens ?? 0
            }
            if (result === undefined && Number.isFinite(callUsage.outputChars)) {
              usageTotals.outputChars += callUsage.outputChars
            }
          }
          usageTotals.outputChars += result.outputChars
          if (result.toolCalls.length > 0) {
            const nextMessages = [...requestMessages, memoryEditAssistantMessage(result.text, result.toolCalls, route, result)]
            let finished = false
            let hadToolError = false
            let anyMutation = false
            let emptyFinishRejected = false
            for (let callIdx = 0; callIdx < result.toolCalls.length; callIdx += 1) {
              const call = result.toolCalls[callIdx]
              if (finished) {
                // Keep tool-call/result pairing intact for any calls after finish_memory
                // without applying unreviewed writes.
                nextMessages.push(memoryToolResultMessage(call, {
                  content: 'Skipped: finish_memory was already called in this batch.',
                  isError: true,
                }))
                continue
              }
              if (call.name === 'finish_memory' && hadToolError) {
                nextMessages.push(memoryToolResultMessage(call, {
                  content: 'Error: cannot finish_memory because an earlier tool call in this batch failed. Fix only the failed call(s) first, then call finish_memory.',
                  isError: true,
                }))
                continue
              }
              const toolResult = runMemoryEditTool(call.name, call.arguments, editorState)
              if (toolResult.isError) hadToolError = true
              if (call.name === 'finish_memory' && toolResult.isError) emptyFinishRejected = true
              if (toolResult.mutated) anyMutation = true
              nextMessages.push(memoryToolResultMessage(call, toolResult))
              if (toolResult.finished) finished = true
            }
            loopMessages = nextMessages
            workingMemory = editorState.text
            textOnlyRounds = 0
            const overSize = Boolean(config.maxMemoryChars && workingMemory.length > config.maxMemoryChars)
            const emptyFile = cleanSummary(workingMemory).length === 0
            if (overSize) {
              hadToolError = true
              loopMessages.push({
                role: 'user',
                source: { kind: 'slim-compressor-nudge' },
                content: [{ type: 'text', text: `/memory.md now exceeds the ${config.maxMemoryChars}-character limit. Use edit to condense or delete obsolete details and call finish_memory once within the limit.` }],
              })
            } else if (emptyFile && !emptyFinishRejected) {
              hadToolError = true
              loopMessages.push({
                role: 'user',
                source: { kind: 'slim-compressor-nudge' },
                content: [{ type: 'text', text: '/memory.md is now empty. Use write to save complete memory (or "## Memory\\nNothing to retain." if nothing is worth keeping), then call finish_memory.' }],
              })
            }
            const cleanMutatingFinish = !hadToolError && anyMutation
            if (!overSize && !emptyFile && !hadToolError && (finished || cleanMutatingFinish)) {
              batchDone = true
              break
            }
            // Progress means a clean round with at least one valid mutation; any tool
            // error (even alongside a successful edit), over-limit, empty or
            // read-only rounds increment the counter instead of resetting it.
            noProgressRounds = (!overSize && !emptyFile && anyMutation && !hadToolError) ? 0 : noProgressRounds + 1
            if (noProgressRounds >= 10) {
              const stuck = new Error('压缩模型连续多轮工具编辑未产生有效进展，已保留旧记忆')
              stuck.code = 'MEMORY_EDIT_STALLED'
              throw stuck
            }
            continue
          }
          // Plain-text replies never overwrite memory; prompt for tool edits and count toward anti-stuck guard.
          textOnlyRounds += 1
          noProgressRounds += 1
          const nudgeText = editorState.text.trim()
            ? 'Do not reply with memory text. Modify /memory.md using edit or write tool calls (or call finish_memory if no changes are needed), then call finish_memory.'
            : 'Do not reply with memory text. /memory.md is currently empty: use write to save complete memory (or "## Memory\\nNothing to retain." if nothing is worth keeping), then call finish_memory.'
          if (result.text.trim()) {
            loopMessages = [
              ...requestMessages,
              memoryEditAssistantMessage(result.text, [], route, result),
              {
                role: 'user',
                source: { kind: 'slim-compressor-nudge' },
                content: [{ type: 'text', text: nudgeText }],
              },
            ]
          } else if (requestMessages.at(-1)?.role === 'user') {
            const lastUser = requestMessages.at(-1)
            const prevText = (lastUser.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
            loopMessages = [
              ...requestMessages.slice(0, -1),
              {
                ...lastUser,
                content: [{ type: 'text', text: prevText ? `${prevText}\n\n${nudgeText}` : nudgeText }],
              },
            ]
          } else {
            loopMessages = [
              ...requestMessages,
              {
                role: 'user',
                source: { kind: 'slim-compressor-nudge' },
                content: [{ type: 'text', text: nudgeText }],
              },
            ]
          }
          if (textOnlyRounds >= 3 || noProgressRounds >= 10) {
            const invalidText = new Error('压缩模型连续返回纯文本而未调用记忆编辑工具，已保留旧记忆')
            invalidText.code = 'INVALID_MEMORY_OUTPUT'
            throw invalidText
          }
        }
        workingMemory = cleanSummary(editorState.text)
        if (!batchDone) {
          const unfinished = new Error('压缩模型未正常结束记忆编辑，已保留旧记忆')
          unfinished.code = 'INVALID_MEMORY_OUTPUT'
          throw unfinished
        }
        if (workingMemory.length === 0) throw new Error('压缩记忆为空，未提交本次结果')
        if (config.maxMemoryChars && workingMemory.length > config.maxMemoryChars) {
          throw new Error(`压缩记忆超过 ${config.maxMemoryChars} 字符上限，未提交本次结果`)
        }
      }
      workingMemory = cleanSummary(workingMemory)
      assertCurrent()
      const chunkCount = sentChunks.length
      diagnostic.chunkCount = chunkCount
      const totalCharsDetails = {
        totalInputChars: usageTotals.inputChars,
        totalOutputChars: usageTotals.outputChars,
        ...(usageTotals.hasTokens ? {
          inputTokens: usageTotals.inputTokens, outputTokens: usageTotals.outputTokens,
          cacheReadTokens: usageTotals.cacheReadTokens, cacheWriteTokens: usageTotals.cacheWriteTokens,
        } : {}),
      }
      // History records accumulate across triggers, so report only this
      // attempt's delta; usageTotals itself already spans every attempt of
      // this run and reporting it whole would double-count earlier retries.
      const attemptDeltaDetails = {
        totalInputChars: usageTotals.inputChars - attemptUsageStart.inputChars,
        totalOutputChars: usageTotals.outputChars - attemptUsageStart.outputChars,
        ...(usageTotals.hasTokens ? {
          inputTokens: usageTotals.inputTokens - attemptUsageStart.inputTokens,
          outputTokens: usageTotals.outputTokens - attemptUsageStart.outputTokens,
          cacheReadTokens: usageTotals.cacheReadTokens - attemptUsageStart.cacheReadTokens,
          cacheWriteTokens: usageTotals.cacheWriteTokens - attemptUsageStart.cacheWriteTokens,
        } : {}),
        accumulateUsage: true,
      }
      Object.assign(diagnostic, totalCharsDetails)
      // Persisting the finished result is local work, kept apart from the
      // model work above: a disk failure retries only the save of this same
      // result a bounded number of times (re-validating currency before each
      // attempt inside mutate/checkCurrent), never a fresh model pass.
      // Stale/abort outcomes are not storage failures and propagate as-is.
      let result
      let persistError = null
      for (let persistAttempt = 1; persistAttempt <= 3; persistAttempt += 1) {
        try {
          assertCurrent()
          result = await ctl.mutate((current) => {
            checkCurrent(ctl.view(), current)
            return {
              ...current,
              memory: {
                coversThroughTurn: targetTurn,
                coversThroughSeq: targetSeq,
                summary: workingMemory,
                historyDigest,
                updatedAt: Date.now(),
                generator: { provider: route.provider, model: route.model },
              },
              compression: {
                last: {
                  ...diagnostic, status: 'committed', errorCode: null, updatedAt: Date.now(),
                  coveredThroughTurn: targetTurn, coveredThroughSeq: targetSeq,
                },
                retry: null,
              },
            }
          }, signal)
          persistError = null
          break
        } catch (error) {
          if (signal.aborted || ctl.disposed || error?.name === 'AbortError'
            || error?.code === 'HISTORY_CHANGED' || error?.code === 'DEFERRED_BY_SETTING'
            || error?.code === 'ACTIVE_COMPACTION') throw error
          persistError = error
          if (persistAttempt < 3) {
            await abortableDelay(Math.min(100, (config.compressionRetryDelayMs || 0) * persistAttempt), signal)
          }
        }
      }
      if (persistError) {
        const saveFailed = new Error(`本地保存失败：新生成的记忆未能写入本地文件（${persistError?.code ?? persistError?.message ?? 'WRITE_FAILED'}），已保留旧记忆，请检查磁盘空间与文件权限`)
        saveFailed.code = 'LOCAL_SAVE_FAILED'
        saveFailed.cause = persistError
        throw saveFailed
      }
      if (!result.changed) {
        assertCurrent()
        return { calls, chunks: chunkCount, targetTurn, targetSeq, changed: false }
      }
      const liveAfter = ctl.view()
      if (!matchesDigest(ctl.digests(liveAfter), targetSeq, result.state.memory?.historyDigest)) {
        const liveState = ctl.refresh(liveAfter)
        const liveClosed = liveAfter.transcript.closedRounds
        const liveUnit = compressionUnitForEnd(liveClosed, targetSeq)
        const unitCovered = !liveUnit || uncoveredRoundsInUnit(liveUnit, liveState, liveClosed).length === 0
        const activeCovered = fullCompactionAnchor(liveState) >= targetSeq || isRoundCompacted(liveState, targetSeq)
        if (unitCovered && activeCovered) {
          ctl.history?.cancel(targetTurn, targetSeq, '已由主动压缩接管')
          return { calls, chunks: chunkCount, targetTurn, targetSeq, changed: false }
        }
        throw historyChangedError()
      }
      ctl.history?.succeed(targetTurn, targetSeq, workingMemory, {
        kind: 'auto', inputChars: materialInputChars, ...attemptDeltaDetails, maxTokens, chunkCount, generator: route,
        compressionMode,
        reasoningEffort: reasoningEffort ?? null,
        startTurn: targetUnit.startTurn, endTurn: targetUnit.endTurn,
      })
      logger.info?.(`dsh-slim: compression committed through turn ${targetTurn} calls=${calls} attempts=${attempt} maxTokens=${maxTokens} totalInputChars=${totalCharsDetails.totalInputChars} totalOutputChars=${totalCharsDetails.totalOutputChars}`)
      return { calls, chunks: chunkCount, targetTurn, targetSeq, changed: true }
    } catch (error) {
      if (signal.aborted || ctl.disposed || error?.code === 'HISTORY_CHANGED' || error?.code === 'DEFERRED_BY_SETTING') {
        throw signal.aborted ? abortError(signal) : error
      }
      const liveState = ctl.refresh()
      const activeCovered = fullCompactionAnchor(liveState) >= targetSeq || isRoundCompacted(liveState, targetSeq)
      const liveClosed = ctl.view().transcript.closedRounds
      const liveUnit = compressionUnitForEnd(liveClosed, targetSeq)
      const unitCovered = !liveUnit || uncoveredRoundsInUnit(liveUnit, liveState, liveClosed).length === 0
      if (unitCovered) {
        if (activeCovered) ctl.history?.cancel(targetTurn, targetSeq, '已由主动压缩接管')
        return { calls, chunks: sentChunks.length, targetTurn, targetSeq, changed: false }
      }
      assertCurrent()
      lastError = error
      const observedChunks = [...sentChunks, ...packCompressionFragments(remainingQueue, lastBatchLimit)]
      diagnostic.chunkCount = observedChunks.length || diagnostic.chunkCount
      if (error?.code === 'MAX_TOKENS') {
        const used = maxTokens ?? Math.min(outputLimit, Math.max(error.outputTokens || 0, reserve))
        const current = { ...plan, maxTokens: used }
        const next = nextPlan(current, observedChunks, outputLimit)
        retry = { targetTurn, targetSeq, historyDigest, ...route, reasoningEffort: requestedReasoningEffortAtStart, reasoningEffortKnown: true, exhausted: !next, plan: next ?? current }
        plan = retry.plan
      } else if (error?.code === 'CONTEXT_WINDOW_EXCEEDED') {
        const next = nextOverflowPlan(plan, observedChunks, includedHistory)
        retry = { targetTurn, targetSeq, historyDigest, ...route, reasoningEffort: requestedReasoningEffortAtStart, reasoningEffortKnown: true, exhausted: !next, plan: next ?? plan }
        plan = retry.plan
      }
      await recordFailure(ctl, diagnostic, error, retry)
      assertCurrent()
      // A local save failure already retried its own bounded persist loop;
      // it is final for this run and must never re-run the model pass.
      const isLocalSaveFailure = error?.code === 'LOCAL_SAVE_FAILED'
      const final = isLocalSaveFailure || retry?.exhausted === true || attempt === attempts
      ctl.history?.failAttempt(targetTurn, targetSeq, error, final, {
        kind: 'auto', inputChars: materialInputChars,
        totalInputChars: usageTotals.inputChars - attemptUsageStart.inputChars > 0
          ? usageTotals.inputChars - attemptUsageStart.inputChars : null,
        totalOutputChars: usageTotals.outputChars - attemptUsageStart.outputChars > 0
          ? usageTotals.outputChars - attemptUsageStart.outputChars : null,
        ...(usageTotals.hasTokens ? {
          inputTokens: usageTotals.inputTokens - attemptUsageStart.inputTokens,
          outputTokens: usageTotals.outputTokens - attemptUsageStart.outputTokens,
          cacheReadTokens: usageTotals.cacheReadTokens - attemptUsageStart.cacheReadTokens,
          cacheWriteTokens: usageTotals.cacheWriteTokens - attemptUsageStart.cacheWriteTokens,
        } : {}),
        accumulateUsage: true,
        maxTokens, chunkCount: diagnostic.chunkCount, generator: route,
        compressionMode,
        reasoningEffort: reasoningEffort ?? null,
      })
      logger.warn?.(`dsh-slim: compression turn=${targetTurn} code=${failureCode(error)} attempt=${attempt} maxTokens=${maxTokens} totalInputChars=${usageTotals.inputChars} chunks=${diagnostic.chunkCount}`)
      if (isLocalSaveFailure || retry?.exhausted || attempt === attempts) break
      await abortableDelay(config.compressionRetryDelayMs * attempt, signal)
    }
  }
  throw lastError
}

function activeCancelledError(signal) {
  const base = abortError(signal)
  if (base.name === 'AbortError' && base.code === 'CANCELLED') return base
  const error = new Error(base.message || 'compression aborted', { cause: base })
  error.name = 'AbortError'
  error.code = 'CANCELLED'
  return error
}

// Local save failures get their own cooldown, separate from model-failure
// backoff: a normally finished next turn may retry model failures at once,
// but a persistently failing disk must not re-run a whole model pass per turn.
function saveFailureBackoffActive(ctl) {
  const at = ctl.worker?.lastSaveFailureAt ?? 0
  return at > 0 && Date.now() - at < (ctl.config.catchupBackoffMs || 0)
}

function canRecoverSupersededTask(ctl, view, task) {
  if (!task || !Number.isInteger(task.targetSeq) || !Number.isInteger(task.targetTurn)) return false
  const closedRounds = view.transcript.closedRounds
  const eligible = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
  const unit = eligible.find(item => item.endSeq === task.targetSeq)
  if (!unit) return false
  const state = ctl.refresh(view)
  if (uncoveredRoundsInUnit(unit, state, closedRounds).length === 0) return false
  const retry = ctl.state.compression?.retry
  if (task.reason !== 'manual' && retry?.exhausted &&
    matchesRetry(retry, task.targetSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view))) {
    return false
  }
  if (task.reason !== 'turn' && task.reason !== 'manual' &&
    Date.now() - ctl.worker.lastFailureAt < ctl.config.catchupBackoffMs) {
    return false
  }
  return true
}

function restoreExhaustedUnitFailure(ctl, view, unit) {
  if (!ctl || ctl.disposed || !unit) return
  const retry = ctl.state.compression?.retry
  if (retry?.exhausted &&
    matchesRetry(retry, unit.endSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view))) {
    ctl.history?.restorePreviousFailure?.(unit.endTurn, unit.endSeq)
  }
}

function resumeAutoCompressionAfterActive(ctl, supersededTask) {
  if (ctl.disposed || ctl.compacting) return
  const view = ctl.view()
  const state = ctl.refresh(view)
  const closedRounds = view.transcript.closedRounds
  const eligible = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
  const oldest = nextUncoveredUnit(state, eligible, closedRounds)
  const latestEligible = eligible.at(-1)
  let maxSeenThroughSeq = -1
  let retryOldestTurn = false
  const keptQueue = []
  for (const item of ctl.worker.queue) {
    if (oldest && item.targetSeq === oldest.endSeq) {
      extendTaskThroughSeq(item, latestEligible?.endSeq)
      keptQueue.push(item)
      maxSeenThroughSeq = Math.max(maxSeenThroughSeq, item.throughSeq ?? item.targetSeq)
    } else if (oldest && item.targetSeq > oldest.endSeq) {
      // Later work must not jump ahead of the oldest uncovered unit.
      if (item.reason === 'turn') retryOldestTurn = true
      ctl.history?.cancel(item.targetTurn, item.targetSeq, '等待较早未压缩轮次完成后自动补齐')
    } else {
      ctl.history?.cancel(
        item.targetTurn,
        item.targetSeq,
        !oldest ? '已被主动压缩覆盖，无需重复压缩' : '已被更早的主动压缩覆盖',
      )
      maxSeenThroughSeq = Math.max(maxSeenThroughSeq, item.throughSeq ?? item.targetSeq)
    }
  }
  ctl.worker.queue = keptQueue
  if (supersededTask && oldest && supersededTask.targetSeq === oldest.endSeq) {
    if (canRecoverSupersededTask(ctl, view, supersededTask)) {
      const throughSeq = Math.max(supersededTask.throughSeq ?? supersededTask.targetSeq, latestEligible?.endSeq ?? supersededTask.targetSeq)
      if (!keptQueue.some(item => item.targetSeq === supersededTask.targetSeq)) {
        enqueueTask(ctl, { ...supersededTask, throughSeq })
      }
    }
  } else if (supersededTask) {
    if (oldest && supersededTask.targetSeq > oldest.endSeq && supersededTask.reason === 'turn') {
      retryOldestTurn = true
    }
    maxSeenThroughSeq = Math.max(maxSeenThroughSeq, supersededTask.throughSeq ?? supersededTask.targetSeq)
  }
  if (ctl.worker.queue.length === 0 && oldest) {
    const canRetryOldestTurn = retryOldestTurn
      && ctl.state.compressionDelayTurns === 0
      && !(ctl.state.compression?.retry?.exhausted &&
        matchesRetry(ctl.state.compression.retry, oldest.endSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view)))
    if (!saveFailureBackoffActive(ctl)
      && (canRetryOldestTurn || Date.now() - ctl.worker.lastFailureAt >= ctl.config.catchupBackoffMs)) {
      const throughSeq = Math.max(maxSeenThroughSeq, latestEligible?.endSeq ?? oldest.endSeq)
      enqueueUncoveredRounds(ctl, canRetryOldestTurn ? 'turn' : 'catch-up', throughSeq)
    }
  }
  if (oldest && !ctl.worker.queue.some(item => item.targetSeq === oldest.endSeq)) {
    restoreExhaustedUnitFailure(ctl, view, oldest)
  }
  if (ctl.worker.queue.length > 0) {
    startWorker(ctl)
  }
}

function truncatePreview(text, maxChars = 110) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact
}

function roundUserPreview(round) {
  return roundFirstUserPreview(round, 110)
}

function summaryPreview(summary) {
  const lines = String(summary ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const contentLine = lines.find(line => !/^#{1,6}\s/.test(line)) ?? lines[0] ?? ''
  return truncatePreview(contentLine.replace(/^[-*•]\s*/, ''))
}

/**
 * Build chronological ruler items (uncompacted closed rounds + active summary segments)
 * along with accurate main-model token estimates. Pure read-only; never interrupts auto-worker.
 */
function buildRulerItems(ctl, view, state) {
  const { transcript } = view
  const closed = transcript.closedRounds
  const segments = getCompactionSegments(state, transcript)
  const segByFirstSeq = new Map()
  const compactedSeqs = new Set()
  for (const seg of segments) {
    if (!seg.roundEndSeqs?.length) continue
    segByFirstSeq.set(seg.roundEndSeqs[0], seg)
    for (const seq of seg.roundEndSeqs) compactedSeqs.add(seq)
  }
  const archivedThrough = state.archive?.throughSeq ?? -1
  const deferred = deferredRoundSeqs(closed, state)
  const memorySeq = state.memory?.coversThroughSeq ?? -1
  const sessionId = ctl.session.id

  const items = []
  const visitedSegs = new Set()
  for (const round of closed) {
    if (compactedSeqs.has(round.endSeq)) {
      const seg = segByFirstSeq.get(round.endSeq)
      if (seg && !visitedSegs.has(seg.id)) {
        visitedSegs.add(seg.id)
        const estimatedMainTokens = estimateMessagesTokens([compactionMessage(seg, sessionId)])
        items.push({
          id: seg.id,
          kind: 'summary',
          startTurn: seg.startTurn,
          endTurn: seg.endTurn,
          startSeq: seg.startSeq,
          endSeq: seg.endSeq,
          turnNumbers: [...seg.turnNumbers],
          roundEndSeqs: [...seg.roundEndSeqs],
          label: formatTurnRangeLabel(seg.startTurn, seg.endTurn),
          shortLabel: seg.startTurn === seg.endTurn ? `${seg.startTurn}` : `${seg.startTurn}~${seg.endTurn}`,
          preview: summaryPreview(seg.summary),
          generation: seg.generation ?? 1,
          mode: seg.mode ?? 'partial',
          coveredByMemory: false,
          deferred: false,
          archived: false,
          estimatedMainTokens,
          _segment: seg,
        })
      }
      continue
    }
    const isDeferred = deferred.has(round.endSeq)
    const isArchived = round.endSeq <= archivedThrough
    const coveredByMemory = memorySeq >= round.endSeq
    const mainMsgs = mainMessagesForRound({
      view,
      state,
      round,
      mode: ctl.config.mode,
      isDeferred,
    })
    const estimatedMainTokens = estimateMessagesTokens(mainMsgs)
    items.push({
      id: `round:${round.endSeq}`,
      kind: 'round',
      startTurn: round.turn,
      endTurn: round.turn,
      startSeq: round.endSeq,
      endSeq: round.endSeq,
      turnNumbers: [round.turn],
      roundEndSeqs: [round.endSeq],
      label: formatTurnRangeLabel(round.turn, round.turn),
      shortLabel: `${round.turn}`,
      preview: roundUserPreview(round),
      generation: 0,
      mode: null,
      coveredByMemory,
      deferred: isDeferred,
      archived: isArchived,
      estimatedMainTokens,
      _round: round,
    })
  }
  return items
}

function publicRulerItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    startTurn: item.startTurn,
    endTurn: item.endTurn,
    startSeq: item.startSeq,
    endSeq: item.endSeq,
    turnNumbers: item.turnNumbers,
    roundEndSeqs: item.roundEndSeqs,
    label: item.label,
    shortLabel: item.shortLabel,
    preview: item.preview,
    generation: item.generation,
    mode: item.mode,
    coveredByMemory: item.coveredByMemory,
    deferred: item.deferred,
    archived: item.archived,
    estimatedMainTokens: item.estimatedMainTokens,
  }
}

/**
 * Fixed retained baseline vs compressible totals (batch 3, #19). Native
 * system/developer/plugin messages and the stable header survive compression
 * verbatim, so they count toward the main-request total and the fixed
 * baseline — never toward a round's estimatedMainTokens or projected savings.
 */
function retainedBaselineTokens(ctl, view, state) {
  const sessionId = ctl.session.id
  const projected = buildSlimContextView({
    view, state, sessionId, mode: ctl.config?.mode, estimateMessagesTokens,
  })
  const retainedEstimatedTokens = projected?.retained?.estimatedTokens ?? 0
  return {
    mainEstimatedTokens: estimateMessagesTokens(buildSlimMessages({
      view, state, sessionId, mode: ctl.config?.mode,
    })),
    retainedEstimatedTokens,
    headerEstimatedTokens: projected?.header?.estimatedTokens ?? 0,
    fixedRetainedEstimatedTokens: retainedEstimatedTokens + (projected?.header?.estimatedTokens ?? 0),
  }
}

export function inspectCompactionRuler(ctl) {
  if (!ctl || ctl.disposed) throw new Error('Essence 会话已关闭')
  const view = ctl.view()
  const state = ctl.refresh(view)
  const items = buildRulerItems(ctl, view, state)
  const hasValidMemory = Boolean(state.memory?.summary?.trim() && !isEmptyMemory(state.memory.summary))
  const memoryEstimatedTokens = hasValidMemory
    ? estimateMessagesTokens([memoryMessage(state.memory, ctl.session.id, view.transcript.closedRounds)])
    : 0
  const baseline = retainedBaselineTokens(ctl, view, state)
  return {
    items: items.map(publicRulerItem),
    totalClosedRounds: view.transcript.closedRounds.length,
    hasMemory: hasValidMemory,
    memoryThroughTurn: state.memory?.coversThroughTurn ?? null,
    memoryEstimatedTokens,
    // Total main-request estimate (includes fixed retained messages that the
    // per-round estimatedMainTokens deliberately exclude).
    mainEstimatedTokens: baseline.mainEstimatedTokens,
    retainedEstimatedTokens: baseline.retainedEstimatedTokens,
    headerEstimatedTokens: baseline.headerEstimatedTokens,
    fixedRetainedEstimatedTokens: baseline.fixedRetainedEstimatedTokens,
    compressionDelayTurns: ctl.state.compressionDelayTurns,
    busy: Boolean(ctl.compacting),
  }
}

function buildGroupMaterialAndDisplay(ctl, view, state, selectedItems, isFull) {
  const promptItems = []
  const displayParts = []
  const beforeDetails = []
  let maxSourceGeneration = 0

  for (const item of selectedItems) {
    if (item.kind === 'summary') {
      const seg = item._segment
      maxSourceGeneration = Math.max(maxSourceGeneration, seg.generation ?? 1)
      promptItems.push({
        kind: 'summary',
        startTurn: seg.startTurn,
        endTurn: seg.endTurn,
        generation: seg.generation ?? 1,
        text: seg.summary.trim(),
      })
      const genText = (seg.generation ?? 1) > 1 ? `（第 ${seg.generation} 代摘要）` : '（已有摘要）'
      displayParts.push(`### ${item.label}${genText}\n\n${seg.summary.trim()}`)
      continue
    }
    const round = item._round
    if (item.coveredByMemory) {
      const dialogue = compactionDialogueForSeqs(view, new Set([round.endSeq]))
      if (dialogue.trim()) {
        promptItems.push({
          kind: 'dialogue',
          startTurn: round.turn,
          endTurn: round.turn,
          text: dialogue.trim(),
        })
        displayParts.push(`### ${item.label}（精简问答）\n\n${dialogue.trim()}`)
      }
    } else {
      const includedSeqs = new Set()
      const dialogue = compactionDialogueForSeqs(view, new Set([round.endSeq]), includedSeqs).trim()
      const records = buildCompressionMaterial([round]).join('\n\n').trim()
      if (records) {
        promptItems.push({
          kind: 'records',
          startTurn: round.turn,
          endTurn: round.turn,
          text: buildCompressionMaterial([round], isFull ? { delimited: true } : { includedSeqs, delimited: true }).join('\n\n').trim(),
        })
      }
      const previewText = dialogue || records
      const tag = item.deferred ? '（延迟压缩 · 含完整工作记录）' : '（未自动压缩 · 含完整工作记录）'
      displayParts.push(`### ${item.label}${tag}\n\n${previewText}`)
      if (records && records !== previewText) {
        beforeDetails.push({
          label: `${item.label}${tag}`,
          kind: 'records',
          content: records,
          chars: records.length,
        })
      }
    }
  }

  const validMemory = isFull && state.memory?.summary?.trim() && !isEmptyMemory(state.memory.summary)
    ? state.memory
    : null
  if (validMemory) {
    displayParts.push(`### 自动补充记忆（截至第 ${validMemory.coversThroughTurn} 轮）\n\n${validMemory.summary.trim()}`)
  }

  let scopeKind
  if (selectedItems.length === 1 && selectedItems[0].kind === 'summary' && !validMemory) {
    scopeKind = 'recompact-summary'
  } else if (isFull) {
    scopeKind = 'full'
  } else if (selectedItems.length === 1 && selectedItems[0].kind === 'round') {
    scopeKind = 'single-turn'
  } else {
    scopeKind = 'range'
  }

  const beforeContent = selectedItems.length === 1 && selectedItems[0].kind === 'summary' && !validMemory
    ? selectedItems[0]._segment.summary.trim()
    : displayParts.join('\n\n---\n\n')

  return {
    promptItems,
    validMemory,
    scopeKind,
    beforeContent,
    beforeDetails,
    maxSourceGeneration,
  }
}

// Read the effective history at send time. Do not retain background text in
// preview state or expand an existing summary back into the original dialogue.
function partialContextBlocks(view, state, group) {
  const { closedRounds } = view.transcript
  const segments = getCompactionSegments(state, view.transcript)
  const byFirstSeq = new Map(segments.map(seg => [seg.roundEndSeqs[0], seg]))
  const compacted = compactedSeqSet(state, closedRounds)
  const selected = new Set(group.roundEndSeqs)
  const eligible = closedRounds.filter(r => r.endSeq <= group.referenceThrough &&
    (selected.has(r.endSeq) || byFirstSeq.has(r.endSeq) || r.endSeq > (state.archive?.throughSeq ?? -1)))
  const dialogue = compactionDialogueBySeq(view, new Set(eligible.filter(r => !compacted.has(r.endSeq)).map(r => r.endSeq)))
  const blocks = []
  function add(item, distance) {
    const text = formatActiveContextBlock(item)
    blocks.push({ text, distance, tokens: estimateTextTokens(text) })
  }
  for (const round of eligible) {
    const seg = byFirstSeq.get(round.endSeq)
    const text = seg?.summary ?? dialogue.get(round.endSeq)?.join('\n\n')
    if (!text || (seg && seg.endSeq > group.referenceThrough)) continue
    const startTurn = seg?.startTurn ?? round.turn
    const endTurn = seg?.endTurn ?? round.turn
    const distance = selected.has(round.endSeq) ? 0 : Math.max(1, group.startTurn - endTurn, startTurn - group.endTurn)
    add({ kind: seg ? 'summary' : 'dialogue', startTurn, endTurn, text }, distance)
  }
  const memory = state.memory
  if (memory?.coversThroughSeq <= group.referenceThrough && memory.summary?.trim() && !isEmptyMemory(memory.summary)) {
    // If space runs short, prefer immediate neighbours, then memory, then more distant turns.
    add({ kind: 'memory', endTurn: memory.coversThroughTurn, text: memory.summary }, 1.5)
  }
  return blocks
}

function previewPrompt(group, view, state, budget, referenceLimit) {
  const input = {
    items: group.promptItems,
    previousMemory: group.validMemory,
    scopeKind: group.scopeKind,
    startTurn: group.startTurn,
    endTurn: group.endTurn,
  }
  if (group.mode === 'full') {
    return { userPrompt: buildActiveCompactionUserPrompt(input), referenceTokens: 0 }
  }
  const blocks = partialContextBlocks(view, state, group)
  const task = buildActiveCompactionUserPrompt({ ...input, context: '' })
  const requiredTokens = blocks.reduce((n, b) => n + (b.distance === 0 ? b.tokens : 0), estimateTextTokens(task))
  const room = Math.min(budget - requiredTokens, referenceLimit)
  let referenceTokens = 0
  const optional = blocks.filter(b => b.distance > 0).sort((a, b) => a.distance - b.distance)
  for (const block of optional) {
    if (referenceTokens + block.tokens <= room) referenceTokens += block.tokens
    else block.text = ''
  }
  // Render in chronological order even when space was allocated by distance.
  return { userPrompt: blocks.map(b => b.text).join('') + task, referenceTokens }
}

function serializePreviewGroup(group) {
  const isStale = Boolean(group.stale) || group.errorCode === 'PREVIEW_STALE'
  return {
    id: group.id,
    label: group.label,
    startTurn: group.startTurn,
    endTurn: group.endTurn,
    turnNumbers: group.turnNumbers,
    roundEndSeqs: group.roundEndSeqs,
    mode: group.mode,
    scopeKind: group.scopeKind,
    isRecompact: group.scopeKind === 'recompact-summary',
    sourceGeneration: group.maxSourceGeneration,
    nextGeneration: group.nextGeneration,
    status: group.status,
    beforeTokens: isStale ? null : group.beforeTokens,
    afterTokens: isStale ? null : group.afterTokens,
    savedTokens: isStale ? null : group.savedTokens,
    savedPercent: isStale ? null : group.savedPercent,
    defaultChecked: isStale ? false : group.defaultChecked,
    uncheckedReason: isStale ? (group.staleReason ?? group.errorMessage ?? null) : group.uncheckedReason,
    uncheckedReasonCode: isStale ? null : (group.uncheckedReasonCode ?? null),
    beforeContent: isStale ? null : group.beforeContent,
    beforeDetails: isStale ? [] : (Array.isArray(group.beforeDetails) ? group.beforeDetails : []),
    afterContent: isStale ? null : group.afterContent,
    inputChars: isStale ? 0 : (group.inputChars ?? 0),
    stale: isStale,
    staleReason: isStale ? (group.staleReason ?? group.errorMessage ?? null) : null,
    staleReasonCode: isStale ? (group.staleReasonCode ?? 'history_changed') : null,
    memoryPreserved: isStale ? false : Boolean(group.memoryPreserved),
    generator: isStale ? null : (group.generator ?? null),
    reasoningEffort: isStale ? null : (group.reasoningEffort ?? null),
    errorCode: group.errorCode,
    errorMessage: group.errorMessage,
  }
}

function markPreviewGroupStale(group, reason, { markFailed = false, reasonCode = 'history_changed' } = {}) {
  const message = reason || `${group.label} 的原始历史在预览期间发生了变化，已阻止替换，请重新选择压缩`
  group.stale = true
  group.staleReason = message
  group.staleReasonCode = reasonCode || 'history_changed'
  group.errorCode = 'PREVIEW_STALE'
  group.errorMessage = message
  group.defaultChecked = false
  group.uncheckedReason = message
  group.uncheckedReasonCode = null
  group.beforeContent = null
  group.beforeDetails = []
  group.afterContent = null
  group.afterTokens = null
  group.savedTokens = null
  group.savedPercent = null
  group.promptItems = []
  group.validMemory = null
  group.memoryPreserved = false
  if (markFailed) {
    group.status = 'failed'
  }
}

function serializePreviewJob(job) {
  const completedCount = job.groups.filter(g => g.status === 'success' || g.status === 'failed' || g.status === 'cancelled').length
  const succeededCount = job.groups.filter(g => g.status === 'success' && !g.stale).length
  const failedCount = job.groups.filter(g => g.status === 'failed' || g.stale).length
  return {
    previewId: job.previewId,
    status: job.status,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    totalCount: job.groups.length,
    completedCount,
    succeededCount,
    failedCount,
    errorMessage: job.errorMessage,
    mainEstimatedTokens: job.mainEstimatedTokens ?? null,
    retainedEstimatedTokens: job.retainedEstimatedTokens ?? null,
    fixedRetainedEstimatedTokens: job.fixedRetainedEstimatedTokens ?? null,
    groups: job.groups.map(serializePreviewGroup),
  }
}

function groupUsageDetails(group) {
  if (!group) return null
  if (group.inputTokens == null && group.outputTokens == null
    && group.cacheReadTokens == null && group.cacheWriteTokens == null) return null
  return {
    inputTokens: group.inputTokens ?? 0,
    outputTokens: group.outputTokens ?? 0,
    cacheReadTokens: group.cacheReadTokens ?? 0,
    cacheWriteTokens: group.cacheWriteTokens ?? 0,
  }
}

// Preview generation spend becomes a history record only when its group is
// committed. Every other terminal path (discard, cancel, prune, unselected
// groups at commit) ledgers the billed buckets once so the session
// compression-usage total still covers those calls.
function ledgerPreviewUsage(ctl, job, excludeGroupIds = null) {
  if (!job || job._usageLedgerDone || !ctl?.history?.addUsageEvent) return
  job._usageLedgerDone = true
  for (const group of job.groups ?? []) {
    if (excludeGroupIds?.has(group.id)) continue
    const details = groupUsageDetails(group)
    if (details) {
      try { ctl.history.addUsageEvent(details) } catch {}
    }
  }
}

function pruneOldPreviews(ctl) {
  if (!ctl.pendingPreviews || ctl.pendingPreviews.size <= 8) return
  for (const [id, job] of ctl.pendingPreviews) {
    if (job.status !== 'running' && ctl.pendingPreviews.size > 8) {
      ledgerPreviewUsage(ctl, job)
      ctl.pendingPreviews.delete(id)
    }
  }
}

/**
 * Start interactive segmented active compaction preview generation.
 * Coordinates with auto-worker during generation only; never mutates ctl.state or ctl.history.
 */
export function startCompactionPreview(ctl, { groups: rawGroups, selectAll = false, modelOverride, reasoningEffortOverride } = {}) {
  // One-off dialog overrides are captured here, before any async work, so a
  // settings change made while generation runs cannot swap routes mid-job.
  const capturedModelOverride = normalizeModelOverride(modelOverride)
  const capturedReasoningOverride = normalizeReasoningEffortOverride(reasoningEffortOverride)
  const settingsAtStart = slimSettingsFromCtx(ctl?.ctx)
  const capturedReasoningSetting = capturedReasoningOverride
    ?? (isValidCompressionReasoningEffort(settingsAtStart?.compressionReasoningEffort)
      ? settingsAtStart.compressionReasoningEffort
      : 'default')
  if (!ctl || ctl.disposed) throw Object.assign(new Error('Essence 会话已关闭，无法执行主动压缩'), { code: 'SESSION_CLOSED' })
  if (ctl.compacting) {
    throw Object.assign(new Error('已有主动压缩正在执行，请等待当前操作完成'), { code: 'AGENT_BUSY' })
  }
  const view = ctl.view()
  const { transcript } = view
  const state = ctl.refresh(view)
  // Fix this job's effective route (and follow-mode effort) now: every group
  // reuses it, so a settings or session-model change during generation can
  // never switch later groups to a different model than the first group used.
  const capturedRoute = resolveCompressionRoute(ctl.session, ctl.config, view, {
    modelOverride: capturedModelOverride,
    slimSettings: settingsAtStart,
  })
  const capturedFollowEffort = resolveSessionModelSelection(ctl.session, ctl.config, view)?.reasoningEffort
  if (transcript.closedRounds.length === 0) {
    throw Object.assign(new Error('当前还没有已完成的轮次，无法执行主动压缩'), { code: 'NO_CLOSED_ROUNDS' })
  }
  const rulerItems = buildRulerItems(ctl, view, state)
  const itemById = new Map(rulerItems.map(item => [item.id, item]))
  const allClosedSeqs = transcript.closedRounds.map(r => r.endSeq)

  const requestedGroups = selectAll
    ? [{ id: 'full', itemIds: rulerItems.map(item => item.id), isFull: true }]
    : (Array.isArray(rawGroups) ? rawGroups : [])

  if (requestedGroups.length === 0) {
    throw Object.assign(new Error('请先选择至少一个轮次或摘要后再开始压缩'), { code: 'EMPTY_SELECTION' })
  }

  const usedSeqs = new Set()
  const hasValidMemory = Boolean(state.memory?.summary?.trim() && !isEmptyMemory(state.memory.summary))
  const memoryTokens = hasValidMemory ? estimateMessagesTokens([memoryMessage(state.memory, ctl.session.id, transcript.closedRounds)]) : 0
  const digests = ctl.digests(view)

  const plannedGroups = []
  for (let idx = 0; idx < requestedGroups.length; idx += 1) {
    const raw = requestedGroups[idx]
    const itemIds = Array.isArray(raw?.itemIds) ? raw.itemIds : []
    if (itemIds.length === 0) {
      throw Object.assign(new Error('存在空的选区，请重新选择'), { code: 'INVALID_SELECTION' })
    }
    const resolved = []
    const seenIds = new Set()
    for (const id of itemIds) {
      if (seenIds.has(id)) continue
      const found = itemById.get(id)
      if (!found) {
        throw Object.assign(new Error('所选轮次或摘要已变化，请刷新后重新选择'), { code: 'PREVIEW_STALE' })
      }
      seenIds.add(id)
      resolved.push(found)
    }
    resolved.sort((a, b) => a.startSeq - b.startSeq)

    const roundEndSeqs = []
    const turnNumbers = []
    const sourceSegments = []
    let beforeTokens = 0
    for (const item of resolved) {
      for (const seq of item.roundEndSeqs) {
        if (usedSeqs.has(seq)) {
          throw Object.assign(new Error('不同压缩任务之间存在重叠轮次，请调整选区'), { code: 'OVERLAPPING_SELECTION' })
        }
        usedSeqs.add(seq)
        roundEndSeqs.push(seq)
      }
      for (const t of item.turnNumbers) turnNumbers.push(t)
      if (item.kind === 'summary') {
        sourceSegments.push({ id: item._segment.id, updatedAt: item._segment.updatedAt, generation: item._segment.generation ?? 1 })
      }
      beforeTokens += item.estimatedMainTokens
    }

    const coversAllClosed = roundEndSeqs.length === allClosedSeqs.length
      && roundEndSeqs.every((seq, i) => seq === allClosedSeqs[i])
    const isFull = coversAllClosed
    const mode = isFull ? 'full' : 'partial'
    if (isFull && hasValidMemory) {
      beforeTokens += memoryTokens
    }

    const startTurn = turnNumbers[0]
    const endTurn = turnNumbers.at(-1)
    const startSeq = roundEndSeqs[0]
    const endSeq = roundEndSeqs.at(-1)
    const rangeDigest = computeRangeDigest(transcript, roundEndSeqs)
    if (!rangeDigest) {
      throw Object.assign(new Error('所选轮次不连续或已失效，请刷新后重新选择'), { code: 'INVALID_SELECTION' })
    }
    const historyDigest = digests.get(endSeq) ?? null

    const { promptItems, validMemory, scopeKind, beforeContent, beforeDetails, maxSourceGeneration } =
      buildGroupMaterialAndDisplay(ctl, view, state, resolved, isFull)

    plannedGroups.push({
      id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : `group-${idx + 1}`,
      label: formatTurnRangeLabel(startTurn, endTurn),
      startTurn,
      endTurn,
      startSeq,
      endSeq,
      turnNumbers,
      roundEndSeqs,
      rangeDigest,
      historyDigest,
      sourceSegments,
      // A stale select-all request must not silently include later turns.
      referenceThrough: raw?.isFull && !isFull ? endSeq : allClosedSeqs.at(-1),
      mode,
      scopeKind,
      maxSourceGeneration,
      nextGeneration: maxSourceGeneration + 1,
      promptItems,
      validMemory,
      beforeTokens,
      afterTokens: null,
      savedTokens: null,
      savedPercent: null,
      defaultChecked: false,
      uncheckedReason: null,
      uncheckedReasonCode: null,
      beforeContent,
      beforeDetails,
      afterContent: null,
      generator: null,
      inputChars: 0,
      totalInputChars: 0,
      totalOutputChars: 0,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      startedAt: null,
      durationMs: 0,
      attempts: 0,
      maxTokens: null,
      reasoningEffort: null,
      status: 'pending',
      stale: false,
      staleReason: null,
      staleReasonCode: null,
      memoryPreserved: false,
      errorCode: null,
      errorMessage: null,
    })
  }

  plannedGroups.sort((a, b) => a.startSeq - b.startSeq)

  const previewId = `preview:${randomUUID()}`
  const abortController = new AbortController()
  const combinedSignal = AbortSignal.any([ctl.detached.signal, abortController.signal])

  const job = {
    previewId,
    status: 'running',
    createdAt: Date.now(),
    finishedAt: null,
    errorMessage: null,
    groups: plannedGroups,
    // Snapshot of total/fixed-retained accounting at preview creation.
    // Per-group beforeTokens/savedTokens stay based on compressible rounds
    // only; retained messages are never counted as savable.
    ...retainedBaselineTokens(ctl, view, state),
    abortController,
    promise: null,
  }

  if (!ctl.pendingPreviews) ctl.pendingPreviews = new Map()
  ctl.pendingPreviews.set(previewId, job)
  pruneOldPreviews(ctl)

  let supersededTask = null

  const run = (async () => {
    try {
      if (ctl.worker.running) {
        if (ctl.worker.current) {
          supersededTask = {
            ...ctl.worker.current,
            ...(ctl.worker.input
              ? { activeTargetTurn: ctl.worker.input.targetTurn, activeTargetSeq: ctl.worker.input.targetSeq }
              : {}),
          }
        }
        const supersede = Object.assign(new Error('active compaction started'), { code: 'ACTIVE_COMPACTION' })
        ctl.worker.abort?.abort(supersede)
        await Promise.race([
          ctl.worker.running.catch(() => {}),
          new Promise((_, reject) => {
            if (combinedSignal.aborted) reject(activeCancelledError(combinedSignal))
            else combinedSignal.addEventListener('abort', () => reject(activeCancelledError(combinedSignal)), { once: true })
          }),
        ])
      }
      if (combinedSignal.aborted) throw activeCancelledError(combinedSignal)

      const { config, session, ctx, logger } = ctl
      const header = session.requestHeader?.()?.config

      for (const group of job.groups) {
        if (combinedSignal.aborted || ctl.disposed) {
          group.status = 'cancelled'
          group.errorCode = 'CANCELLED'
          group.errorMessage = '主动压缩已取消'
          continue
        }
        group.status = 'running'
        group.startedAt = Date.now()
        group.durationMs = 0
        group.attempts = 0
        group.totalInputChars = 0
        group.totalOutputChars = 0
        group.inputTokens = null
        group.outputTokens = null
        group.cacheReadTokens = null
        group.cacheWriteTokens = null
        const usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, hasTokens: false }
        try {
          const liveView = ctl.view()
          const liveState = ctl.refresh(liveView)
          try {
            validatePreviewGroupsAgainstLive([group], liveView, liveState)
          } catch (staleErr) {
            markPreviewGroupStale(group, staleErr.message, { markFailed: true })
            continue
          }
          const route = capturedRoute ? { ...capturedRoute } : undefined
          if (!route) {
            throw new Error('没有可用的压缩模型路由：会话尚无模型回复，且未配置自动压缩模型或 summarizationProvider/summarizationModel')
          }
          group.generator = { provider: route.provider, model: route.model }
          let info
          try {
            info = await ctx.llm.resolveModelInfo(route.provider, route.model, combinedSignal)
          } catch {
            if (combinedSignal.aborted) throw activeCancelledError(combinedSignal)
          }
          if (combinedSignal.aborted || ctl.disposed) throw activeCancelledError(combinedSignal)

          const systemPrompt = buildActiveCompactionSystemPrompt(group.scopeKind)
          const sameRoute = header?.provider === route.provider && header?.model === route.model
          const preferred = config.summaryMaxTokens ?? info?.defaultMaxTokens ?? (sameRoute ? header.maxTokens : undefined)
          const maxTokens = preferred ? Math.min(preferred, modelOutputLimit(info), MAX_OUTPUT_BUDGET_TOKENS) : undefined
          const reasoningEffort = capturedReasoningSetting === 'follow'
            ? matchReasoningEffort(capturedFollowEffort, info)
            : resolveCompressionReasoningEffort({
              setting: capturedReasoningSetting,
              info,
              session,
              config,
              view: liveView,
            })
          group.maxTokens = maxTokens ?? null
          group.reasoningEffort = reasoningEffort ?? null
          const window = info?.context?.contextWindow
          const knownWindow = Number.isFinite(window) && window > 0
          const reserve = maxTokens ?? (knownWindow ? Math.min(4096, Math.floor(window * 0.25)) : 0)
          const limit = knownWindow ? Math.floor(window * 0.95) : Infinity
          const overhead = estimateTextTokens(systemPrompt) + 256 + reserve
          let referenceLimit = Infinity
          let summary
          for (;;) {
            // Re-check after model resolution and before any overflow retry.
            const preSendView = ctl.view()
            const preSendState = ctl.refresh(preSendView)
            validatePreviewGroupsAgainstLive([group], preSendView, preSendState)
            const { userPrompt, referenceTokens } = previewPrompt(
              group, preSendView, preSendState, limit - overhead, referenceLimit,
            )
            group.inputChars ??= 0
            const total = overhead + estimateTextTokens(userPrompt)
            if (total > limit) {
              throw Object.assign(
                new Error(`主动压缩材料超出模型上下文窗口（约 ${Math.ceil(total)} tokens，上限 ${limit} tokens），请缩小选区`),
                { code: 'CONTEXT_WINDOW_EXCEEDED' },
              )
            }
            try {
              const messages = activeCompactionMessages({ systemPrompt, userPrompt })
              const reqChars = messageChars(messages)
              group.attempts += 1
              group.inputChars = reqChars
              group.totalInputChars += reqChars
              group.maxTokens ??= maxTokens ?? null
              const stream = ctx.llm.stream({
                provider: route.provider,
                model: route.model,
                messages,
                ...(maxTokens && { maxTokens }),
                ...(reasoningEffort && { reasoningEffort }),
                sessionId: session.id,
                purpose: 'compaction',
                signal: combinedSignal,
              })
              const attemptUsage = {}
              try {
                const rawSummary = await collectStreamText(stream, combinedSignal, attemptUsage)
                summary = cleanSummary(rawSummary)
                group.totalOutputChars += summary.length
              } finally {
                if (Number.isFinite(attemptUsage.inputTokens) || Number.isFinite(attemptUsage.outputTokens) || Number.isFinite(attemptUsage.cacheReadTokens) || Number.isFinite(attemptUsage.cacheWriteTokens)) {
                  usageTotals.hasTokens = true
                  usageTotals.inputTokens += attemptUsage.inputTokens ?? 0
                  usageTotals.outputTokens += attemptUsage.outputTokens ?? 0
                  usageTotals.cacheReadTokens += attemptUsage.cacheReadTokens ?? 0
                  usageTotals.cacheWriteTokens += attemptUsage.cacheWriteTokens ?? 0
                }
              }
              break
            } catch (error) {
              // Unknown windows and tokenizer differences: one smaller retry,
              // only on an explicit context overflow, never truncate the target.
              if (combinedSignal.aborted || ctl.disposed || error?.code !== 'CONTEXT_WINDOW_EXCEEDED'
                || referenceTokens === 0 || referenceLimit !== Infinity) throw error
              referenceLimit = Math.floor(referenceTokens / 2)
            }
          }
          if (summary.length === 0) throw new Error('主动压缩模型没有返回历史摘要')
          if (config.maxMemoryChars && summary.length > config.maxMemoryChars) {
            throw new Error(`主动压缩历史摘要超过 ${config.maxMemoryChars} 字符上限`)
          }
          const postView = ctl.view()
          const postState = ctl.refresh(postView)
          try {
            validatePreviewGroupsAgainstLive([group], postView, postState)
          } catch (staleErr) {
            markPreviewGroupStale(group, staleErr.message, { markFailed: true })
            continue
          }

          const candidateSegment = {
            id: `preview-seg:${group.id}`,
            startTurn: group.startTurn,
            endTurn: group.endTurn,
            startSeq: group.startSeq,
            endSeq: group.endSeq,
            turnNumbers: group.turnNumbers,
            roundEndSeqs: group.roundEndSeqs,
            summary,
            mode: group.mode,
            generation: group.nextGeneration,
          }
          const afterTokens = estimateMessagesTokens([compactionMessage(candidateSegment, session.id)])
          const savedTokens = group.beforeTokens - afterTokens
          const savedPercent = group.beforeTokens > 0
            ? Math.round((savedTokens / group.beforeTokens) * 100)
            : (afterTokens > 0 ? -100 : 0)
          const defaultChecked = afterTokens < group.beforeTokens
          const uncheckedReasonCode = defaultChecked
            ? null
            : afterTokens === group.beforeTokens
              ? 'tokens_flat'
              : 'tokens_increased'
          const uncheckedReason = defaultChecked
            ? null
            : uncheckedReasonCode === 'tokens_flat'
              ? '压缩后预估上下文占用与压缩前持平，默认不勾选'
              : '压缩后预估上下文占用反而增加，默认不勾选'

          group.status = 'success'
          group.afterContent = summary
          group.afterTokens = afterTokens
          group.savedTokens = savedTokens
          group.savedPercent = savedPercent
          group.defaultChecked = defaultChecked
          group.uncheckedReason = uncheckedReason
          group.uncheckedReasonCode = uncheckedReasonCode
          group.generator = { provider: route.provider, model: route.model }
          group.errorCode = null
          group.errorMessage = null
        } catch (error) {
          if (error?.code === 'PREVIEW_STALE') {
            markPreviewGroupStale(group, error.message, {
              markFailed: true,
              reasonCode: error.staleReasonCode ?? 'history_changed',
            })
          } else if (combinedSignal.aborted || ctl.disposed) {
            group.status = 'cancelled'
            group.errorCode = 'CANCELLED'
            group.errorMessage = '主动压缩已取消'
          } else {
            group.status = 'failed'
            group.errorCode = failureCode(error)
            group.errorMessage = error?.message?.trim() || `压缩失败（${group.errorCode}）`
            logger.warn?.(`dsh-slim: preview compaction group=${group.label} failed code=${group.errorCode}`)
          }
        } finally {
          if (group.startedAt != null) {
            group.durationMs = Math.max(0, Date.now() - group.startedAt)
          }
          if (usageTotals.hasTokens) {
            group.inputTokens = usageTotals.inputTokens
            group.outputTokens = usageTotals.outputTokens
            group.cacheReadTokens = usageTotals.cacheReadTokens
            group.cacheWriteTokens = usageTotals.cacheWriteTokens
          }
        }
      }

      if (combinedSignal.aborted || ctl.disposed) {
        job.status = 'cancelled'
        job.errorMessage = '主动压缩已取消'
      } else {
        job.status = 'ready'
      }
    } catch (error) {
      if (combinedSignal.aborted || ctl.disposed) {
        job.status = 'cancelled'
        job.errorMessage = '主动压缩已取消'
      } else {
        job.status = 'failed'
        job.errorMessage = error?.message?.trim() || '主动压缩预览生成失败'
      }
      for (const group of job.groups) {
        if (group.status === 'pending' || group.status === 'running') {
          group.status = job.status === 'cancelled' ? 'cancelled' : 'failed'
          group.errorCode = job.status === 'cancelled' ? 'CANCELLED' : failureCode(error)
          group.errorMessage = job.errorMessage
        }
      }
    }
  })().finally(() => {
      job.finishedAt = Date.now()
      // Only a discarded job ledgers here: a merely cancelled job can still
      // commit its already-successful groups, and those groups must count
      // through their records, not the ledger. Discard-after-cancel and
      // prune ledger the remainder exactly once.
      if (job._discarded) ledgerPreviewUsage(ctl, job)
      if (ctl.compacting === run) ctl.compacting = null
      if (ctl.activeAbort === abortController) ctl.activeAbort = null
      if (!ctl.disposed) {
        try {
          resumeAutoCompressionAfterActive(ctl, supersededTask)
        } catch (error) {
          ctl.logger?.warn?.(`dsh-slim: could not resume auto compression after preview: ${String(error)}`)
        }
      }
    }).then(() => {
      if (!ctl.disposed && job.status === 'ready') {
        try {
          refreshPreviewJobAgainstLive(ctl, job)
        } catch (error) {
          ctl.logger?.warn?.(`dsh-slim: could not refresh preview after generation: ${String(error)}`)
        }
      }
      return serializePreviewJob(job)
    })

  job.promise = run
  ctl.compacting = run
  ctl.activeAbort = abortController
  return serializePreviewJob(job)
}

function refreshPreviewJobAgainstLive(ctl, job) {
  if (!ctl || ctl.disposed || !job) return
  const liveView = ctl.view()
  const liveState = ctl.refresh(liveView)
  const liveTranscript = liveView.transcript
  const liveItems = buildRulerItems(ctl, liveView, liveState)
  const liveMemory = liveState.memory?.summary?.trim() && !isEmptyMemory(liveState.memory.summary)
    ? liveState.memory
    : null
  const liveMemoryTokens = liveMemory
    ? estimateMessagesTokens([memoryMessage(liveMemory, ctl.session.id, liveTranscript.closedRounds)])
    : 0
  Object.assign(job, retainedBaselineTokens(ctl, liveView, liveState))

  for (const group of job.groups) {
    if (group.status === 'cancelled') continue
    if (group.stale) {
      markPreviewGroupStale(group, group.staleReason || group.errorMessage, {
        reasonCode: group.staleReasonCode ?? 'history_changed',
      })
      continue
    }
    let staleErr = null
    try {
      validatePreviewGroupsAgainstLive([group], liveView, liveState)
    } catch (err) {
      staleErr = err
    }
    if (staleErr) {
      markPreviewGroupStale(group, staleErr.message, {
        reasonCode: staleErr.staleReasonCode ?? 'history_changed',
      })
      continue
    }
    group.stale = false
    group.staleReason = null
    group.staleReasonCode = null
    if (group.status !== 'success' || typeof group.afterTokens !== 'number') continue

    const groupSeqSet = new Set(group.roundEndSeqs)
    let liveBeforeTokens = 0
    for (const item of liveItems) {
      if (item.roundEndSeqs.some(seq => groupSeqSet.has(seq))) {
        liveBeforeTokens += item.estimatedMainTokens
      }
    }
    const wouldResetMemory = group.mode === 'full' && Boolean(liveMemory) && liveMemory.coversThroughSeq <= group.endSeq
    if (wouldResetMemory) {
      liveBeforeTokens += liveMemoryTokens
    }
    group.memoryPreserved = Boolean(group.mode === 'full' && liveMemory && liveMemory.coversThroughSeq > group.endSeq)
    const savedTokens = liveBeforeTokens - group.afterTokens
    const savedPercent = liveBeforeTokens > 0
      ? Math.round((savedTokens / liveBeforeTokens) * 100)
      : (group.afterTokens > 0 ? -100 : 0)
    const defaultChecked = group.afterTokens < liveBeforeTokens
    const uncheckedReasonCode = defaultChecked
      ? null
      : group.afterTokens === liveBeforeTokens
        ? 'tokens_flat'
        : group.memoryPreserved
          ? 'memory_preserved_increase'
          : 'tokens_increased'
    const uncheckedReason = defaultChecked
      ? null
      : uncheckedReasonCode === 'tokens_flat'
        ? '压缩后预估上下文占用与压缩前持平，默认不勾选'
        : uncheckedReasonCode === 'memory_preserved_increase'
          ? '预览期间已生成更新的自动补充记忆将被保留，按当前上下文核算净占用反而增加，默认不勾选'
          : '压缩后预估上下文占用反而增加，默认不勾选'

    group.beforeTokens = liveBeforeTokens
    group.savedTokens = savedTokens
    group.savedPercent = savedPercent
    group.defaultChecked = defaultChecked
    group.uncheckedReason = uncheckedReason
    group.uncheckedReasonCode = uncheckedReasonCode
  }
}

export function getCompactionPreview(ctl, previewId) {
  const job = ctl?.pendingPreviews?.get(previewId)
  if (!job) {
    throw Object.assign(new Error('找不到对应的主动压缩预览，可能已过期或已被放弃'), { code: 'PREVIEW_NOT_FOUND' })
  }
  refreshPreviewJobAgainstLive(ctl, job)
  return serializePreviewJob(job)
}

export function cancelCompactionPreview(ctl, previewId) {
  const job = ctl?.pendingPreviews?.get(previewId)
  if (!job) return { ok: true, found: false }
  job.abortController?.abort(Object.assign(new Error('主动压缩已取消'), { code: 'CANCELLED' }))
  return { ok: true, found: true, status: job.status }
}

export function discardCompactionPreview(ctl, previewId) {
  const job = ctl?.pendingPreviews?.get(previewId)
  if (!job) return { ok: true, found: false }
  if (job.status === 'running') {
    job._discarded = true
    job.abortController?.abort(Object.assign(new Error('主动压缩已放弃'), { code: 'CANCELLED' }))
  } else {
    ledgerPreviewUsage(ctl, job)
  }
  ctl.pendingPreviews.delete(previewId)
  return { ok: true, found: true }
}

function validatePreviewGroupsAgainstLive(selectedGroups, liveView, currentState) {
  const liveTranscript = liveView.transcript
  const liveSegments = getCompactionSegments(currentState, liveTranscript)
  for (const group of selectedGroups) {
    if (!matchesRangeDigest(liveTranscript, group.roundEndSeqs, group.rangeDigest)) {
      throw Object.assign(
        new Error(`${group.label} 的原始历史在预览期间发生了撤回或修改，已阻止替换以保护数据安全，请重新选择压缩`),
        { code: 'PREVIEW_STALE', staleReasonCode: 'history_changed' },
      )
    }
    const groupSeqSet = new Set(group.roundEndSeqs)
    const liveTouching = liveSegments
      .filter(seg => seg.roundEndSeqs.some(seq => groupSeqSet.has(seq)))
      .map(seg => `${seg.id}@${seg.updatedAt}`)
      .sort()
    const expectedTouching = (group.sourceSegments ?? [])
      .map(seg => `${seg.id}@${seg.updatedAt}`)
      .sort()
    if (liveTouching.length !== expectedTouching.length
      || liveTouching.some((entry, idx) => entry !== expectedTouching[idx])) {
      throw Object.assign(
        new Error(`${group.label} 涉及的已有摘要在预览期间已被其他操作更新，已阻止替换，请重新选择压缩`),
        { code: 'PREVIEW_STALE', staleReasonCode: 'summary_changed' },
      )
    }
  }
}

/**
 * Atomically commit checked preview groups without re-calling the LLM.
 */
export async function commitCompactionPreview(ctl, { previewId, selectedGroupIds } = {}) {
  if (!ctl || ctl.disposed) throw Object.assign(new Error('Essence 会话已关闭，无法提交替换'), { code: 'SESSION_CLOSED' })
  const job = ctl.pendingPreviews?.get(previewId)
  if (!job) {
    throw Object.assign(new Error('找不到对应的主动压缩预览，可能已过期或已被放弃'), { code: 'PREVIEW_NOT_FOUND' })
  }
  if (job.status === 'running') {
    throw Object.assign(new Error('预览仍在生成中，请等待生成完成后再确认替换'), { code: 'PREVIEW_RUNNING' })
  }
  const wantedIds = new Set(Array.isArray(selectedGroupIds) ? selectedGroupIds : [])
  if (wantedIds.size === 0) {
    throw Object.assign(new Error('请至少勾选一条成功的压缩结果后再替换'), { code: 'EMPTY_SELECTION' })
  }

  const selectedGroups = job.groups.filter(g => wantedIds.has(g.id))
  if (selectedGroups.length !== wantedIds.size) {
    throw Object.assign(new Error('包含无效的预览条目，请刷新后重试'), { code: 'INVALID_SELECTION' })
  }
  for (const group of selectedGroups) {
    if (group.status !== 'success' || !group.afterContent?.trim()) {
      throw Object.assign(new Error(`${group.label} 未成功生成摘要，无法替换`), { code: 'GROUP_NOT_READY' })
    }
  }

  refreshPreviewJobAgainstLive(ctl, job)
  const preCheckView = ctl.view()
  const preCheckState = ctl.refresh(preCheckView)
  validatePreviewGroupsAgainstLive(selectedGroups, preCheckView, preCheckState)

  const now = Date.now()
  const committedSegments = []
  const allCommittedSeqs = new Set()
  for (const group of selectedGroups) {
    for (const seq of group.roundEndSeqs) allCommittedSeqs.add(seq)
  }
  let invalidatedRetry = null

  const commitResult = await ctl.mutate((current) => {
    const liveView = ctl.view()
    const liveDigests = ctl.digests(liveView)
    const base = ctl.rebase(current, liveDigests, undefined, liveView)
    validatePreviewGroupsAgainstLive(selectedGroups, liveView, base)
    const liveTranscript = liveView.transcript
    const existingSegments = getCompactionSegments(base, liveTranscript)
    const keptSegments = existingSegments.filter(seg =>
      !seg.roundEndSeqs.some(seq => allCommittedSeqs.has(seq)),
    )
    const newSegments = selectedGroups.map(group => ({
      id: `seg:${randomUUID()}`,
      startTurn: group.startTurn,
      endTurn: group.endTurn,
      startSeq: group.startSeq,
      endSeq: group.endSeq,
      turnNumbers: [...group.turnNumbers],
      roundEndSeqs: [...group.roundEndSeqs],
      rangeDigest: group.rangeDigest,
      historyDigest: liveDigests.get(group.endSeq) ?? group.historyDigest,
      coversThroughTurn: group.endTurn,
      coversThroughSeq: group.endSeq,
      summary: group.afterContent,
      mode: group.mode,
      generation: group.nextGeneration,
      updatedAt: now,
      generator: group.generator ?? { provider: '', model: '' },
    }))
    committedSegments.length = 0
    committedSegments.push(...newSegments)

    const nextCompactions = [...keptSegments, ...newSegments].sort((a, b) => a.startSeq - b.startSeq)
    const legacyCompaction = legacyCompactionFromSegments(nextCompactions, liveTranscript.closedRounds)

    const fullGroup = selectedGroups.find(g => g.mode === 'full')
    let nextMemory = base.memory
    if (fullGroup) {
      if (base.memory && base.memory.coversThroughSeq > fullGroup.endSeq) {
        nextMemory = base.memory
      } else {
        nextMemory = null
      }
    }

    let nextArchive = base.archive
    if (fullGroup && nextArchive && nextArchive.throughSeq <= fullGroup.endSeq) {
      nextArchive = null
    }

    const latestGroup = selectedGroups.at(-1)
    const latestHistoryDigest = liveDigests.get(latestGroup.endSeq) ?? latestGroup.historyDigest
    const priorRetry = base.compression?.retry ?? null
    invalidatedRetry = retryOverlapsCompaction(priorRetry, liveTranscript.closedRounds, allCommittedSeqs, fullGroup?.endSeq ?? -1)
      ? priorRetry
      : null
    const nextRetry = invalidatedRetry ? null : priorRetry

    return {
      ...base,
      compaction: legacyCompaction,
      compactions: nextCompactions,
      memory: nextMemory,
      archive: nextArchive,
      compression: {
        last: {
          targetTurn: latestGroup.endTurn,
          targetSeq: latestGroup.endSeq,
          historyDigest: latestHistoryDigest,
          reason: 'active',
          status: 'committed',
          errorCode: null,
          attempts: 1,
          maxTokens: latestGroup.maxTokens ?? null,
          inputChars: latestGroup.inputChars,
          chunkCount: selectedGroups.length,
          level: 1,
          coveredThroughTurn: nextMemory?.coversThroughTurn ?? latestGroup.endTurn,
          coveredThroughSeq: nextMemory?.coversThroughSeq ?? latestGroup.endSeq,
          updatedAt: now,
        },
        retry: nextRetry,
      },
    }
  }, undefined, {
    atomicGuard: (liveView, candidateState) => {
      const liveTranscript = liveView.transcript
      if (!selectedGroups.every(group => matchesRangeDigest(liveTranscript, group.roundEndSeqs, group.rangeDigest))) {
        return false
      }
      const liveIds = new Set((candidateState.compactions ?? []).map(seg => seg.id))
      return committedSegments.every(seg => liveIds.has(seg.id))
    },
    staleError: () => Object.assign(
      new Error('所选轮次或已有摘要在提交期间发生了变化，已取消整批替换以保护数据安全，请重新选择压缩'),
      { code: 'PREVIEW_STALE' },
    ),
  })

  // A skipped mutate (e.g. controller disposed before the write published)
  // wrote nothing: fail loudly instead of recording history and reporting a
  // success that never reached disk. A mutate that did publish before a
  // racing dispose still returns changed:true (see controller) and flows on.
  if (!commitResult?.changed) {
    throw Object.assign(new Error('Essence 会话已关闭，替换未写入本地文件，已取消提交'), { code: 'SESSION_CLOSED' })
  }

  const fullCommittedGroup = selectedGroups.find(g => g.mode === 'full') ?? null
  const isSeqCoveredByCommit = (seq) => allCommittedSeqs.has(seq) || (fullCommittedGroup && seq <= fullCommittedGroup.endSeq)
  const liveView = ctl.view()
  const liveState = ctl.refresh(liveView)
  const liveClosed = liveView.transcript.closedRounds
  const unitForSeq = (seq) => compressionUnitForEnd(liveClosed, seq)
  const unitStillUncovered = (unit) => Boolean(unit && uncoveredRoundsInUnit(unit, liveState, liveClosed).length > 0)
  const unitTouchedByCommit = (unit) => Boolean(unit && unit.roundEndSeqs.some(seq => isSeqCoveredByCommit(seq)))

  // Active compaction changes a unit's remaining material when it covers any
  // member. Partial coverage invalidates the failed unit's backoff so the
  // remaining rounds are retried immediately; covering a whole unit only clears
  // its retry/notice and must not trigger another catch-up for it.
  let resetCooldown = false
  let catchupThroughSeq = invalidatedRetry ? (invalidatedRetry.throughSeq ?? invalidatedRetry.targetSeq) : -1
  if (invalidatedRetry) {
    const retryUnit = unitForSeq(invalidatedRetry.targetSeq)
    if (retryUnit && unitStillUncovered(retryUnit)) resetCooldown = true
  }

  // Clean up queued auto-compression tasks by unit: only a fully covered unit is
  // taken over; a partially covered unit keeps its task for the remaining rounds.
  if (ctl.worker.queue.length > 0) {
    const kept = []
    for (const item of ctl.worker.queue) {
      const unit = unitForSeq(item.targetSeq)
      const covered = unit ? !unitStillUncovered(unit) : isSeqCoveredByCommit(item.targetSeq)
      if (covered) {
        ctl.history?.cancel(item.targetTurn, item.targetSeq, '已由主动压缩接管')
        catchupThroughSeq = Math.max(catchupThroughSeq, item.throughSeq ?? item.targetSeq)
      } else {
        kept.push(item)
        if (unitTouchedByCommit(unit)) {
          resetCooldown = true
          catchupThroughSeq = Math.max(catchupThroughSeq, item.throughSeq ?? item.targetSeq)
        }
      }
    }
    ctl.worker.queue.length = 0
    ctl.worker.queue.push(...kept)
  }

  // Abort an in-flight auto-compression task as soon as any member of its unit
  // is committed; the worker then decides from the unit's remaining rounds
  // whether to stop or immediately recompress. The same applies to a task for
  // a later, untouched unit that started from the memory this full commit
  // just cleared: its result is built on the replaced base, so it must be
  // superseded and recompressed from the new full summary. A task whose
  // base is a memory preserved by this commit (landed before confirmation)
  // still matches the live state and is left alone.
  let abortedActive = false
  if (ctl.worker.current) {
    const activeSeq = ctl.worker.input?.targetSeq ?? ctl.worker.current.targetSeq
    const activeTurn = ctl.worker.input?.targetTurn ?? ctl.worker.current.targetTurn
    const activeUnit = unitForSeq(activeSeq)
    const input = ctl.worker.input
    const hasBaseMarker = Boolean(input && ('baseMemoryKey' in input || 'baseFullAnchor' in input))
    const staleBase = Boolean(fullCommittedGroup && (hasBaseMarker
      ? input.baseMemoryKey !== memoryBaseKey(liveState.memory)
      : liveState.memory === null))
    const touched = unitTouchedByCommit(activeUnit) || (!activeUnit && isSeqCoveredByCommit(activeSeq))
    if (touched || staleBase) {
      const partial = staleBase && !touched
        ? false
        : (activeUnit ? unitStillUncovered(activeUnit) : !isSeqCoveredByCommit(activeSeq))
      const supersede = Object.assign(new Error('active compaction committed'), { code: 'ACTIVE_COMPACTION', partial })
      ctl.worker.abort?.abort(supersede)
      catchupThroughSeq = Math.max(catchupThroughSeq, ctl.worker.current.throughSeq ?? activeSeq)
      if (partial) {
        resetCooldown = true
      } else {
        ctl.history?.cancel(activeTurn, activeSeq, '已由主动压缩接管')
      }
      abortedActive = true
    }
  }

  // A failed unit without a persisted retry (e.g. a generic network error) is
  // also the oldest uncovered unit; partial active coverage should clear its
  // backoff so the remaining rounds are retried immediately.
  if (ctl.worker.lastFailureAt > 0) {
    const eligible = autoEligibleUnits(liveClosed, ctl.state.compressionDelayTurns)
    const oldest = nextUncoveredUnit(liveState, eligible, liveClosed)
    if (oldest && unitTouchedByCommit(oldest) && unitStillUncovered(oldest)) {
      resetCooldown = true
      catchupThroughSeq = Math.max(catchupThroughSeq, oldest.endSeq)
    }
  }

  if (resetCooldown) {
    ctl.worker.lastError = null
    ctl.worker.lastFailureAt = 0
    ctl.worker.lastSaveFailureAt = 0
  }

  if (!abortedActive) {
    if (ctl.worker.queue.length > 0 && !ctl.worker.running) {
      startWorker(ctl)
    } else if (!ctl.worker.running && ctl.worker.queue.length === 0 && catchupThroughSeq >= 0
      && (resetCooldown || Date.now() - ctl.worker.lastFailureAt >= ctl.config.catchupBackoffMs)) {
      if (enqueueUncoveredRounds(ctl, 'catch-up', catchupThroughSeq) > 0) {
        startWorker(ctl)
      }
    }
  }

  for (let i = 0; i < selectedGroups.length; i += 1) {
    const group = selectedGroups[i]
    const seg = committedSegments[i]
    ctl.history?.recordActiveSegment?.({
      segmentId: seg.id,
      startTurn: seg.startTurn,
      endTurn: seg.endTurn,
      startSeq: seg.startSeq,
      endSeq: seg.endSeq,
      roundEndSeqs: seg.roundEndSeqs,
      rangeDigest: seg.rangeDigest,
      historyDigest: seg.historyDigest,
      mode: seg.mode,
      generation: seg.generation,
      summary: seg.summary,
      startedAt: group.startedAt,
      durationMs: group.durationMs,
      attempts: group.attempts,
      inputChars: group.inputChars,
      totalInputChars: group.totalInputChars,
      totalOutputChars: group.totalOutputChars,
      inputTokens: group.inputTokens,
      outputTokens: group.outputTokens,
      cacheReadTokens: group.cacheReadTokens,
      cacheWriteTokens: group.cacheWriteTokens,
      maxTokens: group.maxTokens,
      reasoningEffort: group.reasoningEffort ?? null,
      generator: seg.generator,
    }, now)
  }

  ledgerPreviewUsage(ctl, job, new Set(selectedGroups.map(g => g.id)))
  ctl.pendingPreviews.delete(previewId)
  const totalSavedTokens = selectedGroups.reduce((sum, g) => sum + (g.savedTokens ?? 0), 0)
  ctl.logger?.info?.(`dsh-slim: interactive active compaction committed ${selectedGroups.length} segment(s) totalSavedTokens=${totalSavedTokens}`)
  return {
    committedCount: selectedGroups.length,
    totalSavedTokens,
    segments: committedSegments.map(seg => ({
      id: seg.id,
      startTurn: seg.startTurn,
      endTurn: seg.endTurn,
      label: formatTurnRangeLabel(seg.startTurn, seg.endTurn),
      mode: seg.mode,
      generation: seg.generation,
    })),
  }
}

/**
 * Direct full active /compact (CLI / headless / SDK compatibility).
 * Consolidates all closed rounds (including any existing segmented summaries,
 * Q&A, valid working memory, and uncovered work records) into one full summary.
 */
export async function runActiveCompaction(ctl, signal) {
  if (ctl.disposed) throw new Error('Essence 会话已关闭，无法执行主动压缩')
  if (ctl.compacting) {
    throw Object.assign(new Error('已有主动压缩正在执行，请等待当前操作完成'), { code: 'AGENT_BUSY' })
  }
  if (signal?.aborted) throw activeCancelledError(signal)

  const execute = (operationSignal) => {
    const { config, session, ctx, logger } = ctl
    const activeController = new AbortController()
    ctl.activeAbort = activeController
    const combinedSignal = operationSignal
      ? AbortSignal.any([operationSignal, ctl.detached.signal, activeController.signal])
      : AbortSignal.any([ctl.detached.signal, activeController.signal])

    let supersededTask = null
    let failed = false
    let cancelled = false

    const run = (async () => {
      try {
        if (ctl.worker.running) {
          if (ctl.worker.current) {
            supersededTask = {
              ...ctl.worker.current,
              ...(ctl.worker.input
                ? { activeTargetTurn: ctl.worker.input.targetTurn, activeTargetSeq: ctl.worker.input.targetSeq }
                : {}),
            }
          }
          const supersede = Object.assign(new Error('active compaction started'), { code: 'ACTIVE_COMPACTION' })
          ctl.worker.abort?.abort(supersede)
          await Promise.race([
            ctl.worker.running.catch(() => {}),
            new Promise((_, reject) => {
              if (combinedSignal.aborted) reject(activeCancelledError(combinedSignal))
              else combinedSignal.addEventListener('abort', () => reject(activeCancelledError(combinedSignal)), { once: true })
            }),
          ])
        }
        if (combinedSignal.aborted) throw activeCancelledError(combinedSignal)

        const view = ctl.view()
        const { transcript } = view
        const state = ctl.refresh(view)
        const latest = transcript.closedRounds.at(-1)
        if (!latest) return { noop: true, reason: 'no-closed-rounds' }
        if (fullCompactionAnchor(state) >= latest.endSeq) {
          return { noop: true, reason: 'already-covered', coversThroughTurn: latest.turn }
        }

        const first = transcript.closedRounds[0]
        const targetSeq = latest.endSeq
        const targetTurn = latest.turn
        const roundEndSeqs = transcript.closedRounds.map(r => r.endSeq)
        const turnNumbers = transcript.closedRounds.map(r => r.turn)
        const historyDigest = ctl.digests(view).get(targetSeq)
        const rangeDigest = computeRangeDigest(transcript, roundEndSeqs)
        const assertCurrent = () => {
          if (combinedSignal.aborted) throw abortError(combinedSignal)
          const live = ctl.view()
          if (!matchesDigest(ctl.digests(live), targetSeq, historyDigest)) {
            ctl.refresh(live)
            throw historyChangedError()
          }
        }

        const route = resolveCompressionRoute(session, config, view, { ctx })
        if (!route) throw new Error('没有可用的压缩模型路由：会话尚无模型回复，且未配置自动压缩模型或 summarizationProvider/summarizationModel')
        // Snapshot the effort setting together with the route (same rule as
        // the auto path): the resolveModelInfo await below must not let a
        // concurrent settings change pair the old route with a new effort.
        const settingsAtStart = slimSettingsFromCtx(ctx)
        const reasoningSettingAtStart = isValidCompressionReasoningEffort(settingsAtStart?.compressionReasoningEffort)
          ? settingsAtStart.compressionReasoningEffort
          : 'default'

        let info
        try {
          info = await ctx.llm.resolveModelInfo(route.provider, route.model, combinedSignal)
        } catch {
          if (combinedSignal.aborted) throw abortError(combinedSignal)
        }
        assertCurrent()

        const existingSegments = getCompactionSegments(state, transcript)
        const maxSourceGeneration = existingSegments.reduce((max, seg) => Math.max(max, seg.generation ?? 1), 0)
        const hasPartialSegments = existingSegments.length > 1
          || (existingSegments.length === 1 && existingSegments[0].mode !== 'full')

        const systemPrompt = buildActiveCompactionSystemPrompt('full')
        let userPrompt
        if (hasPartialSegments) {
          const rulerItems = buildRulerItems(ctl, view, state)
          const { promptItems, validMemory } = buildGroupMaterialAndDisplay(ctl, view, state, rulerItems, true)
          userPrompt = buildActiveCompactionUserPrompt({
            items: promptItems,
            previousMemory: validMemory,
            scopeKind: 'full',
            startTurn: first.turn,
            endTurn: targetTurn,
            throughTurn: targetTurn,
          })
        } else {
          const previousCompaction = state.compaction
          const compactionSeq = previousCompaction?.coversThroughSeq ?? -1
          const validMemory = state.memory && state.memory.coversThroughSeq > compactionSeq ? state.memory : null
          const coveredSeq = Math.max(compactionSeq, validMemory?.coversThroughSeq ?? -1)
          const dialogueHistory = coveredSeq > compactionSeq
            ? compactionDialogue(view, compactionSeq, coveredSeq)
            : ''
          const uncoveredRounds = transcript.closedRounds.filter(round => round.endSeq > coveredSeq && round.endSeq <= targetSeq)
          const uncoveredRecords = uncoveredRounds.length > 0
            ? buildCompressionMaterial(uncoveredRounds, { delimited: true }).join('\n\n')
            : ''
          userPrompt = buildActiveCompactionUserPrompt({
            previousCompaction,
            dialogueHistory,
            previousMemory: validMemory,
            uncoveredRecords,
            throughTurn: targetTurn,
            uncoveredFromTurn: uncoveredRounds[0]?.turn ?? null,
          })
        }

        const inputChars = messageChars(activeCompactionMessages({ systemPrompt, userPrompt }))
        const header = session.requestHeader?.()?.config
        const sameRoute = header?.provider === route.provider && header?.model === route.model
        const preferred = config.summaryMaxTokens ?? info?.defaultMaxTokens ?? (sameRoute ? header.maxTokens : undefined)
        const maxTokens = preferred ? Math.min(preferred, modelOutputLimit(info), MAX_OUTPUT_BUDGET_TOKENS) : undefined
        const reasoningEffort = resolveCompressionReasoningEffort({
          setting: reasoningSettingAtStart,
          info,
          session,
          config,
          view,
        })
        const window = info?.context?.contextWindow
        const knownWindow = Number.isFinite(window) && window > 0

        ctl.history?.beginAttempt(targetTurn, targetSeq, 'active', {
          kind: 'active', inputChars, maxTokens, chunkCount: 1, generator: route,
          reasoningEffort: reasoningEffort ?? null,
        })

        const activeUsage = {}
        let totalOutputChars = null
        try {
          if (knownWindow) {
            const estimatedInput = estimateTextTokens(systemPrompt) + estimateTextTokens(userPrompt) + 256
            const reserve = maxTokens ?? Math.min(4096, Math.floor(window * 0.25))
            const limit = Math.floor(window * 0.95)
            if (estimatedInput + reserve > limit) {
              const error = new Error(`主动压缩材料超出模型上下文窗口（约 ${estimatedInput + reserve} tokens，上限 ${limit} tokens）`)
              error.code = 'CONTEXT_WINDOW_EXCEEDED'
              throw error
            }
          }
          assertCurrent()
          const messages = activeCompactionMessages({ systemPrompt, userPrompt })
          const stream = ctx.llm.stream({
            provider: route.provider,
            model: route.model,
            messages,
            ...(maxTokens && { maxTokens }),
            ...(reasoningEffort && { reasoningEffort }),
            sessionId: session.id,
            purpose: 'compaction',
            signal: combinedSignal,
          })
          const summary = cleanSummary(await collectStreamText(stream, combinedSignal, activeUsage))
          totalOutputChars = summary.length
          const tokenDetails = (Number.isFinite(activeUsage.inputTokens) || Number.isFinite(activeUsage.outputTokens) || Number.isFinite(activeUsage.cacheReadTokens) || Number.isFinite(activeUsage.cacheWriteTokens))
            ? {
                inputTokens: activeUsage.inputTokens ?? 0,
                outputTokens: activeUsage.outputTokens ?? 0,
                cacheReadTokens: activeUsage.cacheReadTokens ?? 0,
                cacheWriteTokens: activeUsage.cacheWriteTokens ?? 0,
              }
            : {}
          if (summary.length === 0) throw new Error('主动压缩模型没有返回历史摘要')
          if (config.maxMemoryChars && summary.length > config.maxMemoryChars) {
            throw new Error(`主动压缩历史摘要超过 ${config.maxMemoryChars} 字符上限，未提交本次结果`)
          }
          assertCurrent()
          const now = Date.now()
          const fullSegment = {
            id: `seg:${randomUUID()}`,
            startTurn: first.turn,
            endTurn: targetTurn,
            startSeq: first.endSeq,
            endSeq: targetSeq,
            turnNumbers,
            roundEndSeqs,
            rangeDigest,
            historyDigest,
            coversThroughTurn: targetTurn,
            coversThroughSeq: targetSeq,
            summary,
            mode: 'full',
            generation: maxSourceGeneration + 1,
            updatedAt: now,
            generator: { provider: route.provider, model: route.model },
          }
          const result = await ctl.mutate((current) => {
            assertCurrent()
            const nextCompactions = [fullSegment]
            return {
              ...current,
              compaction: legacyCompactionFromSegments(nextCompactions, transcript.closedRounds),
              compactions: nextCompactions,
              memory: null,
              archive: current.archive && current.archive.throughSeq > targetSeq ? current.archive : null,
              compression: {
                last: {
                  targetTurn, targetSeq, historyDigest,
                  reason: 'active', status: 'committed', errorCode: null,
                  attempts: 1, maxTokens: maxTokens ?? null, inputChars,
                  reasoningEffort: reasoningEffort ?? null,
                  totalInputChars: inputChars, totalOutputChars, ...tokenDetails,
                  chunkCount: 1, level: 1,
                  coveredThroughTurn: targetTurn, coveredThroughSeq: targetSeq,
                  updatedAt: now,
                },
                retry: retryOverlapsCompaction(current.compression?.retry, transcript.closedRounds, null, targetSeq)
                  ? null
                  : (current.compression?.retry ?? null),
              },
            }
          }, combinedSignal, {
            atomicGuard: (liveView) => {
              const liveTranscript = liveView.transcript
              const liveDigests = ctl.digests(liveView)
              return matchesRangeDigest(liveTranscript, roundEndSeqs, rangeDigest)
                && matchesDigest(liveDigests, targetSeq, historyDigest)
            },
            staleError: () => historyChangedError(),
          })
          assertCurrent()
          const keptQueue = []
          for (const item of ctl.worker.queue) {
            if (item.targetSeq <= targetSeq) {
              ctl.history?.cancel(item.targetTurn, item.targetSeq, '已由主动压缩接管')
            } else {
              keptQueue.push(item)
            }
          }
          ctl.worker.queue = keptQueue
          ctl.worker.lastError = null
          ctl.worker.lastFailureAt = 0
          ctl.history?.succeed(targetTurn, targetSeq, summary, {
            kind: 'active',
            inputChars,
            totalInputChars: inputChars,
            totalOutputChars,
            accumulateUsage: true,
            ...tokenDetails,
            maxTokens,
            reasoningEffort: reasoningEffort ?? null,
            chunkCount: 1,
            generator: route,
            startTurn: first.turn,
            endTurn: targetTurn,
            mode: 'full',
            generation: fullSegment.generation,
            segmentId: fullSegment.id,
            roundEndSeqs: fullSegment.roundEndSeqs,
            rangeDigest: fullSegment.rangeDigest,
          })
          logger.info?.(`dsh-slim: active compaction committed through turn ${targetTurn} inputChars=${inputChars} outputChars=${summary.length}`)
          return {
            noop: false,
            changed: result.changed,
            coversThroughTurn: targetTurn,
            coversThroughSeq: targetSeq,
            inputChars,
            outputChars: summary.length,
          }
        } catch (error) {
          const failTokenDetails = (Number.isFinite(activeUsage.inputTokens) || Number.isFinite(activeUsage.outputTokens) || Number.isFinite(activeUsage.cacheReadTokens) || Number.isFinite(activeUsage.cacheWriteTokens))
            ? {
                inputTokens: activeUsage.inputTokens ?? 0,
                outputTokens: activeUsage.outputTokens ?? 0,
                cacheReadTokens: activeUsage.cacheReadTokens ?? 0,
                cacheWriteTokens: activeUsage.cacheWriteTokens ?? 0,
              }
            : {}
          if (combinedSignal.aborted || ctl.disposed) {
            ctl.history?.cancel(targetTurn, targetSeq, '主动压缩已取消', Date.now(), 'active', {
              totalInputChars: inputChars,
              ...(totalOutputChars != null ? { totalOutputChars } : {}),
              ...failTokenDetails,
              accumulateUsage: true,
            })
            throw activeCancelledError(combinedSignal)
          }
          ctl.history?.failAttempt(targetTurn, targetSeq, error, true, {
            kind: 'active',
            inputChars,
            totalInputChars: inputChars,
            ...(totalOutputChars != null ? { totalOutputChars } : {}),
            accumulateUsage: true,
            ...failTokenDetails,
            maxTokens, generator: route,
            reasoningEffort: reasoningEffort ?? null,
            chunkCount: 1,
          })
          logger.warn?.(`dsh-slim: active compaction failed turn=${targetTurn} code=${failureCode(error)} inputChars=${inputChars}`)
          throw error
        }
      } catch (error) {
        if (combinedSignal.aborted || ctl.disposed) {
          cancelled = true
          throw activeCancelledError(combinedSignal)
        }
        failed = true
        throw error
      }
    })().finally(() => {
      if (ctl.compacting === run) ctl.compacting = null
      if (ctl.activeAbort === activeController) ctl.activeAbort = null
      if (ctl.disposed) return
      if (cancelled || combinedSignal.aborted) {
        if (supersededTask) {
          try {
            const view = ctl.view()
            const state = ctl.refresh(view)
            const closedRounds = view.transcript.closedRounds
            const eligible = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
            const oldest = nextUncoveredUnit(state, eligible, closedRounds)
            const targetSeq = supersededTask.activeTargetSeq ?? supersededTask.targetSeq
            const unit = compressionUnitForEnd(closedRounds, targetSeq)
            const restoreUnit = (unit && uncoveredRoundsInUnit(unit, state, closedRounds).length > 0) ? unit : null
            if (restoreUnit) restoreExhaustedUnitFailure(ctl, view, restoreUnit)
            if (oldest && oldest.endSeq !== restoreUnit?.endSeq) restoreExhaustedUnitFailure(ctl, view, oldest)
          } catch (error) {
            ctl.logger?.warn?.(`dsh-slim: could not restore exhausted failure after active cancel: ${String(error)}`)
          }
        }
        return
      }
      resumeAutoCompressionAfterActive(ctl, failed ? supersededTask : null)
    })

    ctl.compacting = run
    return run
  }

  if (typeof ctl.agent?.runMaintenance === 'function') {
    let maintenancePromise
    try {
      maintenancePromise = ctl.agent.runMaintenance(async (agentSignal) => {
        const operationSignal = signal
          ? AbortSignal.any([agentSignal, signal])
          : agentSignal
        if (operationSignal.aborted) throw activeCancelledError(operationSignal)
        return await execute(operationSignal)
      })
    } catch (error) {
      throw Object.assign(
        new Error('当前对话正在运行或已有主动压缩正在执行，请等待当前操作完成后再执行 /compact'),
        { code: 'AGENT_BUSY', cause: error },
      )
    }
    return maintenancePromise
  }

  return execute(signal)
}

function extendTaskThroughSeq(existing, throughSeq) {
  if (!existing || !Number.isInteger(throughSeq)) return
  existing.throughSeq = Math.max(existing.throughSeq ?? existing.targetSeq, throughSeq)
}

function taskCoverage(ctl, task) {
  const view = ctl.view()
  const state = ctl.refresh(view)
  const unit = compressionUnitForEnd(view.transcript.closedRounds, task.targetSeq)
  if (!unit) return { found: false, covered: false }
  return {
    found: true,
    covered: uncoveredRoundsInUnit(unit, state, view.transcript.closedRounds).length === 0,
  }
}

function enqueueTask(ctl, task) {
  if (ctl.disposed || !Number.isInteger(task.targetSeq) || !Number.isInteger(task.targetTurn)) return false
  const coverage = taskCoverage(ctl, task)
  if (!coverage.found || coverage.covered) return false
  const requestedThrough = task.throughSeq ?? task.targetSeq
  if (ctl.worker.current?.targetSeq === task.targetSeq) {
    extendTaskThroughSeq(ctl.worker.current, requestedThrough)
    return false
  }
  const queued = ctl.worker.queue.find(item => item.targetSeq === task.targetSeq)
  if (queued) {
    extendTaskThroughSeq(queued, requestedThrough)
    return false
  }
  ctl.worker.queue.push(task)
  ctl.worker.queue.sort((left, right) => left.targetSeq - right.targetSeq)
  noteWaiting(ctl, task.reason)
  return true
}

function oldestUncoveredUnit(ctl) {
  const view = ctl.view()
  const { transcript } = view
  const state = ctl.refresh(view)
  const eligible = autoEligibleUnits(transcript.closedRounds, ctl.state.compressionDelayTurns)
  return nextUncoveredUnit(state, eligible, transcript.closedRounds)
}

function noteWaiting(ctl, reason) {
  if (!ctl.history) return
  try {
    const unit = oldestUncoveredUnit(ctl)
    if (unit) {
      ctl.history.markWaiting(unit.endTurn, unit.endSeq, reason, Date.now(), 'auto', {
        startTurn: unit.startTurn, endTurn: unit.endTurn,
      })
    }
  } catch (error) {
    ctl.logger?.warn?.(`dsh-slim: could not record waiting compression: ${String(error)}`)
  }
}

function noteWorkerFailure(ctl, error, cancelled, target = null, cancelMessage = null) {
  if (!ctl.history) return
  try {
    const round = target && Number.isInteger(target.targetSeq) && Number.isInteger(target.targetTurn)
      ? { turn: target.targetTurn, endSeq: target.targetSeq }
      : (() => {
          const unit = oldestUncoveredUnit(ctl)
          return unit ? { turn: unit.endTurn, endSeq: unit.endSeq } : null
        })()
    if (!round) return
    if (cancelled) ctl.history.cancel(round.turn, round.endSeq,
      cancelMessage ?? (error?.code === 'ACTIVE_COMPACTION' ? '已由主动压缩接管' : '压缩已取消'))
    else ctl.history.failTask(round.turn, round.endSeq, error)
  } catch (recordError) {
    ctl.logger?.warn?.(`dsh-slim: could not record failed compression: ${String(recordError)}`)
  }
}

// The oldest eligible uncovered unit has exhausted its bounded retries on
// the current compression route and history digest: automatic compression
// is paused for it (compressOnce would only burn one more doomed request
// per later turn). Switching the compression route/model, covering the
// unit via active compaction, or a history-digest change lifts the pause.
function retryDigestMatches(ctl, view, seq, digest) {
  if (typeof ctl.digests !== 'function') return true
  return matchesDigest(ctl.digests(view), seq, digest)
}

function oldestUncoveredUnitExhausted(ctl, view) {
  const retry = ctl.state.compression?.retry
  if (retry?.exhausted !== true) return false
  const closedRounds = view.transcript.closedRounds
  const eligible = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
  const unit = nextUncoveredUnit(ctl.state, eligible, closedRounds)
  if (!unit || !matchesRetry(retry, unit.endSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view))) return false
  return retryDigestMatches(ctl, view, unit.endSeq, retry.historyDigest)
}

/**
 * A normally completed turn closes an automatic-compression unit. Interrupted,
 * failed or blocked turns stay pending until the next normal completion, then
 * enter the same unit. compressOnce always processes the oldest uncovered
 * unit, so a later queued task can never skip an earlier failed unit.
 */
export function enqueueTurnCompression(ctl, turn, targetSeq) {
  if (ctl.disposed) return null
  // Respect the local-save cooldown: leave the rounds uncovered for the
  // post-backoff catch-up instead of burning a fresh model pass per turn
  // while persisting keeps failing.
  if (saveFailureBackoffActive(ctl)) return null
  const view = ctl.view()
  ctl.refresh(view)
  const closedRounds = view.transcript.closedRounds
  if (!closedRounds.some(r => r.turn === turn && r.endSeq === targetSeq)) return null
  const endedUnit = compressionUnitForEnd(closedRounds, targetSeq)
  if (!endedUnit || endedUnit.endTurn !== turn) return null
  // compressOnce always starts from the oldest uncovered unit, which may be
  // far older than the unit that just ended (delay 0 enqueues the ended
  // unit). When that oldest unit is exhausted on the current route/digest,
  // pause instead of re-queueing it on every later turn.
  if (oldestUncoveredUnitExhausted(ctl, view)) return null
  if (!ctl.state.compressionDelayTurns) {
    enqueueTask(ctl, {
      targetTurn: endedUnit.endTurn,
      targetSeq: endedUnit.endSeq,
      startTurn: endedUnit.startTurn,
      startSeq: endedUnit.startSeq,
      throughSeq: endedUnit.endSeq,
      reason: 'turn',
    })
    return startWorker(ctl)
  }
  const eligible = autoEligibleUnits(closedRounds, ctl.state.compressionDelayTurns)
  const latestEligible = eligible.at(-1)
  if (!latestEligible) return null
  const unit = nextUncoveredUnit(ctl.state, eligible, closedRounds)
  if (!unit) return null
  enqueueTask(ctl, {
    targetTurn: unit.endTurn,
    targetSeq: unit.endSeq,
    startTurn: unit.startTurn,
    startSeq: unit.startSeq,
    throughSeq: latestEligible.endSeq,
    reason: 'turn',
  })
  return startWorker(ctl)
}

export function enqueueUncoveredRounds(ctl, reason = 'catch-up', throughSeq) {
  if (ctl.disposed || ctl.compacting || ctl.worker.current || ctl.worker.queue.length) return 0
  const view = ctl.view()
  const { transcript } = view
  const state = ctl.refresh(view)
  const eligible = autoEligibleUnits(transcript.closedRounds, ctl.state.compressionDelayTurns)
  const unit = nextUncoveredUnit(state, eligible, transcript.closedRounds)
  if (!unit || (throughSeq !== undefined && unit.endSeq > throughSeq)) return 0
  const retry = ctl.state.compression?.retry
  if (reason !== 'manual' && retry?.exhausted &&
    matchesRetry(retry, unit.endSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view)) &&
    retryDigestMatches(ctl, view, unit.endSeq, retry.historyDigest)) return 0
  return Number(enqueueTask(ctl, {
    targetTurn: unit.endTurn, targetSeq: unit.endSeq,
    startTurn: unit.startTurn, startSeq: unit.startSeq,
    reason,
    throughSeq: throughSeq ?? eligible.at(-1).endSeq,
  }))
}

function startWorker(ctl) {
  if (ctl.disposed || ctl.compacting) return null
  if (ctl.worker.running) return ctl.worker.running
  if (saveFailureBackoffActive(ctl)) return null
  if (ctl.worker.queue.length === 0) return null
  let stopForSaveBackoff = false
  const promise = (async () => {
    while (!ctl.disposed && !ctl.compacting) {
      const task = ctl.worker.queue.shift()
      if (!task) break
      let coverage
      try {
        coverage = taskCoverage(ctl, task)
      } catch (error) {
        if (ctl.disposed) break
        ctl.logger?.warn?.(`dsh-slim: compression coverage check failed for turn ${task.targetTurn}: ${String(error)}`)
        continue
      }
      if (coverage.covered) {
        ctl.history?.cancel(task.targetTurn, task.targetSeq, '已由主动压缩接管')
        const throughSeq = task.throughSeq ?? task.targetSeq
        if (!ctl.worker.queue.length) {
          try {
            enqueueUncoveredRounds(ctl, 'catch-up', throughSeq)
          } catch (error) {
            if (ctl.disposed) break
            ctl.logger?.warn?.(`dsh-slim: could not enqueue catch-up compression after active coverage: ${String(error)}`)
          }
        }
        continue
      }
      ctl.worker.current = task
      const controller = new AbortController()
      ctl.worker.abort = controller
      // Snapshot the config this run starts with. A settings/model change
      // during the run is recorded (not applied mid-run); if the run then
      // fails, the worker re-queues immediately on the new config instead
      // of staying blocked by the old config's backoff/pause.
      let runConfigKey = null
      try { runConfigKey = compressionConfigKey(ctl, ctl.view()) } catch { runConfigKey = null }
      ctl.worker.currentConfigKey = runConfigKey
      ctl.worker.configChangedDuringRun = false
      let succeeded = false
      let invalidated = false
      let supersededByCommit = false
      let rerunOnConfigChange = false
      try {
        const result = await compressOnce(ctl, task, controller.signal)
        succeeded = result.changed && !controller.signal.aborted && !ctl.disposed
        if (succeeded) {
          ctl.worker.lastError = null
          ctl.worker.lastFailureAt = 0
          ctl.worker.lastSaveFailureAt = 0
        }
      } catch (error) {
        if (ctl.disposed) break
        const activeTarget = ctl.worker.input
          ? { targetTurn: ctl.worker.input.targetTurn, targetSeq: ctl.worker.input.targetSeq }
          : { targetTurn: task.targetTurn, targetSeq: task.targetSeq }
        invalidated = controller.signal.reason?.code === 'HISTORY_CHANGED' || error?.code === 'HISTORY_CHANGED'
        const deferredBySetting = controller.signal.reason?.code === 'DEFERRED_BY_SETTING' || error?.code === 'DEFERRED_BY_SETTING'
        const supersededByActive = controller.signal.reason?.code === 'ACTIVE_COMPACTION' || error?.code === 'ACTIVE_COMPACTION'
        if (supersededByActive) {
          const partial = controller.signal.reason?.partial === true || error?.partial === true
          noteWorkerFailure(ctl, error, true, activeTarget,
            partial ? '主动压缩已覆盖本组部分轮次，自动压缩将按剩余内容重试' : undefined)
          if (ctl.compacting) break
          if (!partial && task.reason !== 'manual') {
            const liveView = ctl.view()
            ctl.refresh(liveView)
            const retry = ctl.state.compression?.retry
            if (retry?.exhausted &&
              matchesRetry(retry, activeTarget.targetSeq, routeForCtl(ctl, liveView), retryReasoningEffortForRoute(ctl, liveView))) {
              const unit = compressionUnitForEnd(liveView.transcript.closedRounds, activeTarget.targetSeq)
              if (unit && uncoveredRoundsInUnit(unit, ctl.state, liveView.transcript.closedRounds).length > 0) {
                ctl.history?.restorePreviousFailure?.(activeTarget.targetTurn, activeTarget.targetSeq)
              }
            }
          }
          supersededByCommit = true
        } else if (deferredBySetting) {
          noteWorkerFailure(ctl, error, true, activeTarget, DEFERRED_BY_SETTING_MESSAGE)
        } else if (invalidated) {
          ctl.refresh()
          ctl.worker.lastError = null
          ctl.worker.lastFailureAt = 0
        } else if (controller.signal.aborted) {
          ctl.logger.info?.(`dsh-slim: compression task for turn ${task.targetTurn} cancelled; queued turns remain pending`)
          noteWorkerFailure(ctl, error, true, activeTarget)
        } else {
          // Config changed mid-run and the old-config request failed: clear
          // the old config's backoff so the catch-up below retries at once
          // on the new config. The persisted retry record already carries
          // the old route/effort, so it cannot pause the new config.
          let configChanged = ctl.worker.configChangedDuringRun === true
          if (runConfigKey && !configChanged) {
            try { configChanged = compressionConfigKey(ctl, ctl.view()) !== runConfigKey } catch { configChanged = false }
          }
          if (configChanged && error?.code !== 'LOCAL_SAVE_FAILED') {
            ctl.worker.lastFailureAt = 0
            ctl.worker.lastError = null
            rerunOnConfigChange = true
          }
          ctl.worker.lastError = error
          if (!rerunOnConfigChange) ctl.worker.lastFailureAt = Date.now()
          if (error?.code === 'LOCAL_SAVE_FAILED' && !rerunOnConfigChange) {
            ctl.worker.lastSaveFailureAt = ctl.worker.lastFailureAt
            stopForSaveBackoff = true
          }
          ctl.logger.warn?.(`dsh-slim: compression failed for turn ${task.targetTurn}; previous memory and verbatim history are unchanged: code=${failureCode(error)}`)
          if (rerunOnConfigChange) {
            ctl.worker.lastFailureAt = 0
            ctl.worker.lastError = null
          }
          noteWorkerFailure(ctl, error, false, activeTarget)
        }
      } finally {
        if (ctl.worker.abort === controller) ctl.worker.abort = null
        ctl.worker.input = null
        ctl.worker.current = null
      }
      if (stopForSaveBackoff) break
      const throughSeq = task.throughSeq ?? task.targetSeq
      if ((succeeded || invalidated || supersededByCommit || rerunOnConfigChange) && !ctl.worker.queue.length) {
        try {
          enqueueUncoveredRounds(ctl, 'catch-up', throughSeq)
        } catch (error) {
          if (ctl.disposed) break
          ctl.logger?.warn?.(`dsh-slim: could not enqueue catch-up compression after turn ${task.targetTurn}: ${String(error)}`)
        }
      }
    }
  })().finally(() => {
    if (ctl.worker.running === promise) ctl.worker.running = null
    ctl.worker.current = null
    if (ctl.disposed || ctl.compacting || stopForSaveBackoff) return
    if (ctl.worker.queue.length > 0) {
      const next = startWorker(ctl)
      if (next && typeof next.catch === 'function') {
        next.catch((error) => {
          ctl.logger?.warn?.(`dsh-slim: background compression worker failed: ${String(error)}`)
        })
      }
      return
    }
  })
  ctl.worker.running = promise
  return promise
}

export function startCompressionWorker(ctl) {
  return startWorker(ctl)
}

export async function resetCompressionRetry(ctl) {
  if (ctl.disposed) return
  await ctl.mutate(state => {
    if (state.compression?.retry?.exhausted !== true) return state
    return { ...state, compression: { ...state.compression, retry: null } }
  })
}

export function cancelCurrentCompression(ctl) {
  ctl.worker.abort?.abort(new Error('compression cancelled'))
}

export function abortCompression(ctl) {
  ctl.worker.queue.length = 0
  ctl.worker.abort?.abort(new Error('compression cancelled'))
  ctl.activeAbort?.abort(new Error('compression cancelled'))
  if (ctl.pendingPreviews) {
    for (const job of ctl.pendingPreviews.values()) {
      job.abortController?.abort(new Error('compression cancelled'))
    }
    ctl.pendingPreviews.clear()
  }
}

export function latestClosedRound(session, config) {
  const { transcript } = captureEffective(session, config.programToolName)
  return transcript.closedRounds.at(-1) ?? null
}

export function memoryIsCurrent(ctl) {
  const view = ctl.view()
  const state = ctl.refresh(view)
  const eligible = autoEligibleUnits(view.transcript.closedRounds, ctl.state.compressionDelayTurns)
  return nextUncoveredUnit(state, eligible, view.transcript.closedRounds) === null
}

export function isCurrentUnitExhausted(ctl, view = ctl.view()) {
  return oldestUncoveredUnitExhausted(ctl, view)
}

function extendRunningBacklog(ctl) {
  const view = ctl.view()
  const state = ctl.refresh(view)
  const eligible = autoEligibleUnits(view.transcript.closedRounds, ctl.state.compressionDelayTurns)
  const latestEligible = eligible.at(-1)
  if (!latestEligible) return
  const unit = nextUncoveredUnit(state, eligible, view.transcript.closedRounds)
  if (!unit) return
  const retry = ctl.state.compression?.retry
  if (retry?.exhausted && matchesRetry(retry, unit.endSeq, routeForCtl(ctl, view), retryReasoningEffortForRoute(ctl, view))) {
    return
  }
  if (ctl.worker.current) {
    extendTaskThroughSeq(ctl.worker.current, latestEligible.endSeq)
    const tail = ctl.worker.queue.at(-1)
    if (tail) extendTaskThroughSeq(tail, latestEligible.endSeq)
  } else {
    enqueueUncoveredRounds(ctl, 'catch-up', latestEligible.endSeq)
  }
}

export function maybeStartCatchup(ctl, { ignoreThrottle = false } = {}) {
  if (ctl.disposed || ctl.compacting) return null
  const now = Date.now()
  const throttled = !ignoreThrottle && now - ctl.worker.lastFailureAt < ctl.config.catchupBackoffMs
  if (ctl.worker.running) {
    // A settings/model change during the run must not be lost: extend the
    // backlog as usual, and remember the config drift so a failed run
    // re-queues on the new config at settle time.
    try {
      const liveKey = compressionConfigKey(ctl, ctl.view())
      const runKey = ctl.worker.currentConfigKey
      if (liveKey !== undefined && runKey && liveKey !== runKey) ctl.worker.configChangedDuringRun = true
    } catch {}
    if (!throttled) extendRunningBacklog(ctl)
    return ctl.worker.running
  }
  if (!ignoreThrottle && saveFailureBackoffActive(ctl)) return null
  if (ctl.worker.queue.length > 0) return startWorker(ctl)
  if (throttled) return null
  const added = enqueueUncoveredRounds(ctl, 'catch-up')
  if (added === 0) return null
  return startWorker(ctl)
}

export { abortError }
