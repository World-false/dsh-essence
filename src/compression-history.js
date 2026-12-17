import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { matchesDigest, SlimStore } from './store.js'

export const HISTORY_STATUSES = new Set([
  'waiting', 'compressing', 'retrying', 'success', 'failed', 'cancelled', 'interrupted',
])
const TRANSIENT_STATUSES = new Set(['waiting', 'compressing', 'retrying'])
// A preset can detach and immediately reopen the same session before its
// previous recorder has drained. Keep writes in issue order across recorders.
const pendingHistoryWrites = new Map()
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

export function summaryDigestFor(summary) {
  return createHash('sha256').update(summary).digest('hex')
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

  async saveSummary(sessionId, seq, summary, historyDigest) {
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof summary !== 'string') {
      throw new TypeError('invalid compression summary')
    }
    await writeJsonAtomic(this.summaryPath(sessionId, seq), { schema: 1, sessionId, seq, historyDigest, summary })
  }

  async removeSummary(sessionId, seq) {
    if (Number.isSafeInteger(seq) && seq >= 0) await rm(this.summaryPath(sessionId, seq), { force: true })
  }

  // Low-level storage read. Every user-facing path passes a verified digest.
  readSummary(sessionId, seq, expectedDigest, expectedSummaryDigest) {
    if (!Number.isSafeInteger(seq) || seq < 0) return null
    try {
      const raw = JSON.parse(readFileSync(this.summaryPath(sessionId, seq), 'utf8'))
      return raw?.schema === 1 && raw.sessionId === sessionId && raw.seq === seq
        && typeof raw.summary === 'string' && (expectedDigest === undefined || raw.historyDigest === expectedDigest)
        && (expectedSummaryDigest === undefined || summaryDigestFor(raw.summary) === expectedSummaryDigest) ? raw.summary : null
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

// Polling keys describe the verified response, not just its last write time.
// Two publications can share a millisecond; a detached Session can also
// invalidate selected rows without writing the on-disk index at all.
function recordsRevision(history) {
  const hash = createHash('sha256')
  for (const r of history.records) hash.update(JSON.stringify([r.seq, r.revision, r.historyDigest, r.status])).update('\n')
  return String(history.revision).padStart(16, '0') + ':' + hash.digest('base64url')
}
function currentRevision(memory) {
  if (!memory) return 0
  const hash = createHash('sha256').update(JSON.stringify([memory.historyDigest, memory.updatedAt, memory.generator, memory.summary]))
  return hash.digest('hex')
}

/**
 * Global read side for the compression tab. Live controllers provide the
 * in-memory fold; cold sessions fall back to the persisted metadata index.
 */
export class SlimHistoryService {
  constructor(directory, getDigests = () => undefined) {
    this.getDigests = getDigests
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
    // Never trust a sidecar in isolation. The durable log may have changed
    // while Slim was detached, or another plugin may project it differently.
    const digests = this.getDigests(sessionId)
    if (!digests) return { history: emptyHistory(sessionId), memory: null, live: false }
    const saved = this.store.load(sessionId)
    const history = interruptTransientForDisplay({ ...saved,
      records: saved.records.filter(r => matchesDigest(digests, r.seq, r.historyDigest)) })
    const m = this.stateStore.load(sessionId)?.memory
    return { history, memory: matchesDigest(digests, m?.coversThroughSeq, m?.historyDigest) ? m : null, live: false }
  }

  overview(sessionId) {
    const { history, memory, live } = this._read(sessionId)
    return {
      revision: recordsRevision(history),
      total: history.records.length,
      currentRevision: currentRevision(memory),
      active: history.records.some(record => TRANSIENT_STATUSES.has(record.status)),
      live,
    }
  }

  current(sessionId) {
    const { memory, live } = this._read(sessionId)
    return { memory: memoryView(memory), revision: currentRevision(memory), live }
  }

  records(sessionId) {
    const { history, live } = this._read(sessionId)
    return { records: history.records, total: history.records.length, revision: recordsRevision(history), live }
  }

  summary(sessionId, seq) {
    const { memory, history } = this._read(sessionId)
    if (memory?.coversThroughSeq === seq) return memory.summary
    const record = history.records.find(r => r.seq === seq && r.status === 'success')
    if (!record?.historyDigest || !record.summaryDigest) return null
    // The index and per-turn body are separate atomic files. A late old body
    // at a reused seq cannot match the validated new index.
    return this.store.readSummary(sessionId, seq, record.historyDigest, record.summaryDigest)
  }
}

/**
 * Best-effort fold of one controller's compression lifecycle. Writes are
 * serialized, and failure to record a view update never reaches compression.
 */
export class CompressionHistoryRecorder {
  constructor(store, sessionId, logger, getMemory = () => null, getDigests = () => new Map()) {
    this.store = store
    this.sessionId = sessionId
    this.logger = logger
    this.getMemory = getMemory
    this.getDigests = getDigests
    this.history = normalizeHistory(store.load(sessionId), sessionId)
    this.chain = Promise.resolve()
    this.disposed = false
    this.reconcile(this.getDigests())
    this._recoverStale()
  }

  snapshot() {
    const memory = this.getMemory()
    const digests = this.getDigests()
    this.reconcile(digests)
    return { history: this.history, memory: matchesDigest(digests, memory?.coversThroughSeq, memory?.historyDigest) ? memory : null }
  }

  reconcile(digests) {
    const invalid = this.history.records.filter(r => !matchesDigest(digests, r.seq, r.historyDigest))
    if (!invalid.length) return
    const removed = new Set(invalid.map(r => r.seq))
    this.history = { ...this.history, revision: this.history.revision + 1,
      records: this.history.records.filter(r => !removed.has(r.seq)) }
    // Hide synchronously; order deletion behind any in-flight old writes and
    // ahead of future writes for a replacement with the same target seq.
    this._enqueueSave(this.history, undefined, removed)
  }

  // At most one synchronous body read when a committed source is revoked.
  // The verified prefix, the successful index slot, and its exact body must
  // all agree. If it is missing or damaged, rebuild instead of guessing.
  checkpoint(digests, throughSeq) {
    const row = this.history.records.find(r => r.seq <= throughSeq && r.status === 'success' &&
      r.seq === r.coversThroughSeq && r.turn === r.coversThroughTurn && r.summaryDigest &&
      matchesDigest(digests, r.seq, r.historyDigest))
    if (!row) return null
    const summary = this.store.readSummary(this.sessionId, row.seq, row.historyDigest, row.summaryDigest)
    if (!summary?.trim()) return null
    return { coversThroughTurn: row.turn, coversThroughSeq: row.seq, summary,
      historyDigest: row.historyDigest, updatedAt: row.finishedAt ?? row.updatedAt, generator: row.generator }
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

  _enqueueSave(history, summary, removed = []) {
    const sessionId = this.sessionId
    const key = this.store.indexPath(sessionId)
    const previous = pendingHistoryWrites.get(key) ?? Promise.resolve()
    const write = previous.then(async () => {
      if (this.disposed) return
      for (const seq of removed) {
        try { await this.store.removeSummary(sessionId, seq) } catch (error) {
          this.logger?.warn?.('dsh-slim: could not remove invalid compression record: ' + String(error?.code ?? 'WRITE_FAILED'))
        }
      }
      if (summary && matchesDigest(this.getDigests(), summary.seq, summary.historyDigest)) {
        try {
          await this.store.saveSummary(sessionId, summary.seq, summary.summary, summary.historyDigest)
        } catch (error) {
          this.logger?.warn?.(`dsh-slim: could not save compression memory for turn: ${String(error)}`)
        }
      }
      await this.store.saveIndex(sessionId, history)
    }).catch((error) => {
      this.logger?.warn?.(`dsh-slim: could not save compression history: ${String(error)}`)
    })
    this.chain = write
    pendingHistoryWrites.set(key, write)
    void write.finally(() => { if (pendingHistoryWrites.get(key) === write) pendingHistoryWrites.delete(key) })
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
    const digests = this.getDigests()
    this.reconcile(digests)
    const historyDigest = digests.get(seq)
    if (!historyDigest) return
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
          turn, seq, historyDigest, status: 'waiting', reason, queuedAt: now, startedAt: null, updatedAt: now,
          finishedAt: null, durationMs: 0, activeStartedAt: null, attempts: 0,
          inputChars: null, outputChars: null, chunkCount: null, maxTokens: null,
          errorCode: null, errorMessage: null, coversThroughTurn: null, coversThroughSeq: null,
          memoryChars: null, revision,
        }
    this._write([...this.history.records.filter(item => item.seq !== seq), record], revision)
  }

  beginAttempt(turn, seq, reason, details = {}, now = Date.now()) {
    if (this.disposed || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)) return
    const digests = this.getDigests()
    this.reconcile(digests)
    const historyDigest = digests.get(seq)
    if (!historyDigest) return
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
          turn, seq, historyDigest, status: 'compressing', reason, queuedAt: now, startedAt: now, updatedAt: now,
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
      summaryDigest: summaryDigestFor(summary), generator: details.generator ?? null,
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
    this._enqueueSave(this.history, { seq, summary, historyDigest: existing.historyDigest })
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
