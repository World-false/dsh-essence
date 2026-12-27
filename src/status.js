// One host-wide, transient wait indicator, settings store, compaction bridge, and preset visibility filter.
export const name = 'dsh-slim-status'
import { SlimHistoryService } from './compression-history.js'
import { resolveStorageDir } from './storage-dir.js'
import { captureEffective, hasNativeSource } from './effective.js'
import { effectiveDigests } from './store.js'
import { resolveSettingsPath, SlimSettingsStore } from './settings.js'

export function apply(ctx) {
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
  ctx.provide('slimSettings', settings)
  ctx.on('session/created', session => { settings.captureSession(session) }, { global: true })

  // Filter disabled Slim presets from the new-session preset picker without
  // unregistering them from agentPresets.definitions, so existing sessions
  // created with those presets continue to open and run normally.
  ctx.inject(['agentPresets'], presetsCtx => {
    const presets = presetsCtx.agentPresets
    if (typeof presets?.remoteExportList !== 'function') return
    const original = presets.remoteExportList
    const isPresetVisible = (item, current) => {
      if (item?.id === 'slim') return current.enableSlimPtc
      if (item?.id === 'slim-standard') return current.enableSlimStandard
      return true
    }
    const wrapped = async function (...args) {
      const result = await original.apply(this, args)
      const current = settings.get()
      if (Array.isArray(result)) return result.filter(item => isPresetVisible(item, current))
      if (result && Array.isArray(result.presets)) {
        return { ...result, presets: result.presets.filter(item => isPresetVisible(item, current)) }
      }
      return result
    }
    presets.remoteExportList = wrapped
    presetsCtx.effect(() => () => {
      if (presets.remoteExportList === wrapped) presets.remoteExportList = original
    }, 'dsh-slim.preset-visibility')
  })

  let defaultProgramToolName = 'run_code'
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
  )
  history.setProgramToolName = (toolName, sessionId) => {
    const normalized = typeof toolName === 'string' && toolName.trim() ? toolName.trim() : ''
    if (!normalized) return
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      sessionProgramToolNames.set(sessionId, normalized)
    } else if (normalized !== 'run_code' || defaultProgramToolName === 'run_code') {
      defaultProgramToolName = normalized
    }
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
      if (method === 'updateSettings') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return failure('invalid-request', '设置参数格式无效')
        }
        try {
          const result = settings.update(payload)
          return { ok: true, value: result.settings }
        } catch (error) {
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

function failure(code, message) {
  return { ok: false, error: { code, message } }
}
