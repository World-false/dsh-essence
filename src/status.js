// One host-wide, transient wait indicator. No session events or message text.
export const name = 'dsh-slim-status'
import { SlimHistoryService } from './compression-history.js'
import { resolveStorageDir } from './storage-dir.js'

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

  const history = new SlimHistoryService(resolveStorageDir(ctx, {}))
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
      if (!owner) return failure('forbidden', '仅会话所有者可以查看压缩记录')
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
            return { ok: true, value: { summary: history.summary(sessionId, payload.seq) } }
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
