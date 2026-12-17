import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SlimStore } from './store.js'

export const HISTORY_STATUSES = new Set([
  'waiting', 'compressing', 'retrying', 'success', 'failed', 'cancelled', 'interrupted',
])
const TRANSIENT_STATUSES = new Set(['waiting', 'compressing', 'retrying'])
const HISTORY_REASONS = new Set(['turn', 'catch-up', 'manual'])
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const MAX_ERROR_MESSAGE = 500
const INTERRUPTED_MESSAGE = '压缩未完成：DSH 已关闭或插件已重新加载'

function nonNegativeInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function optionalInteger(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum ? value : null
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

function failureCodeOf(error) {
  return typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : 'COMPRESSION_FAILED'
}

function failureMessageOf(error) {
  const raw = typeof error?.message === 'string' && error.message.trim().length > 0
    ? error.message
    : typeof error === 'string' && error.trim().length > 0 ? error : failureCodeOf(error)
  return optionalText(raw) ?? failureCodeOf(error)
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (!Number.isSafeInteger(raw.turn) || raw.turn < 1) return null
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 0) return null
  if (!HISTORY_STATUSES.has(raw.status)) return null
  const status = raw.status
  return {
    turn: raw.turn,
    seq: raw.seq,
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
    chunkCount: optionalInteger(raw.chunkCount),
    maxTokens: optionalInteger(raw.maxTokens),
    errorCode: typeof raw.errorCode === 'string' && ERROR_CODE.test(raw.errorCode) ? raw.errorCode : null,
    errorMessage: optionalText(raw.errorMessage),
    coversThroughTurn: optionalInteger(raw.coversThroughTurn, 1),
    coversThroughSeq: optionalInteger(raw.coversThroughSeq),
    memoryChars: optionalInteger(raw.memoryChars),
    revision: nonNegativeInteger(raw.revision),
  }
}

export function emptyHistory(sessionId) {
  return { schema: 1, sessionId, revision: 0, records: [] }
}

export function normalizeHistory(raw, sessionId) {
  if (!raw || typeof raw !== 'object' || raw.schema !== 1 || raw.sessionId !== sessionId
    || !Array.isArray(raw.records)) return emptyHistory(sessionId)
  const seen = new Set()
  const records = []
  for (const item of raw.records) {
    const record = normalizeRecord(item)
    if (!record || seen.has(record.seq)) continue
    seen.add(record.seq)
    records.push(record)
  }
  records.sort((left, right) => right.turn - left.turn || right.seq - left.seq)
  let revision = nonNegativeInteger(raw.revision)
  for (const record of records) revision = Math.max(revision, record.revision)
  return { schema: 1, sessionId, revision, records }
}

function historyKey(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex')
}

async function writeJsonAtomic(target, value) {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(target), `.history-${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(temporary, target)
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

  summaryPath(sessionId, seq) {
    return join(this.directory, 'compression', this.keyFor(sessionId), `${seq}.json`)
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

  async saveIndex(sessionId, history) {
    const normalized = normalizeHistory(history, sessionId)
    await writeJsonAtomic(this.indexPath(sessionId), normalized)
    this.cache.delete(sessionId)
    return normalized
  }

  async saveSummary(sessionId, seq, summary) {
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof summary !== 'string') {
      throw new TypeError('invalid compression summary')
    }
    await writeJsonAtomic(this.summaryPath(sessionId, seq), { schema: 1, sessionId, seq, summary })
  }

  readSummary(sessionId, seq) {
    if (!Number.isSafeInteger(seq) || seq < 0) return null
    try {
      const raw = JSON.parse(readFileSync(this.summaryPath(sessionId, seq), 'utf8'))
      return raw?.schema === 1 && raw.sessionId === sessionId && raw.seq === seq
        && typeof raw.summary === 'string' ? raw.summary : null
    } catch {
      return null
    }
  }
}

function interruptTransientForDisplay(history) {
  let changed = false
  const records = history.records.map((record) => {
    if (!TRANSIENT_STATUSES.has(record.status)) return record
    changed = true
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

/**
 * Global read side for the compression tab. Live controllers provide the
 * in-memory fold; cold sessions fall back to the persisted metadata index.
 */
export class SlimHistoryService {
  constructor(directory) {
    this.live = new Map()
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
      return { history: snapshot.history, memory: snapshot.memory ?? null, live: true }
    }
    const history = interruptTransientForDisplay(this.store.load(sessionId))
    const raw = this.stateStore.load(sessionId)
    return { history, memory: raw?.memory ?? null, live: false }
  }

  overview(sessionId) {
    const { history, memory, live } = this._read(sessionId)
    return {
      revision: history.revision,
      total: history.records.length,
      currentRevision: optionalTime(memory?.updatedAt) ?? 0,
      active: history.records.some(record => TRANSIENT_STATUSES.has(record.status)),
      live,
    }
  }

  current(sessionId) {
    const { memory, live } = this._read(sessionId)
    return { memory: memoryView(memory), revision: optionalTime(memory?.updatedAt) ?? 0, live }
  }

  records(sessionId) {
    const { history, live } = this._read(sessionId)
    return { records: history.records, total: history.records.length, revision: history.revision, live }
  }

  summary(sessionId, seq) {
    const provider = this.live.get(sessionId)
    if (provider) {
      const memory = provider.snapshot().memory
      if (memory?.coversThroughSeq === seq && typeof memory.summary === 'string') return memory.summary
    }
    return this.store.readSummary(sessionId, seq)
  }
}

/**
 * Best-effort fold of one controller's compression lifecycle. Writes are
 * serialized, and failure to record a view update never reaches compression.
 */
export class CompressionHistoryRecorder {
  constructor(store, sessionId, logger, getMemory = () => null) {
    this.store = store
    this.sessionId = sessionId
    this.logger = logger
    this.getMemory = getMemory
    this.history = normalizeHistory(store.load(sessionId), sessionId)
    this.chain = Promise.resolve()
    this.disposed = false
    this._recoverStale()
  }

  snapshot() {
    return { history: this.history, memory: this.getMemory() ?? null }
  }

  _recoverStale() {
    const now = Date.now()
    let revision = this.history.revision
    let changed = false
    const records = this.history.records.map((record) => {
      if (!TRANSIENT_STATUSES.has(record.status)) return record
      changed = true
      revision += 1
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
    this._enqueueSave(this.history)
  }

  _enqueueSave(history, summary) {
    const sessionId = this.sessionId
    this.chain = this.chain.then(async () => {
      if (this.disposed) return
      if (summary) {
        try {
          await this.store.saveSummary(sessionId, summary.seq, summary.summary)
        } catch (error) {
          this.logger?.warn?.(`dsh-slim: could not save compression memory for turn: ${String(error)}`)
        }
      }
      await this.store.saveIndex(sessionId, history)
    }).catch((error) => {
      this.logger?.warn?.(`dsh-slim: could not save compression history: ${String(error)}`)
    })
  }

  _write(records, revision) {
    this.history = {
      ...this.history,
      revision,
      records: records.sort((left, right) => right.turn - left.turn || right.seq - left.seq),
    }
    this._enqueueSave(this.history)
  }

  _record(seq) {
    return this.history.records.find(record => record.seq === seq)
  }

  markWaiting(turn, seq, reason, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const existing = this._record(seq)
    if (existing && TRANSIENT_STATUSES.has(existing.status)) return
    const revision = this.history.revision + 1
    const record = existing
      ? {
          ...existing, status: 'waiting', reason, queuedAt: now, updatedAt: now, finishedAt: null,
          activeStartedAt: null, outputChars: null, memoryChars: null,
          coversThroughTurn: null, coversThroughSeq: null, revision,
        }
      : {
          turn, seq, status: 'waiting', reason, queuedAt: now, startedAt: null, updatedAt: now,
          finishedAt: null, durationMs: 0, activeStartedAt: null, attempts: 0,
          inputChars: null, outputChars: null, chunkCount: null, maxTokens: null,
          errorCode: null, errorMessage: null, coversThroughTurn: null, coversThroughSeq: null,
          memoryChars: null, revision,
        }
    this._write([...this.history.records.filter(item => item.seq !== seq), record], revision)
  }

  beginAttempt(turn, seq, reason, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const existing = this._record(seq)
    const revision = this.history.revision + 1
    let durationMs = existing?.durationMs ?? 0
    if (existing?.activeStartedAt) durationMs += Math.max(0, now - existing.activeStartedAt)
    const record = existing
      ? {
          ...existing, status: 'compressing', reason, queuedAt: existing.queuedAt ?? now,
          startedAt: existing.startedAt ?? now, updatedAt: now, finishedAt: null,
          durationMs, activeStartedAt: now, attempts: existing.attempts + 1,
          inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
          chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
          maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
          outputChars: existing.status === 'success' ? null : existing.outputChars,
          memoryChars: existing.status === 'success' ? null : existing.memoryChars,
          coversThroughTurn: existing.status === 'success' ? null : existing.coversThroughTurn,
          coversThroughSeq: existing.status === 'success' ? null : existing.coversThroughSeq,
          revision,
        }
      : {
          turn, seq, status: 'compressing', reason, queuedAt: now, startedAt: now, updatedAt: now,
          finishedAt: null, durationMs: 0, activeStartedAt: now, attempts: 1,
          inputChars: optionalInteger(details.inputChars), outputChars: null,
          chunkCount: optionalInteger(details.chunkCount), maxTokens: optionalInteger(details.maxTokens),
          errorCode: null, errorMessage: null, coversThroughTurn: null, coversThroughSeq: null,
          memoryChars: null, revision,
        }
    this._write([...this.history.records.filter(item => item.seq !== seq), record], revision)
  }

  failAttempt(turn, seq, error, final, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(seq)) return
    const existing = this._record(seq)
    if (!existing) return
    const errorCode = failureCodeOf(error)
    const errorMessage = failureMessageOf(error)
    if (existing.status === 'failed' && existing.errorCode === errorCode && existing.errorMessage === errorMessage) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing, status: final ? 'failed' : 'retrying', updatedAt: now,
      activeStartedAt: null, durationMs, finishedAt: final ? now : null,
      inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
      chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
      maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
      errorCode, errorMessage, revision,
    }
    this._write([...this.history.records.filter(item => item.seq !== seq), record], revision)
  }

  failTask(turn, seq, error, now = Date.now()) {
    this.failAttempt(turn, seq, error, true, {}, now)
  }

  succeed(turn, seq, summary, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(seq) || typeof summary !== 'string') return
    const existing = this._record(seq)
    if (!existing) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing, status: 'success', updatedAt: now, activeStartedAt: null,
      durationMs, finishedAt: now, outputChars: summary.length, memoryChars: summary.length,
      coversThroughTurn: turn, coversThroughSeq: seq,
      inputChars: optionalInteger(details.inputChars) ?? existing.inputChars,
      chunkCount: optionalInteger(details.chunkCount) ?? existing.chunkCount,
      maxTokens: optionalInteger(details.maxTokens) ?? existing.maxTokens,
      revision,
    }
    const records = [...this.history.records.filter(item => item.seq !== seq), record]
      .sort((left, right) => right.turn - left.turn || right.seq - left.seq)
    this.history = { ...this.history, revision, records }
    this._enqueueSave(this.history, { seq, summary })
  }

  cancel(turn, seq, message = '压缩已取消', now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(seq)) return
    const existing = this._record(seq)
    if (!existing || !TRANSIENT_STATUSES.has(existing.status)) return
    const revision = this.history.revision + 1
    const durationMs = existing.durationMs
      + (existing.activeStartedAt ? Math.max(0, now - existing.activeStartedAt) : 0)
    const record = {
      ...existing, status: 'cancelled', updatedAt: now, activeStartedAt: null,
      durationMs, finishedAt: now, errorCode: 'CANCELLED',
      errorMessage: optionalText(message) ?? '压缩已取消', revision,
    }
    this._write([...this.history.records.filter(item => item.seq !== seq), record], revision)
  }
}
