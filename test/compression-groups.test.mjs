import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { createHost, loadPackage, tempDir } from './helpers/host.mjs'
import { emptyState, SlimStore } from '../src/store.js'
import { textOf } from '../src/events.js'
import { autoEligibleUnits, buildSlimMessages, compressionUnits, deferredRoundSeqs } from '../src/context.js'
import * as statusPlugin from '../src/status.js'
import { captureEffective } from '../src/effective.js'
import { appendOnlySession } from './helpers/memory-fixture.mjs'
import { makeController } from '../src/controller.js'
import { commitCompactionPreview, maybeStartCatchup, startCompactionPreview } from '../src/compression.js'
import { CompressionHistoryRecorder, SlimHistoryStore } from '../src/compression-history.js'
import { normalizeConfig } from '../src/index.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, { timeout = 5000, interval = 10 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await sleep(interval)
  }
  throw new Error('waitFor timed out')
}

const contentsOf = call => call.messages.map(textOf).join('\n')
const mainCalls = host => host.adapter.calls.filter(call => call.purpose !== 'compaction')
const compCalls = host => host.adapter.calls.filter(call => call.purpose === 'compaction')

function echoTools() {
  return [{
    name: 'echo',
    description: 'Echo for grouping tests.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => `ECHO:${args.text}`,
  }]
}

function round(turn, kind, endSeq = turn * 10 + 5) {
  return { turn, startSeq: turn * 10, endSeq, endReason: { kind } }
}

function groupedTurns() {
  const events = []
  const add = (type, data) => events.push({ type, data, seq: events.length })
  add('turn/start', { turn: 1 })
  add('user/message', { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'QUEUE-Q1' }] })
  add('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', id: 'a1', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: 'QUEUE-A1' }] },
  })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  add('user/message', { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'QUEUE-Q2' }] })
  add('turn/end', { turn: 2, reason: { kind: 'error', failure: { code: 'NETWORK', message: 'simulated outage' } } })
  add('turn/start', { turn: 3 })
  add('user/message', { role: 'user', id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: 'QUEUE-Q3' }] })
  add('assistant/message', {
    turn: 3, step: 1,
    message: { role: 'assistant', id: 'a3', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: 'QUEUE-A3' }] },
  })
  add('turn/end', { turn: 3, reason: { kind: 'completed' } })
  return events
}

async function createGroupHost(opts = {}) {
  const host = await createHost(opts)
  let rpcHandler = null
  if (opts.slimConfig?.storageDir) {
    host.ctx.provide('dshHomePath', (...parts) => join(opts.slimConfig.storageDir, '_dsh_home', ...parts))
  }
  host.ctx.provide('webServer', {})
  host.ctx.provide('connection', {
    rpc: {
      handle(channel, fn) {
        if (channel === '/dsh-slim') rpcHandler = fn
        return { dispose() {} }
      },
    },
  })
  await host.ctx.plugin(statusPlugin)
  if (opts.slimConfig?.storageDir) host.ctx.get('slimHistory')?.setDirectory?.(opts.slimConfig.storageDir)
  if (opts.slimConfig?.compressionDelayTurns) {
    host.ctx.get('slimSettings')?.update({ compressionDelayTurns: opts.slimConfig.compressionDelayTurns })
  }
  const bridge = sessionId => {
    const b = host.ctx.get('slimCompactBridge')?.get(sessionId)
    if (!b) throw new Error(`No slimCompactBridge for session ${sessionId}`)
    return b
  }
  return { ...host, bridge, callRpc: (method, payload, peer = { principal: { kind: 'owner' } }) => rpcHandler(method, payload, new AbortController().signal, peer) }
}

async function runNormalTurn(host, agent, text, { tool, answer = text } = {}) {
  if (tool) host.adapter.pending.push({ kind: 'tool-call', calls: [tool] })
  host.adapter.pending.push({ kind: 'text', text: answer })
  host.followup(agent, text)
  await agent.whenIdle()
}

async function runErrorTurn(host, agent, text, { tool, code = 'NETWORK' } = {}) {
  if (tool) host.adapter.pending.push({ kind: 'tool-call', calls: [tool] })
  host.adapter.pending.push({ kind: 'error', failure: { code, message: 'simulated model outage' } })
  host.followup(agent, text)
  await agent.whenIdle()
}

async function runStopTurn(host, agent, text, { tool } = {}) {
  const before = mainCalls(host).length
  if (tool) host.adapter.pending.push({ kind: 'tool-call', calls: [tool] })
  host.adapter.pending.push({ hang: true })
  host.followup(agent, text)
  await waitFor(() => mainCalls(host).length >= before + (tool ? 2 : 1))
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
}

async function waitPreviewDone(bridge, previewId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const progress = bridge.progress(previewId)
    if (progress && progress.status !== 'running') return progress
    await sleep(15)
  }
  throw new Error(`Timed out waiting for preview ${previewId}`)
}

async function compactRounds(host, sessionId, endSeqs, id = 'manual-group') {
  const bridge = host.bridge(sessionId)
  const inspect = bridge.inspect()
  const itemIds = endSeqs.map(endSeq => {
    const item = inspect.items.find(entry => entry.kind === 'round' && entry.endSeq === endSeq)
    assert.ok(item, `round ${endSeq} is selectable on the ruler`)
    return item.id
  })
  const preview = bridge.generate({ groups: [{ id, itemIds }] })
  const done = await waitPreviewDone(bridge, preview.previewId)
  assert.equal(done.status, 'ready', JSON.stringify(done))
  assert.equal(done.groups[0].status, 'success', JSON.stringify(done.groups[0]))
  const committed = await bridge.commit({ previewId: preview.previewId, selectedGroupIds: [id] })
  assert.equal(committed.committedCount, 1)
  return { bridge, preview: done }
}

async function compactRound(host, sessionId, endSeq, id = 'manual-group') {
  return compactRounds(host, sessionId, [endSeq], id)
}

test('effective closed turns group only at normal completion; delay counts completed units and keeps the pending tail', () => {
  const rounds = [
    round(1, 'completed'),
    round(2, 'error'),
    round(3, 'aborted'),
    round(4, 'completed'),
    round(5, 'completed'),
  ]
  const { units, pending } = compressionUnits(rounds)
  assert.deepEqual(units.map(unit => [unit.startTurn, unit.endTurn]), [[1, 1], [2, 4], [5, 5]])
  assert.equal(pending, null)
  assert.deepEqual(autoEligibleUnits(rounds, 0).map(unit => [unit.startTurn, unit.endTurn]), [[1, 1], [2, 4], [5, 5]])
  assert.deepEqual(autoEligibleUnits(rounds, 1).map(unit => [unit.startTurn, unit.endTurn]), [[1, 1], [2, 4]])
  assert.deepEqual(autoEligibleUnits(rounds, 2).map(unit => [unit.startTurn, unit.endTurn]), [[1, 1]])
  assert.deepEqual(autoEligibleUnits(rounds, 5), [])

  const trailing = [round(1, 'completed'), round(2, 'error'), round(3, 'aborted')]
  assert.deepEqual(autoEligibleUnits(trailing, 0).map(unit => [unit.startTurn, unit.endTurn]), [[1, 1]])
  const pendingState = { compressionDelayTurns: 0 }
  assert.deepEqual([...deferredRoundSeqs(trailing, pendingState)].sort((a, b) => a - b), [25, 35])
  // A pending tail never consumes a delay slot.
  const tailAfterTwo = [round(1, 'completed'), round(2, 'completed'), round(3, 'error')]
  assert.deepEqual(autoEligibleUnits(tailAfterTwo, 1).map(unit => [unit.startTurn, unit.endTurn]), [[1, 1]])
  assert.deepEqual([...deferredRoundSeqs(tailAfterTwo, { compressionDelayTurns: 1 })].sort((a, b) => a - b), [25, 35])

  // Only completed is normal; max-tokens, blocked, interrupted, forked and unknown kinds stay pending.
  const abnormal = [
    round(1, 'max-tokens'), round(2, 'blocked'), round(3, 'interrupted'),
    round(4, 'forked'), round(5, 'cancelled'),
  ]
  assert.deepEqual(compressionUnits(abnormal).units, [])
  assert.deepEqual(compressionUnits(abnormal).pending.roundEndSeqs, abnormal.map(item => item.endSeq))
  assert.deepEqual(compressionUnits([...abnormal, round(6, 'completed')]).units.map(unit => [unit.startTurn, unit.endTurn]), [[1, 6]])
})

test('delay 0 keeps failed and stopped turns pending, retains their native work, and compresses them with the next normal turn', async t => {
  for (const mode of ['standard', 'ptc']) {
    const storageDir = tempDir(t, `dsh-slim-group-single-${mode}-`)
    const sessionId = `group-single-${mode}`
    const host = await createGroupHost({
      slimConfig: { mode, storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
      extraTools: echoTools(),
    })
    t.after(async () => { await host.dispose() })
    let autoCount = 0
    const autoPrompts = []
    host.adapter.compressionHandler = async options => {
      autoCount += 1
      autoPrompts.push({ options, text: textOf(options.messages[1]) })
      return { kind: 'text', text: `## Memory\nGROUP-MEMORY-${autoCount}` }
    }
    const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
    t.after(async () => { await handle.dispose() })
    const agent = handle.agent

    await runNormalTurn(host, agent, 'TURN1-QUESTION', { answer: 'TURN1-ANSWER', tool: { id: 't1', name: 'echo', args: { text: 'T1-DATA' } } })
    await host.waitMemory(sessionId, 1)
    assert.equal(autoCount, 1)

    // Failed turn with a tool call/result: no compression, no waiting record.
    await runErrorTurn(host, agent, 'TURN2-ERROR-QUESTION', { tool: { id: 't2', name: 'echo', args: { text: 'T2-ERROR-DATA' } } })
    await sleep(80)
    assert.equal(autoCount, 1, 'failed turn must not compress on its own')
    assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
    assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)
    assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)

    // The next normal turn sees the failed turn's native tool call/result and status.
    await runNormalTurn(host, agent, 'TURN3-QUESTION', { answer: 'TURN3-ANSWER', tool: { id: 't3', name: 'echo', args: { text: 'T3-DATA' } } })
    await waitFor(() => autoCount === 2)
    await host.waitMemory(sessionId, 3)
    const turn3Calls = mainCalls(host).filter(call => call.sessionId === sessionId)
    const turn3First = turn3Calls.find(call => contentsOf(call).includes('TURN3-QUESTION'))
    assert.ok(turn3First, 'turn 3 first request exists')
    assert.ok(turn3First.messages.some(message => message.role === 'tool' && textOf(message).includes('T2-ERROR-DATA')),
      'pending failed turn keeps its tool result verbatim in the next request')
    assert.match(contentsOf(turn3First), /TURN2-ERROR-QUESTION/)
    assert.match(contentsOf(turn3First), /\[Slim 第 2 轮状态\]/)
    assert.match(contentsOf(turn3First), /\[Slim 补充记忆 · 更新至第 1 轮\]/)
    assert.doesNotMatch(contentsOf(turn3First), /更新至第 2 轮|更新至第 3 轮/)

    const groupPrompt = autoPrompts[1].text
    assert.match(groupPrompt, /\[New records · Turns 2–3 · Batch 1\/1\]/)
    assert.match(groupPrompt, /## Turn 2\nStatus: error \(NETWORK\)/)
    assert.match(groupPrompt, /## Turn 3\nStatus: completed/)
    assert.match(groupPrompt, /TURN2-ERROR-QUESTION/)
    assert.match(groupPrompt, /T2-ERROR-DATA/)
    assert.match(groupPrompt, /TURN3-QUESTION/)
    assert.match(groupPrompt, /T3-DATA/)
    assert.equal(groupPrompt.split('TURN2-ERROR-QUESTION').length - 1, 1)
    assert.equal(groupPrompt.split('TURN3-QUESTION').length - 1, 1)
    const history = groupPrompt.split('<conversation-history>\n')[1].split('\n</conversation-history>')[0]
    assert.doesNotMatch(history, /TURN2-ERROR-QUESTION|TURN3-QUESTION/)
    assert.equal(autoPrompts[0].text.includes('TURN2-ERROR-QUESTION'), false, 'turn 1 compression cannot see the future')

    const records = host.ctx.get('slimHistory').records(sessionId).records
    const groupRecord = records.find(row => row.seq === captureEffective(agent.session).transcript.closedRounds[2].endSeq)
    assert.equal(groupRecord.startTurn, 2)
    assert.equal(groupRecord.endTurn, 3)
    assert.equal(groupRecord.status, 'success')
    const current = host.ctx.get('slimHistory').current(sessionId)
    assert.equal(current.memory.startTurn, 2)
    assert.equal(current.memory.endTurn, 3)

    // The following normal turn sees slim Q&A + group memory, not raw tool traces.
    await runNormalTurn(host, agent, 'TURN4-QUESTION', { answer: 'TURN4-ANSWER' })
    const turn4Request = contentsOf(mainCalls(host).filter(call => call.sessionId === sessionId).at(-1))
    assert.match(turn4Request, /\[Slim 补充记忆 · 更新至第 3 轮\]/)
    assert.match(turn4Request, /\[第 2 轮 · 工具调用 1 次\]\nTURN2-ERROR-QUESTION/)
    assert.match(turn4Request, /\[Slim 第 2 轮状态\]/)
    assert.match(turn4Request, /TURN3-QUESTION/)
    assert.equal(turn4Request.includes('T2-ERROR-DATA'), false)
    assert.equal(turn4Request.includes('T3-DATA'), false)
  }
})

test('consecutive failed and stopped turns form one group with the next normal turn, then normal turns stay separate', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-consecutive-')
  const sessionId = 'group-consecutive'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  const prompts = []
  host.adapter.compressionHandler = async options => {
    autoCount += 1
    prompts.push(textOf(options.messages[1]))
    return { kind: 'text', text: `## Memory\nCONSECUTIVE-MEMORY-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'Q1-NORMAL', { answer: 'A1-NORMAL' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'Q2-ERROR', { tool: { id: 'e2', name: 'echo', args: { text: 'TOOL-T2' } } })
  await runStopTurn(host, agent, 'Q3-STOP', { tool: { id: 'e3', name: 'echo', args: { text: 'TOOL-T3' } } })
  await sleep(80)
  assert.equal(autoCount, 1, 'neither failed nor stopped turns compress before a normal completion')
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)

  await runNormalTurn(host, agent, 'Q4-NORMAL', { answer: 'A4-NORMAL', tool: { id: 'e4', name: 'echo', args: { text: 'TOOL-T4' } } })
  await waitFor(() => autoCount === 2)
  await host.waitMemory(sessionId, 4)
  const beforeTurn4 = mainCalls(host).filter(call => call.sessionId === sessionId)
  // Turn 4 has two main steps; its first step sees both pending turns verbatim.
  const turn4First = beforeTurn4[beforeTurn4.length - 2]
  const turn4Text = contentsOf(turn4First)
  assert.ok(turn4First.messages.some(message => message.role === 'tool' && textOf(message).includes('TOOL-T2')))
  assert.ok(turn4First.messages.some(message => message.role === 'tool' && textOf(message).includes('TOOL-T3')))
  assert.match(turn4Text, /\[Slim 第 2 轮状态\]/)
  assert.match(turn4Text, /用户中断/)
  assert.match(turn4Text, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.doesNotMatch(turn4Text, /更新至第 2 轮|更新至第 3 轮|更新至第 4 轮/)

  const groupPrompt = prompts[1]
  assert.match(groupPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  assert.match(groupPrompt, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(groupPrompt, /## Turn 3\nStatus: aborted by user/)
  assert.match(groupPrompt, /## Turn 4\nStatus: completed/)
  for (const marker of ['Q2-ERROR', 'ECHO:TOOL-T2', 'Q3-STOP', 'ECHO:TOOL-T3', 'Q4-NORMAL', 'ECHO:TOOL-T4']) {
    assert.equal(groupPrompt.split(marker).length - 1, 1, `${marker} appears once in group material`)
  }
  const groupRecord = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(groupRecord.startTurn, 2)
  assert.equal(groupRecord.endTurn, 4)

  await runNormalTurn(host, agent, 'Q5-NORMAL', { answer: 'A5-NORMAL' })
  await waitFor(() => autoCount === 3)
  await host.waitMemory(sessionId, 5)
  assert.match(prompts[2], /\[New records · Turn 5 · Batch 1\/1\]/)
  assert.doesNotMatch(prompts[2], /## Turn 4/)
  const turn5Request = contentsOf(mainCalls(host).filter(call => call.sessionId === sessionId).at(-1))
  assert.match(turn5Request, /\[Slim 补充记忆 · 更新至第 4 轮\]/)
  assert.match(turn5Request, /\[第 2 轮 · 工具调用 1 次\]\nQ2-ERROR/)
  assert.match(turn5Request, /\[第 3 轮 · 工具调用 1 次\]\nQ3-STOP/)
  assert.match(turn5Request, /Q4-NORMAL/)
  assert.equal(turn5Request.includes('TOOL-T2'), false)
  assert.equal(turn5Request.includes('TOOL-T3'), false)
})

test('delay 1 counts completed units: the abnormal group stays raw until its next normal completion', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-delay-one-')
  const sessionId = 'group-delay-one'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionDelayTurns: 1, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  const prompts = []
  host.adapter.compressionHandler = async options => {
    autoCount += 1
    prompts.push(textOf(options.messages[1]))
    return { kind: 'text', text: `## Memory\nDELAY-ONE-MEMORY-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'D1-Q1', { answer: 'D1-A1', tool: { id: 'd1', name: 'echo', args: { text: 'D1-T1' } } })
  await sleep(60)
  assert.equal(autoCount, 0, 'turn 1 is deferred at delay 1')
  assert.equal(new SlimStore(storageDir).load(sessionId)?.memory ?? null, null)

  await runErrorTurn(host, agent, 'D1-Q2', { tool: { id: 'd2', name: 'echo', args: { text: 'D1-T2' } } })
  await runStopTurn(host, agent, 'D1-Q3', { tool: { id: 'd3', name: 'echo', args: { text: 'D1-T3' } } })
  await sleep(80)
  assert.equal(autoCount, 0, 'the pending group neither compresses nor consumes a delay slot')
  assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)

  await runNormalTurn(host, agent, 'D1-Q4', { answer: 'D1-A4', tool: { id: 'd4', name: 'echo', args: { text: 'D1-T4' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 1)
  assert.match(prompts[0], /\[New records · Turn 1 · Batch 1\/1\]/)
  assert.doesNotMatch(prompts[0], /D1-Q2|D1-Q3|D1-Q4/)

  // Turn 5 sees group 2–4 raw (it is still the one deferred unit), while turn 1 is slim + memory.
  await runNormalTurn(host, agent, 'D1-Q5', { answer: 'D1-A5', tool: { id: 'd5', name: 'echo', args: { text: 'D1-T5' } } })
  const turn5First = mainCalls(host).find(call => contentsOf(call).includes('D1-Q5'))
  assert.ok(turn5First)
  const turn5Text = contentsOf(turn5First)
  assert.match(turn5Text, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.ok(turn5First.messages.some(message => message.role === 'tool' && textOf(message).includes('D1-T2')))
  assert.ok(turn5First.messages.some(message => message.role === 'tool' && textOf(message).includes('D1-T3')))
  assert.ok(turn5First.messages.some(message => message.role === 'tool' && textOf(message).includes('D1-T4')))
  assert.match(turn5Text, /\[Slim 第 2 轮状态\]/)
  assert.match(turn5Text, /用户中断/)
  await waitFor(() => autoCount === 2)
  await host.waitMemory(sessionId, 4)
  assert.match(prompts[1], /\[New records · Turns 2–4 · Batch 1\/1\]/)
  assert.match(prompts[1], /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(prompts[1], /## Turn 3\nStatus: aborted by user/)
  assert.match(prompts[1], /## Turn 4\nStatus: completed/)
  for (const marker of ['D1-Q2', 'ECHO:D1-T2', 'D1-Q3', 'ECHO:D1-T3', 'D1-Q4', 'ECHO:D1-T4']) {
    assert.equal(prompts[1].split(marker).length - 1, 1, `${marker} appears once in the group`)
  }
  const groupRecord = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(groupRecord.startTurn, 2)
  assert.equal(groupRecord.endTurn, 4)

  // Turn 6 sees memory through 4, slim group 2–4 Q&A, and raw deferred turn 5.
  await runNormalTurn(host, agent, 'D1-Q6', { answer: 'D1-A6' })
  const turn6 = mainCalls(host).find(call => contentsOf(call).includes('D1-Q6'))
  const turn6Text = contentsOf(turn6)
  assert.match(turn6Text, /\[Slim 补充记忆 · 更新至第 4 轮\]/)
  assert.match(turn6Text, /\[第 2 轮 · 工具调用 1 次\]\nD1-Q2/)
  assert.match(turn6Text, /\[第 3 轮 · 工具调用 1 次\]\nD1-Q3/)
  assert.match(turn6Text, /D1-Q4/)
  assert.equal(turn6Text.includes('D1-T2'), false)
  assert.equal(turn6Text.includes('D1-T3'), false)
  assert.ok(turn6.messages.some(message => message.role === 'tool' && textOf(message).includes('D1-T5')))
  await waitFor(() => autoCount === 3)
  await host.waitMemory(sessionId, 5)
  assert.match(prompts[2], /\[New records · Turn 5 · Batch 1\/1\]/)
  assert.doesNotMatch(prompts[2], /## Turn 4/)
})

test('delay 2 keeps two completed units, and abnormal turns do not consume delay slots', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-delay-two-')
  const sessionId = 'group-delay-two'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionDelayTurns: 2, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  const prompts = []
  host.adapter.compressionHandler = async options => {
    autoCount += 1
    prompts.push(textOf(options.messages[1]))
    return { kind: 'text', text: `## Memory\nDELAY-TWO-MEMORY-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'D2-Q1', { answer: 'D2-A1', tool: { id: 'a1', name: 'echo', args: { text: 'D2-T1' } } })
  await runErrorTurn(host, agent, 'D2-Q2', { tool: { id: 'a2', name: 'echo', args: { text: 'D2-T2' } } })
  await runNormalTurn(host, agent, 'D2-Q3', { answer: 'D2-A3', tool: { id: 'a3', name: 'echo', args: { text: 'D2-T3' } } })
  await sleep(80)
  assert.equal(autoCount, 0, 'two completed units are still deferred')
  assert.equal(new SlimStore(storageDir).load(sessionId)?.memory ?? null, null)

  await runNormalTurn(host, agent, 'D2-Q4', { answer: 'D2-A4', tool: { id: 'a4', name: 'echo', args: { text: 'D2-T4' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 1)
  assert.match(prompts[0], /\[New records · Turn 1 · Batch 1\/1\]/)

  // Turn 5 sees group 2–3 and turn 4 raw: two completed units are deferred.
  await runNormalTurn(host, agent, 'D2-Q5', { answer: 'D2-A5', tool: { id: 'a5', name: 'echo', args: { text: 'D2-T5' } } })
  const turn5 = mainCalls(host).find(call => contentsOf(call).includes('D2-Q5'))
  assert.ok(turn5.messages.some(message => message.role === 'tool' && textOf(message).includes('D2-T2')))
  assert.ok(turn5.messages.some(message => message.role === 'tool' && textOf(message).includes('D2-T3')))
  assert.ok(turn5.messages.some(message => message.role === 'tool' && textOf(message).includes('D2-T4')))
  await waitFor(() => autoCount === 2)
  await host.waitMemory(sessionId, 3)
  assert.match(prompts[1], /\[New records · Turns 2–3 · Batch 1\/1\]/)
  assert.match(prompts[1], /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(prompts[1], /## Turn 3\nStatus: completed/)

  // Turn 6 sees memory through 3; turn 4 and turn 5 are the two deferred units.
  await runNormalTurn(host, agent, 'D2-Q6', { answer: 'D2-A6' })
  const turn6 = mainCalls(host).find(call => contentsOf(call).includes('D2-Q6'))
  const turn6Text = contentsOf(turn6)
  assert.match(turn6Text, /\[Slim 补充记忆 · 更新至第 3 轮\]/)
  assert.match(turn6Text, /\[第 2 轮 · 工具调用 1 次\]\nD2-Q2/)
  assert.equal(turn6Text.includes('D2-T2'), false)
  assert.ok(turn6.messages.some(message => message.role === 'tool' && textOf(message).includes('D2-T4')))
  assert.ok(turn6.messages.some(message => message.role === 'tool' && textOf(message).includes('D2-T5')))
  await waitFor(() => autoCount === 3)
  await host.waitMemory(sessionId, 4)
  assert.match(prompts[2], /\[New records · Turn 4 · Batch 1\/1\]/)
})

test('trailing abnormal turns survive a cold restart and join the next normal turn without premature compression', async t => {
  const root = tempDir(t, 'dsh-slim-group-restart-')
  const sessionRoot = join(root, 'sessions')
  const storageDir = join(root, 'state')
  const sessionId = 'group-restart'
  const config = { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
  let host = await createGroupHost({ sessionRoot, slimConfig: config, extraTools: echoTools() })
  let autoCount = 0
  let prompts = []
  const installHandler = target => {
    target.adapter.compressionHandler = async options => {
      autoCount += 1
      prompts.push(textOf(options.messages[1]))
      return { kind: 'text', text: `## Memory\nRESTART-GROUP-MEMORY-${autoCount}` }
    }
  }
  installHandler(host)
  const first = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  await runErrorTurn(host, first.agent, 'RESTART-Q1', { tool: { id: 'r1', name: 'echo', args: { text: 'RESTART-T1' } } })
  await runStopTurn(host, first.agent, 'RESTART-Q2', { tool: { id: 'r2', name: 'echo', args: { text: 'RESTART-T2' } } })
  await sleep(80)
  assert.equal(autoCount, 0)
  assert.equal(new SlimStore(storageDir).load(sessionId)?.memory ?? null, null)
  await first.dispose()
  await host.dispose()

  host = await createGroupHost({ sessionRoot, slimConfig: config, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  installHandler(host)
  const resumed = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await resumed.dispose() })
  await sleep(120)
  assert.equal(autoCount, 0, 'attaching a pending group must not compress or retry')
  assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)
  assert.equal(new SlimStore(storageDir).load(sessionId)?.memory ?? null, null)

  await runNormalTurn(host, resumed.agent, 'RESTART-Q3', { answer: 'RESTART-A3', tool: { id: 'r3', name: 'echo', args: { text: 'RESTART-T3' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 3)
  const turn3First = mainCalls(host).find(call => contentsOf(call).includes('RESTART-Q3'))
  assert.ok(turn3First.messages.some(message => message.role === 'tool' && textOf(message).includes('RESTART-T1')))
  assert.ok(turn3First.messages.some(message => message.role === 'tool' && textOf(message).includes('RESTART-T2')))
  assert.match(contentsOf(turn3First), /\[Slim 第 1 轮状态\]/)
  assert.match(contentsOf(turn3First), /\[Slim 第 2 轮状态\]/)
  assert.match(prompts[0], /\[New records · Turns 1–3 · Batch 1\/1\]/)
  assert.match(prompts[0], /## Turn 1\nStatus: error \(NETWORK\)/)
  assert.match(prompts[0], /## Turn 2\nStatus: aborted by user/)
  assert.match(prompts[0], /## Turn 3\nStatus: completed/)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 3)
  assert.equal(record.startTurn, 1)
  assert.equal(record.endTurn, 3)
  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.startTurn, 1)
  assert.equal(current.memory.endTurn, 3)
})

test('manual compaction of a group end does not mark earlier failed/stopped turns covered', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-manual-end-')
  const sessionId = 'group-manual-end'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionDelayTurns: 1, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  let activeCount = 0
  const autoPrompts = []
  const activePrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCount += 1
      activePrompts.push(prompt)
      return { kind: 'text', text: `## Historical Summary\nACTIVE-END-${activeCount}` }
    }
    autoCount += 1
    autoPrompts.push(prompt)
    return { kind: 'text', text: `## Memory\nAUTO-END-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'E-Q1', { answer: 'E-A1' })
  await runErrorTurn(host, agent, 'E-Q2', { tool: { id: 'e2', name: 'echo', args: { text: 'E-T2' } } })
  await runStopTurn(host, agent, 'E-Q3', { tool: { id: 'e3', name: 'echo', args: { text: 'E-T3' } } })
  await runNormalTurn(host, agent, 'E-Q4', { answer: 'E-A4', tool: { id: 'e4', name: 'echo', args: { text: 'E-T4' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 1)
  assert.match(autoPrompts[0], /\[New records · Turn 1 · Batch 1\/1\]/)

  const round4 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 4)
  await compactRound(host, sessionId, round4.endSeq, 'end-4')
  assert.match(activePrompts[0], /E-Q4/)
  assert.match(activePrompts[0], /E-T4/)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)

  await runNormalTurn(host, agent, 'E-Q5', { answer: 'E-A5' })
  await waitFor(() => autoCount === 2)
  await host.waitMemory(sessionId, 4)
  const groupPrompt = autoPrompts[1]
  assert.match(groupPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  const records = groupPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.match(records, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(records, /## Turn 3\nStatus: aborted by user/)
  assert.doesNotMatch(records, /## Turn 4/)
  for (const marker of ['E-Q2', 'ECHO:E-T2', 'E-Q3', 'ECHO:E-T3']) {
    assert.equal(records.split(marker).length - 1, 1, `${marker} appears once in the group records`)
  }
  assert.equal(records.includes('E-Q4'), false)
  assert.equal(records.includes('E-T4'), false)
  const summaries = groupPrompt.split('<history-summary>\n')[1].split('\n</history-summary>')[0]
  assert.match(summaries, /ACTIVE-END-1/)
  assert.match(groupPrompt, /Turn 4/)
  const history = groupPrompt.split('<conversation-history>\n')[1].split('\n</conversation-history>')[0]
  assert.doesNotMatch(history, /E-Q2|E-Q3|E-Q4/)

  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 4)
  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.startTurn, 2)
  assert.equal(current.memory.endTurn, 4)
  assert.equal(current.compactions.length, 1)
  assert.equal(current.compactions[0].startTurn, 4)

  await runNormalTurn(host, agent, 'E-Q6', { answer: 'E-A6' })
  const turn6 = contentsOf(mainCalls(host).find(call => contentsOf(call).includes('E-Q6')))
  assert.match(turn6, /\[Slim 历史摘要 · 已替代第 4 轮原始问答\]/)
  assert.match(turn6, /ACTIVE-END-1/)
  assert.match(turn6, /\[Slim 补充记忆 · 更新至第 4 轮\]/)
  assert.match(turn6, /\[第 2 轮 · 工具调用 1 次\]\nE-Q2/)
  assert.match(turn6, /\[第 3 轮 · 工具调用 1 次\]\nE-Q3/)
  assert.equal(turn6.includes('E-T2'), false)
  assert.equal(turn6.includes('E-T3'), false)
})

test('manual compaction of an earlier group member still compresses the normal end and later work', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-manual-early-')
  const sessionId = 'group-manual-early'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionDelayTurns: 1, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  let activeCount = 0
  const autoPrompts = []
  const activePrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCount += 1
      activePrompts.push(prompt)
      return { kind: 'text', text: `## Historical Summary\nACTIVE-EARLY-${activeCount}` }
    }
    autoCount += 1
    autoPrompts.push(prompt)
    return { kind: 'text', text: `## Memory\nAUTO-EARLY-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'M-Q1', { answer: 'M-A1' })
  await runErrorTurn(host, agent, 'M-Q2', { tool: { id: 'm2', name: 'echo', args: { text: 'M-T2' } } })
  await runStopTurn(host, agent, 'M-Q3', { tool: { id: 'm3', name: 'echo', args: { text: 'M-T3' } } })
  await runNormalTurn(host, agent, 'M-Q4', { answer: 'M-A4', tool: { id: 'm4', name: 'echo', args: { text: 'M-T4' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 1)

  const round2 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 2)
  await compactRound(host, sessionId, round2.endSeq, 'early-2')
  assert.match(activePrompts[0], /M-Q2/)
  assert.match(activePrompts[0], /M-T2/)

  await runNormalTurn(host, agent, 'M-Q5', { answer: 'M-A5' })
  await waitFor(() => autoCount === 2)
  await host.waitMemory(sessionId, 4)
  const groupPrompt = autoPrompts[1]
  assert.match(groupPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  const records = groupPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.doesNotMatch(records, /## Turn 2/)
  assert.match(records, /## Turn 3\nStatus: aborted by user/)
  assert.match(records, /## Turn 4\nStatus: completed/)
  for (const marker of ['M-Q3', 'ECHO:M-T3', 'M-Q4', 'ECHO:M-T4']) {
    assert.equal(records.split(marker).length - 1, 1, `${marker} appears once in the group records`)
  }
  assert.equal(records.includes('M-Q2'), false)
  assert.equal(records.includes('M-T2'), false)
  const summaries = groupPrompt.split('<history-summary>\n')[1].split('\n</history-summary>')[0]
  assert.match(summaries, /ACTIVE-EARLY-1/)
  assert.match(groupPrompt, /Turn 2/)
  const history = groupPrompt.split('<conversation-history>\n')[1].split('\n</conversation-history>')[0]
  assert.doesNotMatch(history, /M-Q2|M-Q3|M-Q4/)

  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 4)
  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.startTurn, 2)
  assert.equal(current.memory.endTurn, 4)
  assert.equal(current.compactions.length, 1)
  assert.equal(current.compactions[0].startTurn, 2)

  await runNormalTurn(host, agent, 'M-Q6', { answer: 'M-A6' })
  const turn6 = contentsOf(mainCalls(host).find(call => contentsOf(call).includes('M-Q6')))
  assert.match(turn6, /\[Slim 历史摘要 · 已替代第 2 轮原始问答\]/)
  assert.match(turn6, /ACTIVE-EARLY-1/)
  assert.match(turn6, /\[Slim 补充记忆 · 更新至第 4 轮\]/)
  assert.match(turn6, /\[第 3 轮 · 工具调用 1 次\]\nM-Q3/)
  assert.match(turn6, /M-Q4/)
  assert.equal(turn6.includes('M-T3'), false)
  assert.equal(turn6.includes('M-T4'), false)
})

test('a failed group stays ahead of later work; memory never covers later turns until the group succeeds', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-failure-order-')
  const sessionId = 'group-failure-order'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let failGroup = true
  const prompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    prompts.push(prompt)
    if (failGroup && prompt.includes('## Turn 2')) {
      return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated group failure' } }
    }
    return { kind: 'text', text: `## Memory\nFAILURE-ORDER-MEMORY-${prompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'F-Q1', { answer: 'F-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'F-Q2', { tool: { id: 'f2', name: 'echo', args: { text: 'F-T2' } } })
  await runNormalTurn(host, agent, 'F-Q3', { answer: 'F-A3', tool: { id: 'f3', name: 'echo', args: { text: 'F-T3' } } })
  await waitFor(() => prompts.length === 2)
  await waitFor(() => host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn === 2)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  const notice1 = host.ctx.get('slimHistory').failureNotice(sessionId)
  assert.equal(notice1.startTurn, 2)
  assert.equal(notice1.endTurn, 3)
  assert.equal(notice1.coveredThroughTurn, 1)
  assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)

  // Turn 4 triggers an ordered retry of group 2–3; it must not compress turn 4 first.
  await runNormalTurn(host, agent, 'F-Q4', { answer: 'F-A4', tool: { id: 'f4', name: 'echo', args: { text: 'F-T4' } } })
  await waitFor(() => prompts.length === 3)
  await waitFor(() => host.ctx.get('slimHistory').overview(sessionId).active === false)
  assert.equal(prompts.some(prompt => prompt.includes('## Turn 4')), false, 'turn 4 must wait behind the failed group')
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId).startTurn, 2)

  failGroup = false
  await runNormalTurn(host, agent, 'F-Q5', { answer: 'F-A5', tool: { id: 'f5', name: 'echo', args: { text: 'F-T5' } } })
  await waitFor(() => prompts.length === 6)
  await host.waitMemory(sessionId, 5)
  assert.match(prompts[3], /\[New records · Turns 2–3 · Batch 1\/1\]/)
  assert.match(prompts[4], /\[New records · Turn 4 · Batch 1\/1\]/)
  assert.match(prompts[5], /\[New records · Turn 5 · Batch 1\/1\]/)
  for (const index of [1, 2, 3]) {
    assert.equal(prompts[index].includes('## Turn 4'), false)
    assert.equal(prompts[index].includes('## Turn 5'), false)
  }
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)

  const turn5 = contentsOf(mainCalls(host).find(call => contentsOf(call).includes('F-Q5')))
  assert.match(turn5, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.doesNotMatch(turn5, /更新至第 4 轮|更新至第 5 轮/)
  const records = host.ctx.get('slimHistory').records(sessionId).records
  assert.equal(records.find(row => row.endTurn === 3).startTurn, 2)
  assert.equal(records.find(row => row.endTurn === 4).startTurn, 4)
  assert.equal(records.find(row => row.endTurn === 5).startTurn, 5)
})

test('a large group is batched as one unit: every batch carries the range, working memory chains, and only the final memory commits', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-batch-')
  const sessionId = 'group-batch'
  const huge = `GROUP_HUGE_START_${'Z'.repeat(20000)}_GROUP_HUGE_END`
  const host = await createGroupHost({
    modelContext: { contextWindow: 30000, defaultMaxTokens: 512 },
    slimConfig: {
      storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      compressionInputChars: 12000, summaryMaxTokens: 512,
    },
    extraTools: [{
      name: 'echo',
      description: 'Echo huge text.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => args.text === 'BIG' ? huge : `ECHO:${args.text}`,
    }],
  })
  t.after(async () => { await host.dispose() })
  let groupCalls = 0
  const groupPrompts = []
  const groupPriorReads = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (/\[New records · Turn 1 ·/.test(prompt)) return { kind: 'text', text: '## Memory\nTURN1-MEMORY' }
    groupCalls += 1
    groupPrompts.push(prompt)
    groupPriorReads.push(textOf(options.messages[3]))
    return { kind: 'text', text: `## Memory\nGROUP-BATCH-${groupCalls}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'B-Q1', { answer: 'B-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'B-Q2', { tool: { id: 'b2', name: 'echo', args: { text: 'BIG' } } })
  await runNormalTurn(host, agent, 'B-Q3', { answer: 'B-A3', tool: { id: 'b3', name: 'echo', args: { text: 'B-T3' } } })
  await waitFor(() => groupCalls >= 2)
  await host.waitMemory(sessionId, 3)
  const batchCount = groupCalls

  let previousIsEmpty = true
  let packed = ''
  assert.equal(groupPrompts.length, batchCount)
  for (let index = 0; index < batchCount; index += 1) {
    const prompt = groupPrompts[index]
    assert.match(prompt, new RegExp(`\\[New records · Turns 2–3 · Batch ${index + 1}/${batchCount}\\]`))
    const previous = groupPriorReads[index] ?? ''
    if (previousIsEmpty) assert.match(previous, /TURN1-MEMORY/)
    else assert.match(previous, new RegExp(`GROUP-BATCH-${index}`))
    previousIsEmpty = false
    packed += `${/<new-records>\n([\s\S]*?)\n<\/new-records>/.exec(prompt)?.[1] ?? ''}\n`
  }
  const normalized = packed.replace(/\(continued, part \d+\)/g, '')
  assert.match(normalized, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(normalized, /## Turn 3\nStatus: completed/)
  assert.match(normalized, /B-Q2/)
  assert.match(normalized, /B-Q3/)
  assert.match(normalized, /B-T3/)
  assert.match(normalized, /GROUP_HUGE_START_/)
  assert.match(normalized, /_GROUP_HUGE_END/)
  assert.ok((normalized.match(/Z/g) ?? []).length >= 20000, 'all huge result bytes reached the compression batches')

  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.summary, `## Memory\nGROUP-BATCH-${batchCount}`)
  assert.equal(current.memory.startTurn, 2)
  assert.equal(current.memory.endTurn, 3)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 3)
  assert.equal(record.chunkCount, batchCount)
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 3)

  await runNormalTurn(host, agent, 'B-Q4', { answer: 'B-A4' })
  const turn4 = mainCalls(host).find(call => contentsOf(call).includes('B-Q4'))
  const memories = turn4.messages.filter(message => message.source?.kind === 'slim-memory')
  assert.equal(memories.length, 1)
  assert.match(textOf(memories[0]), new RegExp(`GROUP-BATCH-${batchCount}`))
  if (batchCount > 1) assert.equal(textOf(memories[0]).includes('GROUP-BATCH-1\n'), false)
})

test('retracting a group end removes the completed unit, keeps earlier work pending, and recompresses only the current group', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-retract-')
  const sessionId = 'group-retract'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  const prompts = []
  host.adapter.compressionHandler = async options => {
    prompts.push(textOf(options.messages[1]))
    return { kind: 'text', text: `## Memory\nRETRACT-MEMORY-${prompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'R-Q1', { answer: 'R-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'R-Q2', { tool: { id: 'r2', name: 'echo', args: { text: 'R-T2' } } })
  await runNormalTurn(host, agent, 'R-Q3', { answer: 'R-A3', tool: { id: 'r3', name: 'echo', args: { text: 'R-T3' } } })
  await waitFor(() => prompts.length === 2)
  await host.waitMemory(sessionId, 3)

  const round3 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 3)
  const nodes = [...agent.session.surface.nodes].filter(seq => seq > round3.startSeq && seq < round3.endSeq)
  assert.ok(nodes.length > 0)
  agent.session.append('user/message', host.createUserMessage({ source: { kind: 'plugin-retract' }, content: [] }), {
    surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) },
    sourceEventSeqs: nodes,
  })
  await waitFor(() => captureEffective(agent.session).transcript.closedRounds.map(item => item.turn).join(',') === '1,2')
  await waitFor(() => new SlimStore(storageDir).load(sessionId)?.memory?.coversThroughTurn === 1)
  await sleep(80)
  assert.equal(prompts.length, 2, 'pending turn 2 is not compressed after the normal end is retracted')
  assert.equal(host.ctx.get('slimHistory').overview(sessionId).active, false)

  await runNormalTurn(host, agent, 'R-Q4', { answer: 'R-A4' })
  await waitFor(() => prompts.length === 3)
  await host.waitMemory(sessionId, 4)
  const turn4 = contentsOf(mainCalls(host).find(call => contentsOf(call).includes('R-Q4')))
  assert.match(turn4, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(turn4, /R-Q2/)
  assert.match(turn4, /R-T2/)
  assert.match(turn4, /\[Slim 第 2 轮状态\]/)
  assert.equal(turn4.includes('R-Q3'), false)
  assert.equal(turn4.includes('R-T3'), false)

  const groupPrompt = prompts[2]
  assert.match(groupPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  assert.match(groupPrompt, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(groupPrompt, /## Turn 4\nStatus: completed/)
  assert.doesNotMatch(groupPrompt, /## Turn 3/)
  assert.equal(groupPrompt.includes('R-Q3'), false)
  assert.equal(groupPrompt.includes('R-T3'), false)
  assert.equal(groupPrompt.includes('R-A3'), false)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 4)
})

test('active compaction of an earlier group member during an in-flight auto-compression retries only the remaining rounds', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-inflight-active-')
  const sessionId = 'group-inflight-active'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let holdAuto = false
  let autoStarts = 0
  let autoAborts = 0
  const autoPrompts = []
  const activePrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activePrompts.push(prompt)
      return { kind: 'text', text: '## Historical Summary\nACTIVE-INFLIGHT-1' }
    }
    autoPrompts.push(prompt)
    if (holdAuto) {
      autoStarts += 1
      await new Promise((_resolve, reject) => {
        const abort = () => {
          autoAborts += 1
          reject(options.signal?.reason ?? new Error('aborted'))
        }
        if (options.signal?.aborted) return abort()
        options.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    return { kind: 'text', text: `## Memory\nINFLIGHT-AUTO-${autoPrompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'I-Q1', { answer: 'I-A1' })
  await host.waitMemory(sessionId, 1)
  holdAuto = true
  await runErrorTurn(host, agent, 'I-Q2', { tool: { id: 'i2', name: 'echo', args: { text: 'I-T2' } } })
  await runNormalTurn(host, agent, 'I-Q3', { answer: 'I-A3', tool: { id: 'i3', name: 'echo', args: { text: 'I-T3' } } })
  await waitFor(() => autoStarts === 1)

  const round2 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 2)
  const bridge = host.bridge(sessionId)
  const item = bridge.inspect().items.find(entry => entry.kind === 'round' && entry.endSeq === round2.endSeq)
  assert.ok(item)
  const preview = bridge.generate({ groups: [{ id: 'inflight-2', itemIds: [item.id] }] })
  const done = await waitPreviewDone(bridge, preview.previewId)
  assert.equal(done.groups[0].status, 'success')
  // The preview briefly resumes auto-compression while waiting for confirmation.
  await waitFor(() => autoStarts === 2)
  assert.match(activePrompts[0], /I-Q2/)

  holdAuto = false
  await bridge.commit({ previewId: preview.previewId, selectedGroupIds: ['inflight-2'] })
  // Commit must abort the in-flight request itself; nothing manually releases it.
  await waitFor(() => autoAborts === 2)
  await host.waitMemory(sessionId, 3)
  await waitFor(() => autoPrompts.length >= 4)

  assert.match(autoPrompts[1], /\[New records · Turns 2–3 · Batch 1\/1\]/)
  assert.match(autoPrompts[2], /\[New records · Turns 2–3 · Batch 1\/1\]/)
  const finalPrompt = autoPrompts[3]
  assert.match(finalPrompt, /\[New records · Turns 2–3 · Batch 1\/1\]/)
  const finalRecords = finalPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.doesNotMatch(finalRecords, /## Turn 2/)
  assert.match(finalRecords, /## Turn 3\nStatus: completed/)
  assert.match(finalRecords, /I-Q3/)
  assert.equal(finalRecords.includes('I-Q2'), false)
  const finalSummaries = finalPrompt.split('<history-summary>\n')[1].split('\n</history-summary>')[0]
  assert.match(finalSummaries, /ACTIVE-INFLIGHT-1/)

  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.coversThroughTurn, 3)
  assert.equal(current.memory.startTurn, 2)
  assert.equal(current.memory.endTurn, 3)
  assert.equal(current.compactions.length, 1)
  assert.equal(current.compactions[0].startTurn, 2)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 3)
  assert.equal(record.status, 'success')
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 3)
})

test('DSH interrupted closers become a pending group and keep recovered tool outcomes', async () => {
  const { buildForkSeed, interruptedTurnClosers } = await loadPackage('dsh-session')
  const open = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CRASH-QUESTION' }] } },
    { type: 'step/start', seq: 2, time: 3, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message', seq: 3, time: 4, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"text":"CRASH"}' }] } },
    },
    { type: 'tool/call', seq: 4, time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'echo', arguments: '{"text":"CRASH"}' } },
  ]
  const closers = interruptedTurnClosers(open)
  assert.ok(closers.some(event => event.type === 'turn/end' && event.data.reason.kind === 'interrupted'))
  assert.ok(closers.some(event => event.type === 'tool/result' && event.data.message.isError === true))

  const crashOnly = captureEffective(appendOnlySession([...open, ...closers]), 'run_code')
  assert.deepEqual(crashOnly.transcript.closedRounds.map(round => [round.turn, round.endReason.kind]), [[1, 'interrupted']])
  assert.deepEqual(autoEligibleUnits(crashOnly.transcript.closedRounds, 0), [], 'an interrupted tail is pending, not eligible')
  const built = buildSlimMessages({ view: crashOnly, state: {}, sessionId: 'crash' })
  assert.ok(built.some(message => message.role === 'user' && textOf(message).includes('CRASH-QUESTION')))
  assert.ok(built.some(message => message.role === 'tool' && /outcome is unknown/.test(textOf(message))))
  assert.ok(built.some(message => message.source?.slot === 'turn-status' && /进程中断/.test(textOf(message))))

  const base = closers.at(-1).seq + 1
  const events = [
    ...open,
    ...closers,
    { type: 'turn/start', seq: base, time: 10, data: { turn: 2 } },
    { type: 'user/message', seq: base + 1, time: 11, data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'AFTER-CRASH' }] } },
    { type: 'step/start', seq: base + 2, time: 12, data: { turn: 2, step: 1 } },
    {
      type: 'assistant/message', seq: base + 3, time: 13, surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'm' }, content: [{ type: 'text', text: 'RECOVERED-ANSWER' }] } },
    },
    { type: 'step/end', seq: base + 4, time: 14, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: base + 5, time: 15, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const recovered = captureEffective(appendOnlySession(events), 'run_code')
  assert.deepEqual(recovered.transcript.closedRounds.map(round => [round.turn, round.endReason.kind]), [[1, 'interrupted'], [2, 'completed']])
  assert.deepEqual(compressionUnits(recovered.transcript.closedRounds).units.map(unit => [unit.startTurn, unit.endTurn]), [[1, 2]])

  const forkEvents = buildForkSeed(open, 3)
  const forkView = captureEffective(appendOnlySession(forkEvents), 'run_code')
  assert.deepEqual(forkView.transcript.closedRounds.map(round => [round.turn, round.endReason.kind]), [[1, 'forked']])
  assert.deepEqual(autoEligibleUnits(forkView.transcript.closedRounds, 0), [], 'a forked boundary is pending until the child completes normally')
})

test('active compaction of the group end during an in-flight auto-compression still compresses earlier abnormal rounds', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-inflight-end-')
  const sessionId = 'group-inflight-end'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let holdAuto = false
  let autoStarts = 0
  let autoAborts = 0
  const autoPrompts = []
  const activePrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activePrompts.push(prompt)
      return { kind: 'text', text: '## Historical Summary\nACTIVE-INFLIGHT-END-1' }
    }
    autoPrompts.push(prompt)
    if (holdAuto) {
      autoStarts += 1
      await new Promise((resolve, reject) => {
        const abort = () => {
          autoAborts += 1
          reject(options.signal?.reason ?? new Error('aborted'))
        }
        if (options.signal?.aborted) return abort()
        options.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    return { kind: 'text', text: `## Memory\nINFLIGHT-END-AUTO-${autoPrompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'J-Q1', { answer: 'J-A1' })
  await host.waitMemory(sessionId, 1)
  holdAuto = true
  await runErrorTurn(host, agent, 'J-Q2', { tool: { id: 'j2', name: 'echo', args: { text: 'J-T2' } } })
  await runNormalTurn(host, agent, 'J-Q3', { answer: 'J-A3', tool: { id: 'j3', name: 'echo', args: { text: 'J-T3' } } })
  await waitFor(() => autoStarts === 1)

  const round3 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 3)
  const bridge = host.bridge(sessionId)
  const item = bridge.inspect().items.find(entry => entry.kind === 'round' && entry.endSeq === round3.endSeq)
  assert.ok(item)
  const preview = bridge.generate({ groups: [{ id: 'inflight-end-3', itemIds: [item.id] }] })
  const done = await waitPreviewDone(bridge, preview.previewId)
  assert.equal(done.groups[0].status, 'success')
  await waitFor(() => autoStarts === 2)
  assert.match(activePrompts[0], /J-Q3/)
  assert.match(activePrompts[0], /J-T3/)

  holdAuto = false
  await bridge.commit({ previewId: preview.previewId, selectedGroupIds: ['inflight-end-3'] })
  // The committed group end is one member of the in-flight unit, so commit aborts it directly.
  await waitFor(() => autoAborts === 2)
  await host.waitMemory(sessionId, 3)
  await waitFor(() => autoPrompts.length >= 4)

  const finalPrompt = autoPrompts[3]
  assert.match(finalPrompt, /\[New records · Turns 2–3 · Batch 1\/1\]/)
  const finalRecords = finalPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.match(finalRecords, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.doesNotMatch(finalRecords, /## Turn 3/)
  assert.match(finalRecords, /J-Q2/)
  assert.match(finalRecords, /ECHO:J-T2/)
  assert.equal(finalRecords.includes('J-Q3'), false)
  const finalSummaries = finalPrompt.split('<history-summary>\n')[1].split('\n</history-summary>')[0]
  assert.match(finalSummaries, /ACTIVE-INFLIGHT-END-1/)

  const current = host.ctx.get('slimHistory').current(sessionId)
  assert.equal(current.memory.coversThroughTurn, 3)
  assert.equal(current.memory.startTurn, 2)
  assert.equal(current.memory.endTurn, 3)
  assert.equal(current.compactions.length, 1)
  assert.equal(current.compactions[0].startTurn, 3)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 3)
  assert.equal(record.status, 'success')
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 3)
})

test('queued multi-turn task keeps running for the uncovered member when active compaction commits only the group end', async t => {
  const session = appendOnlySession(groupedTurns(), 'group-queue-partial')
  const config = normalizeConfig({
    summarizationProvider: 'fake', summarizationModel: 'fake-1',
    catchupBackoffMs: 60000, compressionRetries: 0,
  })
  const ctl = makeController({
    session,
    store: { async save() { return true } },
    state: emptyState(session.id),
    logger: {},
    config,
  })
  ctl.detached = new AbortController()
  const autoPrompts = []
  ctl.ctx = {
    llm: {
      resolveModelInfo: async () => ({ context: { contextWindow: 128000 } }),
      async *stream(options) {
        const prompt = textOf(options.messages[1])
        if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
          yield { type: 'text-delta', index: 0, text: '## Historical Summary\nACTIVE-QUEUE-END-1' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        autoPrompts.push(prompt)
        const args = JSON.stringify({ content: `## Memory\nQUEUE-PARTIAL-${autoPrompts.length}` })
        const id = `queue-partial-write-${autoPrompts.length}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'write', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'write', arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    },
  }
  const recorder = new CompressionHistoryRecorder(
    new SlimHistoryStore(tempDir(t, 'dsh-slim-group-queue-partial-history-')),
    session.id, {}, () => ctl.state.memory, () => ctl.digests(),
  )
  ctl.history = recorder
  t.after(() => recorder.dispose())

  const rounds = captureEffective(session).transcript.closedRounds
  const round1 = rounds.find(item => item.turn === 1)
  const round2 = rounds.find(item => item.turn === 2)
  const round3 = rounds.find(item => item.turn === 3)
  // Turn 1 is already covered before the abnormal 2–3 unit forms.
  ctl.state = {
    ...ctl.state,
    memory: {
      coversThroughTurn: 1,
      coversThroughSeq: round1.endSeq,
      summary: '## Memory\nQUEUE-TURN1-MEMORY',
      historyDigest: ctl.digests().get(round1.endSeq),
      updatedAt: Date.now(),
      generator: { provider: 'fake', model: 'fake-1' },
    },
  }
  // Keep the backoff active so preview generation does not restart auto-compression.
  ctl.worker.lastFailureAt = Date.now()
  const preview = startCompactionPreview(ctl, { groups: [{ id: 'end-3', itemIds: [`round:${round3.endSeq}`] }] })
  await ctl.pendingPreviews.get(preview.previewId).promise
  assert.equal(autoPrompts.length, 0)

  // A queued auto task targets the whole 2–3 unit while the worker is busy elsewhere.
  ctl.worker.queue.push({
    targetTurn: 3, targetSeq: round3.endSeq, startTurn: 2, startSeq: round2.startSeq,
    throughSeq: round3.endSeq, reason: 'turn',
  })
  ctl.worker.running = new Promise(() => {})
  recorder.markWaiting(3, round3.endSeq, 'turn', Date.now(), 'auto', { startTurn: 2, endTurn: 3 })

  const committed = await commitCompactionPreview(ctl, { previewId: preview.previewId, selectedGroupIds: ['end-3'] })
  assert.equal(committed.committedCount, 1)
  assert.deepEqual(ctl.worker.queue.map(item => item.targetSeq), [round3.endSeq],
    'partial coverage must keep the queued unit task')
  assert.equal(ctl.worker.lastFailureAt, 0, 'partial coverage must clear the stale backoff')
  const waiting = recorder.history.records.find(row => row.seq === round3.endSeq && row.kind === 'auto')
  assert.equal(waiting.status, 'waiting')
  assert.notEqual(waiting.errorMessage, '已由主动压缩接管')

  ctl.worker.running = null
  await maybeStartCatchup(ctl)
  await waitFor(() => ctl.state.memory?.coversThroughTurn === 3)
  assert.equal(autoPrompts.length, 1)
  assert.match(autoPrompts[0], /\[New records · Turns 2–3 · Batch 1\/1\]/)
  const records = autoPrompts[0].split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.doesNotMatch(records, /## Turn 3/)
  assert.match(records, /## Turn 2\nStatus: error/)
  assert.equal(records.includes('QUEUE-Q3'), false)
  assert.match(ctl.state.memory.summary, /QUEUE-PARTIAL-1/)
  await recorder.chain
})

test('manual compaction of part of an exhausted group clears its stale retry and catches up the remaining rounds', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-exhausted-active-')
  const sessionId = 'group-exhausted-active'
  const huge = `EXHAUSTED-START_${'Q'.repeat(6000)}_EXHAUSTED-END`
  const host = await createGroupHost({
    modelContext: { contextWindow: 30000, defaultMaxTokens: 512 },
    slimConfig: {
      storageDir, compressionRetries: 5, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      compressionInputChars: 12000, summaryMaxTokens: 512,
    },
    extraTools: [{
      name: 'echo',
      description: 'Echo huge text.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => args.text === 'HUGE' ? huge : `ECHO:${args.text}`,
    }],
  })
  t.after(async () => { await host.dispose() })
  let allowGroup = false
  const autoPrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: '## Historical Summary\nACTIVE-EXHAUSTED-PART-1' }
    }
    autoPrompts.push(prompt)
    if (prompt.includes('## Turn 2') && !allowGroup) {
      return { kind: 'error', failure: { code: 'MAX_TOKENS', message: 'simulated output cap' } }
    }
    return { kind: 'text', text: `## Memory\nEXHAUSTED-GROUP-MEMORY-${autoPrompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'X-Q1', { answer: 'X-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'X-Q2', { tool: { id: 'x2', name: 'echo', args: { text: 'HUGE' } } })
  await runStopTurn(host, agent, 'X-Q3', { tool: { id: 'x3', name: 'echo', args: { text: 'X-T3' } } })
  await runNormalTurn(host, agent, 'X-Q4', { answer: 'X-A4', tool: { id: 'x4', name: 'echo', args: { text: 'X-T4' } } })
  await waitFor(() => new SlimStore(storageDir).load(sessionId)?.compression?.retry?.exhausted === true)
  await waitFor(() => host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn === 2)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  const notice = host.ctx.get('slimHistory').failureNotice(sessionId)
  assert.equal(notice.startTurn, 2)
  assert.equal(notice.endTurn, 4)
  const attemptsBefore = autoPrompts.length
  assert.ok(attemptsBefore >= 2)

  const round2 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 2)
  allowGroup = true
  await compactRound(host, sessionId, round2.endSeq, 'part-2')
  await host.waitMemory(sessionId, 4)
  await waitFor(() => autoPrompts.length > attemptsBefore)

  const finalPrompt = autoPrompts.at(-1)
  assert.match(finalPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  const finalRecords = finalPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.doesNotMatch(finalRecords, /## Turn 2/)
  assert.match(finalRecords, /## Turn 3\nStatus: aborted by user/)
  assert.match(finalRecords, /## Turn 4\nStatus: completed/)
  assert.equal(finalRecords.includes('X-Q2'), false)
  const finalSummaries = finalPrompt.split('<history-summary>\n')[1].split('\n</history-summary>')[0]
  assert.match(finalSummaries, /ACTIVE-EXHAUSTED-PART-1/)

  const saved = new SlimStore(storageDir).load(sessionId)
  assert.equal(saved.compression?.retry ?? null, null)
  assert.equal(saved.memory?.coversThroughTurn, 4)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)
  const record = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(record.status, 'success')
  assert.equal(record.startTurn, 2)
  assert.equal(record.endTurn, 4)
})

test('manual compaction of part of a failed group clears its backoff and catches up the remaining rounds', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-failed-partial-')
  const sessionId = 'group-failed-partial'
  const host = await createGroupHost({
    slimConfig: { storageDir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let failGroup = true
  const autoPrompts = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: '## Historical Summary\nACTIVE-FAILED-PART-1' }
    }
    autoPrompts.push(prompt)
    if (failGroup && prompt.includes('## Turn 2')) {
      return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated group failure' } }
    }
    return { kind: 'text', text: `## Memory\nFAILED-PART-MEMORY-${autoPrompts.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'FP-Q1', { answer: 'FP-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'FP-Q2', { tool: { id: 'fp2', name: 'echo', args: { text: 'FP-T2' } } })
  await runStopTurn(host, agent, 'FP-Q3', { tool: { id: 'fp3', name: 'echo', args: { text: 'FP-T3' } } })
  await runNormalTurn(host, agent, 'FP-Q4', { answer: 'FP-A4', tool: { id: 'fp4', name: 'echo', args: { text: 'FP-T4' } } })
  await waitFor(() => host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn === 2)
  const notice = host.ctx.get('slimHistory').failureNotice(sessionId)
  assert.equal(notice.endTurn, 4)
  assert.equal(new SlimStore(storageDir).load(sessionId).compression?.retry ?? null, null)
  const attemptsBefore = autoPrompts.length
  assert.ok(attemptsBefore >= 2)

  const round2 = captureEffective(agent.session).transcript.closedRounds.find(item => item.turn === 2)
  failGroup = false
  await compactRound(host, sessionId, round2.endSeq, 'failed-part-2')
  await host.waitMemory(sessionId, 4)
  await waitFor(() => autoPrompts.length > attemptsBefore)

  const finalPrompt = autoPrompts.at(-1)
  assert.match(finalPrompt, /\[New records · Turns 2–4 · Batch 1\/1\]/)
  const finalRecords = finalPrompt.split('<new-records>\n')[1].split('\n</new-records>')[0]
  assert.doesNotMatch(finalRecords, /## Turn 2/)
  assert.match(finalRecords, /## Turn 3\nStatus: aborted by user/)
  assert.match(finalRecords, /## Turn 4\nStatus: completed/)
  assert.equal(finalRecords.includes('FP-Q2'), false)
  const saved = new SlimStore(storageDir).load(sessionId)
  assert.equal(saved.memory?.coversThroughTurn, 4)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)
})

test('delay 1 with an actively compacted group end keeps exhausted retry, failure notice, and backoff across cold restart', async t => {
  const root = tempDir(t, 'dsh-slim-group-end-compacted-exhausted-')
  const sessionRoot = join(root, 'sessions')
  const storageDir = join(root, 'state')
  const sessionId = 'group-end-compacted-exhausted'
  const huge = `END-COMPACT-START_${'E'.repeat(6000)}_END-COMPACT-END`
  const config = {
    storageDir, compressionDelayTurns: 1, compressionRetries: 5, compressionRetryDelayMs: 1,
    catchupBackoffMs: 60, compressionInputChars: 12000, summaryMaxTokens: 512,
  }
  let autoCount = 0
  const autoPrompts = []
  const installHandler = target => {
    target.adapter.compressionHandler = async options => {
      const prompt = textOf(options.messages[1])
      if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
        return { kind: 'text', text: '## Historical Summary\nACTIVE-END-COMPACT-1' }
      }
      autoCount += 1
      autoPrompts.push(prompt)
      if (prompt.includes('## Turn 2')) {
        return { kind: 'error', failure: { code: 'MAX_TOKENS', message: 'simulated output cap' } }
      }
      return { kind: 'text', text: `## Memory\nEND-COMPACT-MEMORY-${autoCount}` }
    }
  }
  const tools = [{
    name: 'echo',
    description: 'Echo huge text.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => args.text === 'HUGE' ? huge : `ECHO:${args.text}`,
  }]
  let host = await createGroupHost({
    sessionRoot, modelContext: { contextWindow: 30000, defaultMaxTokens: 512 },
    slimConfig: config, extraTools: tools,
  })
  installHandler(host)
  let handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle?.dispose?.(); await host?.dispose?.() })

  await runNormalTurn(host, handle.agent, 'EC-Q1', { answer: 'EC-A1' })
  await runErrorTurn(host, handle.agent, 'EC-Q2', { tool: { id: 'ec2', name: 'echo', args: { text: 'HUGE' } } })
  await runStopTurn(host, handle.agent, 'EC-Q3', { tool: { id: 'ec3', name: 'echo', args: { text: 'EC-T3' } } })
  await runNormalTurn(host, handle.agent, 'EC-Q4', { answer: 'EC-A4', tool: { id: 'ec4', name: 'echo', args: { text: 'EC-T4' } } })
  await waitFor(() => autoCount === 1)
  await host.waitMemory(sessionId, 1)

  const round4 = captureEffective(handle.agent.session).transcript.closedRounds.find(item => item.turn === 4)
  await compactRound(host, sessionId, round4.endSeq, 'end-4')
  await runNormalTurn(host, handle.agent, 'EC-Q5', { answer: 'EC-A5' })
  await waitFor(() => new SlimStore(storageDir).load(sessionId)?.compression?.retry?.exhausted === true)
  await waitFor(() => host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn === 2)
  const attemptsAtFailure = autoCount
  assert.ok(attemptsAtFailure >= 3)
  const notice = host.ctx.get('slimHistory').failureNotice(sessionId)
  assert.equal(notice.startTurn, 2)
  assert.equal(notice.endTurn, 4)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  const failedRecord = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4)
  assert.equal(failedRecord.status, 'failed')
  assert.equal(failedRecord.startTurn, 2)
  assert.equal(failedRecord.endTurn, 4)

  // Backoff elapsed without a new turn must not add automatic retry requests.
  await sleep(120)
  assert.equal(autoCount, attemptsAtFailure)
  await handle.dispose()
  await host.dispose()

  host = await createGroupHost({
    sessionRoot, modelContext: { contextWindow: 30000, defaultMaxTokens: 512 },
    slimConfig: config, extraTools: tools,
  })
  installHandler(host)
  handle = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  await sleep(120)
  assert.equal(autoCount, attemptsAtFailure, 'cold attach must not retry an exhausted unit')
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn, 2)
  assert.equal(new SlimStore(storageDir).load(sessionId).compression?.retry?.exhausted, true)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)

  const attemptsBeforeRetry = host.ctx.get('slimHistory').records(sessionId).records.find(row => row.endTurn === 4).attempts
  const callStart = host.adapter.calls.length
  await runNormalTurn(host, handle.agent, 'EC-Q6', { answer: 'EC-A6' })
  await waitFor(() => {
    const row = host.ctx.get('slimHistory').records(sessionId).records.find(record => record.endTurn === 4)
    return row?.status === 'failed' && row.attempts > attemptsBeforeRetry
  })
  const calls = host.adapter.calls.slice(callStart)
  const mainIndex = calls.findIndex(call => contentsOf(call).includes('EC-Q6'))
  const compressionIndex = calls.findIndex(call => call.purpose === 'compaction')
  assert.ok(mainIndex >= 0)
  assert.ok(compressionIndex === -1 || mainIndex < compressionIndex,
    'the exhausted unit must not be retried before the next main request')
  assert.match(contentsOf(calls[mainIndex]), /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.doesNotMatch(contentsOf(calls[mainIndex]), /更新至第 4 轮/)
  assert.ok(autoCount > attemptsAtFailure)
  const retryPrompts = autoPrompts.slice(attemptsAtFailure)
  assert.ok(retryPrompts.length > 0)
  for (const prompt of retryPrompts) {
    assert.match(prompt, /\[New records · Turns 2–4 · Batch \d+\/\d+\]/)
  }
  const retryRecords = retryPrompts
    .map(prompt => prompt.split('<new-records>\n')[1].split('\n</new-records>')[0])
    .join('\n')
    .replace(/\(continued, part \d+\)/g, '')
  assert.match(retryRecords, /## Turn 2\nStatus: error \(NETWORK\)/)
  assert.match(retryRecords, /EC-Q2/)
  assert.doesNotMatch(retryRecords, /## Turn 4/)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn, 2)
  assert.equal(new SlimStore(storageDir).load(sessionId).compression?.retry?.exhausted, true)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
})

test('covering the whole failed unit clears its failure notice and exhausted retry', async t => {
  const storageDir = tempDir(t, 'dsh-slim-group-whole-covered-')
  const sessionId = 'group-whole-covered'
  const huge = `WHOLE-COVER-START_${'W'.repeat(6000)}_WHOLE-COVER-END`
  const host = await createGroupHost({
    modelContext: { contextWindow: 30000, defaultMaxTokens: 512 },
    slimConfig: {
      storageDir, compressionRetries: 5, compressionRetryDelayMs: 1, catchupBackoffMs: 60,
      compressionInputChars: 12000, summaryMaxTokens: 512,
    },
    extraTools: [{
      name: 'echo',
      description: 'Echo huge text.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => args.text === 'HUGE' ? huge : `ECHO:${args.text}`,
    }],
  })
  t.after(async () => { await host.dispose() })
  let autoCount = 0
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: '## Historical Summary\nACTIVE-WHOLE-1' }
    }
    autoCount += 1
    if (prompt.includes('## Turn 2')) {
      return { kind: 'error', failure: { code: 'MAX_TOKENS', message: 'simulated output cap' } }
    }
    return { kind: 'text', text: `## Memory\nWHOLE-MEMORY-${autoCount}` }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const agent = handle.agent

  await runNormalTurn(host, agent, 'WC-Q1', { answer: 'WC-A1' })
  await host.waitMemory(sessionId, 1)
  await runErrorTurn(host, agent, 'WC-Q2', { tool: { id: 'wc2', name: 'echo', args: { text: 'HUGE' } } })
  await runStopTurn(host, agent, 'WC-Q3', { tool: { id: 'wc3', name: 'echo', args: { text: 'WC-T3' } } })
  await runNormalTurn(host, agent, 'WC-Q4', { answer: 'WC-A4', tool: { id: 'wc4', name: 'echo', args: { text: 'WC-T4' } } })
  await waitFor(() => new SlimStore(storageDir).load(sessionId)?.compression?.retry?.exhausted === true)
  await waitFor(() => host.ctx.get('slimHistory').failureNotice(sessionId)?.startTurn === 2)
  const attemptsAtFailure = autoCount

  const rounds = captureEffective(agent.session).transcript.closedRounds
  const endSeqs = [2, 3, 4].map(turn => rounds.find(item => item.turn === turn).endSeq)
  await compactRounds(host, sessionId, endSeqs, 'whole-2-4')
  await sleep(120)
  assert.equal(autoCount, attemptsAtFailure, 'covering the whole unit must not trigger an auto retry')
  assert.equal(new SlimStore(storageDir).load(sessionId).compression?.retry ?? null, null)
  assert.equal(host.ctx.get('slimHistory').failureNotice(sessionId), null)
  assert.equal(new SlimStore(storageDir).load(sessionId).memory?.coversThroughTurn, 1)
  assert.equal(host.ctx.get('slimHistory').current(sessionId).compactions.length, 1)
})
