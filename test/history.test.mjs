import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildOperations, normalizeCallToken } from '../src/events.js'
import { buildCompressionMaterial, formatCallDetail, formatTurnOverview } from '../src/history.js'
import { captureEffective } from '../src/effective.js'
import { normalizeConfig } from '../src/index.js'
import { registerSlimTools } from '../src/tools.js'
import { createHost, tempDir } from './helpers/host.mjs'

const sleep = ms => new Promise(resolveApp => setTimeout(resolveApp, ms))
async function waitFor(predicate, { timeout = 5000, interval = 10 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await sleep(interval)
  }
  throw new Error('waitFor timed out')
}
function textOf(message) {
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}
function contentsOf(call) {
  return call.messages.map(message => textOf(message)).join('\n')
}
function toolsForHistory() {
  return [
    {
      name: 'echo',
      description: 'Echo.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `echo:${args.text}` },
    },
    {
      name: 'read',
      description: 'Read.',
      parameters: { file_path: { type: 'string', required: true }, offset: { type: 'number' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `read:${args.file_path}:${args.offset ?? ''}` },
    },
  ]
}

test('after three compressions the model recalls an early round by read_chat_turn → read_tool_call from real tool results', async t => {
  const dir = tempDir(t, 'dsh-slim-history-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, extraTools: toolsForHistory() })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    return { kind: 'text', text: `## 记忆\nMEMORY-${compressions.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-history-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'retrieve-early-marker-XYZ' }, id: 'early-call' }] },
    { kind: 'text', text: '第一轮最终：已定位早期问题 EARLY_FINAL_TEXT。' },
  )
  host.followup(handle.agent, '请找回第一轮的执行记录。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 1)
  await host.waitMemory('session-history-1', memory => memory?.coversThroughTurn === 1)

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read', args: { file_path: 'early.txt', offset: 7 }, id: 'second-call' }] },
    { kind: 'text', text: '第二轮最终答复。' },
  )
  host.followup(handle.agent, '再读 early.txt。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 2)
  await host.waitMemory('session-history-1', memory => memory?.coversThroughTurn === 2)

  host.adapter.pending.push({ kind: 'text', text: '第三轮最终答复。' })
  host.followup(handle.agent, '第三轮随便聊。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 3)
  await host.waitMemory('session-history-1', memory => memory?.coversThroughTurn === 3)

  assert.equal(host.adapter.calls.filter(call => call.purpose !== 'compaction').length, 5)

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1 }, id: 'history-turn-call' }] },
    { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001' }, id: 'history-tool-call' }] },
    { kind: 'text', text: '第 1 轮记录已经核对。' },
  )
  host.followup(handle.agent, '现在不要凭记忆，找回第 1 轮究竟调用了什么、返回了什么。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 4)

  const recallCalls = host.adapter.calls.filter(call => call.purpose !== 'compaction').slice(5)
  assert.equal(recallCalls.length, 3)
  const beforeContents = contentsOf(recallCalls[0])
  assert.match(beforeContents, /MEMORY-3/)
  assert.equal(beforeContents.includes('MEMORY-1'), false)
  assert.equal(beforeContents.includes('MEMORY-2'), false)
  assert.equal(recallCalls[0].messages.filter(message => message.source?.kind === 'slim-memory').length, 1)
  assert.match(beforeContents, /\[第 1 轮 · 工具调用 1 次\]\n请找回第一轮的执行记录。/)
  assert.equal(textOf(recallCalls[0].messages.find(m => m.role === 'assistant')), '第一轮最终：已定位早期问题 EARLY_FINAL_TEXT。')
  const overview = textOf(recallCalls[1].messages.at(-1))
  assert.equal(recallCalls[1].messages.at(-1).role, 'tool')
  assert.match(overview, /^第 1 轮\n1 次工具调用/m)
  assert.match(overview, /用户：\n请找回第一轮的执行记录。/)
  assert.match(overview, /\[001\] 调用 echo：\{"text":"retrieve-early-marker-XYZ"\}/)
  assert.match(overview, /状态：正常完成/)
  assert.match(overview, /助手最终回复：\n第一轮最终：已定位早期问题 EARLY_FINAL_TEXT。/)
  assert.match(overview, /read_tool_call\(\{ turn: 1, call: "001" \}\)/)
  assert.equal(overview.includes('echo:retrieve-early-marker-XYZ'), false, 'overview must not inline the result body')
  assert.equal(overview.includes('read:early.txt:7'), false)

  const detail = textOf(recallCalls[2].messages.at(-1))
  assert.equal(recallCalls[2].messages.at(-1).role, 'tool')
  assert.match(detail, /^第 1 轮 · 调用 \[001\]\n工具：echo\n状态：成功/m)
  assert.match(detail, /调用参数（完整）：\n\{\n  "text": "retrieve-early-marker-XYZ"\n\}/)
  assert.match(detail, /返回结果（会话记录实际保存的完整内容）：\necho:retrieve-early-marker-XYZ/)
  assert.match(detail, /取回边界：以上返回内容限于当前会话实际保存且原生有效的记录/)

  // Exact identity with the raw event, not just with a pretty summary.
  const rawCall = handle.agent.session.snapshotEvents().find(event => event.type === 'tool/call' && event.data.name === 'echo')
  const rawResult = handle.agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.turn === 1 && event.data.message.toolCallId === rawCall.data.callId)
  assert.equal(textOf(rawResult.data.message), 'echo:retrieve-early-marker-XYZ')
  assert.ok(detail.includes(textOf(rawResult.data.message)))
  assert.ok(detail.includes(JSON.stringify(JSON.parse(rawCall.data.arguments), null, 2)))
})

test('read_tool_call returns the entire saved result in a single request', async t => {
  const dir = tempDir(t, 'dsh-slim-complete-')
  const bigTail = 'SAME-ORIGINAL-TAIL-END'
  const bigBody = `${'B'.repeat(5000)}-${bigTail}`
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 },
    extraTools: [{
      name: 'echo',
      description: 'Echo a big string.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return args.text === 'BIG' ? bigBody : `echo:${args.text}` },
    }],
  })
  t.after(async () => { await host.dispose() })
  let compressions = 0
  host.adapter.compressionHandler = async () => { compressions += 1; return { kind: 'text', text: `## 记忆\nBIG-MEMORY-${compressions}` } }
  const handle = await host.ctx.agents.create({ sessionId: 'session-complete-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'BIG' }, id: 'big-call' }] },
    { kind: 'text', text: '大结果已经保存。' },
  )
  host.followup(handle.agent, '产生一份大结果。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 1)
  await sleep(25)

  const results = []
  host.adapter.handler = async (options) => {
    const last = options.messages.at(-1)
    if (last.role === 'tool') {
      results.push(textOf(last))
      return { kind: 'text', text: '已读取到原始结果末尾。' }
    }
    return { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001' }, id: 'single-read' }] }
  }
  host.followup(handle.agent, '请完整读取第 1 轮那次调用的结果。')
  await handle.agent.whenIdle()
  assert.equal(results.length, 1)
  assert.ok(results[0].includes(bigBody))
  assert.doesNotMatch(results[0], /分页|nextOffset/)
})

function fabricatePtcRound() {
  const events = []
  let seq = 1
  const push = (type, data = {}) => events.push({ type, seq: seq++, data })
  push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '请检查依赖。' }], source: { kind: 'user' } })
  push('assistant/message', {
    turn: 8, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [
        { type: 'reasoning', text: 'HIDDEN_REASONING_MUST_NOT_LEAK' },
        { type: 'text', text: '已定位依赖异常，正在检查。' },
        { type: 'tool-call', id: 'run-call-1', name: 'run_code', arguments: JSON.stringify({ code: 'console.log(1)', description: '检查依赖' }) },
      ],
    },
  })
  push('tool/call', { turn: 8, step: 1, callId: 'run-call-1', name: 'run_code', arguments: JSON.stringify({ code: 'console.log(1)', description: '检查依赖' }) })
  push('tool/ptc-dispatch-start', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:1', name: 'read', arguments: { file_path: 'AGENTS.md', offset: 1, limit: 159 } })
  push('tool/ptc-dispatch', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:1', name: 'read', arguments: { file_path: 'AGENTS.md', offset: 1, limit: 159 }, isError: false, content: [{ type: 'text', text: 'AGENTS content (must not leak in overview)' }] })
  push('tool/ptc-dispatch-start', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:2', name: 'pwsh', arguments: { description: '执行构建', command: 'npm test' } })
  push('tool/ptc-dispatch', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:2', name: 'pwsh', arguments: { description: '执行构建', command: 'npm test' }, isError: true, error: { name: 'ExecError', code: 'EXIT_1' }, content: [{ type: 'text', text: '构建失败详情 body' }] })
  push('tool/ptc-dispatch-start', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:3', name: 'mystery_tool', arguments: { custom_key: 'abc' } })
  push('tool/ptc-dispatch', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:3', name: 'mystery_tool', arguments: { custom_key: 'abc' }, isError: false, content: [{ type: 'text', text: 'custom result body - opaque' }] })
  // One started sub-call without a settlement must not be counted as successful or hidden.
  push('tool/ptc-dispatch-start', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:4', name: 'write', arguments: { file_path: 'x.txt', content: 'x' } })
  push('tool/result', { turn: 8, step: 1, message: { id: 'r1', role: 'tool', toolCallId: 'run-call-1', source: { kind: 'tool', callId: 'run-call-1' }, isError: false, content: [{ type: 'text', text: 'Program completed. Program output here' }] } })
  events.at(-1).surfaceOp = 'append'
  push('assistant/message', { turn: 8, step: 2, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: '最终回复原文。' }] } })
  const round = { turn: 8, startSeq: 0, endSeq: seq, closed: true, endReason: { kind: 'completed' }, events }
  round.operations = buildOperations(round)
  return round
}

function historyToolsFor(round) {
  const events = [{ type: 'turn/start', seq: 0, data: { turn: round.turn } }, ...round.events]
  if (round.closed) events.push({
    type: 'turn/end', seq: events.at(-1).seq + 1, data: { turn: round.turn, reason: round.endReason },
  })
  const { chat, call, chatTool, callTool } = sessionHistoryTools(events)
  return {
    chatTool, callTool,
    chat: args => chat({ turn: round.turn, ...args }),
    call: args => call({ turn: round.turn, ...args }),
  }
}

function sessionHistoryTools(events, state = {}) {
  // Formatting fixtures still exercise the rc.3 surface contract: append
  // order is NOT a substitute for membership or projected content.
  for (const e of events) if (['user/message','assistant/message','tool/result'].includes(e.type)) e.surfaceOp ??= 'append'
  const session = { snapshotEvents: () => events, surface: { get nodes() {
    const ids=[]
    for (const e of events) {
      if (e.surfaceOp === 'append') ids.push(e.seq)
      else if (e.surfaceOp?.op === 'replace') {
        const a=ids.indexOf(e.surfaceOp.startSeq), b=ids.indexOf(e.surfaceOp.endSeq)
        assert.ok(a>=0 && b>=a)
        ids.splice(a,b-a+1,e.seq)
      }
    }
    return ids
  } }, deriveEventMessage: e => e.type === 'user/message' ? e.data : (e.data.message ?? null) }
  const tools = new Map()
  registerSlimTools({ tools: { register: tool => tools.set(tool.name, tool) } }, normalizeConfig(),
    current => (current === session ? { state } : undefined))
  const exec = { agent: { session } }
  const chatTool = tools.get('read_chat_turn')
  return {
    chatTool,
    callTool: tools.get('read_tool_call'),
    chat: args => chatTool.execute(args, exec),
    call: args => tools.get('read_tool_call').execute(args, exec),
  }
}

test('list mode finds archived, interrupted and live turns without leaking other messages or requiring turn', async () => {
  const first = fabricatePtcRound()
  const events = [{ type: 'turn/start', seq: 0, data: { turn: first.turn } }, ...first.events]
  const add = (type, data) => events.push({ type, seq: events.length, data })
  const message = (kind, text) => add('user/message', {
    role: 'user', source: { kind }, content: [{ type: 'text', text }],
  })
  add('turn/end', { turn: 8, reason: first.endReason })
  add('turn/start', { turn: 9 })
  message('runtime-context', 'HIDDEN_RUNTIME')
  message('user', '核对\n构建结果。')
  message('user', 'LATER_INPUT')
  add('turn/end', { turn: 9, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  add('turn/start', { turn: 10 })
  message('goal', 'HIDDEN_GOAL')
  const { chat: query, chatTool } = sessionHistoryTools(events, {
    archive: { throughTurn: 8, throughSeq: first.endSeq },
  })
  const result = await query({ mode: 'list' })
  assert.equal(result.totalTurns, 3)
  assert.equal(result.turn, undefined)
  assert.equal(result.text, [
    '当前会话共 3 轮',
    '第 8 轮｜请检查依赖。｜程序入口 1 个 · 工具调用 4 次｜正常完成',
    '第 9 轮｜核对 构建结果。｜0 次工具调用｜用户中断',
    '第 10 轮｜[无用户消息]｜0 次工具调用｜进行中',
    '',
  ].join('\n'))
  assert.equal(chatTool.presentCall({ mode: 'list' }).title, '查看会话轮次目录')
  for (const args of [{}, { mode: 'full' }, { mode: 'tools' }]) {
    await assert.rejects(query(args), /turn 必须是正整数/)
  }
  assert.match((await query({ turn: 8 })).text, /最终回复原文/)
  assert.match((await query({ turn: 8, mode: 'tools' })).text, /\[001\] 读取 AGENTS.md/)
  events.length = 0
  assert.equal((await query({ mode: 'list' })).text, '当前会话共 0 轮\n')
})

test('list mode returns all short previews and handles attachments', async () => {
  const events = []
  const add = (type, data) => events.push({ type, seq: events.length, data })
  for (let turn = 1; turn <= 25; turn++) {
    add('turn/start', { turn })
    const content = turn === 1 ? [{ type: 'image', attachmentId: 'private-image' }]
      : [{ type: 'text', text: '问'.repeat(80) + 'PRIVATE_TAIL' }]
    add('user/message', { role: 'user', source: { kind: 'user' }, content })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const { chat } = sessionHistoryTools(events)
  const all = await chat({ mode: 'list' })
  // Batch 3 #20: a pure-image first message now shows its image placeholder
  // instead of [无文本内容]. This fixture places attachmentId flat on the block
  // rather than nested under attachment.attachmentId, so private-image is omitted.
  assert.match(all.text, /第 1 轮｜\[图片引用/)
  assert.match(all.text, /第 2 轮｜问{59}…｜/)
  assert.doesNotMatch(all.text, /private-image|PRIVATE_TAIL/)
  assert.equal(all.totalTurns, 25)
  assert.equal(all.totalChars, all.text.length)
  assert.match(all.text, /第 25 轮｜/)
  assert.deepEqual(Object.keys(all).sort(), ['text', 'totalChars', 'totalTurns'])
})

test('tools mode lists statuses and explicit nested PTC relationships without conversation or result text', async () => {
  const round = fabricatePtcRound()
  // The fixture's nested call starts while its direct parent still runs.
  const parentEnd = round.events.findIndex(e => e.type === 'tool/ptc-dispatch' && e.data.subCallId === 'run-call-1:ptc:3')
  round.events.splice(parentEnd, 0, {
    type: 'tool/ptc-dispatch-start',
    data: {
      rootCallId: 'run-call-1', parentCallId: 'run-call-1:ptc:3',
      subCallId: 'nested-5', name: 'read', arguments: { file_path: 'nested.txt' },
    },
  })
  round.events.forEach((event,i) => { event.seq = i + 1 })

  const { chat, call } = historyToolsFor(round)
  const result = await chat({ mode: 'tools' })
  assert.match(result.text, /^第 8 轮\n程序入口 2 个 · 工具调用 4 次\n状态：正常完成/)
  assert.match(result.text, /^\[P1\] 运行程序：检查依赖.*成功/m)
  assert.match(result.text, /^  \[001\] 读取 AGENTS\.md.*成功.*父调用 \[P1\]/m)
  assert.match(result.text, /^  \[002\].*失败：EXIT_1.*父调用 \[P1\]/m)
  assert.match(result.text, /^  \[P2\].*程序入口.*父调用 \[P1\]/m)
  assert.match(result.text, /^    \[003\] 读取 nested\.txt.*结果未记录.*父调用 \[P2\]/m)
  assert.doesNotMatch(result.text, /请检查依赖|已定位依赖异常|最终回复原文|AGENTS content|构建失败详情|console\.log/)
  assert.equal((await call({ call: 'P2', mode: 'result' })).call, 'P2')
  assert.equal((await call({ call: '[004]', mode: 'result' })).call, '004')
  const full = await chat({})
  assert.deepEqual(await chat({ mode: 'full' }), full)
  assert.match(full.text, /请检查依赖。/)
  assert.ok(result.totalChars < full.totalChars)
})

test('result mode uses the current native replacement; original bytes remain in the log but cannot be read', async () => {
  const round = fabricatePtcRound()
  const start = round.events.find(event => event.type === 'tool/call')
  start.data.arguments = JSON.stringify({ description: 'a big program', code: 'PROGRAM_INPUT_ONLY ' + 'x'.repeat(8000) })
  round.events.find(e => e.type === 'assistant/message').data.message.content.find(b => b.type === 'tool-call').arguments = start.data.arguments
  const original = round.events.find(event => event.type === 'tool/result')
  const saved = '  SAVED-FIRST-LINE\nSAVED-LAST-LINE  \n'
  original.data.message.content = [{ type: 'text', text: saved }]
  round.events.push({
    ...original, seq: round.events.at(-1).seq + 1, surfaceOp: {op:'replace',startSeq:original.seq,endSeq:original.seq}, sourceEventSeqs:[original.seq],
    data: { ...original.data, message: { ...original.data.message, content: [{ type: 'text', text: '  LATER_REPLACEMENT  ' }] } },
  })

  const { call } = historyToolsFor(round)
  const originalId = await call({ call: 'run-call-1', mode: 'result' })
  assert.deepEqual(originalId, await call({ call: 'P1', mode: 'result' }))
  assert.equal(originalId.call, 'P1')
  assert.match(originalId.text, /^第 8 轮 · 程序入口 \[P1\]\n工具：run_code\n状态：成功/)
  assert.ok(originalId.text.includes('  LATER_REPLACEMENT  '), 'the effective output retains leading/trailing whitespace')
  assert.equal(original.data.message.content[0].text,saved)
  assert.doesNotMatch(originalId.text, /PROGRAM_INPUT_ONLY|调用参数|原始调用标识|事件 seq|SAVED-FIRST-LINE/)
  const full = await call({ call: 'P1' })
  assert.deepEqual(await call({ call: 'P1', mode: 'full' }), full)
  assert.match(full.text, /PROGRAM_INPUT_ONLY/)
  assert.doesNotMatch(full.text, /SAVED-FIRST-LINE|展示原始 append 版本/)
  assert.ok(originalId.totalChars < full.totalChars / 4)
})

test('result mode keeps failure, missing or empty output and stored truncation notices distinct', async () => {
  const round = fabricatePtcRound()
  const childResult = round.events.find(event => event.type === 'tool/ptc-dispatch' && event.data.subCallId === 'run-call-1:ptc:2')
  childResult.data.error.reason = 'fixture command failed'
  const spill = '(Omitted 123 bytes. Full formatted result stored at: /nonexistent-fixture. Use read with offset/limit, or grep this path to search within it.)'
  childResult.data.content.push({ type: 'text', text: spill })
  round.events.find(event => event.type === 'tool/ptc-dispatch' && event.data.subCallId === 'run-call-1:ptc:1').data.content = []

  const { call } = historyToolsFor(round)
  const failed = await call({ call: '002', mode: 'result' })
  assert.match(failed.text, /状态：失败（EXIT_1）/)
  assert.match(failed.text, /错误信息：ExecError \/ EXIT_1；fixture command failed/)
  assert.match(failed.text, /构建失败详情 body/)
  assert.ok(failed.text.includes(spill))
  assert.match(failed.text, /保存完整性提示：.*截断/)
  assert.doesNotMatch(failed.text, /npm test|父调用 ID|根程序调用 ID/)
  const missing = await call({ call: '004', mode: 'result' })
  assert.match(missing.text, /结果未记录/)
  assert.match(missing.text, /返回结果：未记录/)
  assert.doesNotMatch(missing.text, /x\.txt|调用参数/)
  const empty = await call({ call: '001', mode: 'result' })
  assert.match(empty.text, /状态：成功/)
  assert.match(empty.text, /返回内容为空/)
})

test('both overview modes omit unusable lookup hints and show a real P1 for a program-only round', async () => {
  const fixture = fabricatePtcRound()
  for (const closed of [true, false]) {
    const { chat } = historyToolsFor({ ...fixture, closed, events: [fixture.events[0]] })
    for (const mode of ['full', 'tools']) {
      const result = await chat({ mode })
      assert.match(result.text, /本轮没有工具调用/)
      assert.doesNotMatch(result.text, /read_tool_call|001/)
    }
  }

  const programEvents = fixture.events.filter(event => !event.type.startsWith('tool/ptc-'))
  const { chat, call } = historyToolsFor({ ...fixture, events: programEvents })
  for (const mode of ['full', 'tools']) {
    const result = await chat({ mode })
    assert.match(result.text, /read_tool_call\(\{ turn: 8, call: "P1"/)
    assert.match(result.text, /程序入口 1 个 · 工具调用 1 次（含 1 个无子调用的入口）/)
    assert.doesNotMatch(result.text, /001/)
  }
  assert.equal((await call({ call: 'P1', mode: 'result' })).call, 'P1')
})

test('history schemas and all five views expose complete text and length without pagination', async () => {
  const { chat, call, chatTool, callTool } = historyToolsFor(fabricatePtcRound())
  for (const tool of [chatTool, callTool]) {
    assert.doesNotMatch(JSON.stringify([tool.parameters, tool.output.schema, tool.description]), /limit|offset|nextOffset|分页/)
    assert.ok(tool.output.schema.required.includes('totalChars'))
  }
  for (const result of [await chat({}), await chat({ mode: 'list' }), await chat({ mode: 'tools' }),
    await call({ call: 'P1' }), await call({ call: 'P1', mode: 'result' })]) {
    assert.equal(result.totalChars, result.text.length)
    assert.equal('offset' in result, false)
    assert.equal('nextOffset' in result, false)
  }
})

test('history reads beyond one million characters preserve all text including the tail', async () => {
  const fixture = fabricatePtcRound()
  const stored = 'α'.repeat(1_000_123) + '💡SAVED-TAIL'
  fixture.events.find(event => event.type === 'tool/result').data.message.content = [{ type: 'text', text: stored }]
  fixture.events.find(event => event.type === 'user/message').data.content = [{ type: 'text', text: stored }]
  const { chat, call } = historyToolsFor(fixture)
  for (const result of [await chat({}), await call({ call: 'P1' }), await call({ call: 'P1', mode: 'result' })]) {
    assert.equal(result.totalChars, result.text.length)
    assert.ok(result.text.includes(stored))
    assert.doesNotMatch(result.text, /分页|nextOffset/)
  }
})

test('PTC reconstruction lists real inner calls without double-counting run_code, dispatches, or results', () => {
  const round = fabricatePtcRound()
  const ops = round.operations
  assert.equal(ops.records.length, 5) // P1 wrapper + four started real calls
  assert.equal(ops.toolCallCount, 4) // wrapper with children is excluded; incomplete started call still counts
  assert.deepEqual(ops.records.map(record => record.displayId), ['P1', '001', '002', '003', '004'])
  assert.equal(ops.byDisplayId.get('P1').isWrapper, true)
  assert.equal(ops.byDisplayId.get('P1').hasChildren, true)
  assert.equal(ops.byDisplayId.get('P1').children.length, 4)
  assert.equal(ops.byDisplayId.get('002').isError, true)
  assert.equal(ops.byDisplayId.get('004').status, 'incomplete')
  assert.equal(normalizeCallToken('[002]'), '002')
  assert.equal(normalizeCallToken('2'), '002')
  assert.equal(normalizeCallToken('p1'), 'P1')

  const overview = formatTurnOverview(round)
  assert.match(overview, /^第 8 轮\n程序入口 1 个 · 工具调用 4 次 · 1 次中途汇报\n状态：正常完成/m)
  assert.match(overview, /\[P1\] 运行程序：检查依赖（程序入口，内部 4 次调用；入口不重复计入统计）/)
  assert.match(overview, /  \[001\] 读取 AGENTS\.md，第 1–159 行/)
  assert.match(overview, /  \[002\] 执行命令：执行构建（失败：EXIT_1）/)
  assert.match(overview, /  \[003\] 调用 mystery_tool：\{"custom_key":"abc"\}/)
  assert.match(overview, /  \[004\] 写入 x\.txt（写入 1 字符）（已开始，结果未记录）/)
  assert.match(overview, /助手中途汇报：\n已定位依赖异常，正在检查。/)
  assert.match(overview, /助手最终回复：\n最终回复原文。/)
  assert.match(overview, /read_tool_call\(\{ turn: 8, call: "001" \}\)/)
  assert.equal(overview.includes('history_tool('), false)
  for (const hidden of ['HIDDEN_REASONING_MUST_NOT_LEAK', 'AGENTS content (must not leak in overview)', '构建失败详情 body', 'custom result body - opaque']) {
    assert.equal(overview.includes(hidden), false, `overview leaked body: ${hidden}`)
  }

  const wrapper = formatCallDetail(round, ops.byDisplayId.get('P1'))
  assert.match(wrapper, /^第 8 轮 · 程序入口 \[P1\]/m)
  assert.match(wrapper, /工具：run_code/)
  assert.match(wrapper, /程序入口：是（包含 4 次内部调用；入口不重复计入工具调用统计）/)
  assert.match(wrapper, /"code": "console\.log\(1\)"/)
  assert.match(wrapper, /返回结果（会话记录实际保存的完整内容）：\nProgram completed\. Program output here/)

  const failed = formatCallDetail(round, ops.byDisplayId.get('002'))
  assert.match(failed, /工具：pwsh\n状态：失败（EXIT_1）/m)
  assert.match(failed, /错误信息：ExecError \/ EXIT_1/)
  assert.match(failed, /"command": "npm test"/)
  assert.match(failed, /构建失败详情 body/)

  const incomplete = formatCallDetail(round, ops.byDisplayId.get('004'))
  assert.match(incomplete, /状态：已开始，结果未记录（可能被中断）/)
  assert.match(incomplete, /返回结果：未记录。/)
  assert.match(incomplete, /不能把它当作成功/)
})

test('existing raw logs keep their old history tool names and remain queryable through the renamed tools', async t => {
  const host = await createHost({
    slimConfig: { storageDir: tempDir(t, 'dsh-slim-legacy-query-'), compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: [{
      name: 'echo', description: 'Echo.', parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => `echo:${args.text}`,
    }],
  })
  t.after(async () => { await host.dispose() })
  // A session recorded before the rename: the raw tool call is the old name.
  const handle = await host.ctx.agents.create({ sessionId: 'session-legacy-history', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'legacy-result' }, id: 'legacy-call' }] },
    { kind: 'text', text: '旧会话回答。' },
  )
  host.followup(handle.agent, '旧会话问题。')
  await handle.agent.whenIdle()

  const registered = host.ctx.tools.getAll().map(tool => tool.name)
  assert.ok(registered.includes('read_chat_turn') && registered.includes('read_tool_call'))
  assert.equal(registered.includes('history_turn') || registered.includes('history_tool'), false, 'old names must not stay registered as duplicate tools')
  // Recreate the shape of a session saved before the rename: take the real
  // completed turn's raw events and keep the recorded old tool name. The
  // arguments are the old history_tool's arguments, so the display can still
  // recognize them even though no old tool is registered anymore.
  const legacyEvents = handle.agent.session.snapshotEvents().map(event => {
    const copy = JSON.parse(JSON.stringify(event))
    if (copy.type === 'tool/call' && copy.data.name === 'echo') {
      copy.data.name = 'history_tool'
      copy.data.arguments = JSON.stringify({ turn: 1, call: '001' })
    }
    if (copy.type === 'assistant/message') {
      for (const block of copy.data.message?.content ?? []) {
        if (block.type === 'tool-call' && block.name === 'echo') {
          block.name = 'history_tool'
          block.arguments = JSON.stringify({ turn: 1, call: '001' })
        }
      }
    }
    return copy
  })
  const oldNameInLog = legacyEvents.find(event => event.type === 'tool/call' && event.data.name === 'history_tool')
  assert.ok(oldNameInLog, 'the raw old-name call remains in the historical session log')
  const legacyData = await host.ctx.sessionData.create('session-legacy-seeded', {}, {
    seed: legacyEvents,
  })
  const legacy = await host.ctx.agents.createFromData(legacyData, {
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await legacy.dispose() })

  const turn = await host.ctx.tools.get('read_chat_turn').execute({ turn: 1 }, { agent: legacy.agent })
  assert.match(turn.text, /\[001\] 读取第 1 轮第 1 次工具调用/)
  assert.match(turn.text, /旧会话问题。/)
  const detail = await host.ctx.tools.get('read_tool_call').execute({ turn: 1, call: '001' }, { agent: legacy.agent })
  assert.match(detail.text, /工具：history_tool/)
  assert.match(detail.text, /"turn": 1/)
  assert.match(detail.text, /"call": "001"/)
  assert.match(detail.text, /返回结果（会话记录实际保存的完整内容）：\n/)

  const catalog = await host.ctx.tools.get('read_chat_turn').execute({ turn: 1, mode: 'tools' }, { agent: legacy.agent })
  assert.match(catalog.text, /\[001\] 读取第 1 轮第 1 次工具调用/)
  assert.doesNotMatch(catalog.text, /旧会话问题|旧会话回答/)
  const result = await host.ctx.tools.get('read_tool_call').execute({ turn: 1, call: '001', mode: 'result' }, { agent: legacy.agent })
  assert.match(result.text, /工具：history_tool/)
  assert.match(result.text, /echo:legacy-result/)
  assert.doesNotMatch(result.text, /"call":|调用参数/)
})

test('history tools reject missing or invalid parameters with clear guidance and never show undefined on tool cards', async t => {
  const dir = tempDir(t, 'dsh-slim-history-invalid-args-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0 } })
  t.after(async () => { await host.dispose() })
  const handle = await host.ctx.agents.create({ sessionId: 'history-invalid-args-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '第一轮回答' })
  host.followup(handle.agent, '第一轮问题')
  await handle.agent.whenIdle()

  const chatTool = host.ctx.tools.get('read_chat_turn')
  const callTool = host.ctx.tools.get('read_tool_call')
  const exec = { agent: handle.agent }

  for (const args of [{}, { mode: 'tools' }, { turn: 0 }, { turn: 'abc' }, null]) {
    const card = chatTool.presentCall(args)
    assert.equal(card.title.includes('undefined'), false, `unexpected undefined in title: ${card.title}`)
    assert.equal(card.rawInput.includes('undefined'), false, `unexpected undefined in rawInput: ${card.rawInput}`)
  }
  for (const args of [{}, { turn: 1 }, { call: '001' }, { turn: -1, call: '' }, null]) {
    const card = callTool.presentCall(args)
    assert.equal(card.title.includes('undefined'), false, `unexpected undefined in title: ${card.title}`)
    assert.equal(card.rawInput.includes('undefined'), false, `unexpected undefined in rawInput: ${card.rawInput}`)
  }

  await assert.rejects(() => chatTool.execute({}, exec), /缺少必填参数 turn.*mode: "list"/)
  await assert.rejects(() => chatTool.execute({ mode: 'tools' }, exec), /缺少必填参数 turn.*mode: "list"/)
  await assert.rejects(() => chatTool.execute({ turn: 0 }, exec), /参数 turn 无效.*正整数/)
  await assert.rejects(() => chatTool.execute({ mode: 'unknown' }, exec), /mode 必须是/)
  await assert.rejects(() => callTool.execute({ call: '001' }, exec), /缺少必填参数 turn.*read_chat_turn/)
  await assert.rejects(() => callTool.execute({ turn: 1 }, exec), /缺少必填参数 call.*mode: "tools"/)
  await assert.rejects(() => callTool.execute({ turn: 1, call: '   ' }, exec), /参数 call 无效/)
})


test('search mode finds mixed EN/ZH keywords across Q&A, tool args, PTC code/children and results, skips history-lookup loops, and obeys effective history', async () => {
  const first = fabricatePtcRound()
  const events = [{ type: 'turn/start', seq: 0, data: { turn: first.turn } }, ...first.events]
  const add = (type, data, extra = {}) => {
    const ev = { type, seq: events.length, data, ...extra }
    events.push(ev)
    return ev
  }
  // Put searchable terms into turn 8: user text, PTC code, nested tool result, and hidden reasoning
  events.find(e => e.type === 'user/message').data.content = [{ type: 'text', text: '请检查车把 handlebar 几何和依赖。' }]
  events.find(e => e.type === 'tool/call').data.arguments = JSON.stringify({ code: 'const HANDLEBAR_WIDTH = 420; console.log(HANDLEBAR_WIDTH)', description: '检查把手尺寸' })
  events.find(e => e.type === 'assistant/message').data.message.content.find(b => b.type === 'tool-call').arguments = events.find(e => e.type === 'tool/call').data.arguments
  events.find(e => e.type === 'tool/ptc-dispatch' && e.data.subCallId === 'run-call-1:ptc:1').data.content = [{ type: 'text', text: 'AGENTS.md mentions Handlebar spec 420mm' }]
  add('turn/end', { turn: 8, reason: first.endReason })

  // Turn 9: contains a previous read_chat_turn(mode:"search") call AND a withdrawn message
  add('turn/start', { turn: 9 })
  const withdrawnUser = add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'WITHDRAWN_HANDLEBAR_SECRET' }] }, { surfaceOp: 'append' })
  add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }, { surfaceOp: 'append' })
  const searchArgs = JSON.stringify({ mode: 'search', keywords: ['handlebar', '车把'] })
  add('assistant/message', { turn: 9, step: 1, message: { id: 'a9-1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'tool-call', id: 'prev-search', name: 'read_chat_turn', arguments: searchArgs }] } }, { surfaceOp: 'append' })
  const sBeg = add('tool/call', { turn: 9, step: 1, callId: 'prev-search', name: 'read_chat_turn', arguments: searchArgs })
  add('tool/result', { turn: 9, step: 1, message: { id: 'r9-1', role: 'tool', toolCallId: 'prev-search', source: { kind: 'tool', callId: 'prev-search' }, isError: false, content: [{ type: 'text', text: 'META_SEARCH_ECHO handlebar 车把' }] } }, { surfaceOp: 'append', sourceEventSeqs: [sBeg.seq] })
  add('assistant/message', { turn: 9, step: 2, message: { id: 'a9-2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: '把手宽度已确认为 420mm。' }] } }, { surfaceOp: 'append' })
  add('turn/end', { turn: 9, reason: { kind: 'completed' } })

  // Retract withdrawnUser in turn 9
  add('user/message', { role: 'user', source: { kind: 'test-retraction' }, content: [] }, {
    surfaceOp: { op: 'replace', startSeq: withdrawnUser.seq, endSeq: withdrawnUser.seq },
    sourceEventSeqs: [withdrawnUser.seq],
  })

  const { chat, call, chatTool } = sessionHistoryTools(events, { archive: { throughTurn: 8, throughSeq: first.endSeq } })

  const res = await chat({ mode: 'search', keywords: ['handlebar', '车把', '把手'] })
  assert.ok(res.matchCount >= 4)
  assert.equal(res.totalChars, res.text.length)
  // Hits user message in turn 8 (no fabricated call ID), P1 PTC code, 001 nested result, and turn 9 final reply
  assert.match(res.text, /第 8 轮 · 用户消息｜命中：/)
  assert.match(res.text, /第 8 轮 · 程序入口 \[P1\] run_code · 程序代码、调用参数/)
  assert.match(res.text, /第 8 轮 · 工具调用 \[001\] read（父调用 \[P1\]） · 返回结果/)
  assert.match(res.text, /第 9 轮 · 助手最终回复｜命中：把手/)
  // Must NOT include withdrawn text, hidden reasoning, or self-referential search echo
  assert.doesNotMatch(res.text, /WITHDRAWN_HANDLEBAR_SECRET/)
  assert.doesNotMatch(res.text, /HIDDEN_REASONING_MUST_NOT_LEAK/)
  assert.doesNotMatch(res.text, /META_SEARCH_ECHO/)
  // Returned call IDs work directly with read_tool_call
  const detail001 = await call({ turn: 8, call: '001', mode: 'result' })
  assert.match(detail001.text, /Handlebar spec 420mm/)
  const detailP1 = await call({ turn: 8, call: 'P1' })
  assert.match(detailP1.text, /HANDLEBAR_WIDTH = 420/)

  // Single-turn filter
  const onlyTurn9 = await chat({ mode: 'search', turn: 9, keywords: ['把手'] })
  assert.equal(onlyTurn9.turn, 9)
  assert.equal(onlyTurn9.matchCount, 1)
  assert.doesNotMatch(onlyTurn9.text, /第 8 轮/)

  // No match returns clear message
  const empty = await chat({ mode: 'search', keywords: ['NONEXISTENT_XYZ_999'] })
  assert.equal(empty.matchCount, 0)
  assert.match(empty.text, /未找到匹配记录/)

  // Invalid search params & presentCall never emit undefined
  for (const args of [{ mode: 'search' }, { mode: 'search', keywords: [] }, { mode: 'search', keywords: ['  '] }, { mode: 'search', keywords: 'bad' }, { mode: 'search', keywords: ['ok'], turn: 0 }]) {
    const card = chatTool.presentCall(args)
    assert.equal(card.title.includes('undefined'), false)
    assert.equal(card.rawInput.includes('undefined'), false)
  }
  await assert.rejects(() => chat({ mode: 'search' }), /缺少必填参数 keywords/)
  await assert.rejects(() => chat({ mode: 'search', keywords: ['   '] }), /keywords 不能为空/)
  await assert.rejects(() => chat({ mode: 'search', keywords: [123] }), /非空字符串/)
  await assert.rejects(() => chat({ mode: 'search', keywords: ['ok'], turn: 0 }), /参数 turn 无效/)
})

test('search mode handles large tool-heavy sessions quickly with bounded output and remaining distribution', async () => {
  const events = []
  const add = (type, data, extra = {}) => {
    const ev = { type, seq: events.length, data, ...extra }
    events.push(ev)
    return ev
  }
  const bigChunk = ('padding text without keyword '.repeat(300) + 'TARGET_TOKEN_ALPHA ').repeat(40) // ~360KB per tool result
  for (let turn = 1; turn <= 25; turn++) {
    add('turn/start', { turn })
    add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }, { surfaceOp: 'append' })
    for (let step = 1; step <= 4; step++) {
      const id = `c-${turn}-${step}`
      const args = JSON.stringify({ file_path: `file_${turn}_${step}.txt` })
      add('assistant/message', { turn, step, message: { id: `a-${turn}-${step}`, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'tool-call', id, name: 'read', arguments: args }] } }, { surfaceOp: 'append' })
      const beg = add('tool/call', { turn, step, callId: id, name: 'read', arguments: args })
      const body = step === 1 && turn <= 6 ? bigChunk : `small result ${turn}-${step} with TARGET_TOKEN_ALPHA`
      add('tool/result', { turn, step, message: { id: `r-${turn}-${step}`, role: 'tool', toolCallId: id, source: { kind: 'tool', callId: id }, isError: false, content: [{ type: 'text', text: body }] } }, { surfaceOp: 'append', sourceEventSeqs: [beg.seq] })
    }
    add('assistant/message', { turn, step: 5, message: { id: `af-${turn}`, role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: `第 ${turn} 轮完成。` }] } }, { surfaceOp: 'append' })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const { chat } = sessionHistoryTools(events)
  const started = Date.now()
  const res = await chat({ mode: 'search', keywords: ['target_token_alpha'] })
  const elapsedMs = Date.now() - started
  assert.equal(res.matchCount, 100)
  assert.ok(elapsedMs < 1500, `search over >2MB took too long: ${elapsedMs}ms`)
  assert.ok(res.totalChars < 9500, `search output should stay bounded, got ${res.totalChars} chars`)
  assert.match(res.text, /仅展示 \d+\/100 条命中/)
  assert.match(res.text, /其余命中分布/)
})

test('buildCompressionMaterial: delimited user branch keeps image/file refs, default branch bytes unchanged', () => {
  const events = []
  let seq = 1
  const push = (type, data = {}) => events.push({ type, seq: seq++, data })
  push('turn/start', { turn: 1 })
  push('user/message', {
    id: 'u1', role: 'user', source: { kind: 'user' },
    content: [
      { type: 'text', text: '请看附件' },
      { type: 'image', attachment: { width: 800, height: 600, name: 'shot.png', attachmentId: 'img-42' } },
      { type: 'file', attachment: { name: 'report.pdf', attachmentId: 'file-7', bytes: 12345 } },
    ],
  })
  push('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'text', text: '已查看附件。' }],
    },
  })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (const e of events) if (['user/message', 'assistant/message'].includes(e.type)) e.surfaceOp = 'append'
  const session = {
    snapshotEvents: () => events,
    surface: { get nodes() { return events.filter(e => e.surfaceOp === 'append').map(e => e.seq) } },
    deriveEventMessage: e => e.type === 'user/message' ? e.data : (e.data.message ?? null),
  }
  const { transcript } = captureEffective(session, 'run_code')
  const [round] = transcript.closedRounds
  assert.ok(round, 'fixture round must be closed')

  const delimited = buildCompressionMaterial([round], { delimited: true }).join('')
  assert.match(delimited, /请看附件/)
  assert.match(delimited, /\[Image reference: 800×600, shot\.png, img-42\]/)
  assert.match(delimited, /\[File reference: report\.pdf, 12345 bytes\]/)

  const plain = buildCompressionMaterial([round]).join('')
  assert.match(plain, /^## Turn 1/m)
  assert.match(plain, /### User \(verbatim\)\n请看附件\n/)
  assert.doesNotMatch(plain, /Image reference|File reference|shot\.png|report\.pdf/)
})
