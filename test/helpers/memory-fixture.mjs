import { captureEffective } from '../../src/effective.js'
import { effectiveDigests } from '../../src/store.js'

// Tiny append-only Session for the pure state/retry fixtures. The SDK and
// real Session surface/replace/projection tests do not use this helper.
export function appendOnlySession(events, id = 'fixture') {
  const types = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
  return { id, snapshotEvents: () => events.map(e => types.has(e.type) ? { surfaceOp: 'append', ...e } : e),
    get surface() { return { nodes: events.filter(e => types.has(e.type)).map(e => e.seq) } },
    deriveEventMessage: e => e.type === 'user/message' ? e.data : e.data.message }
}
export const proofsFor = events => effectiveDigests(captureEffective(appendOnlySession(events)))
