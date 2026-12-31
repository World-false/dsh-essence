import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatCompactTurnList,
  formatSearchResults,
  formatToolCall,
  formatTurnList,
  formatTurnOverview,
  formatTurnToolCatalog,
  singleLine,
} from '../src/history.js'
import { providerTurnRecord } from '../src/turns.js'

const U = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const A = (texts, calls = []) => ({
  role: 'assistant',
  content: [
    ...texts.map((text) => ({ type: 'text', text })),
    ...calls.map((id) => ({ type: 'tool-call', id, name: id.startsWith('p') ? 'read_chat_turn' : 'read', input: { q: id } })),
  ],
})
const T = (id, result) => ({ role: 'tool', content: [{ type: 'tool-result', id, name: 'read', result }] })

const record1 = providerTurnRecord([
  U('u1', 'please check the deploy path'),
  A(['checking'], ['c1']), T('c1', 'found /srv/app unique-marker'),
  A(['the deploy path is /srv/app']),
])
const record2 = providerTurnRecord([U('u2', 'second question'), A(['plain reply'])])
const turns = [{ turn: 1, record: record1 }, { turn: 2, record: record2 }]
const statusOf = (t) => ({ 1: 'completed', 2: 'abnormal' })[t]

test('formatTurnList shows count, preview, stats and localized status', () => {
  const out = formatTurnList(turns, statusOf)
  assert.match(out, /共 2 轮/)
  assert.match(out, /第 1 轮｜please check the deploy path｜1 次工具调用 · 1 次中途汇报｜正常结束/)
  assert.match(out, /第 2 轮｜second question｜无工具调用｜异常结束/)
  assert.ok(!/interrupted|aborted|error/.test(out), 'binary status text without finer-grained reason')
})

test('formatTurnOverview distinguishes progress, final and incomplete finals', () => {
  const out = formatTurnOverview(1, record1, statusOf)
  assert.match(out, /助手中途汇报：\nchecking/)
  assert.match(out, /助手最终回复：\nthe deploy path is \/srv\/app/)
  assert.match(out, /\[001\] read/)
  assert.match(out, /read_tool_call\(\{ turn: 1, call: "001" \}\)/)
  const incomplete = formatTurnOverview(2, record2, statusOf)
  assert.match(incomplete, /未正常结束/)
  assert.match(incomplete, /本轮没有工具调用/)
})

test('formatTurnToolCatalog lists calls with status hints', () => {
  const out = formatTurnToolCatalog(1, record1, statusOf)
  assert.match(out, /工具调用目录：/)
  assert.match(out, /\[001\] read \{"q":"c1"\}（成功）/)
})

test('formatToolCall full includes arguments; result mode omits them', () => {
  const call = record1.toolCalls[0]
  const full = formatToolCall(1, call, 'full')
  assert.match(full, /Arguments:/)
  assert.match(full, /Recorded result:\nfound \/srv\/app unique-marker/)
  const resultOnly = formatToolCall(1, call, 'result')
  assert.ok(!resultOnly.includes('Arguments:'))
  assert.match(resultOnly, /Recorded result:/)
})

test('formatSearchResults matches case-insensitively across kinds and guides lookup', () => {
  const out = formatSearchResults(turns, ['UNIQUE-MARKER', 'deploy'], undefined)
  assert.match(out, /找到 \d+ 处匹配/)
  assert.match(out, /第 1 轮 · read 结果（命中“UNIQUE-MARKER”） → read_tool_call\(\{turn:1, call:"001"\}\)/)
  const onlyTurn = formatSearchResults(turns, ['deploy'], 2)
  assert.match(onlyTurn, /未找到匹配/)
})

test('formatSearchResults skips Essence own lookup tools to avoid self-reference', () => {
  const own = providerTurnRecord([
    U('u1', 'q'), A([], ['p1']),
    { role: 'tool', content: [{ type: 'tool-result', id: 'p1', name: 'read_chat_turn', result: 'unique-marker inside own tool' }] },
  ])
  const out = formatSearchResults([{ turn: 1, record: own }], ['unique-marker'], undefined)
  assert.match(out, /未找到匹配/)
})

test('formatSearchResults validates keywords and caps hits at 30', () => {
  assert.match(formatSearchResults(turns, [], undefined), /需要至少一个 keywords/)
  const many = Array.from({ length: 40 }, (_, i) => ({
    turn: i + 1,
    record: providerTurnRecord([U('u' + i, 'needle here'), A(['r'])]),
  }))
  const capped = formatSearchResults(many, ['needle'], undefined)
  assert.match(capped, /找到 30 处匹配/)
})

test('singleLine collapses whitespace and truncates with an ellipsis', () => {
  assert.equal(singleLine('a\n  b\t c'), 'a b c')
  const long = singleLine('x'.repeat(200), 120)
  assert.equal(long.length, 120)
  assert.ok(long.endsWith('…'))
})

test('formatCompactTurnList aligns with formatTurnList and shows summary/memory coverage', () => {
  const out = formatCompactTurnList(turns, statusOf, {
    summaries: [{ startTurn: 1, endTurn: 1 }],
    memoryCoversThroughTurn: 1,
  })
  assert.match(out, /共 2 轮/)
  assert.match(out, /第 1 轮｜please check the deploy path｜1 次工具调用 · 1 次中途汇报｜正常结束｜摘要:有\(1\)｜记忆:是/)
  assert.match(out, /第 2 轮｜second question｜无工具调用｜异常结束｜摘要:无｜记忆:否/)
  assert.match(formatCompactTurnList([], statusOf), /共 0 轮/)
})

test('formatTurnToolCatalog renders missing status as 状态未知 instead of 成功', () => {
  const record = {
    userTexts: ['q'],
    assistantTexts: [],
    toolCalls: [
      { seq: '001', callId: 'c1', name: 'read', input: { p: 'a' }, result: 'ok', status: 'completed' },
      { seq: '002', callId: 'c2', name: 'edit', input: { p: 'b' }, result: 'err', status: 'error' },
      { seq: '003', callId: 'c3', name: 'shell', input: { cmd: 'ls' }, result: '(no result recorded)' },
      { seq: '004', callId: 'c4', name: 'grep', input: { q: 'x' }, result: '(no result recorded)', status: '' },
    ],
  }
  const out = formatTurnToolCatalog(1, record, statusOf)
  assert.match(out, /\[001\] read \{"p":"a"\}（成功）/)
  assert.match(out, /\[002\] edit \{"p":"b"\}（error）/)
  assert.match(out, /\[003\] shell \{"cmd":"ls"\}（状态未知）/)
  assert.match(out, /\[004\] grep \{"q":"x"\}（状态未知）/)
})

test('history formatters render, search, and read subagent_result records', () => {
  const subRecord = providerTurnRecord([
    U('u1', 'delegate task'),
    A(['spawning']),
    {
      id: 'sub_msg_1',
      role: 'user',
      content: [{
        type: 'text',
        text: '<background-result kind="subagent" sessionID="ses_sub42" state="completed" description="audit auth">\nFOUND_SUBAGENT_TOKEN_99\n</background-result>',
      }],
      metadata: { source: 'subagent', childID: 'ses_sub42', state: 'completed' },
    },
    A(['done']),
  ])

  const overview = formatTurnOverview(1, subRecord, statusOf)
  assert.match(overview, /\[001\] subagent_result \{"sessionID":"ses_sub42","description":"audit auth","state":"completed"\}（成功）/)

  const catalog = formatTurnToolCatalog(1, subRecord, statusOf)
  assert.match(catalog, /\[001\] subagent_result .*（成功）/)

  const fullCall = formatToolCall(1, subRecord.toolCalls[0], 'full')
  assert.match(fullCall, /第 1 轮 · \[001\] subagent_result/)
  assert.match(fullCall, /Status: completed/)
  assert.match(fullCall, /"sessionID": "ses_sub42"/)
  assert.match(fullCall, /Recorded result:\nFOUND_SUBAGENT_TOKEN_99/)

  const resultOnly = formatToolCall(1, subRecord.toolCalls[0], 'result')
  assert.ok(!resultOnly.includes('Arguments:'))
  assert.match(resultOnly, /Recorded result:\nFOUND_SUBAGENT_TOKEN_99/)

  const search = formatSearchResults([{ turn: 1, record: subRecord }], ['FOUND_SUBAGENT_TOKEN_99'], undefined)
  assert.match(search, /第 1 轮 · subagent_result 结果（命中“FOUND_SUBAGENT_TOKEN_99”） → read_tool_call\(\{turn:1, call:"001"\}\)/)
})
