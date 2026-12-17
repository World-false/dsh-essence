import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeState } from '../src/controller.js'
import { parseTranscript } from '../src/events.js'
import { historyDigestFor } from '../src/store.js'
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
  assert.equal(nativeContents.includes('Slim 压缩记忆'), false)
  assert.equal(nativeContents.includes('[第 1 轮 · 用户]'), false)
  assert.equal(textOf(plainCalls[1].messages[1]), 'P-问题一')
  assert.equal(textOf(plainCalls[1].messages[2]), 'NATIVE-P-问题一')
  assert.equal(plainCalls[1].tools.some(tool => tool.name === 'read_chat_turn'), false)
  assert.equal(plainCalls[1].tools.some(tool => tool.name === 'read_tool_call'), false)
})

test('process restart with the real JSONL persistence resumes Slim Q&A, memory and history tools', async t => {
  const root = tempDir(t, 'dsh-slim-restart-')
  const slimConfig = { storageDir: join(root, 'state'), compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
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
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1, limit: 5000 }, id: 'post-restart-history' }] },
    { kind: 'text', text: '重启后已查回第一轮。' },
  )
  host.followup(handle.agent, '重启后的问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 1)
  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  assert.equal(main.length, 2)
  const resumedRequest = contentsOf(main[0])
  assert.match(resumedRequest, /\[第 1 轮 · 用户\]\n重启前的问题。/)
  assert.match(resumedRequest, /\[第 1 轮 · 助手最终回复（本轮共 1 次工具调用）\]\n重启前的最终回复。/)
  assert.match(resumedRequest, /\[Slim 压缩记忆 · 已覆盖至第 1 轮\]/)
  assert.match(resumedRequest, /RESTART-MEMORY/)
  assert.match(resumedRequest, /RESTART-NATIVE-RUNTIME/)
  assert.doesNotMatch(resumedRequest, /RESTART-LEGACY-CLOCK/)
  const resumedEvents = handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message')
  assert.deepEqual(resumedEvents.filter(event => event.data.source?.kind === 'runtime-context'), [previousRuntime])
  assert.deepEqual(resumedEvents.find(event => event.seq === previousClock.seq), previousClock)
  assert.deepEqual(main[0].messages.filter(message => message.source?.kind === 'runtime-context'), [previousRuntime.data])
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
  assert.match(request, /\[第 1 轮 · 用户\]\n压缩被中断前的问题。/)
  assert.match(request, /\[第 1 轮 · 助手最终回复\]\n压缩被中断前的回答。/)
  assert.match(request, /CRASH-RECOVERED-MEMORY/)
  assert.match(request, /\[Slim 压缩记忆 · 已覆盖至第 1 轮\]/)
})

test('local rewind/truncation invalidates future-anchored memory/archive and removes future turns from lookup', () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 2, data: { turn: 2 } },
    { type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const full = parseTranscript(events)
  assert.equal(full.byTurn.has(2), true)
  const fullDigest = historyDigestFor(events, 3)
  const rawState = {
    schema: 1,
    sessionId: 's',
    memory: { coversThroughTurn: 2, coversThroughSeq: 3, summary: 'FUTURE-MEMORY', historyDigest: fullDigest, updatedAt: 1, generator: { provider: 'p', model: 'm' } },
    archive: { throughTurn: 2, throughSeq: 3, historyDigest: fullDigest },
    spill: { turn: 1, resultSeqs: [1], reasoningSeqs: [] },
  }
  const truncated = events.slice(0, 2) // rewind before turn 2 (still includes turn 1 end)
  const normalized = normalizeState(rawState, 's', truncated, null)
  assert.equal(normalized.memory, null, 'memory anchored on a future turn must be discarded')
  assert.equal(normalized.archive, null, 'archive anchored on a future turn must be discarded')
  assert.equal(normalized.spill, null, 'spill state from a closed/rewound turn must be discarded')
  const afterRewind = parseTranscript(truncated)
  assert.equal(afterRewind.byTurn.has(2), false, 'history lookup cannot reach a rolled-back future turn')
  assert.deepEqual(afterRewind.closedRounds.map(round => round.turn), [1])
  // A memory anchored on a still-existing turn end is kept.
  const firstDigest = historyDigestFor(events, 1)
  const firstEnd = {
    ...rawState,
    memory: { coversThroughTurn: 1, coversThroughSeq: 1, summary: 'VALID-MEMORY', historyDigest: firstDigest, updatedAt: 1, generator: { provider: 'p', model: 'm' } },
    archive: { throughTurn: 1, throughSeq: 1, historyDigest: firstDigest },
  }
  const kept = normalizeState(firstEnd, 's', truncated, null)
  assert.equal(kept.memory.summary, 'VALID-MEMORY')
  assert.equal(kept.archive.throughTurn, 1)
  // If a log is truncated but still contains the old anchor at the same seq with
  // different content, the anchor type/turn check catches it.
  const forged = events.slice(0, 2).map(event => ({ ...event }))
  forged[1] = { type: 'turn/end', seq: 1, data: { turn: 99, reason: { kind: 'completed' } } }
  assert.equal(normalizeState(firstEnd, 's', forged, null).memory, null)
  // DSH fork/rewind children keep an inherited prefix verbatim but may later
  // contain different content at the same seq/turn positions. The digest must
  // reject memory from the other branch even when anchor type and turn match.
  const otherBranch = [{ type: 'turn/end', seq: 0, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } }, marker: 'different branch' }]
  const branchNormalized = normalizeState(firstEnd, 's', otherBranch, null)
  assert.equal(branchNormalized.memory, null)
  assert.equal(branchNormalized.archive, null)
  assert.equal(normalizeState(firstEnd, 's', events.slice(0, 2), null).memory.summary, 'VALID-MEMORY', 'the matching inherited prefix remains compatible')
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
    const rounds = [...textOf(options.messages[1]).matchAll(/^## 第 (\d+) 轮$/gm)].map(match => Number(match[1]))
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
  assert.match(request, /\[Slim 压缩记忆 · 已覆盖至第 3 轮\]/)
  assert.match(request, /RECOVERED-ROUND-3/)
  assert.match(request, /\[第 1 轮 · 用户\]\nBEFORE-RESTART-QUESTION-1/)
  assert.match(request, /\[第 3 轮 · 用户\]\nBEFORE-RESTART-QUESTION-3/)
})
