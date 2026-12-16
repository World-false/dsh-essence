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

  async save(sessionId, state) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const target = this.pathFor(sessionId)
    const temporary = join(this.directory, `.${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      await rename(temporary, target)
    } catch (error) {
      await handle.close().catch(() => {})
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }
}

/**
 * Fingerprint the exact raw-history prefix through one anchor event. DSH forks
 * and rewind children copy their inherited prefix verbatim, so a sidecar from
 * the parent remains valid through that prefix. Same seq/turn numbers on a
 * different branch no longer match and the stale memory is ignored.
 */
export function historyDigestFor(events, throughSeq) {
  const hash = createHash('sha256')
  for (let index = 0; index <= throughSeq; index += 1) {
    hash.update(JSON.stringify(events[index] ?? null))
    hash.update('\n')
  }
  return hash.digest('hex')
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
