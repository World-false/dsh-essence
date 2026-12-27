import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildCompressionMaterial } from './history.js'

// Serialize atomic writes per file path so an older detached controller's
// in-flight write can never race with or overwrite a newer controller's save.
const pendingStateWrites = new Map()
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function renameAtomicSync(temporary, target, canPublish, maxAttempts = 8) {
  for (let attempt = 1; ; attempt += 1) {
    if (canPublish && !canPublish()) return false
    try {
      renameSync(temporary, target)
      return true
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt >= maxAttempts) throw error
      sleepSync(Math.min(100, 15 * attempt))
    }
  }
}

function sessionKey(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('hex')
}

export class SlimStore {
  constructor(directory) {
    this.directory = directory
  }

  pathFor(sessionId) {
    return join(this.directory, `${sessionKey(sessionId)}.json`)
  }

  load(sessionId) {
    try {
      const text = readFileSync(this.pathFor(sessionId), 'utf8')
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1 || parsed.sessionId !== sessionId) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  save(sessionId, state, canPublish) {
    const target = this.pathFor(sessionId)
    const previous = pendingStateWrites.get(target) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(async () => {
      if (canPublish && !canPublish()) return false
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      const temporary = join(dirname(target), `.slim-${randomUUID()}.tmp`)
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8')
        await handle.sync()
        await handle.close()
        if (canPublish && !canPublish()) {
          await rm(temporary, { force: true })
          return false
        }
        // Keep the publish gate and rename synchronous in the same turn so a
        // controller cannot be disposed or invalidated across an await gap.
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
    })
    pendingStateWrites.set(target, run)
    const release = () => {
      if (pendingStateWrites.get(target) === run) pendingStateWrites.delete(target)
    }
    // A discarded finally() would rethrow even when the caller handles the failure.
    void run.then(release, release)
    return run
  }

  delete(sessionId) {
    const target = this.pathFor(sessionId)
    const previous = pendingStateWrites.get(target) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(async () => {
      await rm(target, { force: true })
    })
    pendingStateWrites.set(target, run)
    const release = () => {
      if (pendingStateWrites.get(target) === run) pendingStateWrites.delete(target)
    }
    void run.then(release, release)
    return run
  }
}

/**
 * Cumulative provenance of the *effective* inputs, not the raw log prefix.
 * A replacement appended tomorrow can change turn 1. Hashing each turn's
 * ordered, actual compressor material also invalidates every dependent later
 * summary. Unrelated new messages, process restarts and forks with identical
 * inherited inputs leave earlier signatures alone. Never accept a v1 raw hash.
 */
const byEffectiveView = new WeakMap()
export function effectiveDigests(view) {
  const transcript = view?.transcript ?? view
  const cached = byEffectiveView.get(transcript)
  if (cached) return cached
  const digests = new Map()
  const hash = createHash('sha256').update('dsh-slim/native-material/v1\n')
  for (const round of transcript.closedRounds) {
    hash.update(JSON.stringify([round.turn, round.startSeq, round.endSeq])).update('\n')
    for (const fragment of buildCompressionMaterial([round])) {
      hash.update(JSON.stringify(fragment)).update('\n')
    }
    digests.set(round.endSeq, 'effective-v1:' + hash.copy().digest('hex'))
  }
  byEffectiveView.set(transcript, digests)
  return digests
}

/**
 * Per-round provenance of each closed round's effective material. Because
 * `effective.js` already retires any history lookup whose prefix changed, a
 * round's own material hash captures both edits inside the round and any
 * earlier retraction that invalidated a lookup used by this round.
 */
const roundDigestsByView = new WeakMap()
export function effectiveRoundDigests(view) {
  const transcript = view?.transcript ?? view
  const cached = roundDigestsByView.get(transcript)
  if (cached) return cached
  const map = new Map()
  for (const round of transcript.closedRounds) {
    const hash = createHash('sha256').update('dsh-slim/round-material/v1\n')
    hash.update(JSON.stringify([round.turn, round.startSeq, round.endSeq])).update('\n')
    for (const fragment of buildCompressionMaterial([round])) {
      hash.update(JSON.stringify(fragment)).update('\n')
    }
    map.set(round.endSeq, 'round-v1:' + hash.digest('hex'))
  }
  roundDigestsByView.set(transcript, map)
  return map
}

/**
 * Compute a provenance digest for an ordered contiguous slice of closed rounds.
 * Returns null if any seq is missing, out of order, or no longer contiguous in
 * `transcript.closedRounds`.
 */
export function computeRangeDigest(view, roundEndSeqs) {
  if (!Array.isArray(roundEndSeqs) || roundEndSeqs.length === 0) return null
  const transcript = view?.transcript ?? view
  const closed = transcript?.closedRounds ?? []
  if (closed.length === 0) return null
  const firstIdx = closed.findIndex(round => round.endSeq === roundEndSeqs[0])
  if (firstIdx < 0 || firstIdx + roundEndSeqs.length > closed.length) return null
  const roundDigests = effectiveRoundDigests(transcript)
  const hash = createHash('sha256').update('dsh-slim/range-material/v1\n')
  for (let i = 0; i < roundEndSeqs.length; i += 1) {
    const round = closed[firstIdx + i]
    if (!round || round.endSeq !== roundEndSeqs[i]) return null
    const digest = roundDigests.get(round.endSeq)
    if (!digest) return null
    hash.update(JSON.stringify([round.turn, round.endSeq, digest])).update('\n')
  }
  return 'range-v1:' + hash.digest('hex')
}

export function matchesRangeDigest(view, roundEndSeqs, rangeDigest) {
  if (typeof rangeDigest !== 'string' || !rangeDigest.startsWith('range-v1:')) return false
  return computeRangeDigest(view, roundEndSeqs) === rangeDigest
}

export function matchesDigest(digests, seq, digest) {
  return typeof digest === 'string' && digest.startsWith('effective-v1:') && digests?.get(seq) === digest
}

export function historyChangedError() {
  return Object.assign(new Error('有效历史已变化；过期的压缩结果不会发布'), { code: 'HISTORY_CHANGED' })
}

export function emptyState(sessionId) {
  return {
    schema: 1,
    sessionId,
    compaction: null,
    compactions: [],
    memory: null,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }
}
