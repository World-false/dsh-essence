import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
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

export const MAX_CORRUPT_BACKUPS_PER_SESSION = 3

export class SlimStore {
  constructor(directory, logger = null, options = {}) {
    this.directory = directory
    this.logger = logger
    this.maxCorruptBackups = Number.isSafeInteger(options?.maxCorruptBackups) && options.maxCorruptBackups >= 0
      ? options.maxCorruptBackups
      : MAX_CORRUPT_BACKUPS_PER_SESSION
  }

  pathFor(sessionId) {
    return join(this.directory, `${sessionKey(sessionId)}.json`)
  }

  #pruneCorruptBackups(path) {
    const dir = dirname(path)
    const prefix = `${basename(path)}.corrupt-`
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    const backups = names
      .filter(name => name.startsWith(prefix))
      .map(name => {
        let mtime = 0
        try { mtime = statSync(join(dir, name)).mtimeMs } catch {}
        return { name, mtime }
      })
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
    while (backups.length > this.maxCorruptBackups) {
      const oldest = backups.shift()
      try { rmSync(join(dir, oldest.name), { force: true }) } catch {}
    }
  }

  // Move a corrupt original aside (settings-style `.corrupt-*` name, capped
  // per session file). Only invoked on explicit attach-time loads
  // (backupOnCorrupt); renaming then means later loads observe ENOENT
  // instead of manufacturing a fresh backup every time.
  #backupCorruptFile(path) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${path}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`
    try {
      renameAtomicSync(path, backup)
      this.logger?.warn?.(`dsh-slim: backed up unreadable session state file to ${backup}`)
    } catch (renameError) {
      const fallback = `${path}.corrupt`
      try {
        copyFileSync(path, fallback)
        this.logger?.warn?.(`dsh-slim: copied unreadable session state file to ${fallback}`)
        return
      } catch (copyError) {
        this.logger?.warn?.(`dsh-slim: could not back up unreadable session state file ${path}: ${String(copyError ?? renameError)}`)
        return
      }
    }
    this.#pruneCorruptBackups(path)
  }

  /**
   * Load with an explicit outcome so callers (seeded-child inheritance) can
   * tell "no file yet" from "file exists but is damaged": status is
   * 'ok' | 'missing' (ENOENT, silent) | 'corrupt' (parse/structure/IO error,
   * logged). Backing up (renaming the damaged original aside) is a write
   * side effect, so it happens ONLY when the caller explicitly passes
   * `backupOnCorrupt: true` — i.e. when attachAgent is taking over that
   * session's own state file. Read-only queries (load(), history panel,
   * reading a parent for inheritance) must never rename the file: doing so
   * would turn a damaged seeded child into a seemingly "missing" one and
   * let it wrongly inherit the parent state on the next attach.
   */
  loadDetailed(sessionId, { backupOnCorrupt = false } = {}) {
    const path = this.pathFor(sessionId)
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: null, status: 'missing' }
      this.logger?.warn?.(`dsh-slim: could not read session state from ${path}, ignoring it: ${String(error)}`)
      return { state: null, status: 'corrupt', error }
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      this.logger?.warn?.(`dsh-slim: could not parse session state from ${path}, ignoring it: ${String(error)}`)
      if (backupOnCorrupt && (error instanceof SyntaxError || error?.name === 'SyntaxError')) this.#backupCorruptFile(path)
      return { state: null, status: 'corrupt', error }
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1 || parsed.sessionId !== sessionId) {
      this.logger?.warn?.(`dsh-slim: session state in ${path} has an invalid structure, ignoring it`)
      if (backupOnCorrupt) this.#backupCorruptFile(path)
      return { state: null, status: 'corrupt' }
    }
    return { state: parsed, status: 'ok' }
  }

  // Read-only by default: never renames/backs up a damaged file.
  load(sessionId, options) {
    return this.loadDetailed(sessionId, options).state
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
