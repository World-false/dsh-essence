import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildOperations, normalizeCallToken } from '../src/events.js'
import { formatCallDetail, formatTurnOverview, pageText } from '../src/history.js'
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
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1, limit: 5000 }, id: 'history-turn-call' }] },
    { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001', limit: 5000 }, id: 'history-tool-call' }] },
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
  assert.match(beforeContents, /\[第 1 轮 · 助手最终回复（本轮共 1 次工具调用）\]\n第一轮最终：已定位早期问题 EARLY_FINAL_TEXT。/)
  const overview = textOf(recallCalls[1].messages.at(-1))
  assert.equal(recallCalls[1].messages.at(-1).role, 'tool')
  assert.match(overview, /^第 1 轮\n共 1 次工具调用/m)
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
  assert.match(detail, /取回边界：以上返回内容严格取自当前会话实际保存的事件/)

  // Exact identity with the raw event, not just with a pretty summary.
  const rawCall = handle.agent.session.snapshotEvents().find(event => event.type === 'tool/call' && event.data.name === 'echo')
  const rawResult = handle.agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.turn === 1 && event.data.message.toolCallId === rawCall.data.callId)
  assert.equal(textOf(rawResult.data.message), 'echo:retrieve-early-marker-XYZ')
  assert.ok(detail.includes(textOf(rawResult.data.message)))
  assert.ok(detail.includes(JSON.stringify(JSON.parse(rawCall.data.arguments), null, 2)))
})

test('read_tool_call pages a very large saved result using nextOffset until the original tail is reached', async t => {
  const dir = tempDir(t, 'dsh-slim-paging-')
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
  const handle = await host.ctx.agents.create({ sessionId: 'session-paging-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'BIG' }, id: 'big-call' }] },
    { kind: 'text', text: '大结果已经保存。' },
  )
  host.followup(handle.agent, '产生一份大结果。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 1)
  await sleep(25)

  const pages = []
  host.adapter.handler = async (options) => {
    const last = options.messages.at(-1)
    if (last.role === 'tool') {
      const pageTextValue = textOf(last)
      pages.push(pageTextValue)
      const match = /nextOffset=(\d+)/.exec(pageTextValue)
      if (match) {
        return { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001', offset: Number(match[1]), limit: 1000 }, id: `page-${pages.length}` }] }
      }
      return { kind: 'text', text: '已读取到原始结果末尾。' }
    }
    return { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001', offset: 0, limit: 1000 }, id: 'first-page' }] }
  }
  host.followup(handle.agent, '请分段完整读取第 1 轮那次调用的结果。')
  await handle.agent.whenIdle()
  assert.ok(pages.length >= 3, `expected several pages, got ${pages.length}`)
  for (let index = 0; index < pages.length - 1; index += 1) {
    assert.match(pages[index], /\[分页：本页展示第 \d+–\d+ 个字符/)
    assert.match(pages[index], /nextOffset=\d+/)
  }
  assert.doesNotMatch(pages[0], new RegExp(bigTail))
  assert.match(pages.at(-1), new RegExp(bigTail))
  assert.doesNotMatch(pages.at(-1), /\[分页：/)
  assert.ok(pages.join('\n').includes('B'.repeat(1000)), 'middle pages contain thousands of original bytes')

  const unit = pageText('abcdefghij'.repeat(300), { offset: 0, limit: 1000 })
  assert.equal(unit.offset, 0)
  assert.equal(unit.nextOffset, 1000)
  assert.equal(unit.totalChars, 3000)
  assert.match(unit.text, /nextOffset=1000/)
  const end = pageText('abcdefghij'.repeat(300), { offset: 1000, limit: 5000 })
  assert.equal(end.nextOffset, undefined)
  assert.equal(end.text.length, 2000)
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
  push('tool/result', { turn: 8, step: 1, message: { id: 'r1', role: 'tool', toolCallId: 'run-call-1', source: { kind: 'tool', callId: 'run-call-1' }, isError: false, content: [{ type: 'text', text: 'Program completed. Program output here' }] } })
  events.at(-1).surfaceOp = 'append'
  // One started sub-call without a settlement must not be counted as successful or hidden.
  push('tool/ptc-dispatch-start', { rootCallId: 'run-call-1', parentCallId: 'run-call-1', subCallId: 'run-call-1:ptc:4', name: 'write', arguments: { file_path: 'x.txt', content: 'x' } })
  push('assistant/message', { turn: 8, step: 2, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: '最终回复原文。' }] } })
  const round = { turn: 8, startSeq: 0, endSeq: seq, closed: true, endReason: { kind: 'completed' }, events }
  round.operations = buildOperations(round)
  return round
}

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
  assert.match(overview, /^第 8 轮\n共 4 次工具调用，1 次中途汇报\n状态：正常完成/m)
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
  const legacy = await host.ctx.agents.create({
    sessionId: 'session-legacy-seeded',
    agentOptions: { provider: 'fake', model: 'fake-1' },
    seed: legacyEvents,
  })
  t.after(async () => { await legacy.dispose() })

  const turn = await host.ctx.tools.get('read_chat_turn').execute({ turn: 1, limit: 5000 }, { agent: legacy.agent })
  assert.match(turn.text, /\[001\] 读取第 1 轮第 1 次工具调用/)
  assert.match(turn.text, /旧会话问题。/)
  const detail = await host.ctx.tools.get('read_tool_call').execute({ turn: 1, call: '001', limit: 5000 }, { agent: legacy.agent })
  assert.match(detail.text, /工具：history_tool/)
  assert.match(detail.text, /"turn": 1/)
  assert.match(detail.text, /"call": "001"/)
  assert.match(detail.text, /返回结果（会话记录实际保存的完整内容）：\n/)
})
