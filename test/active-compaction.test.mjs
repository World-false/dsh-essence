import assert from 'node:assert/strict'
import test from 'node:test'
import { textOf } from '../src/events.js'
import { SlimStore } from '../src/store.js'
import { assistantWithTextAndToolChunks, createHost, tempDir } from './helpers/host.mjs'

function echoTools(echoImpl) {
  return [{
    name: 'echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: echoImpl ?? (async args => `echo:${args.text}`),
  }]
}

const contentsOf = call => call.messages.map(textOf).join('\n---\n')
const mainCalls = host => host.adapter.calls.filter(call => call.purpose !== 'compaction')

test('active /compact: first compaction, continuing turns with read-only background summary, second compaction, and history lookup', async t => {
  const dir = tempDir(t, 'dsh-slim-active-flow-')
  const sessionId = 'session-active-flow'
  const store = new SlimStore(dir)
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  const autoCalls = []
  const activeCalls = []
  host.adapter.compressionHandler = async options => {
    const sys = textOf(options.messages[0])
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls.push({ sys, user })
      return { kind: 'text', text: `## 历史摘要\nACTIVE-SUMMARY-${activeCalls.length}` }
    }
    autoCalls.push({ sys, user, options })
    return { kind: 'text', text: `## 记忆\nAUTO-MEMORY-${autoCalls.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 (with tool call) and Turn 2
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'TOOL-PAYLOAD-T1' }, id: 't1-echo' }] },
    { kind: 'text', text: '第一轮完成回答-A1。' },
  )
  host.followup(handle.agent, '第一轮问题-Q1。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  host.adapter.pending.push({ kind: 'text', text: '第二轮完成回答-A2。' })
  host.followup(handle.agent, '第二轮问题-Q2。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 2)

  // First /compact covering turns 1–2
  const firstCompact = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(firstCompact.result.kind, 'success')
  assert.match(firstCompact.result.text, /已覆盖至第 2 轮/)
  assert.equal(activeCalls.length, 1)

  // Independent prompts: active compaction uses its own system prompt and omits main system policy/rules/runtime
  assert.match(activeCalls[0].sys, /active context compaction/)
  assert.match(activeCalls[0].sys, /Organize by topic/)
  assert.match(activeCalls[0].sys, /Do not retell the dialogue turn by turn/)
  assert.match(activeCalls[0].sys, /user's latest explicit corrections/)
  assert.match(activeCalls[0].sys, /important conclusions even if found only in the dialogue/)
  assert.match(activeCalls[0].sys, /option numbers and their meanings/)
  assert.match(activeCalls[0].sys, /scope and conditions of authorization/)
  assert.doesNotMatch(activeCalls[0].sys, /4096|16384|尽可能精简|尽可能详细/)
  assert.notEqual(activeCalls[0].sys, autoCalls[0].sys)
  assert.doesNotMatch(activeCalls[0].user, /Slim context policy/)
  // Natural order: Q&A (turns 1–2) followed by auto-memory below it
  assert.match(activeCalls[0].user, /\[Turn 1 · User\]\n第一轮问题-Q1。/)
  assert.match(activeCalls[0].user, /\[Turn 1 · Final assistant reply \(1 tool call\(s\)\)\]\n第一轮完成回答-A1。/)
  const q1Pos = activeCalls[0].user.indexOf('第一轮问题-Q1。')
  const q2Pos = activeCalls[0].user.indexOf('第二轮问题-Q2。')
  const memPos = activeCalls[0].user.indexOf('AUTO-MEMORY-2')
  assert.ok(q1Pos >= 0 && q2Pos > q1Pos && memPos > q2Pos, 'active compaction input must keep Q&A then auto-memory in natural order')

  // Persisted state: compaction covers 2, auto-memory reset to null
  const afterFirst = store.load(sessionId)
  assert.equal(afterFirst.compaction.coversThroughTurn, 2)
  assert.equal(afterFirst.memory, null)

  // Turn 3: main model sees native system prompt + fixed historical summary (1–2), no verbatim turns 1–2, no auto-memory yet
  host.adapter.pending.push({ kind: 'text', text: '第三轮完成回答-A3。' })
  host.followup(handle.agent, '第三轮问题-Q3。')
  await handle.agent.whenIdle()
  const turn3Main = contentsOf(mainCalls(host).at(-1))
  assert.match(turn3Main, /\[Slim 历史摘要 · 已替代第 1–2 轮原始问答\]/)
  assert.match(turn3Main, /ACTIVE-SUMMARY-1/)
  assert.doesNotMatch(turn3Main, /第一轮问题-Q1。/)
  assert.doesNotMatch(turn3Main, /第二轮问题-Q2。/)
  assert.doesNotMatch(turn3Main, /\[Slim 补充记忆/)
  assert.match(turn3Main, /第三轮问题-Q3。/)

  // Auto-compression after Turn 3 starts fresh and sees historical summary as read-only background
  await host.waitMemory(sessionId, 3)
  assert.equal(autoCalls.length, 3)
  assert.match(autoCalls[2].sys, /Do not rewrite or repeat (?:that summary|them)/)
  assert.match(autoCalls[2].sys, /state what changed and which version applies/)
  assert.match(autoCalls[2].user, /<history-summary>\n## 历史摘要\nACTIVE-SUMMARY-1/)
  assert.ok(!autoCalls[2].user.includes('<previous-memory>'))
  assert.match(textOf(autoCalls[2].options.messages[3]), /empty file, 0 lines/)
  // Fixed historical summary was NOT modified by auto-compression
  assert.equal(store.load(sessionId).compaction.summary, '## 历史摘要\nACTIVE-SUMMARY-1')
  assert.equal(store.load(sessionId).memory.coversThroughTurn, 3)

  // Turn 4: main model sees fixed historical summary (1–2) -> turn 3 Q&A -> auto-memory (3) -> turn 4 input
  host.adapter.pending.push({ kind: 'text', text: '第四轮完成回答-A4。' })
  host.followup(handle.agent, '第四轮问题-Q4。')
  await handle.agent.whenIdle()
  const turn4Main = contentsOf(mainCalls(host).at(-1))
  const sumIdx = turn4Main.indexOf('ACTIVE-SUMMARY-1')
  const q3Idx = turn4Main.indexOf('[第 3 轮 · 工具调用 0 次]\n第三轮问题-Q3。')
  const autoIdx = turn4Main.indexOf('AUTO-MEMORY-3')
  const q4Idx = turn4Main.indexOf('第四轮问题-Q4。')
  assert.ok(sumIdx >= 0 && q3Idx > sumIdx && autoIdx > q3Idx && q4Idx > autoIdx,
    'main context must order historical summary -> post-compaction Q&A -> fresh auto-memory -> live turn')
  await host.waitMemory(sessionId, 4)

  // Second /compact integrates old historical summary (1–2) + turns 3–4 Q&A + auto-memory (3–4)
  const secondCompact = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(secondCompact.result.kind, 'success')
  assert.match(secondCompact.result.text, /已覆盖至第 4 轮/)
  assert.equal(activeCalls.length, 2)
  const secondInput = activeCalls[1].user
  assert.match(secondInput, /\[Previous historical summary · Through turn 2\]/)
  assert.match(secondInput, /\[Working memory · Through turn 4\]/)
  const prevSumIdx = secondInput.indexOf('ACTIVE-SUMMARY-1')
  const s3Idx = secondInput.indexOf('第三轮问题-Q3。')
  const s4Idx = secondInput.indexOf('第四轮问题-Q4。')
  const sMemIdx = secondInput.indexOf('AUTO-MEMORY-4')
  assert.ok(prevSumIdx >= 0 && s3Idx > prevSumIdx && s4Idx > s3Idx && sMemIdx > s4Idx,
    'second /compact must order old summary -> turns 3-4 Q&A -> auto-memory')
  assert.doesNotMatch(secondInput, /第一轮问题-Q1。/)
  assert.equal(store.load(sessionId).compaction.coversThroughTurn, 4)
  assert.equal(store.load(sessionId).memory, null)

  // Turn 5: history lookup tools still access compacted Turn 1 with original turn number & tool call
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1 }, id: 'recall-turn-1' }] },
    { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001', mode: 'result' }, id: 'recall-call-1' }] },
    { kind: 'text', text: '已回查第 1 轮。' },
  )
  host.followup(handle.agent, '帮我查一下第 1 轮工具调用。')
  await handle.agent.whenIdle()
  const recallRequest = contentsOf(mainCalls(host).at(-1))
  assert.match(recallRequest, /第一轮问题-Q1。/)
  assert.match(recallRequest, /echo:TOOL-PAYLOAD-T1/)
})

test('active /compact after auto-compression failure preserves valid memory and supplements uncovered turn work records without duplication', async t => {
  const dir = tempDir(t, 'dsh-slim-active-uncovered-')
  const sessionId = 'session-active-uncovered'
  const store = new SlimStore(dir)
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  let activeInput = ''
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeInput = user
      return { kind: 'text', text: '## 历史摘要\nCOMPACTED-WITH-UNCOVERED-T2' }
    }
    if (user.includes('## Turn 2')) {
      return { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'turn 2 auto compression failed' } }
    }
    return { kind: 'text', text: '## 记忆\nAUTO-MEMORY-TURN-1' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 succeeds auto-compression
  host.adapter.pending.push({ kind: 'text', text: '第一轮正常回答。' })
  host.followup(handle.agent, '第一轮正常问题。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Turn 2 has interim progress + tool call + final reply, and fails auto-compression
  host.adapter.pending.push(
    { chunks: assistantWithTextAndToolChunks('正在检查第 2 轮工具进度-INTERIM-T2', [{ name: 'echo', args: { text: 'T2-TOOL-DATA' }, id: 't2-echo' }]) },
    { kind: 'text', text: '第二轮最终回复-FINAL-T2。' },
  )
  host.followup(handle.agent, '第二轮问题-USER-T2。')
  await handle.agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(store.load(sessionId).memory.coversThroughTurn, 1)

  // Run /compact even though Turn 2 auto-compression failed
  const res = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(res.result.kind, 'success')
  assert.match(res.result.text, /已覆盖至第 2 轮/)

  // Verify input: Turn 1 Q&A + Turn 1 auto-memory + Turn 2 full uncovered work records, with ZERO duplication
  assert.match(activeInput, /<conversation-history>[\s\S]*第一轮正常问题。[\s\S]*<\/conversation-history>/)
  assert.doesNotMatch(activeInput, /<conversation-history>[\s\S]*第二轮问题-USER-T2。[\s\S]*<\/conversation-history>/)
  assert.match(activeInput, /<previous-memory>\n## 记忆\nAUTO-MEMORY-TURN-1\n<\/previous-memory>/)
  assert.match(activeInput, /<uncovered-records>[\s\S]*第二轮问题-USER-T2。[\s\S]*正在检查第 2 轮工具进度-INTERIM-T2[\s\S]*echo:T2-TOOL-DATA[\s\S]*第二轮最终回复-FINAL-T2。[\s\S]*<\/uncovered-records>/)
  assert.equal(activeInput.split('第二轮问题-USER-T2。').length - 1, 1, 'uncovered turn must appear exactly once')
  assert.ok(activeInput.indexOf('AUTO-MEMORY-TURN-1') < activeInput.indexOf('第二轮问题-USER-T2。'))
  assert.equal(activeInput.split('第二轮最终回复-FINAL-T2。').length - 1, 1)
  assert.match(activeInput, /history through turn 2 by topic/)

  // Failure & retry state for Turn 2 is cleared
  const saved = store.load(sessionId)
  assert.equal(saved.compaction.coversThroughTurn, 2)
  assert.equal(saved.memory, null)
  assert.equal(saved.compression.retry, null)
})

test('active /compact failure (oversized or model error) preserves existing summary, memory, and Q&A', async t => {
  const dir = tempDir(t, 'dsh-slim-active-fail-')
  const sessionId = 'session-active-fail'
  const store = new SlimStore(dir)
  const host = await createHost({
    modelContext: { contextWindow: 4000 },
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  let failActive = true
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      if (failActive) return { kind: 'error', failure: { code: 'NETWORK', message: 'active compressor unavailable' } }
      return { kind: 'text', text: '## 历史摘要\nRECOVERED-SUMMARY' }
    }
    return { kind: 'text', text: '## 记忆\nKEPT-AUTO-MEMORY' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '保留的回答。' })
  host.followup(handle.agent, '保留的问题。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Model error during /compact preserves existing memory & Q&A
  const failed = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(failed.result.kind, 'error')
  assert.match(failed.result.text, /active compressor unavailable/)
  assert.match(failed.result.text, /已有自动记忆覆盖至第 1 轮/)
  assert.equal(store.load(sessionId).compaction, null)
  assert.equal(store.load(sessionId).memory.coversThroughTurn, 1)

  // Next turn still sees original Q&A and auto-memory intact
  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  const req = contentsOf(mainCalls(host).at(-1))
  assert.match(req, /保留的问题。/)
  assert.match(req, /KEPT-AUTO-MEMORY/)
})

test('active /compact persists across restart and invalidates on native retraction/replacement', async t => {
  const dir = tempDir(t, 'dsh-slim-active-restart-')
  const sessionRoot = tempDir(t, 'dsh-slim-active-sessions-')
  const sessionId = 'session-active-restart'
  const store = new SlimStore(dir)

  // First host lifecycle: run 2 turns and /compact
  const host1 = await createHost({
    sessionRoot,
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  host1.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: '## 历史摘要\nPERSISTED-SUMMARY-1-2' }
    }
    return { kind: 'text', text: '## 记忆\nAUTO-MEM' }
  }
  const h1 = await host1.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  host1.adapter.pending.push({ kind: 'text', text: '第一轮回答。' })
  host1.followup(h1.agent, '第一轮问题。')
  await h1.agent.whenIdle()
  await host1.waitMemory(sessionId, 1)
  host1.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host1.followup(h1.agent, '第二轮问题。')
  await h1.agent.whenIdle()
  await host1.waitMemory(sessionId, 2)
  const compact = await host1.ctx.commands.execute(h1.agent, '/compact', [], new AbortController().signal)
  assert.equal(compact.result.kind, 'success')
  await h1.dispose()
  await host1.dispose()

  // Second host lifecycle (simulated restart with same persistence directory)
  const host2 = await createHost({
    sessionRoot,
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host2.dispose() })
  host2.adapter.compressionHandler = async () => ({ kind: 'text', text: '## 记忆\nPOST-RESTART-AUTO' })
  const h2 = await host2.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await h2.dispose() })

  host2.adapter.pending.push({ kind: 'text', text: '重启后回答。' })
  host2.followup(h2.agent, '重启后问题。')
  await h2.agent.whenIdle()
  const afterRestart = contentsOf(mainCalls(host2).at(-1))
  assert.match(afterRestart, /\[Slim 历史摘要 · 已替代第 1–2 轮原始问答\]/)
  assert.match(afterRestart, /PERSISTED-SUMMARY-1-2/)
  assert.doesNotMatch(afterRestart, /第一轮问题。/)

  // Retract/replace Turn 1 via native surfaceOp: stale historical summary must be invalidated immediately
  const session = h2.agent.session
  const firstUser = session.snapshotEvents().find(e => e.type === 'user/message' && textOf(e.data).includes('第一轮问题'))
  assert.ok(firstUser)
  session.append('user/message', host2.createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: '被改写后的第一轮问题。' }],
  }), { surfaceOp: { op: 'replace', startSeq: firstUser.seq, endSeq: firstUser.seq }, sourceEventSeqs: [firstUser.seq] })

  host2.adapter.pending.push({ kind: 'text', text: '改写后回答。' })
  host2.followup(h2.agent, '改写后继续问。')
  await h2.agent.whenIdle()
  const afterEdit = contentsOf(mainCalls(host2).at(-1))
  assert.doesNotMatch(afterEdit, /PERSISTED-SUMMARY-1-2/, 'stale historical summary must never be reused after native edit')
  assert.match(afterEdit, /被改写后的第一轮问题。/)
  assert.equal(store.load(sessionId).compaction, null)
})

test('active /compact follows DSH runMaintenance: rejects while busy, queues messages without mid-turn prefix flip, and handles agent.cancel', async t => {
  const dir = tempDir(t, 'dsh-slim-active-maint-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  const compactStarted = Promise.withResolvers()
  const compactGate = Promise.withResolvers()
  let holdActive = false
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      if (holdActive) {
        compactStarted.resolve()
        await Promise.race([
          compactGate.promise,
          new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
        ])
      }
      return { kind: 'text', text: '## 历史摘要\nMAINT-SUMMARY-1-2' }
    }
    return { kind: 'text', text: '## 记忆\nAUTO-MEM' }
  }

  const sessionId = 'session-active-maint'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 normal
  host.adapter.pending.push({ kind: 'text', text: '第一轮答复。' })
  host.followup(handle.agent, '第一轮提问。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Turn 2 blocked in-flight -> /compact must be rejected as busy
  const turn2Gate = Promise.withResolvers()
  const turn2Entered = Promise.withResolvers()
  host.adapter.handler = async () => {
    turn2Entered.resolve()
    await turn2Gate.promise
    return { kind: 'text', text: '第二轮答复。' }
  }
  host.followup(handle.agent, '第二轮提问。')
  await turn2Entered.promise
  const busyRes = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(busyRes.result.kind, 'error')
  assert.match(busyRes.result.text, /正在运行|主动压缩/)
  turn2Gate.resolve()
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 2)

  // Start /compact while idle and hold it; send Turn 3 while /compact is running
  holdActive = true
  const compactPromise = host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  await compactStarted.promise

  const callsBeforeTurn3 = mainCalls(host).length
  host.adapter.pending.push({
    kind: 'tool-call',
    calls: [{ id: 'tc-maint', name: 'echo', arguments: '{"text":"maint"}' }],
  })
  host.adapter.pending.push({ kind: 'text', text: '第三轮答复。' })
  host.followup(handle.agent, '第三轮提问。')
  // Turn 3 must NOT start while /compact is still in maintenance
  await new Promise(r => setTimeout(r, 40))
  assert.equal(mainCalls(host).length, callsBeforeTurn3, 'user turn must wait until /compact finishes')

  compactGate.resolve()
  const compactRes = await compactPromise
  assert.equal(compactRes.result.kind, 'success')
  await handle.agent.whenIdle()

  const turn3Calls = mainCalls(host).slice(callsBeforeTurn3)
  assert.equal(turn3Calls.length, 2, 'Turn 3 should have step 1 (tool call) and step 2 (final reply)')
  for (const call of turn3Calls) {
    const body = contentsOf(call)
    assert.match(body, /\[Slim 历史摘要 · 已替代第 1–2 轮原始问答\]/)
    assert.match(body, /MAINT-SUMMARY-1-2/)
    assert.doesNotMatch(body, /第一轮提问。/)
  }

  // Verify agent.cancel() cleanly cancels in-flight /compact
  await host.waitMemory(sessionId, 3)
  const cancelStarted = Promise.withResolvers()
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      cancelStarted.resolve()
      await new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('agent-cancelled')), { once: true }))
    }
    return { kind: 'text', text: '## 记忆\nAUTO' }
  }
  const cancelPromise = host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  await cancelStarted.promise
  handle.agent.cancel({ kind: 'user' })
  const cancelRes = await cancelPromise
  assert.equal(cancelRes.result.kind, 'error')
  assert.match(cancelRes.result.text, /已取消/)
  assert.equal(new SlimStore(dir).load(sessionId).compaction.coversThroughTurn, 2)
})

test('active /compact takeover failure recovers superseded auto-compression, while user cancel does not restart it', async t => {
  const dir = tempDir(t, 'dsh-slim-takeover-recover-')
  const store = new SlimStore(dir)
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  let autoAttempt = 0
  let holdAuto = false
  let activeMode = 'fail'
  let autoStarted = Promise.withResolvers()
  let activeStarted = Promise.withResolvers()

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeStarted.resolve()
      if (activeMode === 'fail') {
        const err = new Error('simulated active failure')
        err.code = 'PROVIDER_ERROR'
        throw err
      }
      if (activeMode === 'cancel') {
        await new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
      }
      return { kind: 'text', text: '## 历史摘要\nOK' }
    }
    autoAttempt += 1
    if (holdAuto) {
      holdAuto = false
      autoStarted.resolve()
      await new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(new Error('superseded')), { once: true }))
    }
    return { kind: 'text', text: `## 记忆\nRECOVERED-AUTO-${autoAttempt}` }
  }

  const sessionId = 'session-takeover-recover'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 succeeds normally
  host.adapter.pending.push({ kind: 'text', text: '第一轮完成。' })
  host.followup(handle.agent, '第一轮。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Turn 2 auto-compression is held in-flight; /compact takes over and FAILS -> Turn 2 auto must automatically recover
  holdAuto = true
  autoStarted = Promise.withResolvers()
  activeMode = 'fail'
  host.adapter.pending.push({ kind: 'text', text: '第二轮完成。' })
  host.followup(handle.agent, '第二轮。')
  await handle.agent.whenIdle()
  await autoStarted.promise

  const failRes = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(failRes.result.kind, 'error')
  assert.match(failRes.result.text, /主动压缩失败/)

  // Without sending any new user message, Turn 2 auto-compression must automatically resume and commit
  await host.waitMemory(sessionId, 2)
  assert.equal(store.load(sessionId).memory?.coversThroughTurn, 2)
  assert.match(store.load(sessionId).memory?.summary ?? '', /RECOVERED-AUTO/)

  // Turn 3 auto-compression is held in-flight; /compact takes over and USER CANCELS -> Turn 3 auto must NOT auto-restart
  holdAuto = true
  autoStarted = Promise.withResolvers()
  activeStarted = Promise.withResolvers()
  activeMode = 'cancel'
  host.adapter.pending.push({ kind: 'text', text: '第三轮完成。' })
  host.followup(handle.agent, '第三轮。')
  await handle.agent.whenIdle()
  await autoStarted.promise

  const attemptsBeforeCancel = autoAttempt
  const abort = new AbortController()
  const cancelPromise = host.ctx.commands.execute(handle.agent, '/compact', [], abort.signal)
  await activeStarted.promise
  abort.abort()
  await assert.rejects(cancelPromise, error => error?.name === 'AbortError')

  await new Promise(r => setTimeout(r, 80))
  assert.equal(autoAttempt, attemptsBeforeCancel, 'user-cancelled /compact must not automatically restart superseded auto-compression')
  assert.equal(store.load(sessionId).memory?.coversThroughTurn, 2)
})
