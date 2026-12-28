// rc.3 pre-step supplies newly admitted input only. The full loop request is
// frozen by buildRequest before llm/stream, with no public transform hook.
// Keep the single instance wrapper local to Slim; compose instead of replacing
// the upstream projection. No write to the append-only log or surface.
import { buildSlimMessages } from './context.js'
import { captureEffective, registerNativeSource } from './effective.js'

export function installRequestView(ctl) {
  const session = ctl.session
  const previous = session.deriveMessages
  const original = Object.getOwnPropertyDescriptor(session, 'deriveMessages')
  const upstream = () => previous.call(session)
  let attached = true
  const unregister = registerNativeSource(session, upstream)
  const derive = function () {
    const native = upstream()
    if (!attached || ctl.disposed) return native
    try {
      const view = captureEffective(session, ctl.config.programToolName, native)
      return buildSlimMessages({
        view,
        state: ctl.refresh(view),
        sessionId: session.id,
        mode: ctl.config.mode,
      })
    } catch (error) {
      ctl.ctx?.logger?.warn?.(`dsh-slim: request view projection failed for session ${session?.id ?? '?'}, falling back to native messages: ${String(error)}`)
      return native
    }
  }
  try {
    Object.defineProperty(session, 'deriveMessages', { configurable: true, writable: true, value: derive })
  } catch (error) { unregister(); throw error }
  return () => {
    attached = false
    unregister()
    if (session.deriveMessages !== derive) return // never remove someone else's wrapper
    if (original) Object.defineProperty(session, 'deriveMessages', original)
    else delete session.deriveMessages
  }
}
