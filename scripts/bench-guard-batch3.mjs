// Reproducible long-session benchmark for reducePromptPressure (batch 3, #1).
// Usage: node scripts/bench-guard-batch3.mjs
// Scenario A: pressure fits by spilling open-round tool results (no archive needed).
// Scenario B: pressure needs archiving ~55 closed rounds (small transient savings).
import { buildSlimMessages } from '../src/context.js'
import { estimateMessagesTokens, reducePromptPressure } from '../src/guard.js'
import { emptyState } from '../src/store.js'
import { projectedFixture } from '../test/helpers/projected.mjs'

function buildScenario({ closedRounds = 220, openResults = 60, resultChars = 3000, roundChars = 1500 }) {
  const events = []
  const surfaceNodes = []
  const projectedBySeq = new Map()
  const add = (type, data) => {
    const event = { type, seq: events.length, data }
    events.push(event)
    return event
  }
  const project = (event, message) => {
    surfaceNodes.push(event.seq)
    projectedBySeq.set(event.seq, message)
  }
  for (let turn = 1; turn <= closedRounds; turn += 1) {
    add('turn/start', { turn })
    const user = { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `round ${turn} question ` + 'x'.repeat(roundChars) }] }
    project(add('user/message', user), user)
    const assistant = { id: `a${turn}`, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: `round ${turn} answer ` + 'y'.repeat(roundChars) }] }
    project(add('assistant/message', { turn, step: 1, message: assistant }), assistant)
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const openTurn = closedRounds + 1
  add('turn/start', { turn: openTurn })
  const openUser = { id: 'u-open', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'current question ' + 'q'.repeat(200) }] }
  project(add('user/message', openUser), openUser)
  for (let i = 1; i <= openResults; i += 1) {
    const callId = `call-${i}`
    const assistant = {
      id: `a-open-${i}`, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{"path":"f"}' }],
    }
    project(add('assistant/message', { turn: openTurn, step: i, message: assistant }), assistant)
    add('tool/call', { turn: openTurn, step: i, callId, name: 'read', arguments: '{"path":"f"}' })
    const result = {
      id: `r${i}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false,
      content: [{ type: 'text', text: `result ${i} ` + 'z'.repeat(resultChars) }],
    }
    project(add('tool/result', { turn: openTurn, step: i, message: result }), result)
  }
  surfaceNodes.sort((a, b) => a - b)
  return projectedFixture({ events, surfaceNodes, projectedBySeq })
}

function fakeCtl(sessionId) {
  let state = emptyState(sessionId)
  return {
    session: { id: sessionId },
    config: { programToolName: 'run_code' },
    get state() { return state },
    async mutate(fn) {
      const proposed = await fn(state)
      if (proposed === state) return { changed: false, state }
      state = proposed
      return { changed: true, state }
    },
  }
}

async function runScenario(name, snapshot, target) {
  const times = []
  let last = null
  for (let run = 0; run < 3; run += 1) {
    const ctl = fakeCtl(`bench-${name}`)
    const started = performance.now()
    last = await reducePromptPressure(ctl, { snapshot, targetSlimTokens: target })
    times.push(performance.now() - started)
  }
  times.sort((a, b) => a - b)
  const spill = last.state.spill
  const spilled = spill ? (Array.isArray(spill.turns)
    ? spill.turns.reduce((n, e) => n + e.resultSeqs.length + e.reasoningSeqs.length, 0)
    : spill.resultSeqs.length + spill.reasoningSeqs.length) : 0
  return {
    scenario: name,
    medianMs: Math.round(times[1] * 10) / 10,
    runsMs: times.map(t => Math.round(t * 10) / 10),
    target,
    tokensAfter: last.tokensAfter,
    fit: last.fit,
    archivedThroughTurn: last.state.archive?.throughTurn ?? null,
    spilledCount: spilled,
  }
}

const base = buildScenario({})
const baseTotal = estimateMessagesTokens(buildSlimMessages({ view: base, state: emptyState('bench-base'), sessionId: 'bench-base' }))
console.log(JSON.stringify({ baseTotalTokens: Math.round(baseTotal) }))
console.log(JSON.stringify(await runScenario('A-spill-fits', base, Math.floor(baseTotal * 0.82))))

const small = buildScenario({ openResults: 5 })
const smallTotal = estimateMessagesTokens(buildSlimMessages({ view: small, state: emptyState('bench-small'), sessionId: 'bench-small' }))
console.log(JSON.stringify({ smallTotalTokens: Math.round(smallTotal) }))
console.log(JSON.stringify(await runScenario('B-archive-needed', small, Math.floor(smallTotal * 0.72))))
