// One host-wide, transient wait indicator. No session events or message text.
export const name = 'dsh-slim-status'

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

  // Headless SDK profiles have no web channel.
  ctx.inject(['connection', 'webServer'], web => {
    web.connection.rpc.handle('/dsh-slim', async (method, payload, signal, peer) => {
      const active = method === 'waiting' && peer?.principal?.kind === 'owner'
        && typeof payload?.sessionId === 'string' && Number.isSafeInteger(payload.turn)
        && waiting.get(payload.sessionId)?.turn === payload.turn
      return { ok: true, value: active }
    })
  })
}
