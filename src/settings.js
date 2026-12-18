import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageDir } from './storage-dir.js'

export const DEFAULT_SLIM_SETTINGS = Object.freeze({
  enableSlimPtc: true,
  enableSlimStandard: true,
  delayCompressionByOneTurn: false,
})

const SETTING_KEYS = ['enableSlimPtc', 'enableSlimStandard', 'delayCompressionByOneTurn']

export function normalizeSlimSettings(input = {}) {
  const raw = input && typeof input === 'object' ? input : {}
  return {
    enableSlimPtc: typeof raw.enableSlimPtc === 'boolean' ? raw.enableSlimPtc : DEFAULT_SLIM_SETTINGS.enableSlimPtc,
    enableSlimStandard: typeof raw.enableSlimStandard === 'boolean' ? raw.enableSlimStandard : DEFAULT_SLIM_SETTINGS.enableSlimStandard,
    delayCompressionByOneTurn: typeof raw.delayCompressionByOneTurn === 'boolean'
      ? raw.delayCompressionByOneTurn
      : DEFAULT_SLIM_SETTINGS.delayCompressionByOneTurn,
  }
}

export function resolveSettingsPath(ctx, config = {}) {
  return join(dirname(resolveStorageDir(ctx, config)), 'settings.json')
}

export function isDelayCompressionEnabled(ctl) {
  const shared = ctl?.ctx?.get?.('slimSettings')?.get?.()
  if (typeof shared?.delayCompressionByOneTurn === 'boolean') {
    return shared.delayCompressionByOneTurn
  }
  return ctl?.config?.delayCompressionByOneTurn === true
}

export class SlimSettingsStore {
  constructor(filePath, logger) {
    this.filePath = filePath
    this.logger = logger
    this.listeners = new Set()
    this.current = this.#readFromDisk()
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
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
    renameSync(tmp, this.filePath)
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
      if (typeof patch[key] === 'boolean' && patch[key] !== next[key]) {
        next[key] = patch[key]
        changed = true
      }
    }
    if (!changed) return { changed: false, settings: this.get() }
    this.#writeToDisk(next)
    this.current = next
    const snapshot = this.get()
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch (error) {
        this.logger?.warn?.(`dsh-slim: settings listener failed: ${String(error)}`)
      }
    }
    return { changed: true, settings: snapshot }
  }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
