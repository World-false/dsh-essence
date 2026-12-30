import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSlimContextView, buildSlimMessages, pruneSpillToWindow } from '../src/context.js'
import { normalizeState } from '../src/controller.js'
import { inspectCompactionRuler } from '../src/compression.js'
import { parseTranscript } from '../src/events.js'
import { estimateMessagesTokens, reducePromptPressure } from '../src/guard.js'
import { formatHistorySearch, formatTurnList, formatTurnOverview, buildCompressionMaterial } from '../src/history.js'
import { emptyState } from '../src/store.js'
import { projectedFixture, renderFixture } from './helpers/projected.mjs'
import { proofsFor } from './helpers/memory-fixture.mjs'

// --- fixture helpers -------------------------------------------------------

function builder() {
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
    return event
  }
  const userMsg = (id, text, extra = []) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }, ...extra] })
  const assistantMsg = (id, content) => ({
    id, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content,
  })
  const textAssistant = (id, text) => assistantMsg(id, [{ type: 'text', text }])
  const closedTextRound = (turn, userText, assistantText) => {
    add('turn/start', { turn })
    const u = userMsg(`u${turn}`, userText)
    project(add('user/message', u), u)
    const a = textAssistant(`a${turn}`, assistantText)
    project(add('assistant/message', { turn, step: 1, message: a }), a)
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const finish = () => {
    surfaceNodes.sort((a, b) => a - b)
    return { events, surfaceNodes, projectedBySeq }
  }
  return { events, surfaceNodes, projectedBySeq, add, project, userMsg, assistantMsg, textAssistant, closedTextRound, finish }
}

function fakeCtl(sessionId, initialState) {
  let state = initialState
  return {
    session: { id: sessionId },
    config: { programToolName: 'run_code', mode: 'ptc' },
    get state() { return state },
    async mutate(fn) {
      const proposed = await fn(state)
      if (proposed === state) return { changed: false, state }
      state = proposed
      return { changed: true, state }
    },
  }
}

function renderedText(state, fixture, sessionId) {
  return renderFixture({ ...fixture, state, sessionId })
    .map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
    .join('\n')
}

// --- #1 sequential archive scan (non-monotonic) ----------------------------

test('batch3 #1: archive scan is sequential and handles non-monotonic round sizes', async () => {
  const b = builder()
  b.closedTextRound(1, 'tiny?', 'ok') // archiving this alone grows the total (archive notice)
  b.closedTextRound(2, 'big2 ' + 'B'.repeat(8000), 'answer2 ' + 'B'.repeat(8000))
  b.closedTextRound(3, 'big3 ' + 'C'.repeat(8000), 'answer3 ' + 'C'.repeat(8000))
  b.closedTextRound(4, 'big4 ' + 'D'.repeat(8000), 'answer4 ' + 'D'.repeat(8000))
  b.add('turn/start', { turn: 5 })
  const openUser = b.userMsg('u5', 'current question')
  b.project(b.add('user/message', openUser), openUser)
  const fixture = b.finish()
  const snapshot = projectedFixture(fixture)
  const total = estimateMessagesTokens(buildSlimMessages({ view: snapshot, state: emptyState('s1'), sessionId: 's1' }))
  const ctl = fakeCtl('s1', emptyState('s1'))
  const result = await reducePromptPressure(ctl, { snapshot, targetSlimTokens: Math.floor(total - 1500) })
  assert.equal(result.fit, true)
  assert.equal(result.state.archive.throughTurn, 2, 'first fitting prefix is through round 2 (round 1 alone does not fit)')
  assert.ok(result.tokensAfter <= total - 1500)
})

test('batch3 #1: empty reasoning-only assistant message is dropped whole and counted whole', async () => {
  const b = builder()
  b.add('turn/start', { turn: 1 })
  const u = b.userMsg('u1', 'question')
  b.project(b.add('user/message', u), u)
  const reasoningMsg = b.assistantMsg('a-reason', [
    { type: 'reasoning', text: 'REASONING-MARKER ' + 'r'.repeat(6000) },
  ])
  const reasoningEvent = b.project(b.add('assistant/message', { turn: 1, step: 1, message: reasoningMsg }), reasoningMsg)
  const finalMsg = b.textAssistant('a-final', 'short final visible answer')
  b.project(b.add('assistant/message', { turn: 1, step: 2, message: finalMsg }), finalMsg)
  const fixture = b.finish()
  const snapshot = projectedFixture(fixture)
  const total = estimateMessagesTokens(buildSlimMessages({ view: snapshot, state: emptyState('s1b'), sessionId: 's1b' }))
  const ctl = fakeCtl('s1b', emptyState('s1b'))
  const result = await reducePromptPressure(ctl, { snapshot, targetSlimTokens: Math.floor(total - 1000) })
  assert.equal(result.fit, true)
  assert.ok(result.state.spill.turns.some(e => e.turn === 1 && e.reasoningSeqs.includes(reasoningEvent.seq)))
  const text = renderedText(result.state, fixture, 's1b')
  assert.doesNotMatch(text, /REASONING-MARKER/)
  assert.match(text, /short final visible answer/)
})

// --- #8 spill survives into deferred window --------------------------------

function deferredFixture({ delayRounds = 3, pendingTail = false }) {
  const b = builder()
  const seqsByTurn = {}
  for (let turn = 1; turn <= delayRounds; turn += 1) {
    b.add('turn/start', { turn })
    const u = b.userMsg(`u${turn}`, `question ${turn}`)
    b.project(b.add('user/message', u), u)
    const callId = `call-${turn}`
    const first = b.assistantMsg(`a${turn}-1`, [
      { type: 'reasoning', text: `REASON-TURN${turn} ` + 'r'.repeat(2000) },
      { type: 'tool-call', id: callId, name: 'read', arguments: '{"path":"f"}' },
    ])
    const firstEvent = b.project(b.add('assistant/message', { turn, step: 1, message: first }), first)
    seqsByTurn[turn] = { reasoningSeq: firstEvent.seq }
    b.add('tool/call', { turn, step: 1, callId, name: 'read', arguments: '{"path":"f"}' })
    const result = {
      id: `r${turn}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false,
      content: [{ type: 'text', text: `BIG-RESULT-TURN${turn}-` + 'z'.repeat(8000) }],
    }
    const resultEvent = b.project(b.add('tool/result', { turn, step: 1, message: result }), result)
    seqsByTurn[turn].resultSeq = resultEvent.seq
    const fin = b.textAssistant(`a${turn}-2`, `answer ${turn}`)
    b.project(b.add('assistant/message', { turn, step: 2, message: fin }), fin)
    b.add('turn/end', {
      turn,
      reason: pendingTail && turn === delayRounds ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' },
    })
  }
  return { fixture: b.finish(), seqsByTurn }
}

test('batch3 #8: spilled result/reasoning stay spilled during the delay window (legacy spill shape)', () => {
  const { fixture, seqsByTurn } = deferredFixture({})
  const state = {
    ...emptyState('s8'),
    compressionDelayTurns: 2,
    // Legacy single-turn persisted shape, as written before batch 3.
    spill: { turn: 2, resultSeqs: [seqsByTurn[2].resultSeq], reasoningSeqs: [seqsByTurn[2].reasoningSeq] },
  }
  const text = renderedText(state, fixture, 's8')
  assert.doesNotMatch(text, /BIG-RESULT-TURN2-/, 'deferred round tool result must stay spilled')
  assert.doesNotMatch(text, /REASON-TURN2/, 'deferred round reasoning must stay spilled')
  assert.match(text, /read_tool_call\(\{turn:2, call:"/)
  assert.match(text, /BIG-RESULT-TURN3-/, 'non-spilled deferred round 3 stays verbatim')
})

test('batch3 #8: spilled result stays spilled in the abnormal pending tail even with delay 0', () => {
  const { fixture, seqsByTurn } = deferredFixture({ pendingTail: true })
  const state = {
    ...emptyState('s8b'),
    compressionDelayTurns: 0,
    // Turn 3 is the abnormal pending tail: deferred even with delay 0.
    spill: { turn: 3, resultSeqs: [seqsByTurn[3].resultSeq], reasoningSeqs: [] },
  }
  const text = renderedText(state, fixture, 's8b')
  assert.doesNotMatch(text, /BIG-RESULT-TURN3-/)
  assert.match(text, /read_tool_call\(\{turn:3, call:"/)
})

test('batch3 #8: spill entries are pruned when their turn leaves the window', () => {
  const { fixture } = deferredFixture({})
  const transcript = projectedFixture(fixture).transcript
  const spill = {
    turn: 1, resultSeqs: [1], reasoningSeqs: [],
    turns: [
      { turn: 1, resultSeqs: [1], reasoningSeqs: [] },
      { turn: 3, resultSeqs: [2], reasoningSeqs: [] },
    ],
  }
  const noDelay = pruneSpillToWindow(spill, { ...emptyState('s8c'), compressionDelayTurns: 0 }, transcript)
  assert.equal(noDelay, null, 'delay 0 + no pending tail: no closed turn is in the window')
  const delay2 = pruneSpillToWindow(spill, { ...emptyState('s8c'), compressionDelayTurns: 2 }, transcript)
  assert.deepEqual(delay2.turns.map(e => e.turn), [3], 'only the still-deferred turn 3 survives')
  assert.equal(delay2.turn, 3)
})

test('batch3 #8: normalizeState migrates legacy spill and drops dead turns', () => {
  const b = builder()
  b.closedTextRound(1, 'q1', 'a1')
  b.closedTextRound(2, 'q2', 'a2')
  const transcript = parseTranscript(b.events)
  const digests = proofsFor(b.events)
  const raw = {
    schema: 1, sessionId: 's8d',
    spill: { turn: 2, resultSeqs: [1, 99999], reasoningSeqs: [2] },
  }
  const migrated = normalizeState(raw, 's8d', b.events, null, digests, transcript)
  assert.deepEqual(migrated.spill.turns, [{ turn: 2, resultSeqs: [1], reasoningSeqs: [2] }])
  assert.equal(migrated.spill.turn, 2)
  const dead = normalizeState(
    { schema: 1, sessionId: 's8d', spill: { turn: 99, resultSeqs: [1], reasoningSeqs: [] } },
    's8d', b.events, null, digests, transcript,
  )
  assert.equal(dead.spill, null, 'turn absent from transcript (rewind) is dropped')
  // No transcript: legacy open-turn-only semantics preserved.
  const openRound = { turn: 2 }
  const legacy = normalizeState(raw, 's8d', b.events, openRound, digests)
  assert.deepEqual(legacy.spill.turns, [{ turn: 2, resultSeqs: [1], reasoningSeqs: [2] }])
})

test('batch3 #8: guard pressure preserves deferred spill entries while spilling the open turn', async () => {
  // Turn 2 is the abnormal pending tail (deferred even with delay 0); an open
  // turn 3 with one big ordinary tool result gets spilled by the guard.
  const { fixture, seqsByTurn } = deferredFixture({ delayRounds: 2, pendingTail: true })
  const events = [...fixture.events]
  const surfaceNodes = [...fixture.surfaceNodes]
  const projectedBySeq = new Map(fixture.projectedBySeq)
  const add = (type, data) => { const e = { type, seq: events.length, data }; events.push(e); return e }
  const project = (e, m) => { surfaceNodes.push(e.seq); projectedBySeq.set(e.seq, m); return e }
  add('turn/start', { turn: 3 })
  const u4 = { id: 'u4', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'open question' }] }
  project(add('user/message', u4), u4)
  const a4 = {
    id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'call-3', name: 'read', arguments: '{"path":"g"}' }],
  }
  project(add('assistant/message', { turn: 3, step: 1, message: a4 }), a4)
  add('tool/call', { turn: 3, step: 1, callId: 'call-3', name: 'read', arguments: '{"path":"g"}' })
  const r4 = {
    id: 'r4', role: 'tool', toolCallId: 'call-3', source: { kind: 'tool', callId: 'call-3' }, isError: false,
    content: [{ type: 'text', text: 'OPEN-BIG-RESULT-' + 'z'.repeat(12000) }],
  }
  const r4Event = project(add('tool/result', { turn: 3, step: 1, message: r4 }), r4)
  surfaceNodes.sort((x, y) => x - y)
  const fixture2 = { events, surfaceNodes, projectedBySeq }
  const snapshot = projectedFixture(fixture2)
  const initial = {
    ...emptyState('s8e'),
    compressionDelayTurns: 0,
    spill: { turn: 2, resultSeqs: [seqsByTurn[2].resultSeq], reasoningSeqs: [] },
  }
  const total = estimateMessagesTokens(buildSlimMessages({ view: snapshot, state: initial, sessionId: 's8e' }))
  const ctl = fakeCtl('s8e', initial)
  const result = await reducePromptPressure(ctl, { snapshot, targetSlimTokens: Math.floor(total - 1000) })
  assert.equal(result.fit, true)
  const turns = result.state.spill.turns.map(e => e.turn)
  assert.ok(turns.includes(2), `deferred turn 2 entry preserved, got ${turns}`)
  assert.ok(result.state.spill.turns.find(e => e.turn === 3).resultSeqs.includes(r4Event.seq), 'open turn result spilled')
  assert.equal(result.state.spill.turn, 3, 'legacy mirror points at the open turn entry')
})

// --- #19 retained baseline --------------------------------------------------

function rulerFixture({ withPlugin }) {
  const b = builder()
  b.closedTextRound(1, 'first question ' + 'a'.repeat(500), 'first answer ' + 'a'.repeat(500))
  if (withPlugin) {
    b.add('turn/start', { turn: 2 })
    const dev = {
      id: 'dev1', role: 'developer', source: { kind: 'plugin-context' },
      content: [{ type: 'text', text: 'PLUGIN-RETAINED-MARKER ' + 'p'.repeat(4000) }],
    }
    b.project(b.add('developer/message', dev), dev)
    const u2 = b.userMsg('u2', 'second question ' + 'b'.repeat(500))
    b.project(b.add('user/message', u2), u2)
    const a2 = b.textAssistant('a2', 'second answer ' + 'b'.repeat(500))
    b.project(b.add('assistant/message', { turn: 2, step: 1, message: a2 }), a2)
    b.add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  } else {
    b.closedTextRound(2, 'second question ' + 'b'.repeat(500), 'second answer ' + 'b'.repeat(500))
  }
  const fixture = b.finish()
  const snapshot = projectedFixture(fixture)
  const state = emptyState('s19')
  const ctl = {
    session: { id: 's19' },
    config: { mode: 'ptc', programToolName: 'run_code' },
    state,
    disposed: false,
    compacting: null,
    view: () => snapshot,
    refresh: () => state,
  }
  return { fixture, snapshot, state, ctl }
}

test('batch3 #19: retained plugin messages count in main total/fixed baseline, never in round tokens', () => {
  const withPlugin = rulerFixture({ withPlugin: true })
  const without = rulerFixture({ withPlugin: false })
  const ruler = inspectCompactionRuler(withPlugin.ctl)
  const rulerPlain = inspectCompactionRuler(without.ctl)

  const actualMain = estimateMessagesTokens(buildSlimMessages({
    view: withPlugin.snapshot, state: withPlugin.state, sessionId: 's19', mode: 'ptc',
  }))
  assert.equal(ruler.mainEstimatedTokens, actualMain, 'preview main total equals the actual main request estimate')
  assert.ok(ruler.retainedEstimatedTokens > 1000, 'retained plugin message counted in retained baseline')
  assert.equal(ruler.fixedRetainedEstimatedTokens, ruler.retainedEstimatedTokens + ruler.headerEstimatedTokens)

  const sumWith = ruler.items.reduce((n, i) => n + i.estimatedMainTokens, 0)
  const sumWithout = rulerPlain.items.reduce((n, i) => n + i.estimatedMainTokens, 0)
  assert.equal(sumWith, sumWithout, 'per-round compressible tokens unchanged by retained messages (savings not inflated)')
  assert.ok(ruler.mainEstimatedTokens > rulerPlain.mainEstimatedTokens, 'main total grows by the retained message')

  const view = buildSlimContextView({
    view: withPlugin.snapshot, state: withPlugin.state, sessionId: 's19', mode: 'ptc', estimateMessagesTokens,
  })
  assert.equal(view.retained.count, 1)
  assert.equal(view.retained.estimatedTokens, ruler.retainedEstimatedTokens, 'context view retained accounting agrees with ruler')
})

test('batch3 #19: retained plugin messages inside the open turn count in retained baseline', () => {
  const b = builder()
  b.closedTextRound(1, 'first question', 'first answer')
  b.add('turn/start', { turn: 2 })
  const devOpen = {
    id: 'dev-open', role: 'developer', source: { kind: 'plugin-context' },
    content: [{ type: 'text', text: 'OPEN-PLUGIN-RETAINED ' + 'q'.repeat(2000) }],
  }
  b.project(b.add('developer/message', devOpen), devOpen)
  const u2 = b.userMsg('u2', 'open question')
  b.project(b.add('user/message', u2), u2)
  const fixture = b.finish()
  const snapshot = projectedFixture(fixture)
  const state = emptyState('s19-open')
  const view = buildSlimContextView({
    view: snapshot, state, sessionId: 's19-open', mode: 'ptc', estimateMessagesTokens,
  })
  assert.equal(view.retained.count, 1)
  assert.ok(view.retained.estimatedTokens > 500)
  assert.equal(view.retained.estimatedTokens, estimateMessagesTokens([devOpen]))
})

// --- #7 history search own-code ---------------------------------------------

function mixedWrapperRound() {
  const events = []
  const add = (type, data) => { const e = { type, seq: events.length, data }; events.push(e); return e }
  add('turn/start', { turn: 1 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'search please' }] })
  const code = "inspect(await tools.read_chat_turn({mode:'search',keywords:['needle-self']})); inspect(await tools.echo({text:'x'}))"
  const args = JSON.stringify({ code, description: 'mixed wrapper' })
  add('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'tool-call', id: 'rc1', name: 'run_code', arguments: args }],
    },
  })
  add('tool/call', { turn: 1, step: 1, callId: 'rc1', name: 'run_code', arguments: args })
  add('tool/ptc-dispatch-start', { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:1', name: 'read_chat_turn', arguments: { mode: 'search', keywords: ['needle-self'] } })
  add('tool/ptc-dispatch', { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:1', name: 'read_chat_turn', arguments: { mode: 'search', keywords: ['needle-self'] }, isError: false, content: [{ type: 'text', text: 'search results here' }] })
  add('tool/ptc-dispatch-start', { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:2', name: 'echo', arguments: { text: 'hello' } })
  add('tool/ptc-dispatch', { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:2', name: 'echo', arguments: { text: 'hello' }, isError: false, content: [{ type: 'text', text: 'needle-ordinary result body' }] })
  add('tool/result', {
    turn: 1, step: 1,
    message: { id: 't1', role: 'tool', toolCallId: 'rc1', source: { kind: 'tool', callId: 'rc1' }, isError: false, content: [{ type: 'text', text: 'needle-ordinary result body' }] },
  })
  add('assistant/message', {
    turn: 1, step: 2,
    message: {
      id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'text', text: 'done' }],
    },
  })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return parseTranscript(events).rounds
}

test('batch3 #7: mixed run_code wrapper does not match its own code field, ordinary results still searchable', () => {
  const rounds = mixedWrapperRound()
  const res = formatHistorySearch(rounds, ['needle-self', 'needle-ordinary'])
  assert.equal(res.text.match(/needle-self/g)?.length, 1, 'needle-self appears only in the search header, never as a hit (own code field skipped)')
  assert.match(res.text, /needle-ordinary/, 'ordinary child/wrapper result remains searchable')
  assert.ok(res.matchCount >= 1)
})

test('batch3 #7: current run_code without recorded children does not match its own code field', () => {
  const events = []
  const add = (type, data) => { const e = { type, seq: events.length, data }; events.push(e); return e }
  add('turn/start', { turn: 1 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run a search' }] })
  const code = "inspect(await tools.read_chat_turn({mode:'search',keywords:['needle-self']}))"
  const args = JSON.stringify({ code })
  add('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'tool-call', id: 'rc1', name: 'run_code', arguments: args }],
    },
  })
  add('tool/call', { turn: 1, step: 1, callId: 'rc1', name: 'run_code', arguments: args })
  const rounds = parseTranscript(events).rounds
  const res = formatHistorySearch(rounds, ['needle-self'])
  assert.equal(res.matchCount, 0, 'the in-flight search wrapper must not self-match')
})

test('batch3 #7: completed run_code without children remains searchable even when code mentions history tools', () => {
  const events = []
  const add = (type, data) => { const e = { type, seq: events.length, data }; events.push(e); return e }
  add('turn/start', { turn: 1 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'document tools' }] })
  const code = "// doc note about read_chat_turn and history_turn\nconst label = 'needle-completed-code'; return label;"
  const args = JSON.stringify({ code })
  add('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'tool-call', id: 'rc-done', name: 'run_code', arguments: args }],
    },
  })
  add('tool/call', { turn: 1, step: 1, callId: 'rc-done', name: 'run_code', arguments: args })
  add('tool/result', {
    turn: 1, step: 1,
    message: { id: 't1', role: 'tool', toolCallId: 'rc-done', source: { kind: 'tool', callId: 'rc-done' }, isError: false, content: [{ type: 'text', text: 'ok' }] },
  })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const rounds = parseTranscript(events).rounds
  const res = formatHistorySearch(rounds, ['needle-completed-code'])
  assert.equal(res.matchCount, 1, 'completed ordinary run_code without children must stay searchable')
  assert.match(res.text, /程序代码/)
})

test('batch3 #7: in-flight run_code without children only skips code when it actually calls a history tool', () => {
  const events = []
  const add = (type, data) => { const e = { type, seq: events.length, data }; events.push(e); return e }
  add('turn/start', { turn: 1 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mention only' }] })
  const code = "// remember read_chat_turn exists\nconst topic = 'needle-comment-only';"
  const args = JSON.stringify({ code })
  add('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'tool-call', id: 'rc-comment', name: 'run_code', arguments: args }],
    },
  })
  add('tool/call', { turn: 1, step: 1, callId: 'rc-comment', name: 'run_code', arguments: args })
  const rounds = parseTranscript(events).rounds
  const res = formatHistorySearch(rounds, ['needle-comment-only'])
  assert.equal(res.matchCount, 1, 'plain mention of read_chat_turn in comment must not suppress search')
})

// --- #20 image/file messages in search and listings --------------------------

function mediaRounds() {
  const b = builder()
  b.add('turn/start', { turn: 1 })
  const u1 = b.userMsg('u1', '', [{ type: 'image', attachment: { name: 'cat-photo.png', attachmentId: 'att-1', width: 640, height: 480 } }])
  // userMsg prepends an empty text block; drop it to model a pure-image message.
  u1.content = u1.content.filter(block => block.type !== 'text')
  b.project(b.add('user/message', u1), u1)
  const a1 = b.textAssistant('a1', 'nice cat')
  b.project(b.add('assistant/message', { turn: 1, step: 1, message: a1 }), a1)
  b.add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  b.add('turn/start', { turn: 2 })
  const u2 = b.userMsg('u2', 'please review the attachment', [
    { type: 'file', attachment: { name: 'report-final.pdf', attachmentId: 'att-2', bytes: 12345 } },
  ])
  b.project(b.add('user/message', u2), u2)
  const a2 = b.textAssistant('a2', 'reviewed')
  b.project(b.add('assistant/message', { turn: 2, step: 1, message: a2 }), a2)
  b.add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  return parseTranscript(b.events).rounds
}

test('batch3 #20: pure image/file user messages are searchable by attachment name', () => {
  const rounds = mediaRounds()
  const byImage = formatHistorySearch(rounds, ['cat-photo'])
  assert.ok(byImage.matchCount >= 1, 'pure-image message found by attachment name')
  assert.match(byImage.text, /图片引用/)
  const byFile = formatHistorySearch(rounds, ['report-final'])
  assert.ok(byFile.matchCount >= 1, 'text+file message found by attachment name')
  const byText = formatHistorySearch(rounds, ['please review'])
  assert.ok(byText.matchCount >= 1, 'text+file message still found by body text')
})

test('batch3 #20: turn list and overview show media placeholders and attachment names', () => {
  const rounds = mediaRounds()
  const list = formatTurnList(rounds)
  assert.match(list, /cat-photo\.png/)
  assert.match(list, /图片引用/)
  assert.match(list, /report-final\.pdf/)
  assert.doesNotMatch(list, /\[无文本内容\]/)
  const overview1 = formatTurnOverview(rounds[0])
  assert.match(overview1, /\[图片引用[^\]]*cat-photo\.png/)
  assert.doesNotMatch(overview1, /用户：\n\[无文本内容\]/)
  const overview2 = formatTurnOverview(rounds[1])
  assert.match(overview2, /please review the attachment/)
  assert.match(overview2, /\[文件引用：report-final\.pdf/)
})

test('batch3 #20: buildCompressionMaterial renders media placeholders for media-only assistant messages without empty headers', () => {
  const b = builder()
  b.add('turn/start', { turn: 1 })
  const u1 = b.userMsg('u1', 'show screenshots')
  b.project(b.add('user/message', u1), u1)
  const interimImg = b.assistantMsg('a1', [
    { type: 'image', attachment: { name: 'step-shot.png', attachmentId: 'att-step', width: 320, height: 240 } },
    { type: 'tool-call', id: 'c1', name: 'noop', arguments: '{}' },
  ])
  b.project(b.add('assistant/message', { turn: 1, step: 1, message: interimImg }), interimImg)
  b.add('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'noop', arguments: '{}' })
  b.add('tool/result', {
    turn: 1, step: 1,
    message: { id: 't1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'done' }] },
  })
  const priorFile = b.assistantMsg('a2', [
    { type: 'file', attachment: { name: 'draft.txt', attachmentId: 'att-draft', bytes: 42 } },
  ])
  b.project(b.add('assistant/message', { turn: 1, step: 2, message: priorFile }), priorFile)
  const finalTxt = b.textAssistant('a3', 'all done')
  b.project(b.add('assistant/message', { turn: 1, step: 3, message: finalTxt }), finalTxt)
  b.add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  b.add('turn/start', { turn: 2 })
  const u2 = b.userMsg('u2', 'empty final')
  b.project(b.add('user/message', u2), u2)
  const emptyFinal = b.assistantMsg('a4', [{ type: 'reasoning', text: 'hidden' }])
  b.project(b.add('assistant/message', { turn: 2, step: 1, message: emptyFinal }), emptyFinal)
  b.add('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const rounds = parseTranscript(b.events).rounds
  const mat = buildCompressionMaterial(rounds, { delimited: true }).join('\n')
  assert.match(mat, /### Assistant progress \(delivered, not a draft\)\n<record-body>\n\[Image reference: 320×240, step-shot\.png, att-step\]\n<\/record-body>/)
  assert.match(mat, /### Earlier assistant reply \(delivered, turn continued\)\n<record-body>\n\[File reference: draft\.txt, 42 bytes\]\n<\/record-body>/)
  assert.match(mat, /### Final assistant reply \(delivered, do not answer again\)\n<record-body>\nall done\n<\/record-body>/)
  assert.doesNotMatch(mat, /<record-body>\n\n<\/record-body>/, 'no empty header body allowed')
})
