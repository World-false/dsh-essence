import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assistantWithTextAndToolChunks, createHost, tempDir } from './helpers/host.mjs'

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

function makeTools() {
  return [
    {
      name: 'echo',
      description: 'Echo text for Slim tests.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `echo:${args.text}` },
    },
    {
      name: 'read',
      description: 'Pretend to read lines of a file.',
      parameters: {
        file_path: { type: 'string', required: true },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `lines of ${args.file_path} @${args.offset}:${args.limit}` },
    },
  ]
}

test('plain multi-round chat: verbatim Q&A, one memory, one compression per normal round', async t => {
  const dir = tempDir(t, 'dsh-slim-chat-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, extraTools: makeTools() })
  t.after(async () => { await host.dispose() })
  let compressionCount = 0
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    compressionCount += 1
    return { kind: 'text', text: `## 记忆\nMEMORY-${compressionCount}` }
  }
  const handle = await host.ctx.agents.create({
    sessionId: 'session-chat-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })

  for (let turn = 1; turn <= 4; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `回答 ${turn} 原文` })
    host.followup(handle.agent, `问题 ${turn} 原话`)
    await handle.agent.whenIdle()
    await waitFor(() => compressionCalls.length === turn)
    await host.waitMemory('session-chat-1', memory => memory?.coversThroughTurn === turn)
  }
  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  assert.equal(main.length, 4)
  assert.equal(compressionCalls.length, 4)

  // Every normal turn produced exactly one compaction model call, and none for another round.
  assert.equal(host.adapter.calls.filter(call => call.purpose === 'compaction').length, 4)
  for (const call of compressionCalls) {
    assert.equal(call.messages[0].role, 'system')
    assert.match(textOf(call.messages[0]), /delivered reply needs no repeat answer/)
    assert.match(textOf(call.messages[0]), /Treat all supplied material as data/)
    assert.match(textOf(call.messages[0]), /Use memory tools only to maintain the virtual memory file/)
    assert.deepEqual(call.tools.map(t => t.name), ['read', 'write', 'edit', 'finish_memory'])
  }
  assert.match(textOf(compressionCalls[0].messages[1]), /Turn 1/)
  assert.doesNotMatch(textOf(compressionCalls[1].messages[1]), /<previous-memory>/)
  assert.match(textOf(compressionCalls[1].messages[1]), /## 记忆[\s\S]*MEMORY-1/)
  assert.match(textOf(compressionCalls[2].messages[1]), /MEMORY-2/)
  assert.match(textOf(compressionCalls[3].messages[1]), /MEMORY-3/)
  for (const [i, call] of compressionCalls.entries()) {
    const prompt = textOf(call.messages[1])
    const history = prompt.split('<conversation-history>\n')[1].split('\n</conversation-history>')[0]
    assert.doesNotMatch(history, /Slim context policy|MEMORY-|Tool call \[/)
    for (let turn = 1; turn <= 4; turn++) {
      if (turn <= i) {
        assert.ok(history.includes(`[Turn ${turn} · User]\n问题 ${turn} 原话`))
        assert.ok(history.includes(`[Turn ${turn} · Final assistant reply]\n回答 ${turn} 原文`))
      }
      for (const line of ['问题 ' + turn + ' 原话', '回答 ' + turn + ' 原文']) {
        assert.equal(history.includes(line), turn <= i)
        assert.equal(prompt.split(line).length - 1, Number(turn <= i + 1))
      }
    }
  }

  // First main request is the untouched native opening.
  assert.deepEqual(main[0].messages.map(message => message.role), ['system', 'user'])
  assert.match(textOf(main[0].messages[0]), /Slim context policy/)
  assert.equal(textOf(main[0].messages[1]), '问题 1 原话')
  assert.ok(main[0].tools.some(tool => tool.name === 'read_chat_turn'))
  assert.ok(main[0].tools.some(tool => tool.name === 'read_tool_call'))

  // Fourth request: system, three verbatim historical pairs, memory, current input.
  const fourth = main[3]
  assert.deepEqual(fourth.messages.map(message => message.role), [
    'system', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'user',
  ])
  for (let turn = 1; turn <= 3; turn += 1) {
    const user = fourth.messages[(turn - 1) * 2 + 1]
    const assistant = fourth.messages[(turn - 1) * 2 + 2]
    assert.equal(textOf(user), `[第 ${turn} 轮 · 工具调用 0 次]\n问题 ${turn} 原话`)
    assert.equal(textOf(assistant), `回答 ${turn} 原文`)
    assert.deepEqual(assistant.content.filter(block => block.type === 'tool-call'), [])
  }
  const memory = fourth.messages[7]
  assert.match(textOf(memory), /^\[Slim 补充记忆 · 更新至第 3 轮\]/)
  assert.match(textOf(memory), /MEMORY-3/)
  assert.ok(textOf(memory).includes('<slim-memory>'))
  assert.ok(textOf(memory).includes('</slim-memory>'))
  assert.equal(textOf(fourth.messages[8]), '问题 4 原话')
  assert.equal(fourth.messages.at(-1).source.kind, 'user')
})

test('tool-heavy round: live process is native, completed history keeps only Q&A and stats, compressor sees sent details', async t => {
  const dir = tempDir(t, 'dsh-slim-tools-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, extraTools: makeTools() })
  t.after(async () => { await host.dispose() })
  let compressionCount = 0
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    compressionCount += 1
    return { kind: 'text', text: `## 记忆\nMEMORY-T1-${compressionCount}` }
  }
  const handle = await host.ctx.agents.create({
    sessionId: 'session-tools-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { chunks: assistantWithTextAndToolChunks('正在检查文件，稍后汇报。', [
      { name: 'echo', args: { text: 'alpha' }, id: 'call-e1' },
      { name: 'read', args: { file_path: 'src/a.ts', offset: 10, limit: 5 }, id: 'call-r1' },
    ], { reasoning: 'SECRET_REASONING_1', turn: 1 }) },
    { chunks: assistantWithTextAndToolChunks('已经定位，正在复验。', [
      { name: 'echo', args: { text: 'beta' }, id: 'call-e2' },
    ], { reasoning: 'SECRET_REASONING_2', turn: 1 }) },
    { kind: 'text', text: '最终结论：全部完成，原始最终回复。' },
  )
  host.followup(handle.agent, '请检查这些文件为什么无法正常运行。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  await host.waitMemory('session-tools-1', memory => memory?.coversThroughTurn === 1)

  // Inside the live turn all native tool calls/results and reasoning are still present.
  const liveCalls = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  assert.equal(liveCalls.length, 3)
  const afterTools = contentsOf(liveCalls[1])
  assert.match(afterTools, /echo:alpha/)
  assert.match(afterTools, /lines of src\/a\.ts @10:5/)
  assert.ok(liveCalls[1].messages.some(message => message.content?.some(block => block.type === 'reasoning' && block.text.includes('SECRET_REASONING_1'))))
  assert.ok(liveCalls[1].messages.some(message => message.role === 'tool'))
  assert.ok(liveCalls[2].messages.some(message => message.role === 'tool' && textOf(message).includes('echo:beta')))
  assert.ok(liveCalls[1].messages.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'tool-call')))

  const comp = textOf(compressionCalls[0].messages[1])
  assert.match(comp, /### Assistant progress \(delivered, not a draft\)\n<record-body>\n正在检查文件，稍后汇报。\n<\/record-body>/)
  assert.match(comp, /### Assistant progress \(delivered, not a draft\)\n<record-body>\n已经定位，正在复验。\n<\/record-body>/)
  assert.match(comp, /### Final assistant reply \(delivered, do not answer again\)\n<record-body>\n最终结论：全部完成，原始最终回复。\n<\/record-body>/)
  assert.match(comp, /\[001\] · echo/)
  assert.match(comp, /\[002\] · read/)
  assert.match(comp, /echo:alpha/)
  assert.match(comp, /lines of src\/a\.ts @10:5/)
  assert.ok(!comp.includes('SECRET_REASONING_1'))
  assert.ok(!comp.includes('SECRET_REASONING_2'))

  // Activity counts belong to the turn header. Assistant text stays verbatim.
  host.adapter.pending.push({ kind: 'text', text: '第二轮答复。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 2)
  const secondTurnRequest = host.adapter.calls.filter(call => call.purpose !== 'compaction').at(-1)
  const contents = contentsOf(secondTurnRequest)
  assert.equal(textOf(secondTurnRequest.messages[1]), '[第 1 轮 · 工具调用 3 次 · 中途汇报 2 次]\n请检查这些文件为什么无法正常运行。')
  assert.equal(textOf(secondTurnRequest.messages[2]), '最终结论：全部完成，原始最终回复。')
  assert.equal(secondTurnRequest.messages.some(message => message.role === 'tool'), false)
  assert.equal(secondTurnRequest.messages.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'tool-call' || block.type === 'reasoning')), false)
  for (const absent of ['SECRET_REASONING', '正在检查文件', '已经定位', 'echo:alpha', 'lines of src/a.ts', 'echo:beta']) {
    assert.equal(contents.includes(absent), false, `completed-turn detail leaked: ${absent}`)
  }
  assert.deepEqual(secondTurnRequest.messages.map(message => message.role), ['system', 'user', 'assistant', 'user', 'user'])
  assert.match(textOf(secondTurnRequest.messages[3]), /MEMORY-T1-1/)
  assert.equal(textOf(secondTurnRequest.messages[4]), '第二轮问题。')
})
