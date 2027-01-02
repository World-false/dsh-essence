// One host-wide, transient wait indicator, settings store, compaction bridge, and preset visibility filter.
export const name = 'dsh-slim-status'
import { SlimHistoryService } from './compression-history.js'
import { resolveStorageDir } from './storage-dir.js'
import { captureEffective, hasNativeSource } from './effective.js'
import { effectiveDigests } from './store.js'
import { hasPresetVisibilityPatch, resolveSettingsPath, SlimSettingsStore } from './settings.js'
import { createGitBashDetector } from './git-bash.js'
import { staticCompressionRoute } from './compression.js'

function failureMessage(error) {
  if (error && typeof error.message === 'string' && error.message.trim().length > 0) return error.message.trim()
  return String(error ?? 'unknown error')
}

function reasoningSummaryOf(info) {
  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
  if (efforts.length === 0) return undefined
  const normalized = []
  for (const item of efforts) {
    const id = typeof item === 'string'
      ? item.trim()
      : (typeof item?.id === 'string' ? item.id.trim() : '')
    if (!id) continue
    const entry = { id }
    if (item && typeof item === 'object') {
      if (typeof item.name === 'string' && item.name.trim()) entry.name = item.name.trim()
      if (typeof item.description === 'string' && item.description.trim()) entry.description = item.description.trim()
    }
    normalized.push(entry)
  }
  if (normalized.length === 0) return undefined
  const summary = { efforts: normalized }
  if (typeof info.reasoning.defaultEffort === 'string' && info.reasoning.defaultEffort.trim()) {
    summary.defaultEffort = info.reasoning.defaultEffort.trim()
  }
  return summary
}

/**
 * Aggregate the host model catalog for the settings/dialog model pickers.
 * A provider or single-model failure is recorded in `failures` and never
 * aborts the whole listing; without an llm service the catalog is empty.
 */
export async function buildModelCatalog(llm, signal) {
  const empty = { groups: [], failures: [] }
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return empty
  const failures = []
  let rawProviders
  try {
    rawProviders = await llm.listProviders()
  } catch (error) {
    failures.push({ message: failureMessage(error) })
    return { groups: [], failures }
  }
  const providers = []
  const seenProviders = new Set()
  for (const item of Array.isArray(rawProviders) ? rawProviders : []) {
    const id = typeof item === 'string' ? item.trim()
      : (typeof item?.id === 'string' ? item.id.trim() : '')
    if (!id || seenProviders.has(id)) continue
    seenProviders.add(id)
    const name = item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()
      ? item.name.trim() : id
    providers.push({ id, name })
  }
  const groups = []
  for (const provider of providers) {
    let rawModels
    try {
      rawModels = await llm.listModels(provider.id)
    } catch (error) {
      failures.push({ provider: provider.id, message: failureMessage(error) })
      continue
    }
    const bases = []
    const seenModels = new Set()
    for (const item of Array.isArray(rawModels) ? rawModels : []) {
      const id = typeof item === 'string' ? item.trim()
        : (typeof item?.id === 'string' ? item.id.trim() : '')
      if (!id || seenModels.has(id)) continue
      seenModels.add(id)
      const entry = {
        id,
        name: item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()
          ? item.name.trim() : id,
      }
      if (item && typeof item === 'object' && typeof item.description === 'string' && item.description.trim()) {
        entry.description = item.description.trim()
      }
      bases.push(entry)
    }
    const settled = typeof llm.resolveModelInfo === 'function'
      ? await Promise.allSettled(bases.map(base => Promise.resolve().then(() => llm.resolveModelInfo(provider.id, base.id, signal))))
      : bases.map(() => ({ status: 'rejected', reason: new Error('llm.resolveModelInfo unavailable') }))
    const models = bases.map((base, index) => {
      const outcome = settled[index]
      if (outcome?.status !== 'fulfilled') {
        failures.push({ provider: provider.id, model: base.id, message: failureMessage(outcome?.reason) })
        return { ...base, reasoningUnknown: true }
      }
      const reasoning = reasoningSummaryOf(outcome.value)
      return reasoning ? { ...base, reasoning } : base
    })
    groups.push({ id: provider.id, name: provider.name, models })
  }
  return { groups, failures }
}

function parseModelOverride(payload) {
  const value = payload?.modelOverride
  if (value === undefined) return { ok: true, value: undefined }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: failure('invalid-request', '模型覆盖参数格式无效') }
  }
  if (value.mode === 'follow') {
    if ('provider' in value || 'model' in value) {
      return { ok: false, error: failure('invalid-request', '跟随当前会话模式不能同时携带 provider/model') }
    }
    return { ok: true, value: { mode: 'follow' } }
  }
  if (value.mode !== 'custom') return { ok: false, error: failure('invalid-request', '模型覆盖模式必须是 follow 或 custom') }
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return { ok: false, error: failure('invalid-request', '自定义压缩模型必须同时包含 provider 与 model') }
  return { ok: true, value: { mode: 'custom', provider, model } }
}

const VALID_REASONING_OVERRIDES = new Set(['default', 'follow', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function parseReasoningEffortOverride(payload) {
  const value = payload?.reasoningEffortOverride
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string' || !VALID_REASONING_OVERRIDES.has(value)) {
    return { ok: false, error: failure('invalid-request', '思考努力程度覆盖值无效') }
  }
  return { ok: true, value }
}

export function apply(ctx, config = {}) {
  const waiting = new Map()
  ctx.provide('slimWaitStatus', {
    begin(sessionId, turn) {
      const entry = { turn }
      waiting.set(sessionId, entry)
      return () => {
        if (waiting.get(sessionId) === entry) waiting.delete(sessionId)
      }
    },
  })

  const compactControllers = new Map()
  ctx.provide('slimCompactBridge', {
    register(sessionId, handlers) {
      compactControllers.set(sessionId, handlers)
      return () => {
        if (compactControllers.get(sessionId) === handlers) compactControllers.delete(sessionId)
      }
    },
    get(sessionId) {
      return compactControllers.get(sessionId) ?? null
    },
  })

  const settings = new SlimSettingsStore(resolveSettingsPath(ctx, {}), ctx.logger)
  const shellRefreshListeners = new Set()
  settings.onShellRefresh = (listener) => {
    if (typeof listener !== 'function') return () => {}
    shellRefreshListeners.add(listener)
    return () => { shellRefreshListeners.delete(listener) }
  }
  ctx.provide('slimSettings', settings)
  ctx.on('session/created', session => { settings.captureSession(session) }, { global: true })

  const shellDetector = config?.shellDetector ?? createGitBashDetector()

  let readRawPresets = null
  // Filter hidden presets from the new-session preset picker without
  // unregistering them from agentPresets.definitions, so existing sessions
  // created with those presets continue to open and run normally.
  ctx.inject(['agentPresets'], presetsCtx => {
    const presets = presetsCtx.agentPresets
    if (typeof presets?.remoteExportList !== 'function') return
    const original = presets.remoteExportList
    const reader = () => original.call(presets)
    readRawPresets = reader
    const wrapped = async function (...args) {
      const result = await original.apply(this, args)
      const hidden = new Set(settings.get().hiddenPresetIds)
      if (Array.isArray(result)) return filterVisiblePresets(result, hidden)
      if (result && Array.isArray(result.presets)) {
        return { ...result, presets: filterVisiblePresets(result.presets, hidden) }
      }
      return result
    }
    presets.remoteExportList = wrapped
    presetsCtx.effect(() => () => {
      if (presets.remoteExportList === wrapped) presets.remoteExportList = original
      if (readRawPresets === reader) readRawPresets = null
    }, 'dsh-slim.preset-visibility')
  })

  const DEFAULT_PROGRAM_TOOL_NAME = 'run_code'
  let defaultProgramToolName = DEFAULT_PROGRAM_TOOL_NAME
  // Global registrations are kept per source (preset instance) so a preset
  // still using the default name cannot clobber another preset's custom
  // name while both are mounted, yet the same source can later switch back
  // to the default name and be honored.
  const globalProgramToolNames = new Map()
  let programToolNameSeq = 0
  const deriveDefaultProgramToolName = () => {
    let best = null
    for (const entry of globalProgramToolNames.values()) {
      if (entry.toolName === DEFAULT_PROGRAM_TOOL_NAME) continue
      if (!best || entry.seq > best.seq) best = entry
    }
    defaultProgramToolName = best ? best.toolName : DEFAULT_PROGRAM_TOOL_NAME
  }
  const sessionProgramToolNames = new Map()
  const programToolNameFor = sessionId => sessionProgramToolNames.get(sessionId) ?? defaultProgramToolName
  const captureForHistory = session => captureEffective(
    session,
    programToolNameFor(session?.id),
    hasNativeSource(session) ? undefined : session.deriveMessages(),
  )
  const history = new SlimHistoryService(
    resolveStorageDir(ctx, {}),
    sessionId => {
      const session = ctx.get?.('sessions')?.get?.(sessionId)
      return session ? effectiveDigests(captureForHistory(session).transcript) : undefined
    },
    sessionId => {
      const session = ctx.get?.('sessions')?.get?.(sessionId)
      return session ? captureForHistory(session).transcript : undefined
    },
    () => undefined,
  )
  history.setProgramToolName = (toolName, sessionId, sourceKey) => {
    const normalized = typeof toolName === 'string' && toolName.trim() ? toolName.trim() : ''
    if (!normalized) return
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      sessionProgramToolNames.set(sessionId, normalized)
      return
    }
    const source = typeof sourceKey === 'string' && sourceKey.trim() ? sourceKey.trim() : ''
    globalProgramToolNames.set(source, { toolName: normalized, seq: ++programToolNameSeq })
    deriveDefaultProgramToolName()
  }
  history.getProgramToolName = (sessionId) => programToolNameFor(sessionId)
  // Effective static-config fallback route, reported alongside the
  // persisted settings by both getSettings and updateSettings so the
  // client's normalize never strips it on save. Not persisted.
  const staticRouteFields = () => {
    let staticRoute = null
    try { staticRoute = staticCompressionRoute(config) } catch { staticRoute = null }
    return {
      staticCompressionRoute: staticRoute
        ? { provider: staticRoute.provider, model: staticRoute.model }
        : null,
      hasStaticCompressionRoute: Boolean(staticRoute),
    }
  }
  history.clearProgramToolName = (sourceKey) => {
    const source = typeof sourceKey === 'string' && sourceKey.trim() ? sourceKey.trim() : ''
    if (!globalProgramToolNames.delete(source)) return
    deriveDefaultProgramToolName()
  }
  ctx.provide('slimHistory', history)

  // Headless SDK profiles have no web channel.
  ctx.inject(['connection', 'webServer'], web => {
    web.connection.rpc.handle('/dsh-slim', async (method, payload, signal, peer) => {
      const owner = peer?.principal?.kind === 'owner'
      if (method === 'waiting') {
        const active = owner && typeof payload?.sessionId === 'string' && Number.isSafeInteger(payload.turn)
          && waiting.get(payload.sessionId)?.turn === payload.turn
        return { ok: true, value: active }
      }
      if (!owner) return failure('forbidden', '仅会话所有者可以查看或修改 Essence 设置与压缩记录')
      if (method === 'getSettings') {
        const value = settings.get()
        // Report the effective static-config fallback so the settings page
        // and the compaction dialog can say "old static config in effect"
        // instead of misleadingly showing "follow current session" when
        // the settings-page route is blank. Not persisted in settings.json.
        return { ok: true, value: { ...value, ...staticRouteFields() } }
      }
      if (method === 'listModels') {
        let llm
        try { llm = ctx.get?.('llm') } catch { llm = undefined }
        return { ok: true, value: await buildModelCatalog(llm, signal) }
      }
      if (method === 'getShellInfo') {
        const isWindows = process.platform === 'win32'
        const refresh = payload?.refresh === true
        if (refresh) {
          for (const listener of [...shellRefreshListeners]) {
            try { listener() } catch (error) {
              ctx.logger?.warn?.(`dsh-slim: shell refresh listener failed: ${String(error)}`)
            }
          }
        }
        const gitBash = await shellDetector.detectInfo({ refresh })
        return {
          ok: true,
          value: {
            platform: process.platform,
            isWindows,
            gitBash: {
              available: gitBash.available,
              path: gitBash.path,
              kind: gitBash.kind,
              reason: gitBash.reason,
            },
          },
        }
      }
      if (method === 'listPresets') {
        if (!readRawPresets) return { ok: true, value: { presets: [] } }
        try {
          const result = await readRawPresets()
          const rows = extractPresetRows(result)
          return { ok: true, value: { presets: rows.map(normalizePresetEntry).filter(Boolean) } }
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: could not list presets: ${String(error)}`)
          return failure('internal', '读取预设列表失败')
        }
      }
      if (method === 'updateSettings') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return failure('invalid-request', '设置参数格式无效')
        }
        let presetRows = null
        if (hasPresetVisibilityPatch(payload) && readRawPresets) {
          try {
            const rows = extractPresetRows(await readRawPresets())
            if (rows.length > 0) presetRows = rows
          } catch (error) {
            ctx.logger?.warn?.(`dsh-slim: could not inspect presets before updating settings: ${String(error)}`)
          }
        }
        try {
          // Keep reading latest settings, validating visibility, and writing synchronous with no await gap.
          const result = settings.update(payload, presetRows ? {
            validate(next) {
              if (countVisiblePresets(presetRows, next.hiddenPresetIds) === 0) {
                const err = new Error('至少需要保留一个可见预设，无法隐藏全部预设')
                err.code = 'invalid-request'
                throw err
              }
            },
          } : undefined)
          // Same static-fallback fields as getSettings: the client feeds
          // this response through normalizeClientSettings, which would
          // otherwise reset a missing static route to null/false and make
          // the settings-page fallback note vanish until the next reload.
          return { ok: true, value: { ...result.settings, ...staticRouteFields() } }
        } catch (error) {
          if (error?.code === 'invalid-request') {
            return failure('invalid-request', error.message)
          }
          ctx.logger?.warn?.(`dsh-slim: could not save settings: ${String(error)}`)
          return failure('internal', '保存 Essence 设置失败')
        }
      }
      const sessionId = typeof payload?.sessionId === 'string' && payload.sessionId.length > 0
        ? payload.sessionId : null
      if (!sessionId) return failure('invalid-request', '缺少 sessionId')
      try {
        switch (method) {
          case 'compressionOverview':
            return { ok: true, value: history.overview(sessionId) }
          case 'compressionCurrent':
            return { ok: true, value: history.current(sessionId) }
          case 'compressionContext':
            return { ok: true, value: history.context(sessionId) }
          case 'compressionRecords':
            return { ok: true, value: history.records(sessionId) }
          case 'compressionUsage':
            return { ok: true, value: history.compressionUsage(sessionId) }
          case 'compressionSummary': {
            if (!Number.isSafeInteger(payload?.seq) || payload.seq < 0) {
              return failure('invalid-request', 'seq 必须是非负整数')
            }
            const kind = payload?.kind === 'active' ? 'active' : 'auto'
            const recordId = typeof payload?.recordId === 'string' && payload.recordId.length > 0 ? payload.recordId : null
            return { ok: true, value: { summary: history.summary(sessionId, payload.seq, kind, recordId) } }
          }
          case 'compressionNotice':
            return { ok: true, value: { notice: history.failureNotice(sessionId) } }
          case 'dismissCompressionNotice': {
            if (typeof payload?.id !== 'string' || payload.id.length === 0) {
              return failure('invalid-request', '缺少提醒 id')
            }
            history.dismissNotice(sessionId, payload.id)
            return { ok: true, value: true }
          }
          case 'compactInspect': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设，无法打开 Essence 主动压缩')
            return { ok: true, value: bridge.inspect() }
          }
          case 'compactGenerate': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设，无法执行主动压缩')
            const modelOverride = parseModelOverride(payload)
            if (!modelOverride.ok) return modelOverride.error
            const reasoningEffortOverride = parseReasoningEffortOverride(payload)
            if (!reasoningEffortOverride.ok) return reasoningEffortOverride.error
            return {
              ok: true,
              value: bridge.generate({
                groups: Array.isArray(payload?.groups) ? payload.groups : undefined,
                selectAll: payload?.selectAll === true,
                modelOverride: modelOverride.value,
                reasoningEffortOverride: reasoningEffortOverride.value,
              }),
            }
          }
          case 'compactProgress': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设')
            if (typeof payload?.previewId !== 'string' || !payload.previewId) {
              return failure('invalid-request', '缺少 previewId')
            }
            return { ok: true, value: bridge.progress(payload.previewId) }
          }
          case 'compactCancel': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设')
            if (typeof payload?.previewId !== 'string' || !payload.previewId) {
              return failure('invalid-request', '缺少 previewId')
            }
            return { ok: true, value: bridge.cancel(payload.previewId) }
          }
          case 'compactDiscard': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设')
            if (typeof payload?.previewId !== 'string' || !payload.previewId) {
              return failure('invalid-request', '缺少 previewId')
            }
            return { ok: true, value: bridge.discard(payload.previewId) }
          }
          case 'compactCommit': {
            const bridge = compactControllers.get(sessionId)
            if (!bridge) return failure('not-slim', '当前会话未启用 Essence 预设')
            if (typeof payload?.previewId !== 'string' || !payload.previewId) {
              return failure('invalid-request', '缺少 previewId')
            }
            const selectedGroupIds = Array.isArray(payload?.selectedGroupIds) ? payload.selectedGroupIds : []
            return { ok: true, value: await bridge.commit({ previewId: payload.previewId, selectedGroupIds }) }
          }
          default:
            return failure('not-found', '未知的压缩记录方法')
        }
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'internal'
        const message = typeof error?.message === 'string' && error.message.trim().length > 0
          ? error.message.trim()
          : '处理 Essence 压缩请求失败'
        if (code === 'internal') {
          ctx.logger?.warn?.(`dsh-slim: RPC ${method} failed: ${String(error)}`)
        }
        return failure(code, message)
      }
    })
  })
}

function extractPresetRows(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.presets)) return result.presets
  return []
}

function isPresetVisible(item, hiddenSet) {
  return typeof item?.id !== 'string' || !item.id || !hiddenSet.has(item.id)
}

function countVisiblePresets(rows, hiddenPresetIds) {
  const hidden = new Set(hiddenPresetIds)
  return rows.filter(item => isPresetVisible(item, hidden)).length
}

function filterVisiblePresets(rows, hiddenSet) {
  const visible = rows.filter(item => isPresetVisible(item, hiddenSet))
  if (rows.length > 0 && visible.length === 0) {
    const fallback = rows.find(item => item?.isDefault === true) ?? rows[0]
    return [fallback]
  }
  return visible
}

function normalizePresetEntry(item) {
  if (!item || typeof item.id !== 'string') return null
  const id = item.id.trim()
  if (!id) return null
  const entry = {
    id,
    isDefault: item.isDefault === true,
  }
  if (typeof item.name === 'string') entry.name = item.name
  if (typeof item.description === 'string') entry.description = item.description
  if (typeof item.order === 'number' && Number.isFinite(item.order)) entry.order = item.order
  if (item.broken !== undefined && item.broken !== null && item.broken !== false && item.broken !== '') {
    entry.broken = typeof item.broken === 'string' ? item.broken : String(item.broken)
  }
  return entry
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}
