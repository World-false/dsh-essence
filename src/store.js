import { buildCompressionMaterial } from './history.js'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Small, dependency-free sidecar store for Slim state. It deliberately stays
 * outside the Session log: the raw log and its UI projection remain untouched.
 * One JSON file per session, published with write + fsync + atomic rename.
 */
export class SlimStore {
  constructor(directory) {
    this.directory = directory
  }

  pathFor(sessionId) {
    const key = createHash('sha256').update(String(sessionId)).digest('hex')
    return join(this.directory, `${key}.json`)
  }

  /** Synchronous cold read used before an Agent's first request. Corrupt files behave as absent. */
  load(sessionId) {
    try {
      const value = JSON.parse(readFileSync(this.pathFor(sessionId), 'utf8'))
      if (value && typeof value === 'object' && value.schema === 1 && value.sessionId === sessionId) {
        return value
      }
    } catch {
      // Missing or damaged sidecar: the verbatim log is still authoritative.
    }
    return null
  }

  async save(sessionId, state, canPublish) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const target = this.pathFor(sessionId)
    const temporary = join(this.directory, `.${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      if (canPublish && !canPublish()) {
        await rm(temporary, { force: true })
        return false
      }
      await rename(temporary, target)
    } catch (error) {
      await handle.close().catch(() => {})
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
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
    memory: null,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }
}
