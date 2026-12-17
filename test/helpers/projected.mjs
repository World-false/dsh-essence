// Pure fixtures explicitly supply an ordered, projected surface. They don't
// exercise the SDK projector; the real SDK/host tests do that independently.
import { captureEffective } from '../../src/effective.js'
import { buildSlimMessages } from '../../src/context.js'

export function projectedFixture({ events, surfaceNodes, projectedBySeq, programToolName = 'run_code' }) {
  const surface = new Set(surfaceNodes)
  const raw = events.map(e => surface.has(e.seq) ? { ...e, surfaceOp: e.surfaceOp ?? 'append' } : e)
  return captureEffective({
    surface: { nodes: surfaceNodes }, snapshotEvents: () => raw,
    deriveEventMessage: e => projectedBySeq.has(e.seq) ? projectedBySeq.get(e.seq) : (e.type === 'user/message' ? e.data : e.data?.message ?? null),
  }, programToolName)
}

export function renderFixture(options) {
  return buildSlimMessages({ view: projectedFixture(options), state: options.state, sessionId: options.sessionId })
}
