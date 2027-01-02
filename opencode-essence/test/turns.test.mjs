import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyCompactionCommit,
  applyGenerateShape,
  autoEligibleUnits,
  buildCompressionMaterial,
  captureRangeSegmentSnapshot,
  classifyCompressionFailure,
  compactionMessage,
  contiguousTurnRanges,
  createDefaultArchive,
  createDefaultState,
  DEFAULT_HISTORY_MAX_CHARS,
  DEFAULT_HISTORY_MAX_TURNS,
  deferredTurnSet,
  detectRevertKeepThroughTurn,
  dialogueForTurns,
  findDriftingSegment,
  forkSessionSnapshot,
  generateModeOrder,
  groupUnits,
  hasCompletedStoredCompaction,
  hasDigestDrift,
  hasNativeCompactionCheckpoint,
  isContextOverflowError,
  isNonTurnUserInfo,
  isNonTurnUserMessage,
  isRangeCoveredBySummaries,
  isRuntimeActive,
  isToolFormatOnlyDiff,
  isTransientGenerateError,
  keepOnlyPromptMessage,
  latestClosedTurn,
  lruGet,
  lruSet,
  matchGenerateToken,
  maxCompletedTurn,
  memoryMessage,
  MINIMAL_ENV_PREFIX,
  needsStoredRevertCheck,
  normalizeGenerateMode,
  parseGeneratePurpose,
  providerTurnRecord,
  rangeDigestOf,
  reconcileStaleDigests,
  replaceOverlappingSummaries,
  rollbackSessionSnapshot,
  segmentProviderTurns,
  segmentStoredTurns,
  shouldClearExhausted,
  slimProviderMessages,
  storedTurnRecord,
  trimHistoryTurns,
  turnMessagesSignature,
  turnRecordDigest,
  turnRecordsEqual,
  turnsBeforeBoundary,
  validateStoredArchive,
  validateStoredState,
} from '../src/turns.js'

const U = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const A = (texts, calls = []) => ({
  role: 'assistant',
  content: [
    ...texts.map((text) => ({ type: 'text', text })),
    { type: 'reasoning', text: 'hidden reasoning' },
    ...calls.map((id) => ({ type: 'tool-call', id, name: 'read', input: { p: id } })),
  ],
})
const T = (id, result = 'BIGRESULT') => ({ role: 'tool', content: [{ type: 'tool-result', id, name: 'read', result }] })
const textOf = (m) => (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('|')
const numOf = (map) => (local) => map[local.firstUserId] ?? null

// --- segmentation -----------------------------------------------------------

test('segmentProviderTurns splits at each user message and counts calls/reports', () => {
  const turns = segmentProviderTurns([
    U('u1', 'q1'), A(['working', ''], ['c1']), T('c1'), A(['done1']),
    U('u2', 'q2'), A(['done2']),
  ])
  assert.equal(turns.length, 2)
  assert.equal(turns[0].firstUserId, 'u1')
  assert.equal(turns[0].toolCallCount, 1)
  assert.equal(turns[0].interimReports, 1) // empty text block does not count
  assert.equal(turns[1].firstUserId, 'u2')
  assert.equal(turns[1].toolCallCount, 0)
})

test('segmentProviderTurns keeps a leading non-user turn with null firstUserId', () => {
  const turns = segmentProviderTurns([A(['early']), U('u1', 'q')])
  assert.equal(turns.length, 2)
  assert.equal(turns[0].firstUserId, null)
  assert.equal(turns[1].firstUserId, 'u1')
  assert.deepEqual(segmentProviderTurns([]), [])
  assert.deepEqual(segmentProviderTurns(null), [])
})

// --- archive records --------------------------------------------------------

test('providerTurnRecord pairs results by call id and marks error status', () => {
  const record = providerTurnRecord([
    U('u1', 'q1'),
    A(['working'], ['c1', 'c2']),
    T('c1', 'ok-result'),
    { role: 'tool', content: [{ type: 'tool-result', id: 'c2', name: 'read', result: { type: 'error', value: 'boom' } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: 'orphan', name: 'read', result: 'lost' }] },
  ])
  assert.equal(record.toolCalls.length, 2)
  assert.equal(record.toolCalls[0].result, 'ok-result')
  assert.equal(record.toolCalls[0].status, 'completed')
  assert.equal(record.toolCalls[1].result, 'boom')
  assert.equal(record.toolCalls[1].status, 'error')
  assert.equal(record.assistantTexts[0].progress, true)
})

test('providerTurnRecord placeholders missing results and non-text user content', () => {
  const record = providerTurnRecord([
    { id: 'u1', role: 'user', content: [{ type: 'image', data: 'x' }] },
    A(['t'], ['c1']),
  ])
  assert.deepEqual(record.userTexts, ['[non-text user content]'])
  assert.equal(record.toolCalls[0].result, '(no result recorded)')
  assert.equal(record.toolCalls[0].status, 'unknown')
})

test('providerTurnRecord extracts result text from arrays and objects', () => {
  const record = providerTurnRecord([
    U('u1', 'q'), A([], ['c1', 'c2', 'c3']),
    T('c1', [{ type: 'text', text: 'a' }, { value: 'b' }]),
    T('c2', { text: 'only-text' }),
    T('c3', { other: 1 }),
  ])
  assert.equal(record.toolCalls[0].result, 'ab')
  assert.equal(record.toolCalls[1].result, 'only-text')
  assert.equal(record.toolCalls[2].result, '{"other":1}')
})

// --- digests ----------------------------------------------------------------

test('turnRecordDigest is stable for identical records and changes with content', () => {
  const build = () => providerTurnRecord([U('u1', 'q'), A(['a'], ['c1']), T('c1', 'r')])
  assert.equal(turnRecordDigest(build()), turnRecordDigest(build()))
  const changed = build()
  changed.toolCalls[0].result = 'different'
  assert.notEqual(turnRecordDigest(changed), turnRecordDigest(build()))
  assert.equal(turnRecordDigest(null), null)
})

test('rangeDigestOf covers the ordered chain and returns null on a missing digest', () => {
  const d = { 1: 'turn-v1:a', 2: 'turn-v1:b' }
  assert.match(rangeDigestOf(d, [1, 2]), /^range-v1:/)
  assert.notEqual(rangeDigestOf(d, [1, 2]), rangeDigestOf(d, [1]))
  assert.equal(rangeDigestOf(d, [1, 3]), null)
})

test('hasDigestDrift detects changed, new and missing digests within the bound', () => {
  const before = { 1: 'a', 2: 'b', 3: 'c' }
  assert.equal(hasDigestDrift(before, { ...before }, 3), false)
  assert.equal(hasDigestDrift(before, { ...before, 2: 'x' }, 3), true)
  assert.equal(hasDigestDrift(before, { 1: 'a', 3: 'c' }, 3), true) // missing
  assert.equal(hasDigestDrift(before, { ...before, 2: 'x' }, 1), false) // beyond bound ignored
  assert.equal(hasDigestDrift(before, { ...before, 3: 'x' }, undefined), true) // unbounded checks all
  assert.equal(hasDigestDrift(null, before, 3), false)
})

// --- compression units ------------------------------------------------------

const T_ = (turn, status) => ({ turn, status })

test('groupUnits: each completed turn closes its own unit; abnormal turns join the next completed one', () => {
  assert.deepEqual(groupUnits([T_(1, 'completed'), T_(2, 'completed')]).map((u) => u.turns), [[1], [2]])
  const grouped = groupUnits([T_(1, 'abnormal'), T_(2, 'abnormal'), T_(3, 'completed'), T_(4, 'completed')])
  assert.deepEqual(grouped.map((u) => u.turns), [[1, 2, 3], [4]])
  assert.ok(grouped.every((u) => u.closed))
})

test('groupUnits: trailing abnormal run stays an open pending unit', () => {
  const units = groupUnits([T_(1, 'completed'), T_(2, 'abnormal'), T_(3, 'abnormal')])
  assert.deepEqual(units.map((u) => [u.turns, u.closed]), [[[1], true], [[2, 3], false]])
})

test('groupUnits: a stateless middle turn belongs to the unit the next completion closes (P3)', () => {
  const units = groupUnits([T_(1, 'completed'), T_(2, undefined), T_(3, 'completed')])
  assert.deepEqual(units.map((u) => [u.turns, u.closed]), [[[1], true], [[2, 3], true]])
  const head = groupUnits([T_(1, undefined), T_(2, 'completed')])
  assert.deepEqual(head.map((u) => u.turns), [[1, 2]])
})

test('groupUnits: a stateless trailing turn is never closed as a unit', () => {
  const units = groupUnits([T_(1, 'completed'), T_(2, undefined)])
  assert.deepEqual(units.map((u) => [u.turns, u.closed]), [[[1], true], [[2], false]])
  assert.deepEqual(groupUnits([]), [])
})

test('deferredTurnSet counts closed units plus pending tail, excluding covered turns', () => {
  const all = [T_(1, 'completed'), T_(2, 'completed'), T_(3, 'completed')]
  assert.deepEqual(deferredTurnSet(all, 0), new Set())
  assert.deepEqual(deferredTurnSet(all, 1), new Set([3]))
  assert.deepEqual(deferredTurnSet(all, 2), new Set([2, 3]))
  assert.deepEqual(deferredTurnSet(all, 2, (t) => t <= 2), new Set([3]))
  // multi-turn unit counts once (P1, DSH deferredRoundSeqs semantics)
  const multi = [T_(1, 'abnormal'), T_(2, 'completed'), T_(3, 'completed')]
  assert.deepEqual(deferredTurnSet(multi, 2), new Set([1, 2, 3]))
  // pending tail is always deferred and does not consume a delay slot
  const pending = [T_(1, 'completed'), T_(2, 'completed'), T_(3, 'abnormal')]
  assert.deepEqual(deferredTurnSet(pending, 0), new Set([3]))
  assert.deepEqual(deferredTurnSet(pending, 1), new Set([2, 3]))
})

test('autoEligibleUnits excludes the last delay closed units and never the pending tail', () => {
  const turns = [T_(1, 'completed'), T_(2, 'abnormal'), T_(3, 'completed'), T_(4, 'abnormal')]
  assert.deepEqual(autoEligibleUnits(turns, 0).map((u) => u.turns), [[1], [2, 3]])
  assert.deepEqual(autoEligibleUnits(turns, 1).map((u) => u.turns), [[1]])
  assert.deepEqual(autoEligibleUnits(turns, 5).map((u) => u.turns), [])
})

// --- slimming ---------------------------------------------------------------

test('slim: covered completed turn drops tools, reasoning and progress text; memory follows it (P5)', () => {
  const msgs = [
    U('u1', 'q1'), A(['working on it'], ['c1']), T('c1'), A(['final answer 1']),
    U('u2', 'current q'),
  ]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: { summary: '## Memory\nfact', coversThroughTurn: 1 },
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  const all = out.map(textOf).join('\n')
  assert.match(all, /\[第 1 轮 · 工具调用 1 次 · 中途汇报 1 次\]\nq1/)
  assert.ok(!all.includes('working on it'), 'progress text omitted for completed slimmed turn (DSH alignment)')
  assert.ok(all.includes('final answer 1'))
  assert.ok(!all.includes('BIGRESULT'))
  assert.ok(!all.includes('hidden reasoning'))
  assert.ok(!out.some((m) => m.role === 'tool'), 'tool pair dropped together, never split')
  const memIdx = out.findIndex((m) => textOf(m).includes('补充记忆'))
  const curIdx = out.findIndex((m) => textOf(m).includes('current q'))
  assert.ok(memIdx > 0 && memIdx < curIdx, 'memory sits after covered turn, before current turn')
})

test('slim: covered abnormal turn keeps progress text and gets a binary status note', () => {
  const msgs = [U('u1', 'q1'), A(['partial progress'], ['c1']), T('c1'), U('u2', 'next')]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: null, summaries: [], deferredTurns: new Set(),
    turnStatusOf: () => 'abnormal', pendingFromTurn: null,
  })
  const all = out.map(textOf).join('\n')
  assert.ok(all.includes('partial progress'))
  assert.ok(!all.includes('BIGRESULT'))
  assert.match(all, /\[Slim 第 1 轮状态\][\s\S]*本轮未正常结束/)
  assert.ok(!/error|aborted|interrupted/.test(all), 'no finer-grained interruption reason is surfaced')
})

test('slim: uncovered and current turns stay fully native; deferred covered turn stays native', () => {
  const msgs = [U('u1', 'q1'), A(['a1'], ['c1']), T('c1'), U('u2', 'current')]
  const base = {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }), summaries: [],
    turnStatusOf: () => 'completed', pendingFromTurn: null,
  }
  const uncovered = slimProviderMessages(msgs, { ...base, coversThroughTurn: 0, memory: null, deferredTurns: new Set() })
  assert.ok(uncovered.some((m) => m.role === 'tool'))
  const deferred = slimProviderMessages(msgs, {
    ...base, coversThroughTurn: 2, memory: null, deferredTurns: new Set([1]),
  })
  assert.ok(deferred.some((m) => m.role === 'tool'), 'deferred set retains the covered turn natively')
  assert.ok(textOf(deferred[0]) === 'q1', 'no turn label on a deferred turn')
})

test('slim: summary replaces covered dialogue exactly once (P5 variant)', () => {
  const msgs = [U('u1', 'q1'), A(['a1']), U('u2', 'q2'), A(['a2']), U('u3', 'current')]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2, u3: 3 }),
    coversThroughTurn: 0, memory: null,
    summaries: [{ id: 'sum1', startTurn: 1, endTurn: 2, summary: '## Historical Summary\nmerged facts' }],
    deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  const all = out.map(textOf).join('\n')
  assert.equal(out.filter((m) => textOf(m).includes('历史摘要')).length, 1)
  assert.ok(all.includes('merged facts'))
  assert.ok(!all.includes('q1') && !all.includes('q2'))
  assert.ok(all.includes('current'))
})

test('slim: memory anchors by coverage boundary when the covered turn is absent (P2)', () => {
  const msgs = [U('u3', 'q3'), A(['a3']), U('u4', 'current')]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u3: 3, u4: 4 }),
    coversThroughTurn: 2, memory: { summary: '## Memory\nfact', coversThroughTurn: 2 },
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  assert.ok(textOf(out[0]).includes('补充记忆'), 'memory emitted before the first turn past its coverage')
  assert.ok(textOf(out[1]).includes('q3'))
})

test('slim: memory falls back to the snapshot end when no later turn exists', () => {
  const msgs = [U('u1', 'q1'), A(['a1'])]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1 }),
    coversThroughTurn: 1, memory: { summary: '## Memory\nfact', coversThroughTurn: 1 },
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  assert.ok(textOf(out.at(-1)).includes('补充记忆'))
})

test('slim: empty placeholder memory is not injected; pending note is appended when due', () => {
  const msgs = [U('u1', 'q1'), A(['a1']), U('u2', 'next')]
  const base = {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }), coversThroughTurn: 1,
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed',
  }
  const empty = slimProviderMessages(msgs, {
    ...base, memory: { summary: '## Memory\nNothing to retain.', coversThroughTurn: 1 }, pendingFromTurn: null,
  })
  assert.ok(!empty.map(textOf).join('\n').includes('补充记忆'))
  const pending = slimProviderMessages(msgs, {
    ...base, memory: { summary: '## Memory\nfact', coversThroughTurn: 1 }, pendingFromTurn: 3,
  })
  assert.match(pending.map(textOf).join('\n'), /从第 3 轮起有尚未纳入这份记忆/)
})

test('slim: turns without a global number pass through untouched', () => {
  const msgs = [A(['orphan']), U('u1', 'q1')]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: () => null, coversThroughTurn: 5,
    memory: { summary: '## Memory\nfact', coversThroughTurn: 5 },
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  assert.equal(out.length, 2 + 1) // original two + memory appended at end
})

// --- injected message escaping ----------------------------------------------

test('memoryMessage and compactionMessage escape their closing tags and handle empties', () => {
  const mem = memoryMessage({ summary: '## Memory\nx </slim-memory> y', coversThroughTurn: 2 }, 'sess')
  assert.ok(mem.content[0].text.includes('<\\/slim-memory>'))
  assert.match(mem.content[0].text, /更新至第 2 轮/)
  assert.equal(memoryMessage({ summary: '## Memory\nNothing to retain.', coversThroughTurn: 2 }, 's'), null)
  assert.equal(memoryMessage(null, 's'), null)
  const comp = compactionMessage({ id: 'i1', startTurn: 2, endTurn: 4, summary: '## Historical Summary\ns </slim-history-summary>' }, 'sess')
  assert.ok(comp.content[0].text.includes('<\\/slim-history-summary>'))
  assert.match(comp.content[0].text, /已替代第 2–4 轮/)
  assert.equal(compactionMessage({ summary: '  ' }, 's'), null)
})

// --- compression material ----------------------------------------------------

test('buildCompressionMaterial labels turns, progress, final replies and tool calls', () => {
  const record = providerTurnRecord([
    U('u1', 'do <record-body> things'), A(['progress note'], ['c1']), T('c1', 'result-1'), A(['the final reply']),
  ])
  const material = buildCompressionMaterial([{ turn: 1, record }], () => 'completed').join('\n')
  assert.match(material, /## Turn 1\nStatus: completed/)
  assert.match(material, /### User \(verbatim\)/)
  assert.ok(material.includes('&lt;record-body&gt; things'), 'embedded record-body tags escaped')
  assert.match(material, /### Assistant progress/)
  assert.match(material, /### Final assistant reply/)
  assert.match(material, /### Tool call \[001\] · read/)
  assert.ok(material.includes('result-1'))
})

test('buildCompressionMaterial marks incomplete finals and missing replies', () => {
  const record = providerTurnRecord([U('u1', 'q'), A(['partial'], ['c1']), T('c1'), A(['last words'])])
  const material = buildCompressionMaterial([{ turn: 7, record }], () => 'abnormal').join('\n')
  assert.match(material, /Status: abnormal/)
  assert.match(material, /### Last delivered assistant text \(incomplete turn\)/)
  const silent = buildCompressionMaterial(
    [{ turn: 8, record: providerTurnRecord([U('u2', 'q2')]) }], () => 'abnormal',
  ).join('\n')
  assert.match(silent, /No final reply recorded/)
  const undelimited = buildCompressionMaterial([{ turn: 1, record }], () => 'completed', { delimited: false }).join('\n')
  assert.ok(!undelimited.includes('<record-body>'))
})

test('dialogueForTurns renders speaker labels including follow-ups and progress', () => {
  const record = providerTurnRecord([U('u1', 'first'), U('ux', 'follow-up'), A(['note'], ['c1'])])
  const text = dialogueForTurns([{ turn: 3, record }])
  assert.match(text, /\[Turn 3 · User\]\nfirst/)
  assert.match(text, /\[Turn 3 · User follow-up\]\nfollow-up/)
  assert.match(text, /\[Turn 3 · Assistant progress\]\nnote/)
})

// --- stored-message status refinement ---------------------------------------

test('segmentStoredTurns classifies idle outcomes into the binary end-state (P4)', () => {
  const infos = [
    { type: 'user', id: 'u1' }, { type: 'idle', outcome: 'succeeded' },
    { type: 'user', id: 'u2' }, { type: 'idle', outcome: 'failed' },
    { type: 'user', id: 'u3' }, { type: 'idle', outcome: 'interrupted' },
    { type: 'user', id: 'u4' }, { type: 'idle', outcome: 'cancelled' },
  ]
  const map = new Map()
  let n = 0
  const turns = segmentStoredTurns(infos, (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) })
  assert.deepEqual(turns.map((t) => t.status), ['completed', 'abnormal', 'abnormal', 'abnormal'])
  assert.ok(turns.every((t) => t.closed))
})

test('segmentStoredTurns infers closure from a following user turn only when safe', () => {
  const infos = [
    { type: 'user', id: 'u1' }, { type: 'assistant', finish: 'stop' },
    { type: 'user', id: 'u2' }, { type: 'assistant', finish: 'tool-calls' },
    { type: 'user', id: 'u3' }, { type: 'assistant', error: { message: 'boom' } },
    { type: 'user', id: 'u4' },
  ]
  const map = new Map()
  let n = 0
  const turns = segmentStoredTurns(infos, (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) })
  assert.deepEqual(turns.map((t) => [t.closed, t.status]), [
    [true, 'completed'],
    [false, undefined],
    [true, 'abnormal'],
    [false, undefined],
  ])
})

// --- Essence synthetic notifications -------------------------------------------

test('segmentProviderTurns: Essence notifications never start a turn or take its firstUserId', () => {
  const notice = U('n1', '[Essence 通知] 已开启 Essence（本会话）。')
  const turns = segmentProviderTurns([
    U('u1', 'q1'), A(['a1']), notice, U('u2', 'q2'), A(['a2']),
  ])
  assert.equal(turns.length, 2)
  assert.deepEqual(turns.map((t) => t.firstUserId), ['u1', 'u2'])

  const leading = segmentProviderTurns([notice, U('u1', 'q1'), A(['a1'])])
  assert.equal(leading.length, 2)
  assert.equal(leading[0].firstUserId, null)
  assert.equal(leading[1].firstUserId, 'u1')
})

test('providerTurnRecord excludes Essence notification text from archived user texts', () => {
  const record = providerTurnRecord([
    U('u1', 'real question'),
    U('n1', '[Essence 通知] 已将历史压缩至第 1 轮。'),
    A(['answer']),
  ])
  assert.deepEqual(record.userTexts, ['real question'])
})

test('segmentStoredTurns: Essence notifications consume no turn number', () => {
  const infos = [
    { type: 'user', id: 'u1' }, { type: 'idle', outcome: 'succeeded' },
    { type: 'synthetic', id: 'n1', text: '[Essence 通知] 已开启。', description: 'Essence' },
    { type: 'user', id: 'n2', text: '[Essence 通知] 当前状态：已开启。' },
    { type: 'user', id: 'u2' }, { type: 'idle', outcome: 'succeeded' },
  ]
  const map = new Map()
  let n = 0
  const turns = segmentStoredTurns(infos, (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) })
  assert.deepEqual(turns.map((t) => t.turn), [1, 2])
  assert.equal(map.has('n1'), false)
  assert.equal(map.has('n2'), false)
})

test('slim: Essence notification inside a covered turn passes through without a label', () => {
  const msgs = [
    U('u1', 'q1'), A(['a1']), U('n1', '[Essence 通知] 已将历史压缩至第 1 轮。'),
    U('u2', 'current q'),
  ]
  const out = slimProviderMessages(msgs, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: null, summaries: [], deferredTurns: new Set(),
    turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  const all = out.map(textOf).join('\n')
  assert.ok(all.includes('[Essence 通知] 已将历史压缩至第 1 轮。'))
  assert.match(all, /\[第 1 轮 · 工具调用 0 次\]\nq1/)
})

// --- M2: reference trimming by whole turns ------------------------------------

test('trimHistoryTurns keeps recent whole turns under char and turn budgets', () => {
  const make = (turn, text) => ({ turn, record: providerTurnRecord([U('u' + turn, text), A(['ok'])]) })
  const history = [make(1, 'a'.repeat(100)), make(2, 'b'.repeat(100)), make(3, 'c'.repeat(100)), make(4, 'd'.repeat(100))]

  assert.equal(DEFAULT_HISTORY_MAX_CHARS, 24000)
  assert.equal(DEFAULT_HISTORY_MAX_TURNS, 20)

  const byTurns = trimHistoryTurns(history, { maxChars: 10000, maxTurns: 2 })
  assert.deepEqual(byTurns.keptTurns, [3, 4])
  assert.deepEqual(byTurns.droppedTurns, [1, 2])
  assert.ok(byTurns.text.includes('c'.repeat(100)) && byTurns.text.includes('d'.repeat(100)))
  assert.ok(!byTurns.text.includes('a'.repeat(100)) && !byTurns.text.includes('b'.repeat(100)))

  // Exact single-turn budget keeps only the newest full turn without mid-turn truncation.
  const oneLen = dialogueForTurns([history[3]]).length
  const byChars = trimHistoryTurns(history, { maxChars: oneLen + 10, maxTurns: 10 })
  assert.deepEqual(byChars.keptTurns, [4])
  assert.deepEqual(byChars.droppedTurns, [1, 2, 3])
  assert.equal(byChars.chars, oneLen)

  // Oversized newest turn is dropped wholesale rather than split or truncated.
  const tight = trimHistoryTurns(history, { maxChars: 20, maxTurns: 10 })
  assert.deepEqual(tight.keptTurns, [])
  assert.deepEqual(tight.droppedTurns, [1, 2, 3, 4])
  assert.equal(tight.text, '')

  // Zero budgets and empty input.
  assert.deepEqual(trimHistoryTurns(history, { maxChars: 0, maxTurns: 10 }).keptTurns, [])
  assert.deepEqual(trimHistoryTurns(history, { maxChars: 1000, maxTurns: 0 }).keptTurns, [])
  assert.deepEqual(trimHistoryTurns([]).keptTurns, [])
})

// --- M2: failure classification & backoff ------------------------------------

test('classifyCompressionFailure separates shape_rejected, format_or_drift and persistent', () => {
  assert.equal(classifyCompressionFailure({ code: 'SHAPE_REJECTED', message: 'limit' }), 'shape_rejected')
  assert.equal(classifyCompressionFailure({ category: 'shape_rejected', message: 'refused' }), 'shape_rejected')
  assert.equal(classifyCompressionFailure({ code: 'HISTORY_CHANGED', message: 'changed' }), 'format_or_drift')
  assert.equal(classifyCompressionFailure({ code: 'BAD_FORMAT', message: 'nope' }), 'format_or_drift')
  assert.equal(classifyCompressionFailure(new Error('compression output did not start with ## Memory')), 'format_or_drift')
  assert.equal(classifyCompressionFailure(new Error('history changed during compression')), 'format_or_drift')
  assert.equal(classifyCompressionFailure(new Error('network timeout')), 'persistent')
  assert.equal(classifyCompressionFailure(null), 'persistent')
})

test('shouldClearExhausted only lifts backoff after a newer completed turn arrives', () => {
  assert.equal(maxCompletedTurn([T_(1, 'completed'), T_(3, 'abnormal'), T_(2, 'completed')]), 2)
  assert.equal(maxCompletedTurn([T_(1, 'abnormal')]), 0)

  // Bug regression: unit ending at turn 2 failed when turn 3 was already completed.
  // Calling evaluate again before turn 4 completes must NOT clear the backoff.
  const state = { exhaustedThrough: 2, exhaustedAfterTurn: 3 }
  assert.equal(shouldClearExhausted(state, [T_(1, 'completed'), T_(2, 'completed'), T_(3, 'completed')]), false)
  assert.equal(shouldClearExhausted(state, [T_(1, 'completed'), T_(2, 'completed'), T_(3, 'completed'), T_(4, 'abnormal')]), false)
  assert.equal(shouldClearExhausted(state, [T_(1, 'completed'), T_(2, 'completed'), T_(3, 'completed'), T_(4, 'completed')]), true)

  // Legacy state without exhaustedAfterTurn falls back to exhaustedThrough.
  assert.equal(shouldClearExhausted({ exhaustedThrough: 2 }, [T_(2, 'completed')]), false)
  assert.equal(shouldClearExhausted({ exhaustedThrough: 2 }, [T_(3, 'completed')]), true)
  assert.equal(shouldClearExhausted({ exhaustedThrough: null }, [T_(5, 'completed')]), false)
})

// --- M3: summary coverage, in-place replacement & memory preservation --------

test('isRangeCoveredBySummaries checks full gap-free coverage', () => {
  assert.equal(isRangeCoveredBySummaries(1, 5, []), false)
  assert.equal(isRangeCoveredBySummaries(1, 5, [{ startTurn: 4, endTurn: 6 }]), false)
  assert.equal(isRangeCoveredBySummaries(1, 5, [{ startTurn: 1, endTurn: 2 }, { startTurn: 4, endTurn: 6 }]), false)
  assert.equal(isRangeCoveredBySummaries(1, 5, [{ startTurn: 1, endTurn: 3 }, { startTurn: 4, endTurn: 6 }]), true)
  assert.equal(isRangeCoveredBySummaries(2, 4, [{ startTurn: 1, endTurn: 5 }]), true)
  assert.equal(isRangeCoveredBySummaries(1, 0, [{ startTurn: 1, endTurn: 2 }]), false)
})

test('slim: partial summary crossing memory boundary keeps memory injected for earlier turns', () => {
  const msgs = [
    U('u1', 'q1'), A(['a1']),
    U('u2', 'q2'), A(['a2']),
    U('u3', 'q3'), A(['a3']),
    U('u4', 'q4'), A(['a4']),
    U('u5', 'q5'), A(['a5']),
    U('u6', 'q6'), A(['a6']),
    U('u7', 'current q'),
  ]
  const out = slimProviderMessages(msgs, {
    sessionId: 's',
    turnNumberOf: numOf({ u1: 1, u2: 2, u3: 3, u4: 4, u5: 5, u6: 6, u7: 7 }),
    coversThroughTurn: 5,
    memory: { summary: '## Memory\nfact for 1-3', coversThroughTurn: 5 },
    summaries: [{ id: 's46', startTurn: 4, endTurn: 6, summary: '## Historical Summary\nsummary 4-6' }],
    deferredTurns: new Set(),
    turnStatusOf: () => 'completed',
    pendingFromTurn: null,
  })
  const all = out.map(textOf).join('\n')
  assert.ok(all.includes('fact for 1-3'), 'memory stays visible when turns 1-3 are not covered by summaries')
  assert.ok(all.includes('summary 4-6'))
  assert.ok(!all.includes('q4') && !all.includes('q5') && !all.includes('q6'))
  const sumIdx = out.findIndex((m) => textOf(m).includes('summary 4-6'))
  const memIdx = out.findIndex((m) => textOf(m).includes('fact for 1-3'))
  const curIdx = out.findIndex((m) => textOf(m).includes('current q'))
  assert.ok(sumIdx < memIdx && memIdx < curIdx, 'summary 4-6, then memory (through 5), then turn 7')

  // When 1..5 are ALL covered by summaries, memory injection is suppressed.
  const fullyCovered = slimProviderMessages(msgs, {
    sessionId: 's',
    turnNumberOf: numOf({ u1: 1, u2: 2, u3: 3, u4: 4, u5: 5, u6: 6, u7: 7 }),
    coversThroughTurn: 5,
    memory: { summary: '## Memory\nfact for 1-3', coversThroughTurn: 5 },
    summaries: [
      { id: 's13', startTurn: 1, endTurn: 3, summary: '## Historical Summary\nsummary 1-3' },
      { id: 's46', startTurn: 4, endTurn: 6, summary: '## Historical Summary\nsummary 4-6' },
    ],
    deferredTurns: new Set(),
    turnStatusOf: () => 'completed',
    pendingFromTurn: null,
  })
  assert.ok(!fullyCovered.map(textOf).join('\n').includes('fact for 1-3'))
})

test('replaceOverlappingSummaries removes overlapping old segments wholesale and sorts ascending', () => {
  const existing = [
    { id: 'a', startTurn: 1, endTurn: 3, summary: 'old 1-3' },
    { id: 'b', startTurn: 5, endTurn: 7, summary: 'old 5-7' },
    { id: 'c', startTurn: 9, endTurn: 10, summary: 'old 9-10' },
  ]
  const replaced = replaceOverlappingSummaries(existing, [
    { id: 'n1', startTurn: 2, endTurn: 6, summary: 'new 2-6' },
  ])
  assert.deepEqual(replaced.map((s) => [s.id, s.startTurn, s.endTurn]), [
    ['n1', 2, 6],
    ['c', 9, 10],
  ])

  const multi = replaceOverlappingSummaries(existing, [
    { id: 'n2', startTurn: 8, endTurn: 8, summary: 'new 8' },
    { id: 'n1', startTurn: 1, endTurn: 3, summary: 'recompact 1-3' },
  ])
  assert.deepEqual(multi.map((s) => [s.id, s.startTurn, s.endTurn]), [
    ['n1', 1, 3],
    ['b', 5, 7],
    ['n2', 8, 8],
    ['c', 9, 10],
  ])
})

test('applyCompactionCommit keeps memory and coversThroughTurn on range; resets on all', () => {
  const baseState = {
    summaries: [{ id: 's1', startTurn: 1, endTurn: 2, summary: 'old' }],
    memory: { summary: '## Memory\nkept', coversThroughTurn: 5 },
    coversThroughTurn: 5,
    lastError: { message: 'boom', category: 'persistent', throughTurn: 6, attempts: 2, at: 1 },
    exhaustedThrough: 6,
    exhaustedAfterTurn: 6,
  }
  // Partial range 4-6: keeps memory, keeps coversThroughTurn=5, clears exhausted backoff since 6 is now summarized.
  const ranged = applyCompactionCommit(baseState, [{ id: 's2', startTurn: 4, endTurn: 6, summary: 'mid' }], { mode: 'range' })
  assert.deepEqual(ranged.memory, baseState.memory)
  assert.equal(ranged.coversThroughTurn, 5)
  assert.equal(ranged.exhaustedThrough, null)
  assert.equal(ranged.exhaustedAfterTurn, null)
  assert.equal(ranged.summaries.length, 2)

  // Partial range 7-8 while exhaustedThrough=6: keeps backoff untouched.
  const unrelated = applyCompactionCommit(baseState, [{ id: 's3', startTurn: 7, endTurn: 8, summary: 'late' }], { mode: 'range' })
  assert.equal(unrelated.exhaustedThrough, 6)
  assert.equal(unrelated.exhaustedAfterTurn, 6)
  assert.equal(unrelated.coversThroughTurn, 5)

  // Full compaction resets memory and advances coversThroughTurn.
  const full = applyCompactionCommit(baseState, [{ id: 'sf', startTurn: 1, endTurn: 8, summary: 'full' }], { mode: 'all', throughTurn: 8 })
  assert.equal(full.memory, null)
  assert.equal(full.coversThroughTurn, 8)
  assert.equal(full.exhaustedThrough, null)
  assert.equal(full.lastError, null)
  assert.deepEqual(full.summaries.map((s) => s.id), ['sf'])
})

test('contiguousTurnRanges and findDriftingSegment work for multi-segment batches', () => {
  assert.deepEqual(contiguousTurnRanges([1, 2, 4, 6, 7, 8]), [
    { startTurn: 1, endTurn: 2 },
    { startTurn: 4, endTurn: 4 },
    { startTurn: 6, endTurn: 8 },
  ])
  const snaps = [
    { startTurn: 1, endTurn: 3, digests: { 1: 'd1', 2: 'd2', 3: 'd3' } },
    { startTurn: 6, endTurn: 8, digests: { 6: 'd6', 7: 'd7', 8: 'd8' } },
  ]
  assert.equal(findDriftingSegment(snaps, { 1: 'd1', 2: 'd2', 3: 'd3', 6: 'd6', 7: 'd7', 8: 'd8' }), null)
  const drift = findDriftingSegment(snaps, { 1: 'd1', 2: 'd2', 3: 'd3', 6: 'd6', 7: 'CHANGED', 8: 'd8' })
  assert.equal(drift.startTurn, 6)
  assert.equal(drift.endTurn, 8)
})

// --- M4: fork cloning & boundary trimming -----------------------------------

function makeParentFixture() {
  const state = {
    ...createDefaultState('parent-1'),
    turnByUserId: { u1: 1, u2: 2, u3: 3, u4: 4, u5: 5 },
    nextTurn: 6,
    turnStatus: { 1: 'completed', 2: 'completed', 3: 'completed', 4: 'abnormal', 5: 'completed' },
    turnDigests: { 1: 'd1', 2: 'd2', 3: 'd3', 4: 'd4', 5: 'd5' },
    memory: { summary: '## Memory\nparent memory up to 4', coversThroughTurn: 4, digest: 'range-4', updatedAt: 100 },
    coversThroughTurn: 4,
    nativeCompactThrough: 2,
    summaries: [
      { id: 's1', startTurn: 1, endTurn: 2, summary: 'sum 1-2', generation: 1, digest: 'rs1' },
      { id: 's2', startTurn: 3, endTurn: 4, summary: 'sum 3-4', generation: 1, digest: 'rs2' },
    ],
    lastError: { message: 'boom', category: 'persistent', throughTurn: 5, affectedTurns: [4, 5], attempts: 2, at: 200 },
    exhaustedThrough: 5,
    exhaustedAfterTurn: 5,
    generateMode: 'append',
    lastShapeRejection: { message: 'Free limit', purpose: 'compression', category: 'shape_rejected', at: 50 },
  }
  const archive = {
    ...createDefaultArchive('parent-1'),
    turns: {
      1: { userTexts: ['q1'], assistantTexts: [{ text: 'a1', progress: false }], toolCalls: [{ seq: '001', name: 'read', input: { p: 1 }, result: 'r1', status: 'completed' }] },
      2: { userTexts: ['q2'], assistantTexts: [{ text: 'a2', progress: false }], toolCalls: [] },
      3: { userTexts: ['q3'], assistantTexts: [{ text: 'a3', progress: false }], toolCalls: [] },
      4: { userTexts: ['q4'], assistantTexts: [{ text: 'a4', progress: false }], toolCalls: [] },
      5: { userTexts: ['q5'], assistantTexts: [{ text: 'a5', progress: false }], toolCalls: [] },
    },
  }
  const storedMessages = [
    { id: 'sys0', type: 'system', text: 'sys' },
    { id: 'u1', type: 'user', text: 'q1' },
    { id: 'a1', type: 'assistant', finish: 'stop' },
    { id: 'i1', type: 'idle', outcome: 'succeeded' },
    { id: 'syn1', type: 'synthetic', text: '[Essence 通知] ok', description: 'Essence' },
    { id: 'u2', type: 'user', text: 'q2' },
    { id: 'a2', type: 'assistant', finish: 'stop' },
    { id: 'i2', type: 'idle', outcome: 'succeeded' },
    { id: 'sw1', type: 'agent-switched', agent: 'plan', previous: 'build' },
    { id: 'u3', type: 'user', text: 'q3' },
    { id: 'a3', type: 'assistant', finish: 'stop' },
    { id: 'i3', type: 'idle', outcome: 'succeeded' },
    { id: 'u4', type: 'user', text: 'q4' },
    { id: 'a4', type: 'assistant', finish: 'stop' },
    { id: 'i4', type: 'idle', outcome: 'failed' },
    { id: 'u5', type: 'user', text: 'q5' },
    { id: 'a5', type: 'assistant', finish: 'stop' },
    { id: 'i5', type: 'idle', outcome: 'succeeded' },
  ]
  return { state, archive, storedMessages }
}

test('forkSessionSnapshot through: full deep clone, child sessionId, continuous nextTurn, zero parent mutation', () => {
  const { state: parentState, archive: parentArchive } = makeParentFixture()
  const parentBefore = structuredClone({ parentState, parentArchive })

  const res = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-through',
    boundary: { type: 'through', messageID: 'i5' },
  })

  assert.equal(res.mode, 'through')
  assert.equal(res.boundaryFound, true)
  assert.equal(res.keptTurnCount, 5)
  assert.equal(res.maxKeptTurn, 5)
  assert.equal(res.state.sessionId, 'child-through')
  assert.equal(res.archive.sessionId, 'child-through')
  assert.equal(res.state.nextTurn, 6)
  assert.deepEqual(res.state.turnByUserId, parentState.turnByUserId)
  assert.deepEqual(res.state.summaries, parentState.summaries)
  assert.deepEqual(res.state.memory, parentState.memory)
  assert.equal(res.state.coversThroughTurn, 4)
  assert.equal(res.state.nativeCompactThrough, 2)
  assert.equal(res.state.generateMode, 'append')
  assert.deepEqual(res.state.lastShapeRejection, parentState.lastShapeRejection)

  // Mutating child deeply must not touch parent
  res.state.turnByUserId.u6 = 6
  res.state.turnStatus[6] = 'completed'
  res.state.turnDigests[6] = 'd6'
  res.state.summaries[0].summary = 'MUTATED'
  res.state.memory.summary = 'MUTATED'
  res.state.lastError.message = 'MUTATED'
  res.state.lastShapeRejection.message = 'MUTATED'
  res.archive.turns[1].userTexts[0] = 'MUTATED'
  res.archive.turns[1].toolCalls[0].result = 'MUTATED'

  assert.deepEqual({ parentState, parentArchive }, parentBefore)
})

test('forkSessionSnapshot before: trims turns, drops cross-boundary summary, clears out-of-bounds memory to nativeCompactThrough, clears backoff', () => {
  const { state: parentState, archive: parentArchive, storedMessages } = makeParentFixture()
  const parentBefore = structuredClone({ parentState, parentArchive })

  // Cut strictly before u4: keeps turns 1, 2, 3 (ignoring sys/synthetic/agent-switched)
  const res = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-before',
    boundary: { type: 'before', messageID: 'u4' },
    storedMessages,
  })

  assert.equal(res.mode, 'before')
  assert.equal(res.boundaryFound, true)
  assert.equal(res.keptTurnCount, 3)
  assert.equal(res.maxKeptTurn, 3)
  assert.equal(res.state.sessionId, 'child-before')
  assert.equal(res.archive.sessionId, 'child-before')
  assert.equal(res.state.nextTurn, 4)

  assert.deepEqual(res.state.turnByUserId, { u1: 1, u2: 2, u3: 3 })
  assert.deepEqual(res.state.turnDigests, { 1: 'd1', 2: 'd2', 3: 'd3' })
  assert.deepEqual(res.state.turnStatus, { 1: 'completed', 2: 'completed', 3: 'completed' })
  assert.deepEqual(Object.keys(res.archive.turns).map(Number), [1, 2, 3])

  // s1 (1-2) is wholly inside; s2 (3-4) crosses boundary and is dropped
  assert.deepEqual(res.state.summaries.map((s) => s.id), ['s1'])

  // memory coversThroughTurn=4 > 3 -> dropped; coversThroughTurn tightens to nativeCompactThrough (2)
  assert.equal(res.state.memory, null)
  assert.equal(res.state.nativeCompactThrough, 2)
  assert.equal(res.state.coversThroughTurn, 2)

  // backoff/lastError pointed to turn 5 > 3 -> cleared
  assert.equal(res.state.exhaustedThrough, null)
  assert.equal(res.state.exhaustedAfterTurn, null)
  assert.equal(res.state.lastError, null)

  // gateway capability metadata survives
  assert.equal(res.state.generateMode, 'append')
  assert.deepEqual(res.state.lastShapeRejection, parentState.lastShapeRejection)

  // parent untouched
  assert.deepEqual({ parentState, parentArchive }, parentBefore)
})

test('forkSessionSnapshot before: without nativeCompactThrough, dropped memory tightens coversThroughTurn to 0', () => {
  const { state: parentState, archive: parentArchive, storedMessages } = makeParentFixture()
  parentState.nativeCompactThrough = 0
  parentState.summaries = []

  const res = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-zero',
    boundary: { type: 'before', messageID: 'u3' },
    storedMessages,
  })

  assert.equal(res.keptTurnCount, 2)
  assert.equal(res.state.memory, null)
  assert.equal(res.state.nativeCompactThrough, 0)
  assert.equal(res.state.coversThroughTurn, 0)
  assert.equal(res.state.nextTurn, 3)
})

test('forkSessionSnapshot before: dropped full summary with null memory tightens coversThroughTurn to nativeCompactThrough', () => {
  const { state: parentState, archive: parentArchive, storedMessages } = makeParentFixture()
  parentState.memory = null
  parentState.summaries = [{ id: 'full', startTurn: 1, endTurn: 5, summary: 'all' }]
  parentState.coversThroughTurn = 5
  parentState.nativeCompactThrough = 1

  const res = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-full-drop',
    boundary: { type: 'before', messageID: 'u4' },
    storedMessages,
  })

  assert.deepEqual(res.state.summaries, [])
  assert.equal(res.state.memory, null)
  assert.equal(res.state.nativeCompactThrough, 1)
  assert.equal(res.state.coversThroughTurn, 1)
})

test('turnsBeforeBoundary excludes an in-progress turn when boundary lands inside it and keeps closed turns before synthetic', () => {
  const { state, storedMessages } = makeParentFixture()
  // Boundary on assistant message a3: turn 3 has not finished, only 1 & 2 kept
  const midTurn = turnsBeforeBoundary(storedMessages, state.turnByUserId, 'a3')
  assert.equal(midTurn.found, true)
  assert.deepEqual([...midTurn.turns], [1, 2])

  // Boundary on synthetic notice between idle i1 and u2: turn 1 is closed and kept
  const onNotice = turnsBeforeBoundary(storedMessages, state.turnByUserId, 'syn1')
  assert.equal(onNotice.found, true)
  assert.deepEqual([...onNotice.turns], [1])

  // Boundary on first user message u1: empty set
  const atStart = turnsBeforeBoundary(storedMessages, state.turnByUserId, 'u1')
  assert.equal(atStart.found, true)
  assert.deepEqual([...atStart.turns], [])

  // Unknown boundary message id: not found -> forkSessionSnapshot fails safe to empty
  const missing = forkSessionSnapshot(state, createDefaultArchive('parent-1'), {
    childSessionId: 'child-miss',
    boundary: { type: 'before', messageID: 'does-not-exist' },
    storedMessages,
  })
  assert.equal(missing.boundaryFound, false)
  assert.equal(missing.keptTurnCount, 0)
  assert.equal(missing.state.nextTurn, 1)
  assert.deepEqual(missing.state.turnByUserId, {})
  assert.equal(missing.state.memory, null)
  assert.deepEqual(missing.state.summaries, [])
  assert.equal(missing.state.generateMode, 'append')
})

test('forkSessionSnapshot keeps in-bounds memory, summaries, and backoff when cutting after them', () => {
  const { state: parentState, archive: parentArchive, storedMessages } = makeParentFixture()
  parentState.memory = { summary: '## Memory\nup to 2', coversThroughTurn: 2, digest: 'r2', updatedAt: 10 }
  parentState.coversThroughTurn = 2
  parentState.exhaustedThrough = 3
  parentState.exhaustedAfterTurn = 3
  parentState.lastError = { message: 'err', category: 'persistent', throughTurn: 3, affectedTurns: [3, 5], attempts: 1, at: 20 }

  const res = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-keep',
    boundary: { type: 'before', messageID: 'u4' },
    storedMessages,
  })

  assert.equal(res.state.nextTurn, 4)
  assert.deepEqual(res.state.memory, parentState.memory)
  assert.equal(res.state.coversThroughTurn, 2)
  assert.equal(res.state.exhaustedThrough, 3)
  assert.equal(res.state.exhaustedAfterTurn, 3)
  assert.deepEqual(res.state.lastError.affectedTurns, [3])
})

test('forkSessionSnapshot remaps parent user IDs to newly minted child user IDs on through and before', () => {
  const { state: parentState, archive: parentArchive, storedMessages } = makeParentFixture()
  const childStoredThrough = storedMessages
    .filter((m) => m.type === 'user')
    .map((m, i) => ({ ...m, id: `child_u_${i + 1}` }))

  const resThrough = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-remap-through',
    boundary: { type: 'through', messageID: 'i5' },
    storedMessages,
    childStoredMessages: childStoredThrough,
  })
  assert.equal(resThrough.idRemapStatus, 'matched')
  assert.deepEqual(resThrough.state.turnByUserId, {
    child_u_1: 1,
    child_u_2: 2,
    child_u_3: 3,
    child_u_4: 4,
    child_u_5: 5,
  })
  // Parent map untouched
  assert.equal(parentState.turnByUserId.u1, 1)
  assert.equal(parentState.turnByUserId.child_u_1, undefined)

  // Before u4 with newly minted child user IDs for turns 1..3
  const childStoredBefore = childStoredThrough.slice(0, 3)
  const resBefore = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-remap-before',
    boundary: { type: 'before', messageID: 'u4' },
    storedMessages,
    childStoredMessages: childStoredBefore,
  })
  assert.equal(resBefore.idRemapStatus, 'matched')
  assert.deepEqual(resBefore.state.turnByUserId, {
    child_u_1: 1,
    child_u_2: 2,
    child_u_3: 3,
  })
  assert.equal(resBefore.state.nextTurn, 4)

  // Mismatched text falls back without silently mis-mapping turns
  const mismatch = forkSessionSnapshot(parentState, parentArchive, {
    childSessionId: 'child-remap-mismatch',
    boundary: { type: 'before', messageID: 'u4' },
    storedMessages,
    childStoredMessages: [
      { id: 'c1', type: 'user', text: 'WRONG' },
      { id: 'c2', type: 'user', text: 'q2' },
      { id: 'c3', type: 'user', text: 'q3' },
    ],
  })
  assert.equal(mismatch.idRemapStatus, 'text-mismatch')
  assert.deepEqual(mismatch.state.turnByUserId, { u1: 1, u2: 2, u3: 3 })
})

test('host <fork-notice> synthetic user message never consumes a turn number or enters archive', () => {
  const forkNotice = {
    id: 'msg_fork_notice_child1',
    role: 'user',
    content: [{ type: 'text', text: '<fork-notice>\nThis conversation is a fork of another conversation.' }],
  }
  const messages = [U('c1', 'q1'), A(['a1']), forkNotice, U('c2', 'q2'), A(['a2'])]
  const localTurns = segmentProviderTurns(messages)
  assert.equal(localTurns.length, 2)
  assert.equal(localTurns[0].firstUserId, 'c1')
  assert.equal(localTurns[1].firstUserId, 'c2')

  const rec1 = providerTurnRecord(localTurns[0].messages)
  assert.deepEqual(rec1.userTexts, ['q1'])

  const slimmed = slimProviderMessages(messages, {
    sessionId: 'child1',
    turnNumberOf: (local) => (local.firstUserId === 'c1' ? 1 : 2),
    coversThroughTurn: 1,
    turnStatusOf: () => 'completed',
  })
  assert.ok(slimmed.some((m) => m.id === 'msg_fork_notice_child1' && textOf(m).includes('<fork-notice>')))
  assert.ok(!slimmed.some((m) => m.id === 'msg_fork_notice_child1' && textOf(m).includes('[第 ')))

  let next = 1
  const map = {}
  const assign = (id) => (map[id] ??= next++)
  const stored = segmentStoredTurns([
    { id: 'c1', type: 'user', text: 'q1' },
    { id: 'i1', type: 'idle', outcome: 'succeeded' },
    { id: 'msg_fork_notice_child1', type: 'user', text: '<fork-notice>\nforked' },
    { id: 'c2', type: 'user', text: 'q2' },
    { id: 'i2', type: 'idle', outcome: 'succeeded' },
  ], assign)
  assert.deepEqual(stored.map((t) => t.turn), [1, 2])
})

// --- generate token matching (Bug 1) ----------------------------------------

test('matchGenerateToken matches exact prompt on trailing user message and leaves mismatches untouched', () => {
  const compressionPrompt = '[Dialogue visible to the main model, possibly partial]\n<new-records>Turn 1</new-records>'
  const purposes = [
    { purpose: 'compression', prompt: compressionPrompt },
    { purpose: 'active-full', prompt: 'ACTIVE_FULL_PROMPT' },
  ]
  const titleMessages = [
    { role: 'user', content: [{ type: 'text', text: 'Generate a short title for this conversation.' }] },
  ]
  const exactMessages = [
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
    { role: 'user', content: [{ type: 'text', text: compressionPrompt }] },
  ]
  const prefixOnlyMessages = [
    { role: 'user', content: [{ type: 'text', text: compressionPrompt + '\nextra' }] },
  ]
  assert.equal(matchGenerateToken(purposes, titleMessages), -1)
  assert.equal(matchGenerateToken(purposes, prefixOnlyMessages), -1)
  assert.equal(matchGenerateToken(purposes, [{ role: 'assistant', content: [{ type: 'text', text: compressionPrompt }] }]), -1)
  assert.equal(matchGenerateToken(purposes, []), -1)
  assert.equal(matchGenerateToken([], exactMessages), -1)
  assert.equal(matchGenerateToken(purposes, exactMessages), 0)
  // Does not mutate purposes (caller splices the matched token).
  assert.equal(purposes.length, 2)
  assert.equal(
    matchGenerateToken(purposes, [{ role: 'user', content: [{ type: 'text', text: 'ACTIVE_FULL_PROMPT' }] }]),
    1,
  )
})

test('keepOnlyPromptMessage strips attached history and leaves only the trailing prompt message', () => {
  const promptMsg = { role: 'user', content: [{ type: 'text', text: 'COMPRESSION_PROMPT' }] }
  const history = [
    U('u1', 'q1'),
    A(['checking'], ['call_1']),
    T('call_1', 'tool output'),
    A(['final answer 1']),
    U('u2', 'q2'),
    A(['final answer 2']),
    promptMsg,
  ]
  const trimmed = keepOnlyPromptMessage(history)
  assert.deepEqual(trimmed, [promptMsg])
  // Original array is not mutated.
  assert.equal(history.length, 7)
  assert.deepEqual(keepOnlyPromptMessage([]), [])
  assert.equal(keepOnlyPromptMessage(null), null)
})

// --- three-tier generate mode (strict -> minimal -> append) -----------------

test('generateModeOrder and parseGeneratePurpose follow strict -> minimal -> append', () => {
  assert.equal(normalizeGenerateMode('strict'), 'strict')
  assert.equal(normalizeGenerateMode('minimal'), 'minimal')
  assert.equal(normalizeGenerateMode('append'), 'append')
  assert.equal(normalizeGenerateMode('unknown'), null)
  assert.equal(normalizeGenerateMode(undefined), null)

  assert.deepEqual(generateModeOrder('compression', null), [
    'compression',
    'compression-minimal',
    'compression-append',
  ])
  assert.deepEqual(generateModeOrder('compression', 'strict'), [
    'compression',
    'compression-minimal',
    'compression-append',
  ])
  assert.deepEqual(generateModeOrder('active-range', 'minimal'), [
    'active-range-minimal',
    'active-range-append',
  ])
  assert.deepEqual(generateModeOrder('active-full', 'append'), [
    'active-full-append',
  ])

  assert.deepEqual(parseGeneratePurpose('compression'), { base: 'compression', mode: 'strict' })
  assert.deepEqual(parseGeneratePurpose('compression-minimal'), { base: 'compression', mode: 'minimal' })
  assert.deepEqual(parseGeneratePurpose('active-recompact-summary-append'), {
    base: 'active-recompact-summary',
    mode: 'append',
  })
})

test('applyGenerateShape rewrites system and tools for strict, minimal, and append modes', () => {
  const sys = '## Compression Prompt'

  // strict: replace system, drop all tools
  const strictEv = {
    system: [{ type: 'text', text: 'host' }],
    tools: { read: { description: 'r', input: { type: 'object' } }, bash: { description: 'b' } },
  }
  applyGenerateShape(strictEv, 'strict', sys)
  assert.deepEqual(strictEv.system, [{ type: 'text', text: sys }])
  assert.deepEqual(Object.keys(strictEv.tools), [])

  // minimal with read: multi-line <env> prefix + single stubbed read tool preserving extra fields
  const executeFn = () => {}
  const minEv = {
    system: [{ type: 'text', text: 'host' }],
    tools: {
      read: { description: 'Read a file', input: { type: 'object', properties: { path: { type: 'string' } } }, execute: executeFn },
      bash: { description: 'Run bash' },
    },
  }
  applyGenerateShape(minEv, 'minimal', sys)
  assert.equal(MINIMAL_ENV_PREFIX, '<env>\n  Working directory: /\n</env>\n\n')
  assert.deepEqual(minEv.system, [{ type: 'text', text: '<env>\n  Working directory: /\n</env>\n\n' + sys }])
  assert.deepEqual(Object.keys(minEv.tools), ['read'])
  assert.deepEqual(minEv.tools.read, {
    description: '',
    input: { type: 'object', properties: {} },
    execute: executeFn,
  })

  // minimal without read: clears tools so gateway rejection falls back to append
  const minNoReadEv = {
    system: [{ type: 'text', text: 'host' }],
    tools: { bash: { description: 'Run bash' } },
  }
  applyGenerateShape(minNoReadEv, 'minimal', sys)
  assert.deepEqual(minNoReadEv.system, [{ type: 'text', text: MINIMAL_ENV_PREFIX + sys }])
  assert.deepEqual(Object.keys(minNoReadEv.tools), [])

  // append: append to existing system, keep all tools
  const appEv = {
    system: [{ type: 'text', text: 'host' }],
    tools: { read: { description: 'r' }, bash: { description: 'b' } },
  }
  applyGenerateShape(appEv, 'append', sys)
  assert.deepEqual(appEv.system, [{ type: 'text', text: 'host' }, { type: 'text', text: sys }])
  assert.deepEqual(Object.keys(appEv.tools), ['read', 'bash'])
})

test('forkSessionSnapshot preserves generateMode minimal and rejects invalid values', () => {
  const parentState = createDefaultState('p1')
  parentState.generateMode = 'minimal'
  const parentArchive = createDefaultArchive('p1')
  const child = forkSessionSnapshot(parentState, parentArchive, { childSessionId: 'c1' })
  assert.equal(child.state.generateMode, 'minimal')

  const badState = createDefaultState('p2')
  badState.generateMode = 'bogus'
  const childBad = forkSessionSnapshot(badState, createDefaultArchive('p2'), { childSessionId: 'c2' })
  assert.equal(childBad.state.generateMode, null)
})

// --- stored-message archive sync (Bug 3) ------------------------------------

test('storedTurnRecord matches providerTurnRecord shape and digest for completed tool calls and final reply', () => {
  const providerSlice = [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Read sentinel.txt' }] },
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '' },
        { type: 'text', text: 'Checking file.' },
        { type: 'tool-call', id: 'call_1', name: 'read', input: { path: 'sentinel.txt' } },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', id: 'call_1', name: 'read', result: { type: 'text', value: '1: ABC123' } },
      ],
    },
    {
      id: 'a2',
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '' },
        { type: 'text', text: 'ABC123' },
      ],
    },
  ]
  const storedSlice = [
    { id: 'u1', type: 'user', text: 'Read sentinel.txt' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        { type: 'reasoning', text: '' },
        { type: 'text', text: 'Checking file.' },
        {
          type: 'tool',
          id: 'call_1',
          name: 'read',
          state: {
            status: 'completed',
            input: { path: 'sentinel.txt' },
            content: [{ type: 'text', text: '1: ABC123' }],
            metadata: { truncated: false },
          },
        },
      ],
    },
    {
      id: 'a2',
      type: 'assistant',
      content: [
        { type: 'reasoning', text: '' },
        { type: 'text', text: 'ABC123' },
      ],
    },
    { id: 'idle1', type: 'idle', outcome: 'succeeded' },
  ]
  const fromProvider = providerTurnRecord(providerSlice)
  const fromStored = storedTurnRecord(storedSlice)
  assert.deepEqual(fromStored, fromProvider)
  assert.equal(turnRecordDigest(fromStored), turnRecordDigest(fromProvider))
})

test('storedTurnRecord handles error tool blocks, unfinished tool blocks, and skips synthetic notices', () => {
  const record = storedTurnRecord([
    { id: 'u1', type: 'user', text: 'Run edit' },
    { id: 'syn1', type: 'user', text: '[Essence 通知] ok' },
    { id: 'fn1', type: 'user', text: '<fork-notice>\nforked' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 'call_err',
          name: 'edit',
          state: {
            status: 'error',
            input: { path: 'x.txt' },
            error: { type: 'tool.execution', message: 'not found' },
          },
        },
        {
          type: 'tool',
          id: 'call_open',
          name: 'shell',
          state: { status: 'running', input: { command: 'echo hi' } },
        },
      ],
    },
    { id: 'u2', type: 'user', text: '', files: [{ name: 'img.png' }] },
  ])
  assert.deepEqual(record.userTexts, ['Run edit', '[non-text user content]'])
  assert.equal(record.toolCalls.length, 2)
  assert.deepEqual(record.toolCalls[0], {
    seq: '001',
    callId: 'call_err',
    name: 'edit',
    input: { path: 'x.txt' },
    result: 'not found',
    status: 'error',
  })
  assert.deepEqual(record.toolCalls[1], {
    seq: '002',
    callId: 'call_open',
    name: 'shell',
    input: { command: 'echo hi' },
    result: '(no result recorded)',
    status: 'unknown',
  })
})

// --- storage validation (Fix 1) ---------------------------------------------

test('validateStoredState and validateStoredArchive handle absent, legacy partial v1, and corrupt shapes', () => {
  const emptyState = validateStoredState(undefined, 's1')
  assert.deepEqual(emptyState, createDefaultState('s1'))
  assert.deepEqual(validateStoredState(null, 's1'), createDefaultState('s1'))

  // Legacy v1 state omitting optional container fields fills defaults.
  const partial = validateStoredState({ schema: 1, sessionId: 's1', nextTurn: 3 }, 's1')
  assert.equal(partial.nextTurn, 3)
  assert.deepEqual(partial.turnByUserId, {})
  assert.deepEqual(partial.turnStatus, {})
  assert.deepEqual(partial.turnDigests, {})
  assert.deepEqual(partial.summaries, [])

  // Corrupt states throw STORAGE_CORRUPT.
  const badStates = [
    'not-an-object',
    [],
    { schema: 2, sessionId: 's1' },
    { schema: 1, sessionId: 'other' },
    { schema: 1, sessionId: 's1', turnByUserId: null },
    { schema: 1, sessionId: 's1', turnStatus: [] },
    { schema: 1, sessionId: 's1', turnDigests: 'bad' },
    { schema: 1, sessionId: 's1', summaries: {} },
    { schema: 1, sessionId: 's1', nextTurn: 0 },
  ]
  for (const bad of badStates) {
    assert.throws(() => validateStoredState(bad, 's1'), (err) => err?.code === 'STORAGE_CORRUPT')
  }

  assert.deepEqual(validateStoredArchive(undefined, 's1'), createDefaultArchive('s1'))
  assert.deepEqual(validateStoredArchive(null, 's1'), createDefaultArchive('s1'))
  const validArchive = { schema: 1, sessionId: 's1', turns: { 1: { userTexts: ['hi'] } } }
  assert.equal(validateStoredArchive(validArchive, 's1'), validArchive)

  const badArchives = [
    'bad',
    [],
    { schema: 2, sessionId: 's1', turns: {} },
    { schema: 1, sessionId: 'other', turns: {} },
    { schema: 1, sessionId: 's1', turns: null },
    { schema: 1, sessionId: 's1', turns: [] },
    { schema: 1, sessionId: 's1' },
  ]
  for (const bad of badArchives) {
    assert.throws(() => validateStoredArchive(bad, 's1'), (err) => err?.code === 'STORAGE_CORRUPT')
  }
})

// --- reference trimming skip-oversized (Fix 2) ------------------------------

test('trimHistoryTurns skips an oversized turn and keeps older smaller turns with ascending droppedTurns', () => {
  const make = (turn, text) => ({ turn, record: providerTurnRecord([U('u' + turn, text), A(['ok'])]) })
  const history = [
    make(1, 'small-1'),
    make(2, 'X'.repeat(500)),
    make(3, 'small-3'),
    make(4, 'Y'.repeat(500)),
    make(5, 'small-5'),
  ]
  const small1Len = dialogueForTurns([history[0]]).length
  const small3Len = dialogueForTurns([history[2]]).length
  const small5Len = dialogueForTurns([history[4]]).length
  const budget = small1Len + 2 + small3Len + 2 + small5Len + 10

  const res = trimHistoryTurns(history, { maxChars: budget, maxTurns: 10 })
  assert.deepEqual(res.keptTurns, [1, 3, 5])
  assert.deepEqual(res.droppedTurns, [2, 4])
  assert.ok(res.text.includes('small-1') && res.text.includes('small-3') && res.text.includes('small-5'))
  assert.ok(!res.text.includes('XXXX') && !res.text.includes('YYYY'))

  // Negative budgets and empty-text turns at 0 budget return empty list safely.
  assert.deepEqual(trimHistoryTurns(history, { maxChars: -1, maxTurns: 10 }).keptTurns, [])
  assert.deepEqual(trimHistoryTurns(history, { maxChars: 1000, maxTurns: -5 }).keptTurns, [])
  const emptyTurn = [{ turn: 1, record: { userTexts: [''], assistantTexts: [], toolCalls: [] } }]
  assert.deepEqual(trimHistoryTurns(emptyTurn, { maxChars: 0, maxTurns: 10 }).keptTurns, [])
  assert.deepEqual(trimHistoryTurns(emptyTurn, { maxChars: 0, maxTurns: 10 }).droppedTurns, [1])

  // droppedTurns remains sorted ascending even if input order is unsorted.
  const unsorted = [history[3], history[1], history[0]]
  const unsortedRes = trimHistoryTurns(unsorted, { maxChars: small1Len + 5, maxTurns: 10 })
  assert.deepEqual(unsortedRes.keptTurns, [1])
  assert.deepEqual(unsortedRes.droppedTurns, [2, 4])
})

// --- closed-turn ceiling (Fix 3) --------------------------------------------

test('latestClosedTurn returns 0 when only open turns exist and never falls back to the last turn', () => {
  const openOnly = [{ turn: 1 }, { turn: 2 }]
  assert.equal(latestClosedTurn(openOnly, () => undefined), 0)
  assert.equal(latestClosedTurn([], () => undefined), 0)

  const statuses = { 1: 'completed', 2: 'abnormal', 3: undefined }
  assert.equal(latestClosedTurn([{ turn: 1 }, { turn: 2 }, { turn: 3 }], (t) => statuses[t]), 2)
  assert.equal(latestClosedTurn([1, 2, 3], (t) => (t === 1 ? 'completed' : undefined)), 1)
})

// --- range segment snapshot consistency (Fix 4) -----------------------------

test('captureRangeSegmentSnapshot freezes records, summaries, and digests from one point in time', () => {
  const archiveTurns = {
    1: providerTurnRecord([U('u1', 'q1'), A(['a1'])]),
    2: providerTurnRecord([U('u2', 'q2'), A(['a2'])]),
    3: providerTurnRecord([U('u3', 'q3'), A(['a3'])]),
  }
  const state = {
    ...createDefaultState('s1'),
    turnStatus: { 1: 'completed', 2: 'completed', 3: 'completed' },
    turnDigests: { 1: 'd1', 2: 'd2', 3: 'd3' },
    summaries: [{ id: 'old12', startTurn: 1, endTurn: 2, summary: 'old', generation: 1 }],
    coversThroughTurn: 2,
    memory: { summary: '## Memory\nm', coversThroughTurn: 2 },
  }
  const snap = captureRangeSegmentSnapshot(archiveTurns, state, { startTurn: 2, endTurn: 3 })
  assert.ok(snap)
  assert.deepEqual(snap.chainTurns, [2, 3])
  assert.equal(snap.snapStart, 1)
  assert.equal(snap.snapEnd, 3)
  assert.deepEqual(snap.digestsAtBuild, { 1: 'd1', 2: 'd2', 3: 'd3' })
  assert.deepEqual(snap.overlapping.map((s) => s.id), ['old12'])

  // Concurrent mutation after snapshot must not change snap data or segment digest.
  archiveTurns[2] = providerTurnRecord([U('u2', 'MUTATED'), A(['a2'])])
  state.turnDigests[2] = 'd2-MUTATED'
  state.turnStatus[3] = 'abnormal'
  state.summaries.push({ id: 'new3', startTurn: 3, endTurn: 3, summary: 'new', generation: 1 })

  assert.equal(snap.byTurn.get(2).userTexts[0], 'q2')
  assert.equal(snap.statusOf(3), 'completed')
  assert.equal(snap.summaries.length, 1)
  assert.equal(rangeDigestOf(snap.digestsAtBuild, snap.chainTurns), rangeDigestOf({ 2: 'd2', 3: 'd3' }, [2, 3]))
  assert.ok(findDriftingSegment([{ startTurn: snap.snapStart, endTurn: snap.snapEnd, digests: snap.digestsAtBuild }], state.turnDigests))
  assert.equal(captureRangeSegmentSnapshot(archiveTurns, state, { startTurn: 8, endTurn: 9 }), null)
})

// --- observe message signature & record equality (Fix 5) --------------------

test('turnMessagesSignature catches same-length text, tool input, tool result, and error flag edits', () => {
  const base = () => [
    U('u1', 'hello world'),
    A(['step'], ['c1']),
    { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read', result: { type: 'text', value: 'abcd' } }] },
  ]
  const sigBase = turnMessagesSignature(base())
  assert.equal(sigBase, turnMessagesSignature(base()))

  const sameLenUser = base()
  sameLenUser[0].content[0].text = 'hello worlD'
  assert.notEqual(turnMessagesSignature(sameLenUser), sigBase)

  const sameLenInput = base()
  sameLenInput[1].content[2].input = { p: 'c2' }
  assert.notEqual(turnMessagesSignature(sameLenInput), sigBase)

  const sameLenResult = base()
  sameLenResult[2].content[0].result = { type: 'text', value: 'abce' }
  assert.notEqual(turnMessagesSignature(sameLenResult), sigBase)

  const errorFlagFlip = base()
  errorFlagFlip[2].content[0].result = { type: 'error', value: 'abcd' }
  assert.notEqual(turnMessagesSignature(errorFlagFlip), sigBase)

  const rec1 = providerTurnRecord(base())
  const rec2 = providerTurnRecord(base())
  assert.equal(turnRecordsEqual(rec1, rec2), true)
  const recDiff = providerTurnRecord(sameLenResult)
  assert.equal(turnRecordsEqual(rec1, recDiff), false)
  const recCallIdDiff = providerTurnRecord(base())
  recCallIdDiff.toolCalls[0].callId = 'c999'
  assert.equal(turnRecordsEqual(rec1, recCallIdDiff), false)
})

// --- LRU eviction & active runtime protection (Fix 6) -----------------------

test('lruGet/lruSet evicts least-recently-used entries and skips active runtimes', () => {
  const map = new Map()
  lruSet(map, 'a', { pendingTasks: 0, purposes: [] }, 3, isRuntimeActive)
  lruSet(map, 'b', { pendingTasks: 1, purposes: [] }, 3, isRuntimeActive) // active: queued/running task
  lruSet(map, 'c', { pendingTasks: 0, purposes: [{ purpose: 'compression', prompt: 'p' }] }, 3, isRuntimeActive) // active: in-flight generate
  assert.deepEqual([...map.keys()], ['a', 'b', 'c'])

  // Touch 'a' so 'b' is oldest, 'c' next, 'a' newest; inserting 'd' skips active 'b' and 'c', evicting 'a'.
  assert.ok(lruGet(map, 'a'))
  lruSet(map, 'd', { pendingTasks: 0, purposes: [] }, 3, isRuntimeActive)
  assert.deepEqual([...map.keys()], ['b', 'c', 'd'])

  // When 'b' finishes (pendingTasks=0), inserting 'e' evicts 'b' instead of active 'c'.
  map.get('b').pendingTasks = 0
  lruSet(map, 'e', { pendingTasks: 0, purposes: [] }, 3, isRuntimeActive)
  assert.deepEqual([...map.keys()], ['c', 'd', 'e'])

  // If every entry is active, none are dropped.
  map.get('d').pendingTasks = 1
  map.get('e').pendingTasks = 1
  lruSet(map, 'f', { pendingTasks: 1, purposes: [] }, 3, isRuntimeActive)
  assert.deepEqual([...map.keys()], ['c', 'd', 'e', 'f'])

  assert.equal(isRuntimeActive({ pendingTasks: 0, purposes: [] }), false)
  assert.equal(isRuntimeActive({ pendingTasks: 1, purposes: [] }), true)
  assert.equal(isRuntimeActive({ pendingTasks: 0, purposes: [{}] }), true)
  assert.equal(isRuntimeActive(null), false)
})

// --- Subagent completion & native compaction checkpoint ---------------------

const SUBAGENT = (id, body, meta = { source: 'subagent', childID: 'ses_child', agent: 'subagent', state: 'completed' }) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: `<background-result kind="subagent" sessionID="ses_child" state="completed" description="child">\n${body}\n</background-result>` }],
  ...(meta ? { metadata: meta } : {}),
})
const CHECKPOINT = (id = 'msg_cp1') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: '<conversation-checkpoint>\n<summary>old summary</summary>\n</conversation-checkpoint>' }],
  metadata: { keepID: 'u2', recent: '[User]: q2' },
})

test('subagent results and native compaction checkpoints are non-turn user messages', () => {
  const subByMeta = { id: 'sub1', role: 'user', content: [{ type: 'text', text: 'raw result' }], metadata: { source: 'subagent' } }
  const subByTag = SUBAGENT('sub2', 'CHILD_OK', null)
  const cp = CHECKPOINT('cp1')
  assert.equal(isNonTurnUserMessage(subByMeta), true)
  assert.equal(isNonTurnUserMessage(subByTag), true)
  assert.equal(isNonTurnUserMessage(cp), true)
  assert.equal(isNonTurnUserMessage(U('u1', 'normal user prompt')), false)
  assert.equal(hasNativeCompactionCheckpoint([cp, U('u3', 'q3')]), true)
  assert.equal(hasNativeCompactionCheckpoint([U('u1', 'q1')]), false)

  assert.equal(isNonTurnUserInfo({ type: 'user', id: 's1', text: 'x', metadata: { source: 'subagent' } }), true)
  assert.equal(isNonTurnUserInfo({ type: 'user', id: 's2', text: '  <background-result kind="subagent">\nok\n</background-result>' }), true)
  assert.equal(isNonTurnUserInfo({ type: 'user', id: 'c1', text: '\n<conversation-checkpoint>\n...' }), true)
  assert.equal(hasCompletedStoredCompaction([{ type: 'compaction', status: 'completed' }]), true)
  assert.equal(hasCompletedStoredCompaction([{ type: 'compaction', status: 'failed' }]), false)

  // Segmentation and archive exclude them from turn numbering and userTexts.
  const turns = segmentProviderTurns([cp, U('u1', 'q1'), A(['a1']), subByTag, A(['ack']), U('u2', 'q2')])
  assert.equal(turns.length, 3)
  assert.deepEqual(turns.map((t) => t.firstUserId), [null, 'u1', 'u2'])
  const rec = providerTurnRecord([U('u1', 'q1'), A(['a1']), subByTag, A(['ack'])])
  assert.deepEqual(rec.userTexts, ['q1'])
  assert.deepEqual(rec.assistantTexts.map((x) => x.text), ['a1', 'ack'])

  // Stored segmentation skips synthetic subagent & user-wrapped subagent/checkpoint.
  const map = new Map()
  let n = 0
  const assign = (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) }
  const storedTurns = segmentStoredTurns([
    { type: 'user', id: 'u1', text: 'q1' },
    { type: 'idle', outcome: 'succeeded' },
    { type: 'synthetic', id: 'syn_sub', text: '<background-result kind="subagent">\nOK\n</background-result>', metadata: { source: 'subagent' } },
    { type: 'user', id: 'u_sub', text: '<background-result kind="subagent">\nOK\n</background-result>' },
    { type: 'assistant', content: [{ type: 'text', text: 'ack' }], finish: 'stop' },
    { type: 'idle', outcome: 'succeeded' },
    { type: 'user', id: 'u2', text: 'q2' },
    { type: 'idle', outcome: 'succeeded' },
  ], assign)
  assert.deepEqual(storedTurns.map((t) => t.turn), [1, 2])
  assert.equal(map.has('syn_sub'), false)
  assert.equal(map.has('u_sub'), false)
  const storedRec = storedTurnRecord([
    { type: 'user', id: 'u1', text: 'q1' },
    { type: 'user', id: 'u_sub', text: '<background-result kind="subagent">\nOK\n</background-result>' },
    { type: 'synthetic', id: 'syn_sub', text: '<background-result kind="subagent">\nOK\n</background-result>' },
    { type: 'assistant', content: [{ type: 'text', text: 'ack' }] },
  ])
  assert.deepEqual(storedRec.userTexts, ['q1'])
})

test('slim: unanswered trailing subagent result passes through; answered one in covered turn is dropped', () => {
  // Pending (no assistant reply after subagent result) in memory-covered turn before a later turn.
  const pendingInCovered = [U('u1', 'q1'), A(['a1']), SUBAGENT('sub1', 'PENDING_VAL'), U('u2', 'q2')]
  const outPending = slimProviderMessages(pendingInCovered, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: null, summaries: [], deferredTurns: new Set(),
    turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  assert.ok(outPending.map(textOf).join('\n').includes('PENDING_VAL'))

  // Pending trailing subagent result attached to a SUMMARY-covered turn still passes through!
  const pendingInSummary = [U('u1', 'q1'), A(['a1']), SUBAGENT('sub1', 'SUMMARY_PENDING_VAL')]
  const outSumPending = slimProviderMessages(pendingInSummary, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1 }),
    coversThroughTurn: 1, memory: null,
    summaries: [{ id: 's1', startTurn: 1, endTurn: 1, summary: '## Historical Summary\ns1' }],
    deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  const sumAll = outSumPending.map(textOf).join('\n')
  assert.ok(sumAll.includes('历史摘要'))
  assert.ok(sumAll.includes('SUMMARY_PENDING_VAL'))

  // Answered subagent result (assistant replied after it) in memory-covered turn is dropped.
  const answeredInCovered = [U('u1', 'q1'), A(['a1']), SUBAGENT('sub1', 'OLD_SUB_VAL'), A(['ack']), U('u2', 'q2')]
  const outAnswered = slimProviderMessages(answeredInCovered, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: { summary: '## Memory\nkept', coversThroughTurn: 1 },
    summaries: [], deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  const ansAll = outAnswered.map(textOf).join('\n')
  assert.ok(!ansAll.includes('OLD_SUB_VAL'))
  assert.ok(ansAll.includes('ack'))

  // Answered subagent result in summary-covered turn is also dropped.
  const outSumAnswered = slimProviderMessages(answeredInCovered, {
    sessionId: 's', turnNumberOf: numOf({ u1: 1, u2: 2 }),
    coversThroughTurn: 1, memory: null,
    summaries: [{ id: 's1', startTurn: 1, endTurn: 1, summary: '## Historical Summary\ns1' }],
    deferredTurns: new Set(), turnStatusOf: () => 'completed', pendingFromTurn: null,
  })
  assert.ok(!outSumAnswered.map(textOf).join('\n').includes('OLD_SUB_VAL'))
})

// --- Host revert detection, rollback, and stale digest reconciliation -------

test('detectRevertKeepThroughTurn separates tail revert, full revert, native compaction, and delayed commit', () => {
  const { state, archive } = makeParentFixture() // turns 1..5, nativeCompactThrough=2

  // Tail truncation: u1 survives while u2..u5 vanished -> rollback to 1.
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [U('u1', 'q1'), A(['a1']), U('u2_new', 'new')] }), 1)
  assert.equal(detectRevertKeepThroughTurn(state, archive, { storedMessages: [{ type: 'user', id: 'u1' }, { type: 'user', id: 'u2_new' }] }), 1)

  // Delayed commit after new turn arrived: all known turns present -> null (idempotent, do not delete u2_new).
  const postState = {
    ...createDefaultState('s'),
    turnByUserId: { u1: 1, u2_new: 2 },
    nextTurn: 3,
    turnDigests: { 1: 'd1', 2: 'd2n' },
  }
  const postArchive = { ...createDefaultArchive('s'), turns: { 1: {}, 2: {} } }
  assert.equal(detectRevertKeepThroughTurn(postState, postArchive, { storedMessages: [{ type: 'user', id: 'u1' }, { type: 'user', id: 'u2_new' }] }), null)

  // Native compaction (no known turns, checkpoint or completed compaction present) -> null.
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [CHECKPOINT(), U('u6', 'q6')] }), null)
  assert.equal(detectRevertKeepThroughTurn(state, archive, { storedMessages: [{ type: 'compaction', status: 'completed' }, { type: 'user', id: 'u6' }] }), null)
  // Provider-only check with nativeCompactThrough > 0 stays conservative (null).
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [U('u6', 'q6')] }), null)

  // Full revert when no compaction exists -> 0.
  const noNativeState = { ...state, nativeCompactThrough: 0 }
  assert.equal(detectRevertKeepThroughTurn(noNativeState, archive, { messages: [U('u1_new', 'fresh')] }), 0)
  assert.equal(detectRevertKeepThroughTurn(state, archive, { storedMessages: [{ type: 'user', id: 'u1_new' }] }), 0)
  assert.equal(detectRevertKeepThroughTurn(state, archive, { storedMessages: [] }), 0)

  // Normal state with max known turn present -> null.
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [U('u5', 'q5'), A(['a5'])] }), null)
  // Empty state -> null.
  assert.equal(detectRevertKeepThroughTurn(createDefaultState('e'), createDefaultArchive('e'), { messages: [U('u1', 'q1')] }), null)
})

test('needsStoredRevertCheck requests stored verification whenever no known turns or checkpoint survive', () => {
  const { state, archive } = makeParentFixture() // turns 1..5, nativeCompactThrough=2
  const noNativeState = { ...state, nativeCompactThrough: 0 }

  // Suspected full revert: required regardless of nativeCompactThrough.
  assert.equal(needsStoredRevertCheck(state, archive, [U('u1_new', 'fresh')]), true)
  assert.equal(needsStoredRevertCheck(noNativeState, archive, [U('u1_new', 'fresh')]), true)
  assert.equal(needsStoredRevertCheck(state, archive, []), true)

  // Checkpoint present -> native compaction already proven, no stored lookup needed.
  assert.equal(needsStoredRevertCheck(state, archive, [CHECKPOINT(), U('u6', 'q6')]), false)
  assert.equal(needsStoredRevertCheck(noNativeState, archive, [CHECKPOINT(), U('u6', 'q6')]), false)

  // Any surviving known turn (tail revert or normal) -> no stored lookup needed.
  assert.equal(needsStoredRevertCheck(state, archive, [U('u1', 'q1'), U('u2_new', 'new')]), false)
  assert.equal(needsStoredRevertCheck(state, archive, [U('u5', 'q5')]), false)

  // Empty state or non-array messages -> false.
  assert.equal(needsStoredRevertCheck(createDefaultState('e'), createDefaultArchive('e'), [U('u1', 'q1')]), false)
  assert.equal(needsStoredRevertCheck(state, archive, null), false)
  assert.equal(needsStoredRevertCheck(state, archive, undefined), false)

  // Once stored messages confirm no completed compaction, full revert returns 0 even with nativeCompactThrough > 0.
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [U('u1_new', 'fresh')], storedMessages: [{ type: 'user', id: 'u1_new' }] }), 0)
  // Once stored messages show a completed compaction, full revert is rejected (null).
  assert.equal(detectRevertKeepThroughTurn(state, archive, { messages: [U('u1_new', 'fresh')], storedMessages: [{ type: 'compaction', status: 'completed' }, { type: 'user', id: 'u1_new' }] }), null)
})

test('rollbackSessionSnapshot trims all fields consistently, preserves gateway meta, and never mutates input', () => {
  const { state, archive } = makeParentFixture()
  const before = structuredClone({ state, archive })

  const res = rollbackSessionSnapshot(state, archive, 2)
  assert.equal(res.rolledBack, true)
  assert.equal(res.previousMaxTurn, 5)
  assert.equal(res.keepThroughTurn, 2)
  assert.deepEqual(Object.keys(res.state.turnByUserId), ['u1', 'u2'])
  assert.deepEqual(Object.keys(res.state.turnDigests).map(Number), [1, 2])
  assert.deepEqual(Object.keys(res.state.turnStatus).map(Number), [1, 2])
  assert.deepEqual(Object.keys(res.archive.turns).map(Number), [1, 2])
  assert.equal(res.state.nextTurn, 3)
  assert.deepEqual(res.state.summaries.map((s) => s.id), ['s1']) // s2 (3-4) dropped
  assert.equal(res.state.memory, null) // memory coversThroughTurn=4 > 2
  assert.equal(res.state.nativeCompactThrough, 2)
  assert.equal(res.state.coversThroughTurn, 2)
  assert.equal(res.state.exhaustedThrough, null)
  assert.equal(res.state.exhaustedAfterTurn, null)
  assert.equal(res.state.lastError, null)
  assert.equal(res.state.generateMode, 'append')
  assert.deepEqual(res.state.lastShapeRejection, state.lastShapeRejection)
  assert.deepEqual({ state, archive }, before)

  // Rollback to 0 wipes everything except gateway metadata.
  const zero = rollbackSessionSnapshot(state, archive, 0)
  assert.equal(zero.rolledBack, true)
  assert.equal(zero.state.nextTurn, 1)
  assert.deepEqual(zero.state.turnByUserId, {})
  assert.deepEqual(zero.archive.turns, {})
  assert.deepEqual(zero.state.summaries, [])
  assert.equal(zero.state.memory, null)
  assert.equal(zero.state.coversThroughTurn, 0)
  assert.equal(zero.state.nativeCompactThrough, 0)
  assert.equal(zero.state.generateMode, 'append')

  // No-op when keepThroughTurn >= current bounds.
  const noop = rollbackSessionSnapshot(zero.state, zero.archive, 5)
  assert.equal(noop.rolledBack, false)
})

test('reconcileStaleDigests drops mismatched memory/summaries and preserves legacy entries without digest', () => {
  const r1 = providerTurnRecord([U('u1', 'q1'), A(['a1'])])
  const r2 = providerTurnRecord([U('u2', 'q2'), A(['a2'])])
  const r3 = providerTurnRecord([U('u3', 'q3'), A(['a3'])])
  const d1 = turnRecordDigest(r1)
  const d2 = turnRecordDigest(r2)
  const d3 = turnRecordDigest(r3)
  const archive = { ...createDefaultArchive('s1'), turns: { 1: r1, 2: r2, 3: r3 } }

  const cleanState = {
    ...createDefaultState('s1'),
    turnDigests: { 1: d1, 2: d2, 3: d3 },
    memory: { summary: '## Memory\nm', coversThroughTurn: 3, digest: rangeDigestOf({ 1: d1, 2: d2, 3: d3 }, [1, 2, 3]) },
    coversThroughTurn: 3,
    nativeCompactThrough: 0,
    summaries: [
      { id: 's12', startTurn: 1, endTurn: 2, summary: 'sum 1-2', digest: rangeDigestOf({ 1: d1, 2: d2 }, [1, 2]) },
      { id: 'legacy', startTurn: 3, endTurn: 3, summary: 'legacy no digest' },
    ],
  }
  const ok = reconcileStaleDigests(cleanState, archive)
  assert.equal(ok.changed, false)
  assert.equal(ok.droppedMemory, false)
  assert.deepEqual(ok.droppedSummaryIds, [])

  // Mutate turn 3: invalidates memory (1..3), keeps s12 (1..2) and legacy summary (no digest).
  const d3Dirty = turnRecordDigest(providerTurnRecord([U('u3', 'CHANGED'), A(['a3'])]))
  const dirtyMem = reconcileStaleDigests({ ...cleanState, turnDigests: { 1: d1, 2: d2, 3: d3Dirty } }, archive)
  assert.equal(dirtyMem.changed, true)
  assert.equal(dirtyMem.droppedMemory, true)
  assert.equal(dirtyMem.state.memory, null)
  assert.equal(dirtyMem.state.coversThroughTurn, 0)
  assert.deepEqual(dirtyMem.state.summaries.map((s) => s.id), ['s12', 'legacy'])

  // Mutate turn 2: invalidates both memory (1..3) and s12 (1..2), still keeps legacy summary.
  const d2Dirty = turnRecordDigest(providerTurnRecord([U('u2', 'CHANGED'), A(['a2'])]))
  const dirtyBoth = reconcileStaleDigests({ ...cleanState, turnDigests: { 1: d1, 2: d2Dirty, 3: d3 } }, archive)
  assert.equal(dirtyBoth.changed, true)
  assert.equal(dirtyBoth.droppedMemory, true)
  assert.deepEqual(dirtyBoth.droppedSummaryIds, ['s12'])
  assert.deepEqual(dirtyBoth.state.summaries.map((s) => s.id), ['legacy'])
  assert.equal(dirtyBoth.state.coversThroughTurn, 0)

  // Mutate summary-only case when memory is already valid (covers 1 only) -> keeps coversThroughTurn at memory bound.
  const sumOnlyState = {
    ...cleanState,
    memory: { summary: '## Memory\nm1', coversThroughTurn: 1, digest: rangeDigestOf({ 1: d1 }, [1]) },
    coversThroughTurn: 1,
    turnDigests: { 1: d1, 2: d2Dirty, 3: d3 },
  }
  const sumOnly = reconcileStaleDigests(sumOnlyState, archive)
  assert.equal(sumOnly.changed, true)
  assert.equal(sumOnly.droppedMemory, false)
  assert.deepEqual(sumOnly.droppedSummaryIds, ['s12'])
  assert.equal(sumOnly.state.coversThroughTurn, 1)
})

// --- Subagent result archiving & signature ----------------------------------

test('providerTurnRecord and storedTurnRecord archive matching subagent_result records and digests', () => {
  const okBody = '<background-result kind="subagent" sessionID="ses_child_1" state="completed" description="check &quot;A&quot; &amp; &lt;B&gt;">\nline 1\nline 2\n</background-result>'
  const errBody = '<background-result kind="subagent" state="failed" description="run tests">\nBOOM\n</background-result>'
  const metaOk = { source: 'subagent', childID: 'ses_child_1', agent: 'subagent', state: 'completed' }
  const metaErr = { source: 'subagent', childID: 'ses_child_2', agent: 'subagent', state: 'failed' }

  const providerMsgs = [
    U('u1', 'launch subagents'),
    A(['launching'], ['c1']),
    T('c1', 'spawned'),
    { id: 'sub_ok', role: 'user', content: [{ type: 'text', text: okBody }], metadata: metaOk },
    { id: 'sub_err', role: 'user', content: [{ type: 'text', text: errBody }], metadata: metaErr },
    A(['summarized']),
  ]
  const storedInfos = [
    { type: 'user', id: 'u1', text: 'launch subagents' },
    {
      type: 'assistant',
      id: 'a1',
      content: [
        { type: 'text', text: 'launching' },
        { type: 'tool', id: 'c1', name: 'read', state: { status: 'completed', input: { p: 'c1' }, content: [{ type: 'text', text: 'spawned' }] } },
      ],
    },
    // Top-level info.description must NOT be used as fallback so parity holds with provider messages.
    { type: 'synthetic', id: 'sub_ok', text: okBody, description: 'IGNORED_STORED_ONLY_DESC', metadata: metaOk },
    { type: 'user', id: 'sub_err', text: errBody, description: 'IGNORED_USER_DESC', metadata: metaErr },
    { type: 'assistant', id: 'a2', content: [{ type: 'text', text: 'summarized' }] },
    { type: 'idle', id: 'i1', outcome: 'succeeded' },
  ]

  // Turn segmentation still excludes both subagent deliveries.
  assert.equal(segmentProviderTurns(providerMsgs).length, 1)
  const map = new Map()
  let n = 0
  const assign = (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) }
  assert.deepEqual(segmentStoredTurns(storedInfos, assign).map((t) => t.turn), [1])
  assert.equal(map.has('sub_ok'), false)
  assert.equal(map.has('sub_err'), false)

  const fromProvider = providerTurnRecord(providerMsgs)
  const fromStored = storedTurnRecord(storedInfos)
  assert.deepEqual(fromProvider.userTexts, ['launch subagents'])
  assert.deepEqual(fromStored, fromProvider)
  assert.equal(turnRecordDigest(fromStored), turnRecordDigest(fromProvider))

  assert.equal(fromProvider.toolCalls.length, 3)
  assert.deepEqual(fromProvider.toolCalls[1], {
    seq: '002',
    callId: 'sub_ok',
    name: 'subagent_result',
    input: { sessionID: 'ses_child_1', description: 'check "A" & <B>', state: 'completed' },
    result: 'line 1\nline 2',
    status: 'completed',
  })
  assert.deepEqual(Object.keys(fromProvider.toolCalls[1].input), ['sessionID', 'description', 'state'])
  assert.deepEqual(fromProvider.toolCalls[2], {
    seq: '003',
    callId: 'sub_err',
    name: 'subagent_result',
    input: { sessionID: 'ses_child_2', description: 'run tests', state: 'failed' },
    result: 'BOOM',
    status: 'error',
  })
})

test('subagent_result parses XML entities, state variants, empty body, metadata fallback, and null input', () => {
  const cases = [
    ['succeeded', 'completed'],
    ['Completed', 'completed'],
    ['failed', 'error'],
    ['error', 'error'],
    ['interrupted', 'error'],
    ['aborted', 'error'],
    ['cancelled', 'error'],
    ['canceled', 'error'],
    ['running', 'unknown'],
  ]
  for (const [rawState, expected] of cases) {
    const p = providerTurnRecord([
      U('u1', 'q'),
      { id: 's', role: 'user', content: [{ type: 'text', text: `<background-result kind="subagent" state="${rawState}">\nok\n</background-result>` }] },
    ])
    const s = storedTurnRecord([
      { type: 'user', id: 'u1', text: 'q' },
      { type: 'synthetic', id: 's', text: `<background-result kind="subagent" state="${rawState}">\nok\n</background-result>` },
    ])
    assert.deepEqual(s, p)
    assert.equal(p.toolCalls[0].status, expected)
  }

  // Empty body, single-quoted attrs with &apos; and '>', and missing metadata/attrs -> null input.
  const edgeProvider = providerTurnRecord([
    U('u1', 'q'),
    {
      id: 's_empty',
      role: 'user',
      content: [{ type: 'text', text: `<background-result kind='subagent' description='a &apos;b&apos; &gt; c'>\n\n</background-result>` }],
    },
    {
      id: 's_none',
      role: 'user',
      content: [{ type: 'text', text: '<background-result kind="subagent"></background-result>' }],
    },
    {
      id: 's_meta',
      role: 'user',
      content: [{ type: 'text', text: 'plain body' }],
      metadata: { source: 'subagent', childID: 'c_only', state: 'cancelled' },
    },
  ])
  assert.deepEqual(edgeProvider.toolCalls[0], {
    seq: '001',
    callId: 's_empty',
    name: 'subagent_result',
    input: { description: "a 'b' > c" },
    result: '(empty subagent result)',
    status: 'unknown',
  })
  assert.deepEqual(edgeProvider.toolCalls[1], {
    seq: '002',
    callId: 's_none',
    name: 'subagent_result',
    input: null,
    result: '(empty subagent result)',
    status: 'unknown',
  })
  assert.deepEqual(edgeProvider.toolCalls[2], {
    seq: '003',
    callId: 's_meta',
    name: 'subagent_result',
    input: { sessionID: 'c_only', state: 'cancelled' },
    result: 'plain body',
    status: 'error',
  })

  // Stored synthetic with info.description only must yield input: null.
  const storedNoAttr = storedTurnRecord([
    { type: 'user', id: 'u1', text: 'q' },
    { type: 'synthetic', id: 's_only_desc', text: '<background-result kind="subagent">\nhi\n</background-result>', description: 'should not leak' },
  ])
  assert.equal(storedNoAttr.toolCalls[0].input, null)
  assert.equal(storedNoAttr.toolCalls[0].result, 'hi')
})

test('cross-turn subagent result attaches to previous turn without allocating a turn number', () => {
  const subText = '<background-result kind="subagent" sessionID="ses_bg" state="completed">\nBG_DONE\n</background-result>'
  const subMeta = { source: 'subagent', childID: 'ses_bg', state: 'completed' }

  const pMsgs = [
    U('u1', 'q1'), A(['started bg']),
    { id: 'sub1', role: 'user', content: [{ type: 'text', text: subText }], metadata: subMeta },
    A(['got bg']),
    U('u2', 'q2'), A(['a2']),
  ]
  const sInfos = [
    { type: 'user', id: 'u1', text: 'q1' },
    { type: 'assistant', id: 'a1', content: [{ type: 'text', text: 'started bg' }] },
    { type: 'idle', id: 'i1', outcome: 'succeeded' },
    { type: 'synthetic', id: 'sub1', text: subText, metadata: subMeta },
    { type: 'assistant', id: 'a1b', content: [{ type: 'text', text: 'got bg' }] },
    { type: 'idle', id: 'i1b', outcome: 'succeeded' },
    { type: 'user', id: 'u2', text: 'q2' },
    { type: 'assistant', id: 'a2', content: [{ type: 'text', text: 'a2' }] },
    { type: 'idle', id: 'i2', outcome: 'succeeded' },
  ]

  const pTurns = segmentProviderTurns(pMsgs)
  const map = new Map()
  let n = 0
  const assign = (id) => { if (!map.has(id)) map.set(id, ++n); return map.get(id) }
  const sTurns = segmentStoredTurns(sInfos, assign)

  assert.equal(pTurns.length, 2)
  assert.equal(sTurns.length, 2)
  assert.deepEqual(sTurns.map((t) => t.turn), [1, 2])

  const pRec1 = providerTurnRecord(pTurns[0].messages)
  const sRec1 = storedTurnRecord(sTurns[0].infos)
  assert.deepEqual(sRec1, pRec1)
  assert.equal(turnRecordDigest(sRec1), turnRecordDigest(pRec1))
  assert.equal(pRec1.toolCalls[0].name, 'subagent_result')
  assert.equal(pRec1.toolCalls[0].result, 'BG_DONE')
  assert.deepEqual(providerTurnRecord(pTurns[1].messages).toolCalls, [])
  assert.deepEqual(storedTurnRecord(sTurns[1].infos).toolCalls, [])

  const material = buildCompressionMaterial([{ turn: 1, record: pRec1 }], () => 'completed').join('\n')
  assert.match(material, /### Tool call \[001\] · subagent_result/)
  assert.match(material, /Status: completed/)
  assert.ok(material.includes('BG_DONE'))
  assert.ok(material.includes('ses_bg'))
})

test('turnMessagesSignature detects added, edited, re-identified, and metadata-changed subagent results', () => {
  const base = () => [
    U('u1', 'q1'),
    A(['waiting']),
    SUBAGENT('sub1', 'DONE_1', { source: 'subagent', childID: 'ses_child', agent: 'subagent', state: 'completed' }),
  ]
  const sigBase = turnMessagesSignature(base())
  assert.equal(sigBase, turnMessagesSignature(base()))

  const added = base()
  added.push(SUBAGENT('sub2', 'DONE_2'))
  assert.notEqual(turnMessagesSignature(added), sigBase)

  const bodyChanged = base()
  bodyChanged[2].content[0].text = bodyChanged[2].content[0].text.replace('DONE_1', 'DONE_2')
  assert.notEqual(turnMessagesSignature(bodyChanged), sigBase)

  const idChanged = base()
  idChanged[2].id = 'sub9'
  assert.notEqual(turnMessagesSignature(idChanged), sigBase)

  const stateChanged = base()
  stateChanged[2].metadata.state = 'failed'
  assert.notEqual(turnMessagesSignature(stateChanged), sigBase)

  const childChanged = base()
  childChanged[2].metadata.childID = 'ses_other'
  assert.notEqual(turnMessagesSignature(childChanged), sigBase)

  const sourceChanged = base()
  sourceChanged[2].metadata.source = 'other'
  assert.notEqual(turnMessagesSignature(sourceChanged), sigBase)
})

// --- v2.7.0 error & multi-block tool-result parity + anti-ping-pong guard ---

test('providerTurnRecord and storedTurnRecord match on v2.7.0 error object and multi-block content tool results', () => {
  const providerSlice = [
    U('u6', 'check config'),
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'searching' },
        { type: 'tool-call', id: 'call_glob', name: 'glob', input: { pattern: '**/opencode.json*', path: 'I:\\' } },
        { type: 'tool-call', id: 'call_shell', name: 'shell', input: { command: 'python -c "bad"' } },
        { type: 'tool-call', id: 'call_legacy_err', name: 'edit', input: { path: 'x.txt' } },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          id: 'call_glob',
          name: 'glob',
          result: {
            type: 'error',
            value: {
              error: { type: 'tool.execution', message: 'Search timed out after 30 seconds.' },
              content: [],
            },
          },
        },
        {
          type: 'tool-result',
          id: 'call_shell',
          name: 'shell',
          result: {
            type: 'content',
            value: [
              { type: 'text', text: 'SyntaxError: invalid\r\n' },
              { type: 'text', text: 'Exit code: 1' },
            ],
          },
        },
        {
          type: 'tool-result',
          id: 'call_legacy_err',
          name: 'edit',
          result: { type: 'error', value: 'legacy error string' },
        },
      ],
    },
    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  ]
  const storedSlice = [
    { id: 'u6', type: 'user', text: 'check config' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        { type: 'text', text: 'searching' },
        {
          type: 'tool',
          id: 'call_glob',
          name: 'glob',
          state: {
            status: 'error',
            input: { pattern: '**/opencode.json*', path: 'I:\\' },
            error: { type: 'tool.execution', message: 'Search timed out after 30 seconds.' },
          },
        },
        {
          type: 'tool',
          id: 'call_shell',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'python -c "bad"' },
            content: [
              { type: 'text', text: 'SyntaxError: invalid\r\n' },
              { type: 'text', text: 'Exit code: 1' },
            ],
            metadata: { status: 'completed', truncated: false, exit: 1 },
          },
        },
        {
          type: 'tool',
          id: 'call_legacy_err',
          name: 'edit',
          state: {
            status: 'error',
            input: { path: 'x.txt' },
            error: 'legacy error string',
          },
        },
      ],
    },
    { id: 'a2', type: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { id: 'idle6', type: 'idle', outcome: 'succeeded' },
  ]

  const fromProvider = providerTurnRecord(providerSlice)
  const fromStored = storedTurnRecord(storedSlice)
  assert.deepEqual(fromProvider, fromStored)
  assert.equal(turnRecordDigest(fromProvider), turnRecordDigest(fromStored))
  assert.equal(fromProvider.toolCalls[0].status, 'error')
  assert.equal(fromProvider.toolCalls[0].result, 'Search timed out after 30 seconds.')
  assert.equal(fromProvider.toolCalls[1].status, 'completed')
  assert.equal(fromProvider.toolCalls[1].result, 'SyntaxError: invalid\r\nExit code: 1')
  assert.equal(fromProvider.toolCalls[2].status, 'error')
  assert.equal(fromProvider.toolCalls[2].result, 'legacy error string')

  // Signature detects edits inside nested v2.7.0 error/content tool-result shapes.
  const sigBase = turnMessagesSignature(providerSlice)
  const errMsgEdited = structuredClone(providerSlice)
  errMsgEdited[2].content[0].result.value.error.message = 'Search timed out after 60 seconds.'
  assert.notEqual(turnMessagesSignature(errMsgEdited), sigBase)

  const multiEdited = structuredClone(providerSlice)
  multiEdited[2].content[1].result.value[1].text = 'Exit code: 2'
  assert.notEqual(turnMessagesSignature(multiEdited), sigBase)

  const typeFlipped = structuredClone(providerSlice)
  typeFlipped[2].content[1].result = {
    type: 'error',
    value: { error: { type: 'tool.execution', message: 'SyntaxError: invalid\r\nExit code: 1' }, content: [] },
  }
  assert.notEqual(turnMessagesSignature(typeFlipped), sigBase)
})

test('isToolFormatOnlyDiff blocks closed-turn formatting drift from wiping memory while allowing real growth', () => {
  const storedTurn6 = storedTurnRecord([
    { id: 'u6', type: 'user', text: 'check config' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        { type: 'text', text: 'working' },
        { type: 'tool', id: 'c1', name: 'glob', state: { status: 'error', input: { path: 'I:\\' }, error: { type: 'tool.execution', message: 'timeout' } } },
        { type: 'tool', id: 'c2', name: 'shell', state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'ok' }] } },
      ],
    },
    { id: 'a2', type: 'assistant', content: [{ type: 'text', text: 'summary' }] },
  ])
  const d6 = turnRecordDigest(storedTurn6)
  const archive = { ...createDefaultArchive('s1'), turns: { 6: storedTurn6 } }
  const state = {
    ...createDefaultState('s1'),
    turnStatus: { 6: 'completed' },
    turnDigests: { 6: d6 },
    coversThroughTurn: 6,
    memory: { summary: '## Memory\nkept', coversThroughTurn: 6, digest: rangeDigestOf({ 6: d6 }, [6]) },
  }

  // Simulated future host formatting change on tool-result only (text + status).
  const formatDrifted = structuredClone(storedTurn6)
  formatDrifted.toolCalls[0].result = '{"v3_error":"timeout"}'
  formatDrifted.toolCalls[1].result = '{"v3_content":["ok"]}'
  formatDrifted.toolCalls[1].status = 'error'
  assert.equal(isToolFormatOnlyDiff(storedTurn6, formatDrifted), true)
  // Guard skips overwriting archive/digest -> reconcileStaleDigests keeps memory intact.
  assert.equal(reconcileStaleDigests(state, archive).changed, false)
  assert.ok(state.memory)

  // Missing provider result on an already-completed archived call is also preserved.
  const droppedResult = structuredClone(storedTurn6)
  droppedResult.toolCalls[1].status = 'unknown'
  droppedResult.toolCalls[1].result = '(no result recorded)'
  assert.equal(isToolFormatOnlyDiff(storedTurn6, droppedResult), true)

  // Previously-unknown tool call gaining a real result MUST update.
  const unknownPrev = structuredClone(storedTurn6)
  unknownPrev.toolCalls[1].status = 'unknown'
  unknownPrev.toolCalls[1].result = '(no result recorded)'
  assert.equal(isToolFormatOnlyDiff(unknownPrev, storedTurn6), false)

  // Subagent <background-result> + new assistant reply arriving on the closed turn MUST update and invalidate memory.
  const withSubagent = providerTurnRecord([
    U('u6', 'check config'),
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'working' },
        { type: 'tool-call', id: 'c1', name: 'glob', input: { path: 'I:\\' } },
        { type: 'tool-call', id: 'c2', name: 'shell', input: { command: 'ls' } },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', id: 'c1', name: 'glob', result: { type: 'error', value: { error: { type: 'tool.execution', message: 'timeout' }, content: [] } } },
        { type: 'tool-result', id: 'c2', name: 'shell', result: { type: 'content', value: [{ type: 'text', text: 'ok' }] } },
      ],
    },
    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'summary' }] },
    SUBAGENT('sub6', 'CHILD_DONE'),
    { id: 'a3', role: 'assistant', content: [{ type: 'text', text: 'got child result' }] },
  ])
  assert.equal(isToolFormatOnlyDiff(storedTurn6, withSubagent), false)
  const d6Updated = turnRecordDigest(withSubagent)
  const updatedArchive = { ...archive, turns: { 6: withSubagent } }
  const updatedState = { ...state, turnDigests: { 6: d6Updated } }
  const reconciled = reconcileStaleDigests(updatedState, updatedArchive)
  assert.equal(reconciled.changed, true)
  assert.equal(reconciled.droppedMemory, true)
  assert.equal(reconciled.state.coversThroughTurn, 0)

  // Input / name / callId / userTexts / assistantTexts edits MUST update.
  const inputEdited = structuredClone(storedTurn6)
  inputEdited.toolCalls[1].input = { command: 'pwd' }
  assert.equal(isToolFormatOnlyDiff(storedTurn6, inputEdited), false)

  const userEdited = structuredClone(storedTurn6)
  userEdited.userTexts = ['check other config']
  assert.equal(isToolFormatOnlyDiff(storedTurn6, userEdited), false)

  assert.equal(isToolFormatOnlyDiff(null, storedTurn6), false)
  assert.equal(isToolFormatOnlyDiff(storedTurn6, null), false)
})

// --- Binary/file tool-result placeholders & context overflow errors ---------

test('providerTurnRecord and storedTurnRecord replace v2.7.0 read file/image blocks with matching compact placeholders', () => {
  const pngUri = 'data:image/png;base64,' + 'A'.repeat(200_000)
  const gifUri = 'data:image/gif;base64,' + 'B'.repeat(400_000)
  const pngPath = 'F:\\dev-cache\\temp\\opencode\\kimicode\\desktop.png'
  const gifPath = 'F:\\dev-cache\\temp\\opencode\\kimicode\\intro.gif'

  const providerSlice = [
    U('u8', 'read images'),
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call_png', name: 'read', input: { path: pngPath } },
        { type: 'tool-call', id: 'call_gif', name: 'read', input: { path: gifPath } },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          id: 'call_png',
          name: 'read',
          result: {
            type: 'content',
            value: [
              { type: 'text', text: `Image read successfully: ${pngPath} [image/png]` },
              { type: 'file', uri: pngUri, mime: 'image/png', name: pngPath },
            ],
          },
        },
        {
          type: 'tool-result',
          id: 'call_gif',
          name: 'read',
          result: {
            type: 'content',
            value: [
              { type: 'text', text: `Image read successfully: ${gifPath} [image/gif]` },
              { type: 'file', uri: gifUri, mime: 'image/gif', name: gifPath },
            ],
          },
        },
      ],
    },
    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'looks good' }] },
  ]

  const storedSlice = [
    { id: 'u8', type: 'user', text: 'read images' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 'call_png',
          name: 'read',
          state: {
            status: 'completed',
            input: { path: pngPath },
            content: [
              { type: 'text', text: `Image read successfully: ${pngPath} [image/png]` },
              { type: 'file', uri: pngUri, mime: 'image/png', name: pngPath },
            ],
            metadata: { truncated: false },
          },
        },
        {
          type: 'tool',
          id: 'call_gif',
          name: 'read',
          state: {
            status: 'completed',
            input: { path: gifPath },
            content: [
              { type: 'text', text: `Image read successfully: ${gifPath} [image/gif]` },
              { type: 'file', uri: gifUri, mime: 'image/gif', name: gifPath },
            ],
            metadata: { truncated: false },
          },
        },
      ],
    },
    { id: 'a2', type: 'assistant', content: [{ type: 'text', text: 'looks good' }] },
    { id: 'idle8', type: 'idle', outcome: 'succeeded' },
  ]

  const fromProvider = providerTurnRecord(providerSlice)
  const fromStored = storedTurnRecord(storedSlice)
  assert.deepEqual(fromProvider, fromStored)
  assert.equal(turnRecordDigest(fromProvider), turnRecordDigest(fromStored))
  assert.equal(
    fromProvider.toolCalls[0].result,
    `Image read successfully: ${pngPath} [image/png][file: image/png, base64 omitted (${pngUri.length} chars)]`,
  )
  assert.equal(
    fromProvider.toolCalls[1].result,
    `Image read successfully: ${gifPath} [image/gif][file: image/gif, base64 omitted (${gifUri.length} chars)]`,
  )
  const archivedBytes = JSON.stringify(fromProvider).length
  assert.ok(archivedBytes < 1000, `expected compact archive record (<1000 bytes), got ${archivedBytes}`)

  // Signature uses redacted placeholders too and reacts to mime/length edits.
  const sigBase = turnMessagesSignature(providerSlice)
  assert.equal(sigBase, turnMessagesSignature(providerSlice))
  const editedMime = structuredClone(providerSlice)
  editedMime[2].content[0].result.value[1].mime = 'image/webp'
  assert.notEqual(turnMessagesSignature(editedMime), sigBase)
  const editedLen = structuredClone(providerSlice)
  editedLen[2].content[0].result.value[1].uri = pngUri + 'AAAA'
  assert.notEqual(turnMessagesSignature(editedLen), sigBase)
})

test('resultTextOf keeps text alongside file/image/media placeholders and redacts inline base64 fallbacks', () => {
  const inlinePng = 'data:image/png;base64,' + 'C'.repeat(120)
  const inlineWebp = 'data:image/webp;base64,' + 'D'.repeat(150)
  const record = providerTurnRecord([
    U('u1', 'mixed'),
    A([], ['c1', 'c2', 'c3', 'c4', 'c5']),
    T('c1', [
      { type: 'text', text: 'before ' },
      { type: 'image', url: inlinePng, mediaType: 'image/png' },
      { type: 'media', data: 'E'.repeat(90), mimeType: 'audio/mpeg' },
      { type: 'file', mime: 'application/pdf' },
      { type: 'text', text: ' after' },
    ]),
    T('c2', `raw prefix ${inlineWebp} raw suffix`),
    T('c3', { payload: inlinePng, note: 'ok' }),
    T('c4', { uri: inlineWebp }),
    T('c5', { value: `val ${inlinePng}` }),
  ])

  assert.equal(
    record.toolCalls[0].result,
    `before [image: image/png, base64 omitted (${inlinePng.length} chars)][media: audio/mpeg, base64 omitted (90 chars)][file: application/pdf, binary omitted] after`,
  )
  assert.equal(
    record.toolCalls[1].result,
    `raw prefix [file: image/webp, base64 omitted (${inlineWebp.length} chars)] raw suffix`,
  )
  assert.equal(
    record.toolCalls[2].result,
    JSON.stringify({ payload: `[file: image/png, base64 omitted (${inlinePng.length} chars)]`, note: 'ok' }),
  )
  assert.equal(
    record.toolCalls[3].result,
    `[file: image/webp, base64 omitted (${inlineWebp.length} chars)]`,
  )
  assert.equal(
    record.toolCalls[4].result,
    `val [file: image/png, base64 omitted (${inlinePng.length} chars)]`,
  )
})

test('isContextOverflowError and classifyCompressionFailure never misclassify overflow as shape_rejected', () => {
  const overflowMessages = [
    "The input (3240455 tokens) exceeds the model's context window of 1048570 tokens. Reduce the length of the input.",
    "This model's maximum context length is 128000 tokens.",
    'context length exceeded',
    'Too many tokens in request',
    'input is too long for requested model',
    'prompt is too long: 210000 tokens > 200000 maximum',
    'Request too large for gpt-4o',
  ]
  for (const msg of overflowMessages) {
    const err = new Error(msg)
    assert.equal(isContextOverflowError(err), true, msg)
    assert.equal(classifyCompressionFailure(err), 'context_overflow', msg)
  }
  assert.equal(isContextOverflowError({ code: 'CONTEXT_OVERFLOW', message: 'boom' }), true)
  assert.equal(classifyCompressionFailure({ category: 'shape_rejected', message: "The input exceeds the model's context window" }), 'context_overflow')

  // Non-overflow errors keep existing classifications.
  assert.equal(isContextOverflowError(new Error('Free usage limit reached')), false)
  assert.equal(isContextOverflowError(new Error('network timeout')), false)
  assert.equal(isContextOverflowError(null), false)
  assert.equal(classifyCompressionFailure({ category: 'shape_rejected', message: 'Free usage limit reached' }), 'shape_rejected')
  assert.equal(classifyCompressionFailure(new Error('network timeout')), 'persistent')
})

test('isTransientGenerateError matches 408/429/5xx, network, timeout, overload, abort and excludes 400/403/422 shape rejections', () => {
  const transientErrors = [
    Object.assign(new Error('Too Many Requests'), { status: 429 }),
    Object.assign(new Error('Request Timeout'), { statusCode: 408 }),
    Object.assign(new Error('Internal Server Error'), { response: { status: 500 } }),
    Object.assign(new Error('Bad Gateway'), { data: { statusCode: 502 } }),
    Object.assign(new Error('Service Unavailable'), { status: 503 }),
    Object.assign(new Error('Gateway Timeout'), { status: 504 }),
    new Error('HTTP 429 rate limit exceeded'),
    new Error('HTTP 503 Service Unavailable'),
    new Error('502 Bad Gateway'),
    new Error('408 Request Timeout'),
    new Error('request timed out after 30000ms'),
    new Error('network error while reading stream'),
    new Error('fetch failed'),
    new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }),
    Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' }),
    Object.assign(new Error('getaddrinfo EAI_AGAIN api.example.com'), { code: 'EAI_AGAIN' }),
    Object.assign(new Error('headers timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    new Error('upstream server overloaded, try again later'),
    new Error('request aborted by client'),
    { name: 'AI_RetryError', message: 'Failed after 3 attempts', lastError: Object.assign(new Error('overloaded'), { status: 529 }) },
    { error: { status: 503, message: 'temporarily unavailable' } },
  ]
  for (const err of transientErrors) {
    assert.equal(isTransientGenerateError(err), true, String(err?.message ?? err))
    assert.equal(classifyCompressionFailure(err), 'persistent', String(err?.message ?? err))
  }

  const nonTransientErrors = [
    null,
    undefined,
    new Error('Free usage limit reached'),
    Object.assign(new Error('Free usage limit reached'), { status: 403 }),
    Object.assign(new Error('Invalid tools schema'), { status: 400 }),
    Object.assign(new Error('Validation error: timeout field must be number'), { status: 422 }),
    Object.assign(new Error('Forbidden'), { statusCode: 403 }),
    Object.assign(new Error('Bad Request: request aborted check failed'), { response: { status: 400 } }),
    Object.assign(new Error('Bad Request wrapper'), { status: 400, cause: Object.assign(new Error('inner'), { status: 500 }) }),
    new Error('HTTP 400 Bad Request: invalid timeout parameter'),
    new Error('400: invalid timeout parameter'),
    new Error('403: Free usage limit reached (rate limit)'),
    new Error('422 Unprocessable Entity: system prompt must include env'),
    new Error('500 tools max allowed'),
    new Error('context length exceeded'),
    Object.assign(new Error('context window limit'), { status: 500 }),
  ]
  for (const err of nonTransientErrors) {
    assert.equal(isTransientGenerateError(err), false, String(err?.message ?? err))
  }
})
