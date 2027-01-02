import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveStorageDir } from './storage-dir.js'
import { renameAtomicSync } from './store.js'

const PRESET_ID_PTC = 'slim'
const PRESET_ID_STANDARD = 'slim-standard'

export const REASONING_EFFORT_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export const COMPRESSION_REASONING_EFFORTS = Object.freeze(['default', 'follow', 'off', ...REASONING_EFFORT_LEVELS])
const COMPRESSION_REASONING_EFFORT_SET = new Set(COMPRESSION_REASONING_EFFORTS)

export const DEFAULT_SLIM_SETTINGS = Object.freeze({
  enableSlimPtc: true,
  enableSlimStandard: true,
  hiddenPresetIds: Object.freeze([]),
  compressionDelayTurns: 0,
  compressionMode: 'tools',
  compressionProvider: '',
  compressionModel: '',
  compressionReasoningEffort: 'default',
  useGitBashInFullAccess: false,
  includeCompactionInUsage: true,
})

function cloneSettings(settings) {
  return {
    enableSlimPtc: settings.enableSlimPtc,
    enableSlimStandard: settings.enableSlimStandard,
    hiddenPresetIds: [...settings.hiddenPresetIds],
    compressionDelayTurns: settings.compressionDelayTurns,
    compressionMode: settings.compressionMode,
    compressionProvider: typeof settings.compressionProvider === 'string' ? settings.compressionProvider : '',
    compressionModel: typeof settings.compressionModel === 'string' ? settings.compressionModel : '',
    compressionReasoningEffort: settings.compressionReasoningEffort,
    useGitBashInFullAccess: settings.useGitBashInFullAccess === true,
    includeCompactionInUsage: settings.includeCompactionInUsage !== false,
  }
}

export function hasPresetVisibilityPatch(patch) {
  if (!patch || typeof patch !== 'object') return false
  return Array.isArray(patch.hiddenPresetIds)
    || typeof patch.enableSlimPtc === 'boolean'
    || typeof patch.enableSlimStandard === 'boolean'
}

export function normalizeHiddenPresetIds(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function sameStringArray(a, b) {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

function syncPresetFieldsFromHidden(hiddenPresetIds) {
  const hidden = new Set(hiddenPresetIds)
  return {
    hiddenPresetIds,
    enableSlimPtc: !hidden.has(PRESET_ID_PTC),
    enableSlimStandard: !hidden.has(PRESET_ID_STANDARD),
  }
}

function setPresetHidden(hiddenPresetIds, presetId, shouldHide) {
  const next = normalizeHiddenPresetIds(hiddenPresetIds)
  const index = next.indexOf(presetId)
  if (shouldHide && index === -1) next.push(presetId)
  if (!shouldHide && index !== -1) next.splice(index, 1)
  return next
}

export function normalizeSlimSettings(input = {}) {
  const raw = input && typeof input === 'object' ? input : {}
  const legacyPtc = typeof raw.enableSlimPtc === 'boolean' ? raw.enableSlimPtc : DEFAULT_SLIM_SETTINGS.enableSlimPtc
  const legacyStandard = typeof raw.enableSlimStandard === 'boolean' ? raw.enableSlimStandard : DEFAULT_SLIM_SETTINGS.enableSlimStandard
  let hiddenPresetIds
  if (Array.isArray(raw.hiddenPresetIds)) {
    hiddenPresetIds = normalizeHiddenPresetIds(raw.hiddenPresetIds)
  } else {
    hiddenPresetIds = []
    if (!legacyPtc) hiddenPresetIds.push(PRESET_ID_PTC)
    if (!legacyStandard) hiddenPresetIds.push(PRESET_ID_STANDARD)
  }
  const compressionRoute = normalizeCompressionRouteFields(raw.compressionProvider, raw.compressionModel)
  return {
    ...syncPresetFieldsFromHidden(hiddenPresetIds),
    compressionDelayTurns: normalizeLoadedDelay(raw.compressionDelayTurns),
    compressionMode: isValidCompressionMode(raw.compressionMode)
      ? raw.compressionMode
      : DEFAULT_SLIM_SETTINGS.compressionMode,
    compressionProvider: compressionRoute.provider,
    compressionModel: compressionRoute.model,
    compressionReasoningEffort: isValidCompressionReasoningEffort(raw.compressionReasoningEffort)
      ? raw.compressionReasoningEffort
      : DEFAULT_SLIM_SETTINGS.compressionReasoningEffort,
    useGitBashInFullAccess: typeof raw.useGitBashInFullAccess === 'boolean'
      ? raw.useGitBashInFullAccess
      : DEFAULT_SLIM_SETTINGS.useGitBashInFullAccess,
    includeCompactionInUsage: typeof raw.includeCompactionInUsage === 'boolean'
      ? raw.includeCompactionInUsage
      : DEFAULT_SLIM_SETTINGS.includeCompactionInUsage,
  }
}

function trimmedRouteField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Loaded settings keep a route only as a complete pair; an incomplete value falls back to following the session. */
export function normalizeCompressionRouteFields(provider, model) {
  const normalizedProvider = trimmedRouteField(provider)
  const normalizedModel = trimmedRouteField(model)
  if (!normalizedProvider || !normalizedModel) return { provider: '', model: '' }
  return { provider: normalizedProvider, model: normalizedModel }
}

export function invalidCompressionRouteError(message) {
  const error = new Error(message)
  error.code = 'invalid-request'
  return error
}

export function resolveSettingsPath(ctx, config = {}) {
  return join(dirname(resolveStorageDir(ctx, config)), 'settings.json')
}

export const MAX_COMPRESSION_DELAY_TURNS = 100

export function isValidDelay(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_COMPRESSION_DELAY_TURNS
}

export function normalizeLoadedDelay(value) {
  if (isValidDelay(value)) return value
  if (Number.isSafeInteger(value) && value > MAX_COMPRESSION_DELAY_TURNS) return MAX_COMPRESSION_DELAY_TURNS
  return DEFAULT_SLIM_SETTINGS.compressionDelayTurns
}

export function isValidCompressionMode(value) {
  return value === 'tools' || value === 'text'
}

export function isValidCompressionReasoningEffort(value) {
  return typeof value === 'string' && COMPRESSION_REASONING_EFFORT_SET.has(value)
}

export class SlimSettingsStore {
  constructor(filePath, logger) {
    this.filePath = filePath
    this.logger = logger
    this.sessionDefaults = new WeakMap()
    this.listeners = new Set()
    this.current = this.#readFromDisk()
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  #notify(snapshot) {
    for (const listener of [...this.listeners]) {
      try {
        listener(cloneSettings(snapshot))
      } catch (error) {
        this.logger?.warn?.(`dsh-slim: settings listener failed: ${String(error)}`)
      }
    }
  }

  // A blank session may switch to Slim long after creation.
  captureSession(session) {
    if (!this.sessionDefaults.has(session)) {
      this.sessionDefaults.set(session, this.current.compressionDelayTurns)
    }
    return this.sessionDefaults.get(session)
  }

  #backupCorruptFile() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${this.filePath}.corrupt-${stamp}`
    try {
      renameAtomicSync(this.filePath, backup)
      this.logger?.warn?.(`dsh-slim: backed up unreadable settings file to ${backup}`)
    } catch (renameError) {
      const fallback = `${this.filePath}.corrupt`
      try {
        copyFileSync(this.filePath, fallback)
        this.logger?.warn?.(`dsh-slim: copied unreadable settings file to ${fallback}`)
      } catch (copyError) {
        this.logger?.warn?.(`dsh-slim: could not back up unreadable settings file ${this.filePath}: ${String(copyError ?? renameError)}`)
      }
    }
  }

  #readFromDisk() {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      return normalizeSlimSettings(raw)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`dsh-slim: could not read settings from ${this.filePath}, using defaults: ${String(error)}`)
        if (error instanceof SyntaxError) {
          this.#backupCorruptFile()
        }
      }
      return cloneSettings(DEFAULT_SLIM_SETTINGS)
    }
  }

  #writeToDisk(settings) {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    const payload = JSON.stringify(settings, null, 2) + '\n'
    let fd = null
    try {
      fd = openSync(tmp, 'wx', 0o600)
      writeFileSync(fd, payload, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameAtomicSync(tmp, this.filePath)
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
      try { rmSync(tmp, { force: true }) } catch {}
      throw error
    }
  }

  get() {
    return cloneSettings(this.current)
  }

  reload() {
    this.current = this.#readFromDisk()
    return this.get()
  }

  update(patch = {}, options = {}) {
    if (!patch || typeof patch !== 'object') {
      return { changed: false, settings: this.get() }
    }
    let nextHidden = Array.isArray(patch.hiddenPresetIds)
      ? normalizeHiddenPresetIds(patch.hiddenPresetIds)
      : [...this.current.hiddenPresetIds]
    if (typeof patch.enableSlimPtc === 'boolean') {
      nextHidden = setPresetHidden(nextHidden, PRESET_ID_PTC, !patch.enableSlimPtc)
    }
    if (typeof patch.enableSlimStandard === 'boolean') {
      nextHidden = setPresetHidden(nextHidden, PRESET_ID_STANDARD, !patch.enableSlimStandard)
    }
    const next = {
      ...cloneSettings(this.current),
      ...syncPresetFieldsFromHidden(nextHidden),
    }
    let changed = !sameStringArray(next.hiddenPresetIds, this.current.hiddenPresetIds)
      || next.enableSlimPtc !== this.current.enableSlimPtc
      || next.enableSlimStandard !== this.current.enableSlimStandard
    if (isValidDelay(patch.compressionDelayTurns) && patch.compressionDelayTurns !== next.compressionDelayTurns) {
      next.compressionDelayTurns = patch.compressionDelayTurns
      changed = true
    }
    if (isValidCompressionMode(patch.compressionMode) && patch.compressionMode !== next.compressionMode) {
      next.compressionMode = patch.compressionMode
      changed = true
    }
    const hasProvider = Object.prototype.hasOwnProperty.call(patch, 'compressionProvider')
    const hasModel = Object.prototype.hasOwnProperty.call(patch, 'compressionModel')
    if (hasProvider || hasModel) {
      if (!hasProvider || !hasModel) {
        throw invalidCompressionRouteError('自动压缩服务商与模型必须同时设置：只传其中一个无效，请同时传入 compressionProvider 与 compressionModel')
      }
      if (typeof patch.compressionProvider !== 'string' || typeof patch.compressionModel !== 'string') {
        throw invalidCompressionRouteError('自动压缩服务商与模型必须是字符串')
      }
      const provider = patch.compressionProvider.trim()
      const model = patch.compressionModel.trim()
      if (Boolean(provider) !== Boolean(model)) {
        throw invalidCompressionRouteError('自动压缩服务商与模型必须同时填写或同时留空（留空表示跟随当前会话）')
      }
      if (provider !== next.compressionProvider || model !== next.compressionModel) {
        next.compressionProvider = provider
        next.compressionModel = model
        changed = true
      }
    }
    if (isValidCompressionReasoningEffort(patch.compressionReasoningEffort)
      && patch.compressionReasoningEffort !== next.compressionReasoningEffort) {
      next.compressionReasoningEffort = patch.compressionReasoningEffort
      changed = true
    }
    if (typeof patch.useGitBashInFullAccess === 'boolean' && patch.useGitBashInFullAccess !== next.useGitBashInFullAccess) {
      next.useGitBashInFullAccess = patch.useGitBashInFullAccess
      changed = true
    }
    if (typeof patch.includeCompactionInUsage === 'boolean' && patch.includeCompactionInUsage !== next.includeCompactionInUsage) {
      next.includeCompactionInUsage = patch.includeCompactionInUsage
      changed = true
    }
    if (typeof options?.validate === 'function') {
      options.validate(cloneSettings(next), cloneSettings(this.current))
    }
    if (!changed) return { changed: false, settings: this.get() }
    this.#writeToDisk(next)
    this.current = next
    this.#notify(next)
    return { changed: true, settings: this.get() }
  }
}
