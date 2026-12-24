import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeState } from '../src/controller.js'
import { parseTranscript } from '../src/events.js'
import { proofsFor } from './helpers/memory-fixture.mjs'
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
function tools() {
  return [{
    name: 'echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => `echo:${args.text}`,
  }]
}

test('two Slim sessions and a non-Slim session run concurrently without crossing history, memory, or context policy', async t => {
  const dir = tempDir(t, 'dsh-slim-multi-')
  const slim = await createHost({ slimConfig: { storageDir: join(dir, 'slim'), compressionRetries: 0, compressionRetryDelayMs: 1 }, extraTools: tools() })
  const plain = await createHost({ slim: false, slimConfig: { storageDir: join(dir, 'plain') }, extraTools: tools() })
  t.after(async () => { await slim.dispose(); await plain.dispose() })
  const compCalls = []
  slim.adapter.compressionHandler = async (options) => {
    compCalls.push(options)
    return { kind: 'text', text: `## 记忆\nMEMORY-FOR-${options.sessionId}` }
  }
  slim.adapter.handler = async (options) => {
    const lastUser = [...options.messages].reverse().find(message => message.role === 'user' && message.source?.kind === 'user')
    const text = textOf(lastUser)
    return { kind: 'text', text: text.startsWith('A') ? 'ANSWER-A' : 'ANSWER-B' }
  }
  plain.adapter.handler = async (options) => {
    const lastUser = [...options.messages].reverse().find(message => message.role === 'user' && message.source?.kind === 'user')
    return { kind: 'text', text: `NATIVE-${textOf(lastUser)}` }
  }
  const a = await slim.ctx.agents.create({ sessionId: 'session-multi-a', agentOptions: { provider: 'fake', model: 'fake-1' } })
  const b = await slim.ctx.agents.create({ sessionId: 'session-multi-b', agentOptions: { provider: 'fake', model: 'fake-1' } })
  const p = await plain.ctx.agents.create({ sessionId: 'session-multi-plain', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await a.dispose(); await b.dispose(); await p.dispose() })

  // First round of all three sessions starts before any of them finishes.
  slim.followup(a.agent, 'A-问题一')
  slim.followup(b.agent, 'B-问题一')
  plain.followup(p.agent, 'P-问题一')
  await Promise.all([a.agent.whenIdle(), b.agent.whenIdle(), p.agent.whenIdle()])
  await waitFor(() => compCalls.length === 2)
  await Promise.all([slim.waitMemory('session-multi-a', 1), slim.waitMemory('session-multi-b', 1)])

  slim.followup(a.agent, 'A-问题二')
  slim.followup(b.agent, 'B-问题二')
  plain.followup(p.agent, 'P-问题二')
  await Promise.all([a.agent.whenIdle(), b.agent.whenIdle(), p.agent.whenIdle()])
  await waitFor(() => compCalls.length === 4)
  await Promise.all([slim.waitMemory('session-multi-a', 2), slim.waitMemory('session-multi-b', 2)])

  const slimMsgsA = slim.adapter.calls.filter(call => call.purpose !== 'compaction' && call.sessionId === 'session-multi-a')
  const slimMsgsB = slim.adapter.calls.filter(call => call.purpose !== 'compaction' && call.sessionId === 'session-multi-b')
  assert.equal(slimMsgsA.length, 2)
  assert.equal(slimMsgsB.length, 2)
  const finalA = contentsOf(slimMsgsA.at(-1))
  const finalB = contentsOf(slimMsgsB.at(-1))
  assert.match(finalA, /A-问题一/)
  assert.match(finalA, /ANSWER-A/)
  assert.match(finalA, /MEMORY-FOR-session-multi-a/)
  assert.match(finalA, /A-问题二/)
  assert.equal(finalA.includes('B-问题'), false)
  assert.equal(finalA.includes('MEMORY-FOR-session-multi-b'), false)
  assert.match(finalB, /B-问题一/)
  assert.match(finalB, /ANSWER-B/)
  assert.match(finalB, /MEMORY-FOR-session-multi-b/)
  assert.equal(finalB.includes('A-问题'), false)
  assert.equal(finalB.includes('MEMORY-FOR-session-multi-a'), false)
  assert.equal(compCalls.filter(call => call.sessionId === 'session-multi-a').length, 2)
  assert.equal(compCalls.filter(call => call.sessionId === 'session-multi-b').length, 2)

  // The non-Slim (PTC/ordinary) composition is untouched by Slim logic.
  const plainCalls = plain.adapter.calls
  assert.equal(plainCalls.length, 2)
  assert.deepEqual(plainCalls[1].messages.map(message => message.role), ['system', 'user', 'assistant', 'user'])
  const nativeContents = contentsOf(plainCalls[1])
  assert.equal(nativeContents.includes('Slim context policy'), false)
  assert.equal(nativeContents.includes('Slim 补充记忆'), false)
  assert.equal(nativeContents.includes('[第 1 轮 · '), false)
  assert.equal(textOf(plainCalls[1].messages[1]), 'P-问题一')
  assert.equal(textOf(plainCalls[1].messages[2]), 'NATIVE-P-问题一')
  assert.equal(plainCalls[1].tools.some(tool => tool.name === 'read_chat_turn'), false)
  assert.equal(plainCalls[1].tools.some(tool => tool.name === 'read_tool_call'), false)
})

test('process restart with the real JSONL persistence resumes Slim Q&A, memory and history tools', async t => {
  const root = tempDir(t, 'dsh-slim-restart-')
  const slimConfig = { storageDir: join(root, 'state'), mode: 'standard', compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
  const sessionRoot = join(root, 'sessions')
  const sessionId = 'session-restart-1'
  const registerRuntime = host => host.ctx.systemPrompt.context({
    name: 'restart-runtime',
    order: 100,
    text: 'RESTART-NATIVE-RUNTIME',
    interpolate: false,
  })
  let host = await createHost({ slimConfig, sessionRoot, extraTools: tools(), includeRuntimeContext: true })
  registerRuntime(host)
  // Model a native clock snapshot already present in a pre-update session.
  host.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.step !== 1) return decision
    const legacy = host.createUserMessage({
      content: [{ type: 'text', text: 'RESTART-LEGACY-CLOCK' }],
      source: { kind: 'time-context', form: 'snapshot', sections: [] },
    })
    return { ...decision, messages: [...decision.messages, legacy] }
  })
  let compressions = 0
  host.adapter.compressionHandler = async () => { compressions += 1; return { kind: 'text', text: '## 记忆\nRESTART-MEMORY' } }
  let handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'before-restart' }, id: 'before-restart-call' }] },
    { kind: 'text', text: '重启前的最终回复。' },
  )
  host.followup(handle.agent, '重启前的问题。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)
  assert.equal(compressions, 1)
  const previousUserEvents = handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message')
  const previousRuntime = previousUserEvents.find(event => event.data.source?.kind === 'runtime-context')
  const previousClock = previousUserEvents.find(event => event.data.source?.kind === 'time-context')
  assert.ok(previousRuntime && previousClock)
  await handle.dispose()
  await host.dispose()

  host = await createHost({ slimConfig, sessionRoot, extraTools: tools(), includeRuntimeContext: true })
  registerRuntime(host)
  t.after(async () => { await host.dispose() })
  compressions = 0
  host.adapter.compressionHandler = async () => { compressions += 1; return { kind: 'text', text: '## 记忆\nRESTART-MEMORY-2' } }
  handle = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  await sleep(40) // let any queueMicrotask catch-up check settle; memory was already current
  assert.equal(compressions, 0)
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1 }, id: 'post-restart-history' }] },
    { kind: 'text', text: '重启后已查回第一轮。' },
  )
  host.followup(handle.agent, '重启后的问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 1)
  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  assert.equal(main.length, 2)
  const resumedRequest = contentsOf(main[0])
  assert.match(resumedRequest, /\[第 1 轮 · 工具调用 1 次\]\n重启前的问题。/)
  assert.equal(textOf(main[0].messages.find(m => m.role === 'assistant')), '重启前的最终回复。')
  assert.match(resumedRequest, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(resumedRequest, /RESTART-MEMORY/)
  assert.match(resumedRequest, /RESTART-NATIVE-RUNTIME/)
  assert.doesNotMatch(resumedRequest, /RESTART-LEGACY-CLOCK/)
  const resumedEvents = handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message')
  assert.deepEqual(resumedEvents.filter(event => event.data.source?.kind === 'runtime-context'), [previousRuntime])
  assert.deepEqual(resumedEvents.find(event => event.seq === previousClock.seq), previousClock)
  assert.deepEqual(main[0].messages.filter(message => message.source?.kind === 'runtime-context'), [previousRuntime.data])
  assert.deepEqual(main[0].messages.filter(message => message.source?.kind === 'time-context'), [])
  // Runtime stays pinned in the header layer before history and working memory after restart.
  const rtIdx = main[0].messages.findIndex(m => m.source?.kind === 'runtime-context')
  const histIdx = main[0].messages.findIndex(m => textOf(m).includes('重启前的问题。'))
  const memIdx = main[0].messages.findIndex(m => m.source?.kind === 'slim-memory')
  const curIdx = main[0].messages.findLastIndex(m => m.source?.kind === 'user')
  assert.ok(rtIdx > 0 && rtIdx < histIdx && histIdx < memIdx && memIdx < curIdx)
  const overview = textOf(main[1].messages.at(-1))
  assert.match(overview, /\[001\] 调用 echo：\{"text":"before-restart"\}/)
  assert.match(overview, /助手最终回复：\n重启前的最终回复。/)
})

test('restart during an aborted in-flight compression recovers by catch-up compression before the next completed turn', async t => {
  const root = tempDir(t, 'dsh-slim-restart-inflight-')
  const slimConfig = { storageDir: join(root, 'state'), compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
  const sessionRoot = join(root, 'sessions')
  const sessionId = 'session-restart-inflight-1'
  let host = await createHost({ slimConfig, sessionRoot, extraTools: tools() })
  let firstCompressionStarted
  const started = new Promise(resolveStarted => { firstCompressionStarted = resolveStarted })
  let calls = 0
  host.adapter.compressionHandler = async (options) => {
    calls += 1
    firstCompressionStarted()
    await new Promise((_, reject) => {
      if (options.signal.aborted) reject(options.signal.reason)
      else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
  }
  let handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  host.adapter.pending.push({ kind: 'text', text: '压缩被中断前的回答。' })
  host.followup(handle.agent, '压缩被中断前的问题。')
  await handle.agent.whenIdle()
  await started
  await sleep(20)
  await handle.dispose()
  await host.dispose()
  assert.equal(calls, 1)

  host = await createHost({ slimConfig, sessionRoot, extraTools: tools() })
  t.after(async () => { await host.dispose() })
  let recoveredCalls = 0
  host.adapter.compressionHandler = async () => { recoveredCalls += 1; return { kind: 'text', text: '## 记忆\nCRASH-RECOVERED-MEMORY' } }
  handle = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  // No user input yet: resume catch-up must run on its own.
  await host.waitMemory(sessionId, 1)
  assert.equal(recoveredCalls, 1)
  host.adapter.pending.push({ kind: 'text', text: '恢复后的回答。' })
  host.followup(handle.agent, '恢复后的问题。')
  await handle.agent.whenIdle()
  await waitFor(() => recoveredCalls === 2)
  const request = contentsOf(host.adapter.calls.filter(call => call.purpose !== 'compaction')[0])
  assert.match(request, /\[第 1 轮 · 工具调用 0 次\]\n压缩被中断前的问题。/)
  assert.match(request, /^压缩被中断前的回答。$/m)
  assert.match(request, /CRASH-RECOVERED-MEMORY/)
  assert.match(request, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
})

test('local rewind/truncation invalidates future-anchored memory/archive and removes future turns from lookup', () => {
  const events = []
  for (const turn of [1, 2]) {
    const add = (type, data) => events.push({ type, seq: events.length, data })
    add('turn/start', {turn})
    add('user/message', { id: 'u' + turn, role: 'user', source: {kind:'user'}, content:[{type:'text',text:'question ' + turn}] })
    add('turn/end', {turn, reason:{kind:'completed'}})
  }
  const saved = turn => {
    const seq = turn * 3 - 1, historyDigest = proofsFor(events).get(seq)
    return { schema:1, sessionId:'s', memory:{coversThroughTurn:turn, coversThroughSeq:seq, historyDigest, summary:'VALID-MEMORY'},
      archive:{throughTurn:turn, throughSeq:seq, historyDigest}, spill:{turn:turn, resultSeqs:[1],reasoningSeqs:[]} }
  }
  const full = saved(2), first = saved(1), truncated = events.slice(0, 3)
  const normalize = (s, ev) => normalizeState(s, 's', ev, null, proofsFor(ev))
  const rewound = normalize(full, truncated)
  assert.equal(rewound.memory, null)
  assert.equal(rewound.archive, null)
  assert.equal(rewound.spill, null)
  assert.deepEqual(parseTranscript(truncated).closedRounds.map(r => r.turn), [1])
  const inherited = normalize(first, truncated)
  assert.equal(inherited.memory.summary, 'VALID-MEMORY')
  assert.equal(inherited.archive.throughTurn, 1)
  const fork = structuredClone(truncated)
  fork[1].data.content[0].text = 'different same-seq branch'
  assert.equal(normalize(first, fork).memory, null)
  assert.equal(normalize(first, fork).archive, null)
  const wrongEnd = structuredClone(truncated)
  wrongEnd[2].data.turn = 99
  assert.equal(normalize(first, wrongEnd).memory, null)
})

test('restart catches up three uncovered rounds as three serial per-round tasks and preserves cumulative memory', async t => {
  const root = tempDir(t, 'dsh-slim-restart-multi-')
  const slimConfig = { storageDir: join(root, 'state'), compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
  const sessionRoot = join(root, 'sessions')
  const sessionId = 'session-restart-multi-1'
  let host = await createHost({ slimConfig, sessionRoot, extraTools: tools() })
  let failed = 0
  host.adapter.compressionHandler = async () => {
    failed += 1
    return { kind: 'error', failure: { code: 'NETWORK', message: 'offline before restart' } }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  for (let turn = 1; turn <= 3; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `BEFORE-RESTART-ANSWER-${turn}` })
    host.followup(handle.agent, `BEFORE-RESTART-QUESTION-${turn}`)
    await handle.agent.whenIdle()
  }
  await waitFor(() => failed >= 3, { timeout: 15000 })
  assert.equal(failed, 3)
  await handle.dispose()
  await host.dispose()

  host = await createHost({ slimConfig, sessionRoot, extraTools: tools() })
  t.after(async () => { await host.dispose() })
  const recovered = []
  host.adapter.compressionHandler = async (options) => {
    const rounds = [...textOf(options.messages[1]).matchAll(/^## Turn (\d+)$/gm)].map(match => Number(match[1]))
    recovered.push({ rounds, options })
    return { kind: 'text', text: `## 记忆\nRECOVERED-ROUND-${rounds.join('-')}` }
  }
  const resumed = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await resumed.dispose() })
  await host.waitMemory(sessionId, 3)
  assert.deepEqual(recovered.map(call => call.rounds), [[1], [2], [3]], 'restart catch-up creates one task per uncovered round, not a merged summary')
  assert.match(textOf(recovered[1].options.messages[1]), /<previous-memory>\n## 记忆\nRECOVERED-ROUND-1\n<\/previous-memory>/)
  assert.match(textOf(recovered[2].options.messages[1]), /<previous-memory>\n## 记忆\nRECOVERED-ROUND-2\n<\/previous-memory>/)
  host.adapter.pending.push({ kind: 'text', text: 'AFTER-RESTART-ANSWER' })
  host.followup(resumed.agent, 'AFTER-RESTART-QUESTION')
  await resumed.agent.whenIdle()
  await sleep(30)
  const request = host.adapter.calls.filter(call => call.purpose !== 'compaction').at(-1).messages.map(textOf).join('\n')
  assert.match(request, /\[Slim 补充记忆 · 更新至第 3 轮\]/)
  assert.match(request, /RECOVERED-ROUND-3/)
  assert.match(request, /\[第 1 轮 · 工具调用 0 次\]\nBEFORE-RESTART-QUESTION-1/)
  assert.match(request, /\[第 3 轮 · 工具调用 0 次\]\nBEFORE-RESTART-QUESTION-3/)
})

test('unseeded spawned subagent never adopts parent sidecar memory, while seeded fork inherits it', async t => {
  const root = tempDir(t, 'dsh-slim-subagent-sidecar-')
  const slimConfig = { storageDir: join(root, 'state'), mode: 'standard', compressionRetries: 0, compressionRetryDelayMs: 1 }
  const host = await createHost({ slimConfig, extraTools: tools() })
  t.after(async () => { await host.dispose() })
  host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## Memory\nPARENT-SECRET-MEMORY' })

  const parentId = 'session-parent-1'
  const parent = await host.ctx.agents.create({ sessionId: parentId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await parent.dispose() })
  host.adapter.pending.push({ kind: 'text', text: '父会话回复。' })
  host.followup(parent.agent, '父会话问题。')
  await parent.agent.whenIdle()
  await host.waitMemory(parentId, 1)

  // Spawned subagent: has parentSession, origin: 'subagent', isSeeded is NOT true.
  const childId = 'session-subagent-1'
  const child = await host.ctx.agents.create({
    sessionId: childId,
    agentOptions: { provider: 'fake', model: 'fake-1' },
    setup: async (_ctx, agent) => {
      agent.session.header = { ...(agent.session.header ?? {}), parentSession: parentId, origin: 'subagent', isSeeded: false }
    },
  })
  t.after(async () => { await child.dispose() })
  host.adapter.pending.push({ kind: 'text', text: '子代理回复。' })
  host.followup(child.agent, '子代理独立任务。')
  await child.agent.whenIdle()

  const childCall = host.adapter.calls.find(c => c.purpose !== 'compaction' && c.sessionId === childId)
  assert.ok(childCall)
  assert.doesNotMatch(contentsOf(childCall), /PARENT-SECRET-MEMORY/, 'unseeded spawned subagent must not adopt parent sidecar memory')
})
