// One host-wide, transient wait indicator, settings store, and preset visibility filter.
export const name = 'dsh-slim-status'
import { SlimHistoryService } from './compression-history.js'
import { resolveStorageDir } from './storage-dir.js'
import { captureEffective } from './effective.js'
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

  const settings = new SlimSettingsStore(resolveSettingsPath(ctx, {}), ctx.logger)
  ctx.provide('slimSettings', settings)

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

  const history = new SlimHistoryService(resolveStorageDir(ctx, {}), sessionId => {
    const session = ctx.get?.('sessions')?.get?.(sessionId)
    // An unopened session has no authoritative projection. Don't display an
    // unchecked sidecar merely because a file exists for this id.
    return session ? effectiveDigests(captureEffective(session, undefined, session.deriveMessages()).transcript) : undefined
  })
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
      if (!owner) return failure('forbidden', '仅会话所有者可以查看或修改 Slim 设置与压缩记录')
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
          return failure('internal', '保存 Slim 设置失败')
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
          case 'compressionRecords':
            return { ok: true, value: history.records(sessionId) }
          case 'compressionSummary': {
            if (!Number.isSafeInteger(payload?.seq) || payload.seq < 0) {
              return failure('invalid-request', 'seq 必须是非负整数')
            }
            const kind = payload?.kind === 'active' ? 'active' : 'auto'
            return { ok: true, value: { summary: history.summary(sessionId, payload.seq, kind) } }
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
          default:
            return failure('not-found', '未知的压缩记录方法')
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-slim: compression history RPC failed: ${String(error)}`)
        return failure('internal', '读取压缩记录失败')
      }
    })
  })
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}
