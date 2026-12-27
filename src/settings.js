import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageDir } from './storage-dir.js'
import { renameAtomicSync } from './store.js'

export const DEFAULT_SLIM_SETTINGS = Object.freeze({
  enableSlimPtc: true,
  enableSlimStandard: true,
  compressionDelayTurns: 0,
  compressionMode: 'tools',
})

const SETTING_KEYS = ['enableSlimPtc', 'enableSlimStandard', 'compressionDelayTurns', 'compressionMode']

export function normalizeSlimSettings(input = {}) {
  const raw = input && typeof input === 'object' ? input : {}
  return {
    enableSlimPtc: typeof raw.enableSlimPtc === 'boolean' ? raw.enableSlimPtc : DEFAULT_SLIM_SETTINGS.enableSlimPtc,
    enableSlimStandard: typeof raw.enableSlimStandard === 'boolean' ? raw.enableSlimStandard : DEFAULT_SLIM_SETTINGS.enableSlimStandard,
    compressionDelayTurns: isValidDelay(raw.compressionDelayTurns)
      ? raw.compressionDelayTurns
      : DEFAULT_SLIM_SETTINGS.compressionDelayTurns,
    compressionMode: isValidCompressionMode(raw.compressionMode)
      ? raw.compressionMode
      : DEFAULT_SLIM_SETTINGS.compressionMode,
  }
}

export function resolveSettingsPath(ctx, config = {}) {
  return join(dirname(resolveStorageDir(ctx, config)), 'settings.json')
}

export function isValidDelay(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function isValidCompressionMode(value) {
  return value === 'tools' || value === 'text'
}

export class SlimSettingsStore {
  constructor(filePath, logger) {
    this.filePath = filePath
    this.logger = logger
    this.sessionDefaults = new WeakMap()
    this.current = this.#readFromDisk()
  }

  // A blank session may switch to Slim long after creation.
  captureSession(session) {
    if (!this.sessionDefaults.has(session)) {
      this.sessionDefaults.set(session, this.current.compressionDelayTurns)
    }
    return this.sessionDefaults.get(session)
  }

  #readFromDisk() {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      return normalizeSlimSettings(raw)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`dsh-slim: could not read settings from ${this.filePath}, using defaults: ${String(error)}`)
      }
      return { ...DEFAULT_SLIM_SETTINGS }
    }
  }

  #writeToDisk(settings) {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
      renameAtomicSync(tmp, this.filePath)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch {}
      throw error
    }
  }

  get() {
    return { ...this.current }
  }

  reload() {
    this.current = this.#readFromDisk()
    return this.get()
  }

  update(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      return { changed: false, settings: this.get() }
    }
    const next = { ...this.current }
    let changed = false
    for (const key of SETTING_KEYS) {
      const valid = key === 'compressionDelayTurns'
        ? isValidDelay(patch[key])
        : key === 'compressionMode'
          ? isValidCompressionMode(patch[key])
          : typeof patch[key] === 'boolean'
      if (valid && patch[key] !== next[key]) {
        next[key] = patch[key]
        changed = true
      }
    }
    if (!changed) return { changed: false, settings: this.get() }
    this.#writeToDisk(next)
    this.current = next
    return { changed: true, settings: this.get() }
  }
}
