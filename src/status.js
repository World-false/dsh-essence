// One host-wide, transient wait indicator, settings store, compaction bridge, and preset visibility filter.
export const name = 'dsh-slim-status'
import { SlimHistoryService } from './compression-history.js'
import { resolveStorageDir } from './storage-dir.js'
import { captureEffective, hasNativeSource } from './effective.js'
import { effectiveDigests } from './store.js'
import { hasPresetVisibilityPatch, resolveSettingsPath, SlimSettingsStore } from './settings.js'
import { createGitBashDetector } from './git-bash.js'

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
        return { ok: true, value: settings.get() }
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
          return { ok: true, value: result.settings }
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
            return {
              ok: true,
              value: bridge.generate({
                groups: Array.isArray(payload?.groups) ? payload.groups : undefined,
                selectAll: payload?.selectAll === true,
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
