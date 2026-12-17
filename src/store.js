import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildCompressionMaterial } from './history.js'

// Serialize atomic writes per file path so an older detached controller's
// in-flight write can never race with or overwrite a newer controller's save.
const pendingStateWrites = new Map()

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
        renameSync(temporary, target)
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

  async delete(sessionId) {
    await rm(this.pathFor(sessionId), { force: true })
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
    compaction: null,
    memory: null,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }
}
