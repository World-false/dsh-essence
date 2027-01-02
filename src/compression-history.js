import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { collapseDuplicatedSummary } from './compression.js'
import { buildSlimContextView } from './context.js'
import { compressionUnitForEnd, unitHasUncoveredRounds } from './events.js'
import { estimateMessagesTokens, estimateTextTokens } from './guard.js'
import { isEmptyMemory } from './prompts.js'
import { matchesDigest, matchesRangeDigest, renameAtomicSync, SlimStore } from './store.js'
import { bucketsFromRecord, summarizeCompressionUsage, totalUsageTokens } from './usage.js'

export const HISTORY_STATUSES = new Set([
  'waiting', 'compressing', 'retrying', 'success', 'failed', 'cancelled', 'interrupted',
])
const TRANSIENT_STATUSES = new Set(['waiting', 'compressing', 'retrying'])
// A preset can detach and immediately reopen the same session before its
// previous recorder has drained. Keep writes ordered, fence old owners, and
// hand off unflushed state synchronously to the replacement recorder.
const pendingHistoryWrites = new Map()
const activeHistoryOwner = new Map()
const latestHistoryByPath = new Map()
// Decided summarySaved outcomes per index path: recordKey -> {summarySaved,
// summaryDigest}. Writes are serialized per path, but a later batch's enqueue
// snapshot can predate an earlier batch's outcome marking; without this, the
// later saveIndex would write its stale snapshot (summarySaved: null) over
// the earlier batch's just-persisted false/true. Entries are keyed by digest
// too, so a re-compressed record with a new summary never inherits the old
// outcome.
const decidedSummaryOutcomesByPath = new Map()
const HISTORY_REASONS = new Set(['turn', 'catch-up', 'manual', 'active'])
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const MAX_ERROR_MESSAGE = 500
const INTERRUPTED_MESSAGE = '压缩未完成：DSH 已关闭或插件已重新加载'

function recordKindOf(value) {
  return value === 'active' ? 'active' : 'auto'
}

function isHistoryRecordValid(record, digests, transcript) {
  if (!record) return false
  if (recordKindOf(record.kind) === 'active'
    && typeof record.rangeDigest === 'string' && record.rangeDigest.length > 0
    && Array.isArray(record.roundEndSeqs) && record.roundEndSeqs.length > 0
    && transcript) {
    return matchesRangeDigest(transcript, record.roundEndSeqs, record.rangeDigest)
  }
  return matchesDigest(digests, record.seq, record.historyDigest)
}

function recordKey(seq, kind = 'auto', recordId = null) {
  if (recordKindOf(kind) === 'active' && typeof recordId === 'string' && recordId.length > 0) {
    return `active-id:${recordId}`
  }
  return recordKindOf(kind) === 'active' ? `active:${seq}` : String(seq)
}

// An outcome entry {summarySaved, summaryDigest} applies to a record only
// when the digests correspond (both present and equal). Key-only matching
// could stamp an old summary's outcome onto a re-compressed record.
function outcomeAppliesTo(entry, record) {
  return typeof entry?.summarySaved === 'boolean'
    && (!entry.summaryDigest || !record.summaryDigest || entry.summaryDigest === record.summaryDigest)
}

// Return {records, changed} with decided outcomes stamped at `revision`.
// Records whose summarySaved already matches are returned untouched.
function applySummaryOutcomes(records, outcomes, revision) {
  let changed = false
  const next = records.map(record => {
    const entry = outcomes.get(recordKey(record.seq, record.kind, record.recordId))
    if (!outcomeAppliesTo(entry, record) || entry.summarySaved === record.summarySaved) return record
    changed = true
    return { ...record, summarySaved: entry.summarySaved, revision }
  })
  return { records: changed ? next : records, changed }
}

function compareRecords(left, right) {
  return right.turn - left.turn
    || right.seq - left.seq
    || (right.finishedAt ?? right.updatedAt ?? 0) - (left.finishedAt ?? left.updatedAt ?? 0)
    || (recordKindOf(right.kind) === 'active' ? 1 : 0) - (recordKindOf(left.kind) === 'active' ? 1 : 0)
    || (right.revision ?? 0) - (left.revision ?? 0)
}

function nonNegativeInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function optionalInteger(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum ? value : null
}

// Usage totals on a record are the sum of every trigger for that group.
// Callers that report only the current attempt's consumption mark the
// details with `accumulateUsage: true`; the recorder then adds the delta to
// whatever earlier triggers already stored instead of replacing it. Callers
// without the flag keep the legacy replace semantics.
function accumulatedUsageField(existing, details, field) {
  const incoming = optionalInteger(details[field])
  if (details.accumulateUsage === true) {
    if (incoming === null) return existing[field] ?? null
    return (existing[field] ?? 0) + incoming
  }
  return incoming
}

function optionalTime(value) {
  return Number.isFinite(value) && value > 0 ? value : null
}

function optionalText(value, maximum = MAX_ERROR_MESSAGE) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0) return null
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text
}

function optionalReasoningEffort(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length > 0 ? text : null
}

function optionalCompressionMode(value) {
  return value === 'tools' || value === 'text' ? value : null
}

function normalizeGenerator(value) {
  if (!value || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider : ''
  const model = typeof value.model === 'string' ? value.model : ''
  if (!provider || !model) return null
  return { provider, model }
}

function failureCodeOf(error) {
  return typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'COMPRESSION_FAILED'
}

function failureMessageOf(error) {
  const raw = typeof error?.message === 'string' && error.message.trim().length > 0
    ? error.message
    : typeof error === 'string' && error.trim().length > 0 ? error : failureCodeOf(error)
  return optionalText(raw) ?? failureCodeOf(error)
}

function previousFailureFor(existing, normalizedKind) {
  if (!existing || normalizedKind === 'active') return null
  if (existing.status === 'failed') {
    return {
      errorCode: existing.errorCode ?? 'COMPRESSION_FAILED',
      errorMessage: existing.errorMessage ?? existing.errorCode ?? '自动压缩失败',
      finishedAt: existing.finishedAt ?? existing.updatedAt,
    }
  }
  return existing.status !== 'success' ? (existing.previousFailure ?? null) : null
}

function normalizePreviousFailure(raw) {
  if (!raw || typeof raw !== 'object') return null
  const errorCode = typeof raw.errorCode === 'string' && ERROR_CODE.test(raw.errorCode) ? raw.errorCode : null
  const errorMessage = optionalText(raw.errorMessage)
  if (!errorCode && !errorMessage) return null
  return {
    errorCode: errorCode ?? 'COMPRESSION_FAILED',
    errorMessage: errorMessage ?? errorCode ?? '自动压缩失败',
    finishedAt: optionalTime(raw.finishedAt),
  }
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (!Number.isSafeInteger(raw.turn) || raw.turn < 1) return null
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 0) return null
  if (!HISTORY_STATUSES.has(raw.status)) return null
  const status = raw.status
  const kind = recordKindOf(raw.kind ?? (raw.reason === 'active' ? 'active' : 'auto'))
  const recordId = typeof raw.recordId === 'string' && raw.recordId.length > 0 ? raw.recordId : null
  const roundEndSeqs = Array.isArray(raw.roundEndSeqs)
    && raw.roundEndSeqs.length > 0
    && raw.roundEndSeqs.every(s => Number.isSafeInteger(s) && s >= 0)
    ? [...raw.roundEndSeqs]
    : null
  const rangeDigest = typeof raw.rangeDigest === 'string' && raw.rangeDigest.length > 0 ? raw.rangeDigest : null
  return {
    kind,
    recordId,
    turn: raw.turn,
    seq: raw.seq,
    startTurn: optionalInteger(raw.startTurn, 1),
    endTurn: optionalInteger(raw.endTurn, 1),
    roundEndSeqs,
    rangeDigest,
    mode: raw.mode === 'full' || raw.mode === 'partial' ? raw.mode : null,
    compressionMode: optionalCompressionMode(raw.compressionMode),
    generation: optionalInteger(raw.generation, 1),
    summaryDigest: typeof raw.summaryDigest === 'string' ? raw.summaryDigest : null,
    generator: raw.generator && typeof raw.generator.provider === 'string' && typeof raw.generator.model === 'string'
      ? { provider: raw.generator.provider, model: raw.generator.model } : null,
    historyDigest: typeof raw.historyDigest === 'string' ? raw.historyDigest : null,
    status,
    reason: HISTORY_REASONS.has(raw.reason) ? raw.reason : null,
    queuedAt: optionalTime(raw.queuedAt),
    startedAt: optionalTime(raw.startedAt),
    updatedAt: optionalTime(raw.updatedAt) ?? 0,
    finishedAt: optionalTime(raw.finishedAt),
    durationMs: nonNegativeInteger(raw.durationMs),
    activeStartedAt: status === 'compressing' ? optionalTime(raw.activeStartedAt) : null,
    attempts: nonNegativeInteger(raw.attempts),
    inputChars: optionalInteger(raw.inputChars),
    outputChars: optionalInteger(raw.outputChars),
    totalInputChars: optionalInteger(raw.totalInputChars),
    totalOutputChars: optionalInteger(raw.totalOutputChars),
    inputTokens: optionalInteger(raw.inputTokens),
    outputTokens: optionalInteger(raw.outputTokens),
    cacheReadTokens: optionalInteger(raw.cacheReadTokens),
    cacheWriteTokens: optionalInteger(raw.cacheWriteTokens),
    chunkCount: optionalInteger(raw.chunkCount),
    maxTokens: optionalInteger(raw.maxTokens),
    reasoningEffort: optionalReasoningEffort(raw.reasoningEffort),
    errorCode: typeof raw.errorCode === 'string' && ERROR_CODE.test(raw.errorCode) ? raw.errorCode : null,
    errorMessage: optionalText(raw.errorMessage),
    previousFailure: normalizePreviousFailure(raw.previousFailure),
    coversThroughTurn: optionalInteger(raw.coversThroughTurn, 1),
    coversThroughSeq: optionalInteger(raw.coversThroughSeq),
    memoryChars: optionalInteger(raw.memoryChars),
    // Whether the separate full-text summary file was actually written.
    // Missing on old records (unknown); false only when writing it failed
    // after retries, while the compression itself still succeeded.
    summarySaved: raw.summarySaved === false ? false : (raw.summarySaved === true ? true : null),
    revision: nonNegativeInteger(raw.revision),
  }
}

// Usage-ledger events capture billed compression calls that never become a
// history record (discarded or unselected /compact preview generations), so
// the session compression-usage total covers every consumed call. Missing,
// invalid, or all-zero events are dropped; legacy indexes without the field
// simply have none.
const MAX_USAGE_EVENTS = 5000

function normalizeUsageEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const buckets = bucketsFromRecord(raw)
  if (totalUsageTokens(buckets) <= 0) return null
  return { at: optionalTime(raw.at) ?? 0, ...buckets }
}

export function emptyHistory(sessionId) {
  return { schema: 1, sessionId, revision: 0, records: [], usageEvents: [] }
}

export function normalizeHistory(raw, sessionId) {
  if (!raw || typeof raw !== 'object' || raw.schema !== 1 || raw.sessionId !== sessionId
    || !Array.isArray(raw.records)) return emptyHistory(sessionId)
  const seen = new Set()
  const records = []
  for (const item of raw.records) {
    const record = normalizeRecord(item)
    if (!record) continue
    const key = recordKey(record.seq, record.kind, record.recordId)
    if (seen.has(key)) continue
    seen.add(key)
    records.push(record)
  }
  records.sort(compareRecords)
  const usageEvents = (Array.isArray(raw.usageEvents) ? raw.usageEvents : [])
    .map(normalizeUsageEvent)
    .filter(Boolean)
    .slice(-MAX_USAGE_EVENTS)
  let revision = nonNegativeInteger(raw.revision)
  for (const record of records) revision = Math.max(revision, record.revision)
  return { schema: 1, sessionId, revision, records, usageEvents }
}

export function summaryDigestFor(summary) {
  return createHash('sha256').update(summary).digest('hex')
}

function historyKey(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex')
}

function recordIdHash(recordId) {
  return createHash('sha256').update(String(recordId)).digest('hex').slice(0, 24)
}

async function writeJsonAtomic(target, value, canPublish) {
  if (canPublish && !canPublish()) return false
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(target), `.history-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    const published = renameAtomicSync(temporary, target, canPublish)
    if (!published) {
      await rm(temporary, { force: true })
      return false
    }
    return true
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Metadata index plus per-turn full summaries, kept outside the model state sidecar. */
export class SlimHistoryStore {
  constructor(directory) {
    this.directory = directory
    this.cache = new Map()
  }

  keyFor(sessionId) {
    return historyKey(sessionId)
  }

  indexPath(sessionId) {
    return join(this.directory, 'compression', `${this.keyFor(sessionId)}.json`)
  }

  summaryPath(sessionId, seq, kind = 'auto', recordId = null) {
    let name
    if (recordKindOf(kind) === 'active' && typeof recordId === 'string' && recordId.length > 0) {
      name = `active-seg-${recordIdHash(recordId)}.json`
    } else {
      name = recordKindOf(kind) === 'active' ? `active-${seq}.json` : `${seq}.json`
    }
    return join(this.directory, 'compression', this.keyFor(sessionId), name)
  }

  /** Synchronous cold read; only the small metadata index is parsed. */
  load(sessionId) {
    const path = this.indexPath(sessionId)
    let stat
    try {
      stat = statSync(path)
    } catch {
      this.cache.delete(sessionId)
      return emptyHistory(sessionId)
    }
    const cached = this.cache.get(sessionId)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.history
    try {
      const history = normalizeHistory(JSON.parse(readFileSync(path, 'utf8')), sessionId)
      this.cache.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, history })
      return history
    } catch {
      this.cache.delete(sessionId)
      return emptyHistory(sessionId)
    }
  }

  async saveIndex(sessionId, history, canPublish) {
    const normalized = normalizeHistory(history, sessionId)
    const published = await writeJsonAtomic(this.indexPath(sessionId), normalized, canPublish)
    if (published) this.cache.delete(sessionId)
    return published ? normalized : null
  }

  async saveSummary(sessionId, seq, summary, historyDigest, canPublish, kind = 'auto', recordId = null) {
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof summary !== 'string') {
      throw new TypeError('invalid compression summary')
    }
    const normalizedKind = recordKindOf(kind)
    return writeJsonAtomic(
      this.summaryPath(sessionId, seq, normalizedKind, recordId),
      { schema: 1, sessionId, seq, kind: normalizedKind, recordId: recordId ?? null, historyDigest, summary },
      canPublish,
    )
  }

  async removeSummary(sessionId, seq, kind = 'auto', recordId = null) {
    if (Number.isSafeInteger(seq) && seq >= 0) {
      await rm(this.summaryPath(sessionId, seq, kind, recordId), { force: true })
    }
  }

  // Low-level storage read. Every user-facing path passes a verified digest.
  readSummary(sessionId, seq, expectedDigest, expectedSummaryDigest, kind = 'auto', recordId = null) {
    if (!Number.isSafeInteger(seq) || seq < 0) return null
    const normalizedKind = recordKindOf(kind)
    try {
      const raw = JSON.parse(readFileSync(this.summaryPath(sessionId, seq, normalizedKind, recordId), 'utf8'))
      const valid = raw?.schema === 1 && raw.sessionId === sessionId && raw.seq === seq
        && recordKindOf(raw.kind) === normalizedKind
        && typeof raw.summary === 'string' && (expectedDigest === undefined || raw.historyDigest === expectedDigest)
        && (expectedSummaryDigest === undefined || summaryDigestFor(raw.summary) === expectedSummaryDigest)
      return valid ? collapseDuplicatedSummary(raw.summary) : null
    } catch {
      return null
    }
  }
}

function interruptTransientForDisplay(history, exhaustedSeq = null) {
  let changed = false
  const records = history.records.map((record) => {
    if (!TRANSIENT_STATUSES.has(record.status)) return record
    changed = true
    const kind = recordKindOf(record.kind)
    const isExhausted = kind !== 'active' && (Boolean(record.previousFailure) || (exhaustedSeq !== null && record.seq === exhaustedSeq))
    if (isExhausted) {
      const pf = record.previousFailure
      return {
        ...record,
        status: 'failed',
        activeStartedAt: null,
        finishedAt: pf?.finishedAt ?? record.finishedAt ?? record.updatedAt,
        errorCode: pf?.errorCode ?? record.errorCode ?? 'COMPRESSION_FAILED',
        errorMessage: pf?.errorMessage ?? record.errorMessage ?? '自动压缩失败',
        previousFailure: null,
      }
    }
    return {
      ...record,
      status: 'interrupted',
      activeStartedAt: null,
      finishedAt: record.finishedAt ?? record.updatedAt,
      errorCode: record.errorCode ?? 'INTERRUPTED',
      errorMessage: record.errorMessage ?? INTERRUPTED_MESSAGE,
    }
  })
  return changed ? { ...history, records } : history
}

function memoryView(memory) {
  if (!memory || typeof memory !== 'object' || typeof memory.summary !== 'string' || memory.summary.length === 0) {
    return null
  }
  return {
    summary: memory.summary,
    coversThroughTurn: optionalInteger(memory.coversThroughTurn, 1),
    coversThroughSeq: optionalInteger(memory.coversThroughSeq),
    updatedAt: optionalTime(memory.updatedAt),
    chars: memory.summary.length,
    generator: memory.generator && typeof memory.generator === 'object'
      ? { provider: String(memory.generator.provider ?? ''), model: String(memory.generator.model ?? '') }
      : null,
  }
}

function segmentView(seg) {
  if (!seg || typeof seg !== 'object' || typeof seg.summary !== 'string' || seg.summary.length === 0) {
    return null
  }
  return {
    id: typeof seg.id === 'string' && seg.id.length > 0 ? seg.id : `seg:${seg.startSeq ?? seg.endSeq}`,
    startTurn: optionalInteger(seg.startTurn, 1) ?? 1,
    endTurn: optionalInteger(seg.endTurn ?? seg.coversThroughTurn, 1) ?? 1,
    startSeq: optionalInteger(seg.startSeq),
    endSeq: optionalInteger(seg.endSeq ?? seg.coversThroughSeq),
    mode: seg.mode === 'full' ? 'full' : 'partial',
    generation: optionalInteger(seg.generation, 1) ?? 1,
    summary: seg.summary,
    updatedAt: optionalTime(seg.updatedAt),
    chars: seg.summary.length,
    generator: seg.generator && typeof seg.generator === 'object'
      ? { provider: String(seg.generator.provider ?? ''), model: String(seg.generator.model ?? '') }
      : null,
  }
}

function recordsRevision(history) {
  const hash = createHash('sha256')
  for (const r of history.records) {
    hash.update(JSON.stringify([recordKindOf(r.kind), r.recordId ?? null, r.seq, r.revision, r.historyDigest, r.status])).update('\n')
  }
  return String(history.revision).padStart(16, '0') + ':' + hash.digest('base64url')
}

function memoryHistoryRow(history, memory) {
  return memory?.coversThroughSeq != null
    ? history.records.find(r => recordKindOf(r.kind) !== 'active' && r.status === 'success'
      && r.seq === memory.coversThroughSeq && r.seq === r.coversThroughSeq)
    : null
}

function currentRevision(memory, compaction, compactions = [], memoryRow = null) {
  if (!memory && !compaction && (!compactions || compactions.length === 0)) return 0
  const part = item => item ? [item.id ?? null, item.historyDigest ?? item.rangeDigest ?? null, item.updatedAt, item.generator, item.summary] : null
  const memoryPart = memory
    ? [...part(memory), memoryRow?.startTurn ?? null, memoryRow?.endTurn ?? null]
    : null
  return createHash('sha256').update(JSON.stringify([
    memoryPart,
    part(compaction),
    (compactions ?? []).map(part),
  ])).digest('hex')
}

/**
 * Global read side for the compression tab and one-time conversation notices.
 * Live controllers provide the in-memory fold; cold sessions fall back to the
 * persisted metadata index.
 */
export class SlimHistoryService {
  constructor(directory, getDigests = () => undefined, getTranscript = () => undefined, getRoute = () => undefined) {
    this.getDigests = getDigests
    this.getTranscript = getTranscript
    this.getRoute = getRoute
    this.live = new Map()
    this.dismissedNotices = new Map()
    this.setDirectory(directory)
  }

  setDirectory(directory) {
    if (typeof directory !== 'string' || directory.length === 0) return
    if (this.directory === directory) return
    this.directory = directory
    this.store = new SlimHistoryStore(directory)
    this.stateStore = new SlimStore(directory)
  }

  registerLive(sessionId, provider) {
    this.live.set(sessionId, provider)
    return () => {
      if (this.live.get(sessionId) === provider) this.live.delete(sessionId)
    }
  }

  _read(sessionId) {
    const provider = this.live.get(sessionId)
    if (provider) {
      const snapshot = provider.snapshot()
      const hasLiveRoute = snapshot !== null && typeof snapshot === 'object'
        && Object.prototype.hasOwnProperty.call(snapshot, 'route')
      return {
        history: snapshot.history,
        memory: snapshot.memory ?? null,
        compaction: snapshot.compaction ?? null,
        compactions: Array.isArray(snapshot.compactions) ? snapshot.compactions : [],
        retry: snapshot.retry ?? null,
        live: true,
        transcript: snapshot.transcript ?? null,
        hasLiveRoute,
        liveRoute: hasLiveRoute ? (snapshot.route ?? null) : undefined,
        hasLiveEffort: snapshot !== null && typeof snapshot === 'object'
          && Object.prototype.hasOwnProperty.call(snapshot, 'currentReasoningEffort'),
        liveEffort: snapshot?.currentReasoningEffort ?? null,
      }
    }
    const digests = this.getDigests(sessionId)
    if (!digests) return { history: emptyHistory(sessionId), memory: null, compaction: null, compactions: [], live: false }
    const transcript = this.getTranscript?.(sessionId) ?? null
    const saved = this.store.load(sessionId)
    const rawState = this.stateStore.load(sessionId)
    const exhaustedSeq = rawState?.compression?.retry?.exhausted && Number.isSafeInteger(rawState.compression.retry.targetSeq)
      ? rawState.compression.retry.targetSeq
      : null
    const history = interruptTransientForDisplay({ ...saved,
      records: saved.records.filter(r => isHistoryRecordValid(r, digests, transcript)) }, exhaustedSeq)
    const c = rawState?.compaction
    const compaction = matchesDigest(digests, c?.coversThroughSeq, c?.historyDigest) && typeof c?.summary === 'string'
      ? { ...c, summary: collapseDuplicatedSummary(c.summary) }
      : null
    let compactions = []
    if (Array.isArray(rawState?.compactions) && rawState.compactions.length > 0) {
      compactions = rawState.compactions.filter(seg => {
        if (!seg || typeof seg.summary !== 'string' || !seg.summary.trim()) return false
        if (transcript && typeof seg.rangeDigest === 'string' && seg.rangeDigest.startsWith('range-v1:') && Array.isArray(seg.roundEndSeqs)) {
          if (!matchesRangeDigest(transcript, seg.roundEndSeqs, seg.rangeDigest)) return false
          if (seg.mode === 'full' && typeof seg.historyDigest === 'string' && seg.historyDigest.startsWith('effective-v1:')) {
            if (!matchesDigest(digests, seg.endSeq ?? seg.coversThroughSeq, seg.historyDigest)) return false
          }
          return true
        }
        return matchesDigest(digests, seg.endSeq ?? seg.coversThroughSeq, seg.historyDigest)
      }).map(seg => ({ ...seg, summary: collapseDuplicatedSummary(seg.summary) }))
    } else if (compaction) {
      compactions = [{
        id: `legacy:${compaction.coversThroughSeq}`,
        startTurn: 1,
        endTurn: compaction.coversThroughTurn,
        startSeq: 0,
        endSeq: compaction.coversThroughSeq,
        mode: 'full',
        generation: 1,
        summary: compaction.summary,
        historyDigest: compaction.historyDigest,
        updatedAt: compaction.updatedAt,
        generator: compaction.generator,
      }]
    }
    let fullAnchor = compaction?.coversThroughSeq ?? -1
    for (const seg of compactions) {
      if (seg.mode === 'full' && Number.isInteger(seg.endSeq) && seg.endSeq > fullAnchor) {
        fullAnchor = seg.endSeq
      }
    }
    const m = rawState?.memory
    const memory = matchesDigest(digests, m?.coversThroughSeq, m?.historyDigest)
      && typeof m?.summary === 'string'
      && (m?.coversThroughSeq ?? -1) > fullAnchor
      ? { ...m, summary: collapseDuplicatedSummary(m.summary) }
      : null
    return {
      history, memory, compaction, compactions,
      retry: rawState?.compression?.retry ?? null,
      live: false, transcript,
    }
  }

  overview(sessionId) {
    const { history, memory, compaction, compactions, live } = this._read(sessionId)
    return {
      revision: recordsRevision(history),
      total: history.records.length,
      currentRevision: currentRevision(memory, compaction, compactions, memoryHistoryRow(history, memory)),
      active: history.records.some(record => TRANSIENT_STATUSES.has(record.status)),
      live,
    }
  }

  /**
   * Session-wide billed compression usage (auto + manual /compact, including
   * failed attempts that consumed tokens), summed over persisted history
   * records plus the usage ledger. Buckets use the host口径: uncached input,
   * cache read, cache write, and output are disjoint.
   */
  compressionUsage(sessionId) {
    const { history } = this._read(sessionId)
    const usageEvents = Array.isArray(history.usageEvents) ? history.usageEvents : []
    const totals = summarizeCompressionUsage(history.records, usageEvents)
    return {
      ...totals,
      revision: `${recordsRevision(history)}:${usageEvents.length}`,
    }
  }

  current(sessionId) {
    const { history, memory, compaction, compactions, live } = this._read(sessionId)
    const memoryRow = memoryHistoryRow(history, memory)
    const memoryCurrent = memoryView(memory)
    return {
      memory: memoryCurrent
        ? {
            ...memoryCurrent,
            startTurn: memoryRow?.startTurn ?? null,
            endTurn: memoryRow?.endTurn ?? null,
          }
        : null,
      compaction: memoryView(compaction),
      compactions: compactions.map(segmentView).filter(Boolean),
      revision: currentRevision(memory, compaction, compactions, memoryRow),
      live,
    }
  }

  context(sessionId) {
    const provider = this.live.get(sessionId)
    if (provider && typeof provider.contextSnapshot === 'function') {
      const { view, state, mode } = provider.contextSnapshot()
      const normalizedMode = mode === 'standard' ? 'standard' : 'ptc'
      const presetLabel = normalizedMode === 'standard' ? 'Essence-标准' : 'Essence-PTC'
      const projected = buildSlimContextView({
        view,
        state,
        sessionId,
        mode: normalizedMode,
        estimateMessagesTokens,
      })
      const counts = {
        activeCompaction: 0,
        autoMemory: 0,
        slimRound: 0,
        archiveNotice: 0,
        deferredRound: 0,
      }
      let modifiedChars = 0
      let modifiedEstimatedTokens = 0
      let deferredChars = 0
      let deferredEstimatedTokens = 0
      for (const item of projected.items) {
        if (item.kind === 'active-compaction') {
          counts.activeCompaction += 1
          modifiedChars += item.chars
          modifiedEstimatedTokens += item.estimatedTokens
        } else if (item.kind === 'auto-memory') {
          counts.autoMemory += 1
          modifiedChars += item.chars
          modifiedEstimatedTokens += item.estimatedTokens
        } else if (item.kind === 'slim-round') {
          counts.slimRound += 1
          modifiedChars += item.chars
          modifiedEstimatedTokens += item.estimatedTokens
        } else if (item.kind === 'archive-notice') {
          counts.archiveNotice += 1
          modifiedChars += item.chars
          modifiedEstimatedTokens += item.estimatedTokens
        } else if (item.kind === 'deferred-round') {
          counts.deferredRound += 1
          deferredChars += item.totalChars
          deferredEstimatedTokens += item.estimatedTokens
        }
      }
      const compressionDelayTurns = Number.isSafeInteger(state?.compressionDelayTurns) && state.compressionDelayTurns >= 0
        ? state.compressionDelayTurns
        : 0
      const digestInput = [
        normalizedMode,
        compressionDelayTurns,
        projected.header,
        projected.retained,
        projected.items.map(item => item.kind === 'deferred-round'
          ? [item.kind, item.turn, item.endSeq, item.reason, item.messageCount, item.toolCallCount, item.totalChars, item.estimatedTokens, item.preview]
          : [item.kind, item.segmentId ?? item.endSeq ?? item.coversThroughSeq ?? null, item.chars, item.estimatedTokens, summaryDigestFor(item.text)]),
      ]
      const revision = createHash('sha256').update(JSON.stringify(digestInput)).digest('hex')
      return {
        live: true,
        mode: normalizedMode,
        presetLabel,
        compressionDelayTurns,
        header: projected.header,
        counts,
        totals: {
          modifiedChars,
          modifiedEstimatedTokens,
          deferredChars,
          deferredEstimatedTokens,
          // Fixed retained baseline (native system/developer/plugin messages
          // kept verbatim). Reported separately: not part of the slim-modified
          // history totals above and never counted as compressible/savable.
          retainedChars: projected.retained?.chars ?? 0,
          retainedEstimatedTokens: projected.retained?.estimatedTokens ?? 0,
          historyChars: modifiedChars + deferredChars,
          historyEstimatedTokens: modifiedEstimatedTokens + deferredEstimatedTokens,
        },
        retained: projected.retained ?? null,
        items: projected.items,
        revision,
      }
    }

    const { history, memory, compaction, compactions } = this._read(sessionId)
    const memoryRow = memoryHistoryRow(history, memory)
    const rawMemoryView = memoryView(memory)
    const memoryCurrent = rawMemoryView && !isEmptyMemory(rawMemoryView.summary) ? rawMemoryView : null
    const compactionSegments = compactions.map(segmentView).filter(Boolean)
    let modifiedChars = 0
    let modifiedEstimatedTokens = 0
    for (const seg of compactionSegments) {
      modifiedChars += seg.summary.length
      modifiedEstimatedTokens += Math.ceil(estimateTextTokens(seg.summary))
    }
    if (memoryCurrent) {
      modifiedChars += memoryCurrent.summary.length
      modifiedEstimatedTokens += Math.ceil(estimateTextTokens(memoryCurrent.summary))
    }
    return {
      live: false,
      mode: null,
      presetLabel: null,
      compressionDelayTurns: null,
      header: null,
      counts: {
        activeCompaction: compactionSegments.length,
        autoMemory: memoryCurrent ? 1 : 0,
        slimRound: 0,
        archiveNotice: 0,
        deferredRound: 0,
      },
      totals: {
        modifiedChars,
        modifiedEstimatedTokens,
        deferredChars: 0,
        deferredEstimatedTokens: 0,
        historyChars: modifiedChars,
        historyEstimatedTokens: modifiedEstimatedTokens,
      },
      compaction: memoryView(compaction),
      compactions: compactionSegments,
      memory: memoryCurrent
        ? {
            ...memoryCurrent,
            startTurn: memoryRow?.startTurn ?? null,
            endTurn: memoryRow?.endTurn ?? null,
          }
        : null,
      items: [],
      revision: currentRevision(memory, compaction, compactions, memoryRow),
    }
  }

  records(sessionId) {
    const { history, compactions, live } = this._read(sessionId)
    const activeIds = new Set(compactions.map(seg => seg.id).filter(Boolean))
    const records = history.records.map(r => {
      if (recordKindOf(r.kind) !== 'active') return r
      const isCurrentActive = r.recordId
        ? activeIds.has(r.recordId)
        : compactions.some(seg => seg.endSeq === r.seq && seg.summary && summaryDigestFor(seg.summary) === r.summaryDigest)
      return { ...r, isCurrentActive }
    })
    return { records, total: records.length, revision: recordsRevision(history), live }
  }

  summary(sessionId, seq, kind = 'auto', recordId = null) {
    const normalizedKind = recordKindOf(kind)
    const { memory, compaction, compactions, history } = this._read(sessionId)
    if (normalizedKind === 'active') {
      if (recordId) {
        const seg = compactions.find(s => s.id === recordId)
        if (seg?.summary) return seg.summary
      } else {
        const legacyRecord = history.records.find(r =>
          r.seq === seq && recordKindOf(r.kind) === 'active' && !r.recordId && r.status === 'success',
        )
        if (compaction?.coversThroughSeq === seq
          && (!legacyRecord?.summaryDigest || summaryDigestFor(compaction.summary) === legacyRecord.summaryDigest)) {
          return compaction.summary
        }
      }
    }
    if (normalizedKind === 'auto' && memory?.coversThroughSeq === seq) return memory.summary
    const record = history.records.find(r =>
      r.seq === seq
      && recordKindOf(r.kind) === normalizedKind
      && (recordId ? r.recordId === recordId : !r.recordId)
      && r.status === 'success',
    ) ?? (recordId
      ? history.records.find(r => r.recordId === recordId && recordKindOf(r.kind) === 'active' && r.status === 'success')
      : null)
    if (!record?.historyDigest || !record.summaryDigest) return null
    return this.store.readSummary(sessionId, record.seq, record.historyDigest, record.summaryDigest, normalizedKind, record.recordId)
  }

  failureNotice(sessionId) {
    const {
      history, memory, compaction, compactions, transcript: readTranscript, retry,
      live, hasLiveRoute, liveRoute, hasLiveEffort, liveEffort,
    } = this._read(sessionId)
    const transcript = readTranscript ?? this.getTranscript?.(sessionId) ?? null
    const closedRounds = transcript?.closedRounds
    let fullAnchor = compaction?.coversThroughSeq ?? -1
    let fullTurn = compaction?.coversThroughTurn ?? null
    const compactedSeqs = new Set()
    for (const seg of compactions) {
      if (seg.mode === 'full' && Number.isInteger(seg.endSeq) && seg.endSeq > fullAnchor) {
        fullAnchor = seg.endSeq
        fullTurn = Number.isInteger(seg.endTurn) ? seg.endTurn : (Number.isInteger(seg.coversThroughTurn) ? seg.coversThroughTurn : fullTurn)
      }
      for (const seq of seg.roundEndSeqs ?? []) compactedSeqs.add(seq)
    }
    const coveredThrough = Math.max(fullAnchor, memory?.coversThroughSeq ?? -1)
    const coveredTurn = memory?.coversThroughTurn ?? fullTurn ?? null
    const coveredTurns = new Set()
    for (const seg of compactions) {
      if (Array.isArray(seg.turnNumbers)) {
        for (const turn of seg.turnNumbers) coveredTurns.add(turn)
      } else if (Number.isInteger(seg.startTurn) && Number.isInteger(seg.endTurn)) {
        for (let turn = seg.startTurn; turn <= seg.endTurn; turn += 1) coveredTurns.add(turn)
      }
    }
    const fallbackUncovered = record => {
      const start = Number.isInteger(record.startTurn) ? record.startTurn : record.turn
      const end = Number.isInteger(record.endTurn) ? record.endTurn : record.turn
      const from = Math.max(start, Number.isInteger(coveredTurn) ? coveredTurn + 1 : start)
      for (let turn = from; turn <= end; turn += 1) {
        if (!coveredTurns.has(turn)) return true
      }
      return false
    }
    const failed = history.records.find(r => {
      if (recordKindOf(r.kind) === 'active' || r.reason === 'active' || r.status !== 'failed' || r.seq <= coveredThrough) {
        return false
      }
      if (Array.isArray(closedRounds)) {
        const unit = compressionUnitForEnd(closedRounds, r.seq)
        return Boolean(unit && unitHasUncoveredRounds(unit, coveredThrough, compactedSeqs))
      }
      return fallbackUncovered(r)
    })
    if (!failed) return null
    // Paused: the failed unit's bounded retries are exhausted on the current
    // route/digest, so later turns no longer re-queue it. The failed record
    // only survived the filters above when its digest still matches current
    // history and the unit still has uncovered rounds, so equality with the
    // retry digest proves the retry still describes this exact material.
    // A resolved route that differs from the retry's route lifts the pause:
    // the notice disappears entirely instead of falling back to the ordinary
    // failure id (which may never have been dismissed and would reappear).
    let paused = retry?.exhausted === true
      && retry.targetSeq === failed.seq
      && typeof retry.historyDigest === 'string'
      && retry.historyDigest === failed.historyDigest
    if (paused) {
      let route
      if (live && hasLiveRoute) {
        route = liveRoute
      } else {
        try { route = this.getRoute?.(sessionId) } catch { route = undefined }
      }
      if (route && typeof retry.provider === 'string' && typeof retry.model === 'string'
        && (route.provider !== retry.provider || route.model !== retry.model)) {
        return null
      }
      // Effort is part of the pause identity: a changed (or newly lowered)
      // effort lifts the pause, matching matchesRetry in compression.js.
      if (live && hasLiveEffort) {
        const storedEffort = retry.reasoningEffort ?? null
        const effortMatches = storedEffort === null
          ? (liveEffort ?? null) === null
          : storedEffort === (liveEffort ?? null)
        if (!effortMatches) return null
      }
    }
    const baseId = `${failed.seq}:${failed.historyDigest ?? ''}:${failed.errorCode ?? 'COMPRESSION_FAILED'}`
    const id = paused
      ? `${baseId}:paused:${retry.provider ?? ''}:${retry.model ?? ''}${retry.reasoningEffort ? `:${retry.reasoningEffort}` : ''}`
      : baseId
    if (this.dismissedNotices.get(sessionId)?.has(id)) return null
    return {
      id,
      paused,
      exhausted: paused,
      turn: failed.turn,
      seq: failed.seq,
      startTurn: failed.startTurn ?? failed.turn,
      endTurn: failed.endTurn ?? failed.turn,
      errorCode: failed.errorCode ?? 'COMPRESSION_FAILED',
      errorMessage: failed.errorMessage ?? failed.errorCode ?? '自动压缩失败',
      coveredThroughTurn: coveredTurn,
      updatedAt: failed.updatedAt,
    }
  }

  dismissNotice(sessionId, id) {
    if (typeof sessionId !== 'string' || !sessionId || typeof id !== 'string' || !id) return
    let dismissed = this.dismissedNotices.get(sessionId)
    if (!dismissed) {
      dismissed = new Set()
      this.dismissedNotices.set(sessionId, dismissed)
    }
    dismissed.add(id)
    if (dismissed.size > 100) {
      const oldest = dismissed.values().next().value
      dismissed.delete(oldest)
    }
  }
}

/**
 * Best-effort fold of one controller's compression lifecycle. Writes are
 * serialized, fenced by active recorder ownership, and failure to record a
 * view update never reaches compression.
 */
export class CompressionHistoryRecorder {
  constructor(store, sessionId, logger, getMemory = () => null, getDigests = () => new Map(), getCompaction = () => null, getCompactions = () => [], getTranscript = () => null, getRetry = () => null) {
    this.store = store
    this.sessionId = sessionId
    this.logger = logger
    this.getMemory = getMemory
    this.getDigests = getDigests
    this.getCompaction = getCompaction
    this.getCompactions = getCompactions
    this.getTranscript = getTranscript
    this.getRetry = getRetry
    this.owner = Symbol('compression-history-owner')
    const key = store.indexPath(sessionId)
    const inFlight = latestHistoryByPath.get(key)
    const adopted = inFlight && inFlight.history.sessionId === sessionId ? inFlight : null
    const adoptedSummaries = adopted ? [...adopted.pendingSummaries.values()] : []
    activeHistoryOwner.set(key, this.owner)
    const disk = normalizeHistory(store.load(sessionId), sessionId)
    const handedOff = adopted ? normalizeHistory(adopted.history, sessionId) : null
    this.history = handedOff && handedOff.revision >= disk.revision ? handedOff : disk
    // Seed decided outcomes from already-marked records so a replacement
    // recorder's later batches keep honoring earlier batches' markings.
    {
      let decided = decidedSummaryOutcomesByPath.get(key)
      if (!decided) { decided = new Map(); decidedSummaryOutcomesByPath.set(key, decided) }
      for (const record of this.history.records) {
        if (typeof record.summarySaved === 'boolean') {
          decided.set(recordKey(record.seq, record.kind, record.recordId),
            { summarySaved: record.summarySaved, summaryDigest: record.summaryDigest ?? null })
        }
      }
    }
    this.chain = Promise.resolve()
    this.disposed = false
    this._savedDuringInit = false
    this.reconcile(this.getDigests())
    this._recoverStale()
    if (adopted && (adoptedSummaries.length > 0 || !this._savedDuringInit)) {
      this._enqueueSave(this.history, adoptedSummaries)
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const key = this.store.indexPath(this.sessionId)
    if (activeHistoryOwner.get(key) === this.owner && !pendingHistoryWrites.has(key)) {
      activeHistoryOwner.delete(key)
    }
  }

  snapshot() {
    const memory = this.getMemory()
    const compaction = this.getCompaction()
    const compactions = this.getCompactions?.() ?? []
    const digests = this.getDigests()
    this.reconcile(digests)
    const validCompaction = matchesDigest(digests, compaction?.coversThroughSeq, compaction?.historyDigest) ? compaction : null
    let fullAnchor = validCompaction?.coversThroughSeq ?? -1
    for (const seg of compactions) {
      if (seg?.mode === 'full' && Number.isInteger(seg.endSeq) && seg.endSeq > fullAnchor) {
        fullAnchor = seg.endSeq
      }
    }
    const validMemory = matchesDigest(digests, memory?.coversThroughSeq, memory?.historyDigest)
      && (memory?.coversThroughSeq ?? -1) > fullAnchor ? memory : null
    let retry = null
    try { retry = this.getRetry?.() ?? null } catch { retry = null }
    return {
      history: this.history, memory: validMemory, compaction: validCompaction, compactions, retry,
      transcript: this.getTranscript?.() ?? null,
    }
  }

  reconcile(digests, view = null) {
    if (this.disposed) return
    const transcript = view?.transcript ?? this.getTranscript?.() ?? null
    const invalid = this.history.records.filter(r => !isHistoryRecordValid(r, digests, transcript))
    if (!invalid.length) return
    const removedKeys = new Set(invalid.map(r => recordKey(r.seq, r.kind, r.recordId)))
    const removedItems = invalid.map(r => ({ seq: r.seq, kind: recordKindOf(r.kind), recordId: r.recordId ?? null }))
    this.history = { ...this.history, revision: this.history.revision + 1,
      records: this.history.records.filter(r => !removedKeys.has(recordKey(r.seq, r.kind, r.recordId))) }
    this._enqueueSave(this.history, undefined, removedItems)
  }

  checkpoint(digests, throughSeq) {
    const row = this.history.records.find(r => recordKindOf(r.kind) !== 'active' && r.seq <= throughSeq && r.status === 'success' &&
      r.seq === r.coversThroughSeq && r.turn === r.coversThroughTurn && r.summaryDigest &&
      matchesDigest(digests, r.seq, r.historyDigest))
    if (!row) return null
    const summary = this.store.readSummary(this.sessionId, row.seq, row.historyDigest, row.summaryDigest, 'auto')
    if (!summary?.trim()) return null
    return { coversThroughTurn: row.turn, coversThroughSeq: row.seq, summary,
      historyDigest: row.historyDigest, updatedAt: row.finishedAt ?? row.updatedAt, generator: row.generator }
  }

  _recoverStale() {
    const now = Date.now()
    const memory = this.getMemory()
    const compaction = this.getCompaction()
    const digests = this.getDigests()
    const retry = this.getRetry?.() ?? null
    const exhaustedSeq = retry?.exhausted && Number.isSafeInteger(retry.targetSeq) ? retry.targetSeq : null
    let revision = this.history.revision
    let changed = false
    const recoveredSummaries = []
    const records = this.history.records.map((record) => {
      if (!TRANSIENT_STATUSES.has(record.status)) return record
      changed = true
      revision += 1
      const kind = recordKindOf(record.kind)
      const committed = kind === 'active' ? compaction : memory
      if (committed && committed.coversThroughSeq === record.seq && committed.historyDigest === record.historyDigest
        && matchesDigest(digests, record.seq, record.historyDigest)
        && typeof committed.summary === 'string' && committed.summary.length > 0) {
        recoveredSummaries.push({ seq: record.seq, kind, recordId: record.recordId ?? null, summary: committed.summary, historyDigest: record.historyDigest })
        return {
          ...record,
          status: 'success',
          activeStartedAt: null,
          summaryDigest: summaryDigestFor(committed.summary),
          summarySaved: null,
          generator: committed.generator ?? null,
          finishedAt: committed.updatedAt ?? record.finishedAt ?? now,
          updatedAt: now,
          outputChars: committed.summary.length,
          memoryChars: committed.summary.length,
          coversThroughTurn: record.turn,
          coversThroughSeq: record.seq,
          previousFailure: null,
          revision,
        }
      }
      if (kind !== 'active' && (Boolean(record.previousFailure) || (exhaustedSeq !== null && record.seq === exhaustedSeq))) {
        const pf = record.previousFailure
        return {
          ...record,
          status: 'failed',
          activeStartedAt: null,
          finishedAt: pf?.finishedAt ?? record.finishedAt ?? now,
          updatedAt: now,
          errorCode: pf?.errorCode ?? record.errorCode ?? 'COMPRESSION_FAILED',
          errorMessage: pf?.errorMessage ?? record.errorMessage ?? '自动压缩失败',
          previousFailure: null,
          revision,
        }
      }
      return {
        ...record,
        status: 'interrupted',
        activeStartedAt: null,
        finishedAt: record.finishedAt ?? now,
        updatedAt: now,
        errorCode: record.errorCode ?? 'INTERRUPTED',
        errorMessage: record.errorMessage ?? INTERRUPTED_MESSAGE,
        revision,
      }
    })
    if (!changed) return
    this.history = { ...this.history, revision, records }
    this._enqueueSave(this.history, recoveredSummaries)
  }

  _enqueueSave(history, summaries = [], removed = []) {
    this._savedDuringInit = true
    const sessionId = this.sessionId
    const key = this.store.indexPath(sessionId)
    const summaryList = Array.isArray(summaries) ? summaries : (summaries ? [summaries] : [])
    const removedList = removed.map(item => typeof item === 'number' ? { seq: item, kind: 'auto', recordId: null } : item)
    const existingInFlight = latestHistoryByPath.get(key)
    const pendingSummaries = new Map(existingInFlight?.history.sessionId === sessionId ? existingInFlight.pendingSummaries : [])
    for (const item of removedList) pendingSummaries.delete(recordKey(item.seq, item.kind, item.recordId))
    {
      const decided = decidedSummaryOutcomesByPath.get(key)
      if (decided) for (const item of removedList) decided.delete(recordKey(item.seq, item.kind, item.recordId))
    }
    for (const item of summaryList) pendingSummaries.set(recordKey(item.seq, item.kind, item.recordId), item)
    const snapshot = { history, pendingSummaries }
    latestHistoryByPath.set(key, snapshot)

    const previous = pendingHistoryWrites.get(key) ?? Promise.resolve()
    const isOwner = () => activeHistoryOwner.get(key) === this.owner
    const write = previous.then(async () => {
      if (!isOwner()) return
      for (const item of removedList) {
        if (!isOwner()) return
        try { await this.store.removeSummary(sessionId, item.seq, item.kind, item.recordId ?? null) } catch (error) {
          this.logger?.warn?.('dsh-slim: could not remove invalid compression record: ' + String(error?.code ?? 'WRITE_FAILED'))
        }
      }
      // The compression itself has already succeeded in the main state; only
      // this separate full-text file can fail. Retry it a bounded number of
      // times for transient write errors, then record the outcome honestly
      // in the index (summarySaved) instead of pretending the text is saved.
      // The record keeps status 'success' — the compression did succeed.
      const summaryOutcomes = new Map()
      for (const summary of summaryList) {
        if (!isOwner()) return
        const kind = recordKindOf(summary.kind)
        const sKey = recordKey(summary.seq, kind, summary.recordId ?? null)
        if (isHistoryRecordValid(summary, this.getDigests(), this.getTranscript?.() ?? null)) {
          const outcomeDigest = typeof summary.summary === 'string' ? summaryDigestFor(summary.summary) : null
          const recordOutcome = (value) => {
            const entry = { summarySaved: value, summaryDigest: outcomeDigest }
            summaryOutcomes.set(sKey, entry)
            let decided = decidedSummaryOutcomesByPath.get(key)
            if (!decided) { decided = new Map(); decidedSummaryOutcomesByPath.set(key, decided) }
            decided.set(sKey, entry)
          }
          let saved = false
          let lastError = null
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            if (!isOwner()) return
            try {
              saved = await this.store.saveSummary(sessionId, summary.seq, summary.summary, summary.historyDigest, isOwner, kind, summary.recordId ?? null)
              if (saved) break
              lastError = null
              break
            } catch (error) {
              lastError = error
              if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 10 * attempt))
            }
          }
          if (saved) {
            recordOutcome(true)
            snapshot.pendingSummaries.delete(sKey)
            const live = latestHistoryByPath.get(key)
            if (live?.pendingSummaries.get(sKey) === summary) live.pendingSummaries.delete(sKey)
          } else if (lastError) {
            recordOutcome(false)
            this.logger?.warn?.(`dsh-slim: could not save compression memory for turn: ${String(lastError)}`)
          }
        }
      }
      if (!isOwner()) return
      // Merge every already-decided outcome into this batch's snapshot before
      // persisting: this batch may have been enqueued before an earlier batch
      // marked its record, and its stale snapshot must not overwrite that
      // marking back to summarySaved: null. Sources, oldest to newest: live
      // history markings, outcomes decided by previous batches (per-path map,
      // digest-checked), then this batch's own outcomes.
      const mergedOutcomes = new Map()
      for (const record of this.history.records) {
        if (typeof record.summarySaved === 'boolean') {
          mergedOutcomes.set(recordKey(record.seq, record.kind, record.recordId),
            { summarySaved: record.summarySaved, summaryDigest: record.summaryDigest ?? null })
        }
      }
      const decided = decidedSummaryOutcomesByPath.get(key)
      if (decided) for (const [oKey, entry] of decided) mergedOutcomes.set(oKey, entry)
      for (const [oKey, entry] of summaryOutcomes) mergedOutcomes.set(oKey, entry)

      let indexHistory = history
      const marked = applySummaryOutcomes(history.records, mergedOutcomes, history.revision + 1)
      if (marked.changed || summaryOutcomes.size > 0) {
        indexHistory = { ...history, revision: history.revision + 1, records: marked.records }
      }
      // Reflect this batch's own outcomes in the live history, digest-checked
      // so a record replaced since enqueue is never stamped with a stale
      // outcome.
      if (summaryOutcomes.size > 0) {
        const liveRevision = this.history.revision + 1
        const liveMarked = applySummaryOutcomes(this.history.records, summaryOutcomes, liveRevision)
        if (liveMarked.changed) {
          this.history = { ...this.history, revision: liveRevision, records: liveMarked.records }
        }
      }
      await this.store.saveIndex(sessionId, indexHistory, isOwner)
    }).catch((error) => {
      this.logger?.warn?.(`dsh-slim: could not save compression history: ${String(error)}`)
    })
    this.chain = write
    pendingHistoryWrites.set(key, write)
    void write.finally(() => {
      if (pendingHistoryWrites.get(key) === write) {
        pendingHistoryWrites.delete(key)
        if (latestHistoryByPath.get(key) === snapshot) latestHistoryByPath.delete(key)
        if (activeHistoryOwner.get(key) === this.owner && this.disposed) activeHistoryOwner.delete(key)
      }
    })
  }

  _write(records, revision) {
    this.history = {
      ...this.history,
      revision,
      records: records.sort(compareRecords),
    }
    this._enqueueSave(this.history)
  }

  _record(seq, kind = 'auto', recordId = null) {
    const normalizedKind = recordKindOf(kind)
    return this.history.records.find(record =>
      record.seq === seq
      && recordKindOf(record.kind) === normalizedKind
      && (recordId ? record.recordId === recordId : !record.recordId),
    )
  }

  recordActiveSegment(details, now = Date.now()) {
    if (this.disposed || !details || typeof details.summary !== 'string' || !details.summary.length) return
    const turn = details.endTurn
    const seq = details.endSeq
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const digests = this.getDigests()
    this.reconcile(digests)
    const historyDigest = details.historyDigest ?? digests.get(seq)
    if (!historyDigest) return
    const recordId = typeof details.segmentId === 'string' && details.segmentId.length > 0 ? details.segmentId : `seg:${randomUUID()}`
    const revision = this.history.revision + 1
    const roundEndSeqs = Array.isArray(details.roundEndSeqs)
      && details.roundEndSeqs.length > 0
      && details.roundEndSeqs.every(s => Number.isSafeInteger(s) && s >= 0)
      ? [...details.roundEndSeqs]
      : null
    const rangeDigest = typeof details.rangeDigest === 'string' && details.rangeDigest.length > 0
      ? details.rangeDigest
      : null
    const record = {
      kind: 'active',
      recordId,
      turn,
      seq,
      startTurn: optionalInteger(details.startTurn, 1) ?? turn,
      endTurn: turn,
      roundEndSeqs,
      rangeDigest,
      mode: details.mode === 'full' ? 'full' : 'partial',
      compressionMode: null,
      generation: optionalInteger(details.generation, 1) ?? 1,
      summaryDigest: summaryDigestFor(details.summary),
      summarySaved: null,
      generator: details.generator && typeof details.generator.provider === 'string'
        ? { provider: details.generator.provider, model: String(details.generator.model ?? '') }
        : null,
      historyDigest,
      status: 'success',
      reason: 'active',
      queuedAt: optionalTime(details.startedAt) ?? now,
      startedAt: optionalTime(details.startedAt) ?? now,
      updatedAt: now,
      finishedAt: now,
      durationMs: nonNegativeInteger(details.durationMs, 0),
      activeStartedAt: null,
      attempts: optionalInteger(details.attempts, 1) ?? 1,
      inputChars: optionalInteger(details.inputChars),
      outputChars: details.summary.length,
      totalInputChars: optionalInteger(details.totalInputChars),
      totalOutputChars: optionalInteger(details.totalOutputChars),
      inputTokens: optionalInteger(details.inputTokens),
      outputTokens: optionalInteger(details.outputTokens),
      cacheReadTokens: optionalInteger(details.cacheReadTokens),
      cacheWriteTokens: optionalInteger(details.cacheWriteTokens),
      chunkCount: 1,
      maxTokens: optionalInteger(details.maxTokens),
      reasoningEffort: optionalReasoningEffort(details.reasoningEffort),
      errorCode: null,
      errorMessage: null,
      coversThroughTurn: turn,
      coversThroughSeq: seq,
      memoryChars: details.summary.length,
      revision,
    }
    const records = [
      ...this.history.records.filter(item => recordKey(item.seq, item.kind, item.recordId) !== recordKey(seq, 'active', recordId)),
      record,
    ].sort(compareRecords)
    this.history = { ...this.history, revision, records }
    this._enqueueSave(this.history, { seq, kind: 'active', recordId, summary: details.summary, historyDigest, roundEndSeqs, rangeDigest })
  }

  markWaiting(turn, seq, reason, now = Date.now(), kind = 'auto', details = {}) {
    if (this.disposed || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const normalizedKind = recordKindOf(kind)
    const digests = this.getDigests()
    this.reconcile(digests)
    const historyDigest = digests.get(seq)
    if (!historyDigest) return
    const existing = this._record(seq, normalizedKind)
    if (existing && TRANSIENT_STATUSES.has(existing.status)) return
    const revision = this.history.revision + 1
    const previousFailure = previousFailureFor(existing, normalizedKind)
    const record = existing
      ? {
          ...existing, kind: normalizedKind, status: 'waiting', reason, queuedAt: now, updatedAt: now, finishedAt: null,
          startTurn: optionalInteger(details.startTurn, 1) ?? existing.startTurn,
          endTurn: optionalInteger(details.endTurn, 1) ?? existing.endTurn,
          activeStartedAt: null, outputChars: null, memoryChars: null,
          coversThroughTurn: null, coversThroughSeq: null, previousFailure, revision,
        }
      : {
          kind: normalizedKind, recordId: null, turn, seq,
          startTurn: optionalInteger(details.startTurn, 1),
          endTurn: optionalInteger(details.endTurn, 1),
          mode: null, compressionMode: null, generation: null,
          historyDigest, status: 'waiting', reason, queuedAt: now, startedAt: null, updatedAt: now,
          finishedAt: null, durationMs: 0, activeStartedAt: null, attempts: 0,
          inputChars: null, outputChars: null,
          totalInputChars: null, totalOutputChars: null,
          inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
          chunkCount: null, maxTokens: null, reasoningEffort: null,
          errorCode: null, errorMessage: null, coversThroughTurn: null, coversThroughSeq: null,
          memoryChars: null, revision,
        }
    this._write([
      ...this.history.records.filter(item => !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)),
      record,
    ], revision)
  }

  beginAttempt(turn, seq, reason, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const normalizedKind = recordKindOf(details.kind ?? (reason === 'active' ? 'active' : 'auto'))
    const digests = this.getDigests()
    this.reconcile(digests)
    const historyDigest = digests.get(seq)
    if (!historyDigest) return
    const existing = this._record(seq, normalizedKind)
    const revision = this.history.revision + 1
    let durationMs = existing?.durationMs ?? 0
    if (existing?.activeStartedAt) durationMs += Math.max(0, now - existing.activeStartedAt)
    const previousFailure = previousFailureFor(existing, normalizedKind)
    const record = existing
      ? {
          ...existing, kind: normalizedKind, status: 'compressing', reason, queuedAt: existing.queuedAt ?? now,
          startedAt: existing.startedAt ?? now, updatedAt: now, finishedAt: null,
          startTurn: optionalInteger(details.startTurn, 1) ?? existing.startTurn,
          endTurn: optionalInteger(details.endTurn, 1) ?? existing.endTurn,
          compressionMode: details.compressionMode !== undefined
            ? optionalCompressionMode(details.compressionMode)
            : (existing.compressionMode ?? null),
          durationMs, activeStartedAt: now, attempts: existing.attempts + 1,
          generator: normalizeGenerator(details.generator) ?? existing.generator ?? null,
          inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
          chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
          maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
          reasoningEffort: details.reasoningEffort !== undefined
            ? optionalReasoningEffort(details.reasoningEffort)
            : (existing.status === 'success' ? null : (existing.reasoningEffort ?? null)),
          totalInputChars: optionalInteger(details.totalInputChars, 1) ?? (existing.totalInputChars ?? null),
          totalOutputChars: optionalInteger(details.totalOutputChars, 1) ?? (existing.totalOutputChars ?? null),
          inputTokens: optionalInteger(details.inputTokens) ?? (existing.inputTokens ?? null),
          outputTokens: optionalInteger(details.outputTokens) ?? (existing.outputTokens ?? null),
          cacheReadTokens: optionalInteger(details.cacheReadTokens) ?? (existing.cacheReadTokens ?? null),
          cacheWriteTokens: optionalInteger(details.cacheWriteTokens) ?? (existing.cacheWriteTokens ?? null),
          outputChars: existing.status === 'success' ? null : existing.outputChars,
          memoryChars: existing.status === 'success' ? null : existing.memoryChars,
          coversThroughTurn: existing.status === 'success' ? null : existing.coversThroughTurn,
          coversThroughSeq: existing.status === 'success' ? null : existing.coversThroughSeq,
          previousFailure,
          revision,
        }
      : {
          kind: normalizedKind, recordId: null, turn, seq,
          startTurn: optionalInteger(details.startTurn, 1),
          endTurn: optionalInteger(details.endTurn, 1),
          mode: null, compressionMode: optionalCompressionMode(details.compressionMode), generation: null,
          historyDigest, status: 'compressing', reason, queuedAt: now, startedAt: now, updatedAt: now,
          finishedAt: null, durationMs: 0, activeStartedAt: now, attempts: 1,
          generator: normalizeGenerator(details.generator),
          inputChars: optionalInteger(details.inputChars), outputChars: null,
          totalInputChars: optionalInteger(details.totalInputChars, 1),
          totalOutputChars: optionalInteger(details.totalOutputChars, 1),
          inputTokens: optionalInteger(details.inputTokens),
          outputTokens: optionalInteger(details.outputTokens),
          cacheReadTokens: optionalInteger(details.cacheReadTokens),
          cacheWriteTokens: optionalInteger(details.cacheWriteTokens),
          chunkCount: optionalInteger(details.chunkCount), maxTokens: optionalInteger(details.maxTokens),
          reasoningEffort: optionalReasoningEffort(details.reasoningEffort),
          errorCode: null, errorMessage: null, previousFailure: null, coversThroughTurn: null, coversThroughSeq: null,
          memoryChars: null, revision,
        }
    this._write([
      ...this.history.records.filter(item => !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)),
      record,
    ], revision)
  }

  failAttempt(turn, seq, error, final, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(seq)) return
    const normalizedKind = recordKindOf(details.kind)
    const existing = this._record(seq, normalizedKind)
    if (!existing) return
    const errorCode = failureCodeOf(error)
    const errorMessage = failureMessageOf(error)
    // A repeated identical failure is normally a no-op rewrite, but a caller
    // reporting fresh consumption (accumulateUsage delta) must still have
    // that consumption added to the record.
    const hasUsageDelta = details.accumulateUsage === true && [
      'totalInputChars', 'totalOutputChars', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
    ].some(field => (optionalInteger(details[field]) ?? 0) > 0)
    if (!hasUsageDelta && existing.status === 'failed' && existing.errorCode === errorCode && existing.errorMessage === errorMessage) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing, status: final ? 'failed' : 'retrying', updatedAt: now,
      activeStartedAt: null, durationMs, finishedAt: final ? now : null,
      inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
      chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
      maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
      ...(details.reasoningEffort !== undefined ? { reasoningEffort: optionalReasoningEffort(details.reasoningEffort) } : {}),
      ...(details.compressionMode !== undefined ? { compressionMode: optionalCompressionMode(details.compressionMode) } : {}),
      ...(details.generator !== undefined ? { generator: normalizeGenerator(details.generator) ?? existing.generator ?? null } : {}),
      ...(details.totalInputChars !== undefined ? { totalInputChars: accumulatedUsageField(existing, details, 'totalInputChars') } : {}),
      ...(details.totalOutputChars !== undefined ? { totalOutputChars: accumulatedUsageField(existing, details, 'totalOutputChars') } : {}),
      ...(details.inputTokens !== undefined ? { inputTokens: accumulatedUsageField(existing, details, 'inputTokens') } : {}),
      ...(details.outputTokens !== undefined ? { outputTokens: accumulatedUsageField(existing, details, 'outputTokens') } : {}),
      ...(details.cacheReadTokens !== undefined ? { cacheReadTokens: accumulatedUsageField(existing, details, 'cacheReadTokens') } : {}),
      ...(details.cacheWriteTokens !== undefined ? { cacheWriteTokens: accumulatedUsageField(existing, details, 'cacheWriteTokens') } : {}),
      errorCode, errorMessage, ...(final ? { previousFailure: null } : {}), revision,
    }
    this._write([
      ...this.history.records.filter(item => !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)),
      record,
    ], revision)
  }

  failTask(turn, seq, error, now = Date.now(), kind = 'auto') {
    this.failAttempt(turn, seq, error, true, { kind }, now)
  }

  succeed(turn, seq, summary, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(seq) || typeof summary !== 'string') return
    const normalizedKind = recordKindOf(details.kind)
    const existing = this._record(seq, normalizedKind)
    if (!existing) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const recordId = normalizedKind === 'active' && typeof details.segmentId === 'string' && details.segmentId.length > 0
      ? details.segmentId
      : (existing.recordId ?? null)
    const roundEndSeqs = Array.isArray(details.roundEndSeqs)
      && details.roundEndSeqs.length > 0
      && details.roundEndSeqs.every(s => Number.isSafeInteger(s) && s >= 0)
      ? [...details.roundEndSeqs]
      : (existing.roundEndSeqs ?? null)
    const rangeDigest = typeof details.rangeDigest === 'string' && details.rangeDigest.length > 0
      ? details.rangeDigest
      : (existing.rangeDigest ?? null)
    const record = {
      ...existing, kind: normalizedKind, recordId, roundEndSeqs, rangeDigest, status: 'success', updatedAt: now, activeStartedAt: null,
      startTurn: optionalInteger(details.startTurn, 1) ?? existing.startTurn,
      endTurn: optionalInteger(details.endTurn, 1) ?? existing.endTurn,
      mode: details.mode === 'full' || details.mode === 'partial' ? details.mode : existing.mode,
      ...(details.compressionMode !== undefined ? { compressionMode: optionalCompressionMode(details.compressionMode) } : {}),
      generation: optionalInteger(details.generation, 1) ?? existing.generation,
      summaryDigest: summaryDigestFor(summary), summarySaved: null,
      generator: normalizeGenerator(details.generator) ?? existing.generator ?? null,
      durationMs, finishedAt: now, outputChars: summary.length, memoryChars: summary.length,
      coversThroughTurn: turn, coversThroughSeq: seq,
      inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
      chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
      maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
      ...(details.reasoningEffort !== undefined ? { reasoningEffort: optionalReasoningEffort(details.reasoningEffort) } : {}),
      ...(details.totalInputChars !== undefined ? { totalInputChars: accumulatedUsageField(existing, details, 'totalInputChars') } : {}),
      ...(details.totalOutputChars !== undefined ? { totalOutputChars: accumulatedUsageField(existing, details, 'totalOutputChars') } : {}),
      ...(details.inputTokens !== undefined ? { inputTokens: accumulatedUsageField(existing, details, 'inputTokens') } : {}),
      ...(details.outputTokens !== undefined ? { outputTokens: accumulatedUsageField(existing, details, 'outputTokens') } : {}),
      ...(details.cacheReadTokens !== undefined ? { cacheReadTokens: accumulatedUsageField(existing, details, 'cacheReadTokens') } : {}),
      ...(details.cacheWriteTokens !== undefined ? { cacheWriteTokens: accumulatedUsageField(existing, details, 'cacheWriteTokens') } : {}),
      previousFailure: null,
      revision,
    }
    const newKey = recordKey(seq, normalizedKind, recordId)
    const records = [
      ...this.history.records.filter(item =>
        !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)
        && recordKey(item.seq, item.kind, item.recordId) !== newKey),
      record,
    ].sort(compareRecords)
    this.history = { ...this.history, revision, records }
    this._enqueueSave(this.history, {
      seq,
      kind: normalizedKind,
      recordId,
      summary,
      historyDigest: existing.historyDigest,
      ...(roundEndSeqs ? { roundEndSeqs } : {}),
      ...(rangeDigest ? { rangeDigest } : {}),
    })
  }

  restorePreviousFailure(turn, seq, now = Date.now(), kind = 'auto') {
    if (this.disposed || !Number.isSafeInteger(seq)) return false
    const normalizedKind = recordKindOf(kind)
    const existing = this._record(seq, normalizedKind)
    if (!existing || existing.status === 'success' || !existing.previousFailure) return false
    const pf = existing.previousFailure
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing,
      status: 'failed',
      activeStartedAt: null,
      durationMs,
      finishedAt: pf.finishedAt ?? existing.finishedAt ?? now,
      updatedAt: now,
      errorCode: pf.errorCode ?? 'COMPRESSION_FAILED',
      errorMessage: pf.errorMessage ?? pf.errorCode ?? '自动压缩失败',
      previousFailure: null,
      revision,
    }
    this._write([
      ...this.history.records.filter(item => !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)),
      record,
    ], revision)
    return true
  }

  /**
   * Append one billed-usage-only ledger event for a compression call that
   * produced no history record (discarded/unselected /compact preview). The
   * buckets are merged into the record-shaped fields so summarization reads
   * records and ledger events through the same code path. Returns whether an
   * event was recorded; all-zero or invalid details record nothing.
   */
  addUsageEvent(details = {}, now = Date.now()) {
    if (this.disposed || !details || typeof details !== 'object') return false
    const buckets = bucketsFromRecord(details)
    if (totalUsageTokens(buckets) <= 0) return false
    const revision = this.history.revision + 1
    const usageEvents = [...(Array.isArray(this.history.usageEvents) ? this.history.usageEvents : []),
      { at: now, ...buckets }].slice(-MAX_USAGE_EVENTS)
    this.history = { ...this.history, revision, usageEvents }
    this._enqueueSave(this.history)
    return true
  }

  cancel(turn, seq, message = '压缩已取消', now = Date.now(), kind = 'auto', details = {}) {
    if (this.disposed || !Number.isSafeInteger(seq)) return
    const normalizedKind = recordKindOf(kind)
    const existing = this._record(seq, normalizedKind)
    if (!existing || !TRANSIENT_STATUSES.has(existing.status)) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing, status: 'cancelled', updatedAt: now, activeStartedAt: null,
      durationMs, finishedAt: now, errorCode: 'CANCELLED',
      errorMessage: optionalText(message) ?? '压缩已取消', revision,
      // Preserve tokens already billed by a cancelled attempt when the
      // caller observed them; otherwise keep whatever the record had.
      ...(details.totalInputChars !== undefined ? { totalInputChars: accumulatedUsageField(existing, details, 'totalInputChars') } : {}),
      ...(details.totalOutputChars !== undefined ? { totalOutputChars: accumulatedUsageField(existing, details, 'totalOutputChars') } : {}),
      ...(details.inputTokens !== undefined ? { inputTokens: accumulatedUsageField(existing, details, 'inputTokens') } : {}),
      ...(details.outputTokens !== undefined ? { outputTokens: accumulatedUsageField(existing, details, 'outputTokens') } : {}),
      ...(details.cacheReadTokens !== undefined ? { cacheReadTokens: accumulatedUsageField(existing, details, 'cacheReadTokens') } : {}),
      ...(details.cacheWriteTokens !== undefined ? { cacheWriteTokens: accumulatedUsageField(existing, details, 'cacheWriteTokens') } : {}),
    }
    this._write([
      ...this.history.records.filter(item => !(item.seq === seq && recordKindOf(item.kind) === normalizedKind && !item.recordId)),
      record,
    ], revision)
  }
}
