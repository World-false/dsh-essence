import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { enqueueTurnCompression, enqueueUncoveredRounds, isCurrentUnitExhausted, maybeStartCatchup, resolveCompressionRoute, startCompressionWorker } from '../src/compression.js'
import { makeController, normalizeState } from '../src/controller.js'
import { normalizeConfig } from '../src/index.js'
import { appendOnlySession, proofsFor } from './helpers/memory-fixture.mjs'
import { SlimStore } from '../src/store.js'
import { createHost, tempDir } from './helpers/host.mjs'

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
async function waitFor(predicate, { timeout = 2500, interval = 10 } = {}) {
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
function promptText(options) {
  return textOf(options.messages[1])
}
function roundsIn(options) {
  return [...promptText(options).matchAll(/^## Turn (\d+)$/gm)].map(match => Number(match[1]))
}
function mainCalls(host) {
  return host.adapter.calls.filter(call => call.purpose !== 'compaction')
}
function echoTools() {
  return [{
    name: 'echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => `echo:${args.text}`,
  }]
}

// Restart using only the persisted state, as a newly attached Slim session would.
function recoveryFixture(options = {}) {
  const events = []
  const calls = []
  const session = appendOnlySession(events, 'retry-fixture')
  let persisted = null
  const store = { save: async (_, state) => { persisted = structuredClone(state) } }
  function appendTurn(turn, question = 'user question') {
    const add = (type, data) => events.push({ type, data, seq: events.length })
    add('turn/start', { turn })
    add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: question }] })
    add('assistant/message', { turn, step: 1, message: {
      role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'text', text: 'answer' }],
    } })
    add('turn/end', { turn, reason: { kind: 'completed' } })
    return events.length - 1
  }
  function restart(outcome, overrides = {}) {
    const config = normalizeConfig({ compressionRetryDelayMs: 0, summaryMaxTokens: 4096, compressionMaxOutputTokens: 16384, ...options, ...overrides })
    const ctl = makeController({ session, config, logger: {}, store, state: normalizeState(persisted, session.id, events, null, proofsFor(events)) })
    ctl.ctx = { llm: {
      resolveModelInfo: async () => ({ context: { contextWindow: 1000000 } }),
      async *stream(request) {
        calls.push(request)
        const kind = outcome(request, calls.length)
        if (kind === 'stop' && request.tools?.some(t => t.name === 'finish_memory')) {
          const args = JSON.stringify({ content: '## Memory\nsaved' })
          yield { type: 'tool-call-delta', index: 0, id: 'fixture-write-' + calls.length, name: 'write', argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'fixture-write-' + calls.length, name: 'write', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: kind === 'stop' ? '## Memory\nsaved' : 'PARTIAL-SECRET' }
        yield { type: 'finish', reason: { kind, failure: { code: 'NETWORK', message: 'SECRET-ERROR' } } }
      },
    } }
    return ctl
  }
  return { calls, events, appendTurn, restart }
}

test('a persistent network error stops after one bounded task even with a long backlog', async () => {
  const { appendTurn, calls, restart } = recoveryFixture()
  for (let turn = 1; turn <= 5; turn++) appendTurn(turn)
  const ctl = restart(() => 'error')
  await maybeStartCatchup(ctl)
  assert.equal(ctl.worker.running, null)
  assert.equal(ctl.worker.queue.length, 0)
  assert.equal(maybeStartCatchup(ctl), null)
  assert.deepEqual(calls.map(roundsIn), [[1], [1]])
  assert.equal(ctl.state.memory, null)
  assert.equal(ctl.state.compression.last.errorCode, 'NETWORK')
  assert.doesNotMatch(JSON.stringify(ctl.state), /SECRET|user question/)
})

test('MAX_TOKENS resumes after restart, shrinks actual input, and publishes only complete batches', async () => {
  const { appendTurn, calls, restart } = recoveryFixture()
  appendTurn(1, 'long question ' + 'x'.repeat(30000))
  const first = restart(() => 'max-tokens')
  await maybeStartCatchup(first)
  assert.deepEqual(calls.map(o => o.maxTokens), [4096, 8192])
  assert.equal(first.state.memory, null)
  assert.equal(first.state.compression.last.errorCode, 'MAX_TOKENS')
  const second = restart((_, n) => n === 3 ? 'max-tokens' : 'stop')
  await maybeStartCatchup(second)
  assert.equal(calls[2].maxTokens, 16384)
  assert.equal(calls[3].maxTokens, 16384)
  assert.ok(promptText(calls[3]).length < promptText(calls[2]).length)
  assert.ok(calls.length > 4)
  assert.ok(calls.every(request => !promptText(request).includes('PARTIAL-SECRET')))
  assert.equal(second.state.memory.coversThroughTurn, 1)
  assert.equal(second.state.compression.retry, null)
  assert.equal(second.state.compression.last.errorCode, null)
  assert.equal(second.state.compression.last.chunkCount, calls.length - 3)
  assert.equal(second.state.compression.last.coveredThroughTurn, 1)
})

test('a failed later batch preserves prior coverage and restarts from the committed memory', async () => {
  const { appendTurn, calls, restart } = recoveryFixture({ compressionRetries: 0, compressionInputChars: 4000 })
  appendTurn(1)
  await maybeStartCatchup(restart(() => 'stop'))
  appendTurn(2, 'batching '.repeat(700))
  const ctl = restart((_, n) => n === 2 ? 'stop' : 'max-tokens')
  const original = structuredClone(ctl.state.memory)
  await maybeStartCatchup(ctl)
  assert.equal(calls.length, 3)
  assert.match(promptText(calls[2]), /Batch 2\//)
  assert.deepEqual(ctl.state.memory, original)
  assert.equal(ctl.state.compression.last.coveredThroughTurn, 1)
  assert.equal(ctl.state.compression.last.targetTurn, 2)
  const resumed = restart(() => 'stop')
  await maybeStartCatchup(resumed)
  assert.equal(calls[3].maxTokens, 8192)
  assert.match(promptText(calls[3]), /Batch 1\//)
  assert.match(textOf(calls[3].messages[1]), /## Memory[\s\S]*saved/)
  assert.doesNotMatch(promptText(calls[3]), /PARTIAL-SECRET/)
  assert.equal(resumed.state.memory.coversThroughTurn, 2)
  assert.equal(resumed.state.compression.retry, null)
})

test('large material stops at six conditions and resumes with the saved reduced batch size', async () => {
  const { appendTurn, calls, restart } = recoveryFixture({ compressionRetries: 10 })
  appendTurn(1, 'x'.repeat(45000))
  const failed = restart(() => 'max-tokens')
  await maybeStartCatchup(failed)
  assert.deepEqual(calls.map(o => o.maxTokens), [4096, 8192, 16384, 16384, 16384, 16384])
  const retry = failed.state.compression.retry
  assert.equal(retry.exhausted, true)
  assert.equal(retry.plan.level, 6)
  assert.ok(retry.plan.chunkBudget < 6000)
  const resumed = restart(() => 'stop')
  assert.deepEqual(resumed.state.compression.retry, retry)
  // A fresh normal turn no longer re-queues the exhausted unit on the same
  // route/digest; only an explicit manual catch-up resumes its saved plan.
  assert.equal(enqueueTurnCompression(resumed, 2, appendTurn(2)), null)
  assert.equal(calls.length, 6, 'exhausted unit must not burn another model request per turn')
  assert.equal(enqueueUncoveredRounds(resumed, 'manual'), 1)
  await startCompressionWorker(resumed)
  assert.equal(promptText(calls[6]), promptText(calls[5]))
  assert.equal(resumed.state.memory.coversThroughTurn, 2)
})

test('exhaustion stops background polling and fresh turns; switching the compression route recovers the backlog', async () => {
  const { appendTurn, calls, restart } = recoveryFixture({ compressionRetries: 8 })
  appendTurn(1)
  const ctl = restart(() => 'max-tokens')
  await maybeStartCatchup(ctl)
  assert.deepEqual(calls.map(o => o.maxTokens), [4096, 8192, 16384], 'small records cannot be split further')
  assert.equal(ctl.state.compression.retry.exhausted, true)
  const resumed = restart(() => 'stop')
  assert.equal(maybeStartCatchup(resumed, { ignoreThrottle: true }), null)
  const turn2EndSeq = appendTurn(2)
  assert.equal(enqueueTurnCompression(resumed, 2, turn2EndSeq), null, 'a fresh normal turn must not re-queue the exhausted unit')
  assert.equal(calls.length, 3, 'no further model requests while paused on the same route')
  assert.equal(resumed.state.memory, null)
  // Switching the compression model/route lifts the pause: the backlog
  // compresses in order from a fresh plan on the new route.
  const switched = restart(() => 'stop', { summarizationProvider: 'fake', summarizationModel: 'new' })
  await enqueueTurnCompression(switched, 2, turn2EndSeq)
  assert.deepEqual(calls.slice(3).map(roundsIn), [[1], [2]])
  assert.deepEqual(calls.slice(3).map(o => o.maxTokens), [4096, 4096])
  assert.equal(switched.state.memory.coversThroughTurn, 2)
  assert.equal(switched.state.compression.retry, null)
})

test('a retry is bound to the original history and model route', async () => {
  const { appendTurn, calls, restart, events } = recoveryFixture({ compressionRetries: 0, compressionMaxOutputTokens: 4096 })
  appendTurn(1)
  await maybeStartCatchup(restart(() => 'max-tokens'))
  const branch = structuredClone(events[1])
  events[1].data.content[0].text = 'different history'
  assert.equal(restart(() => 'stop').state.compression.retry, null)
  events[1] = branch
  const rerouted = restart(() => 'stop', { summarizationProvider: 'fake', summarizationModel: 'new' })
  await maybeStartCatchup(rerouted)
  assert.equal(calls[1].model, 'new')
  assert.equal(rerouted.state.memory.coversThroughTurn, 1)
})

test('resolveCompressionRoute and catch-up follow the session current model after switching providers', async () => {
  const { appendTurn, calls, restart, events } = recoveryFixture({ compressionRetries: 0, compressionMaxOutputTokens: 4096 })
  appendTurn(1)
  // Turn 1 answered with fake/fake-1 and fails/exhausts on that route.
  const firstCtl = restart(() => 'max-tokens')
  await maybeStartCatchup(firstCtl)
  assert.equal(calls[0].provider, 'fake')
  assert.equal(calls[0].model, 'fake-1')
  assert.equal(firstCtl.state.compression.retry.exhausted, true)

  // Switching the session model via model/selection immediately updates the
  // compression route even if an in-flight old request writes a stale request/header
  // afterward, clears exhaustion gating for the new route, and lets catch-up retry
  // the stuck Turn 1 unit on the new model.
  assert.equal(isCurrentUnitExhausted(firstCtl), true)
  events.push({ type: 'model/selection', seq: events.length, data: { provider: 'new-provider', model: 'new-model' } })
  events.push({ type: 'request/header', seq: events.length, data: { header: { config: { provider: 'fake', model: 'fake-1' } } } })
  const switchedCtl = restart(() => 'stop')
  assert.equal(isCurrentUnitExhausted(switchedCtl), false)
  assert.deepEqual(resolveCompressionRoute(switchedCtl.session, switchedCtl.config, switchedCtl.view()), {
    provider: 'new-provider', model: 'new-model',
  })
  // Explicit config still overrides the session's current model.
  assert.deepEqual(resolveCompressionRoute(switchedCtl.session, normalizeConfig({
    summarizationProvider: 'pinned', summarizationModel: 'pinned-model',
  }), switchedCtl.view()), {
    provider: 'pinned', model: 'pinned-model',
  })
  await maybeStartCatchup(switchedCtl)
  assert.equal(calls[1].provider, 'new-provider')
  assert.equal(calls[1].model, 'new-model')
  assert.equal(switchedCtl.state.memory.coversThroughTurn, 1)
  assert.equal(switchedCtl.state.compression.retry, null)
})

test('active /compact succeeds over exhausted MAX_TOKENS auto-compression and clears stale retry state', async t => {
  const dir = tempDir(t, 'dsh-slim-manual-reset-')
  const sessionId = 'session-manual-reset'
  const store = new SlimStore(dir)
  const host = await createHost({ slimConfig: {
    storageDir: dir, compressionRetries: 1, compressionRetryDelayMs: 0, summaryMaxTokens: 4096, compressionMaxOutputTokens: 8192,
  } })
  t.after(async () => { await host.dispose() })
  const limits = []
  host.adapter.compressionHandler = async options => {
    limits.push(options.maxTokens)
    return limits.length <= 3 ? { kind: 'max-tokens', text: 'PARTIAL' } : { kind: 'text', text: '## 历史摘要\nACTIVE-COMPLETE' }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'Hello' })
  host.followup(handle.agent, 'Hi')
  await handle.agent.whenIdle()
  await waitFor(() => store.load(sessionId)?.compression?.retry?.exhausted)
  const compact = () => host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  const failed = await compact()
  assert.equal(failed.result.kind, 'error')
  assert.deepEqual(limits, [4096, 8192, 4096])
  assert.equal(store.load(sessionId).compaction, null)
  assert.equal(store.load(sessionId).memory, null)
  const succeeded = await compact()
  assert.equal(succeeded.result.kind, 'success')
  assert.equal(limits.at(-1), 4096)
  assert.equal(store.load(sessionId).compaction.coversThroughTurn, 1)
  assert.equal(store.load(sessionId).memory, null)
  assert.equal(store.load(sessionId).compression.retry, null)
})

test('MAX_TOKENS without a declared window or output limit defers to the adapter and stops cleanly', async () => {
  const { appendTurn, calls, restart } = recoveryFixture({
    compressionRetries: 10, summaryMaxTokens: undefined, compressionMaxOutputTokens: undefined,
  })
  appendTurn(1)
  const ctl = restart(() => 'max-tokens')
  ctl.ctx.llm.resolveModelInfo = async () => ({})
  await maybeStartCatchup(ctl)
  assert.deepEqual(calls.map(o => o.maxTokens), [undefined, 8192, 16384])
  assert.equal(ctl.state.compression.retry.exhausted, true)
  assert.equal(maybeStartCatchup(ctl, { ignoreThrottle: true }), null)
})

test('large windows respect model output caps and leave recovery attempts for smaller inputs', async () => {
  for (const cap of [8192, undefined]) {
    const { appendTurn, calls, restart } = recoveryFixture({
      compressionRetries: 5, summaryMaxTokens: undefined, compressionMaxOutputTokens: undefined,
    })
    appendTurn(1, 'A'.repeat(24000))
    const ctl = restart(o => promptText(o).length > 18000 ? 'max-tokens' : 'stop')
    ctl.ctx.llm.resolveModelInfo = async () => ({
      context: { contextWindow: 1000000 }, defaultMaxTokens: 4096, maxOutputTokens: cap,
    })
    await maybeStartCatchup(ctl)
    assert.equal(ctl.state.memory?.coversThroughTurn, 1)
    assert.ok(calls.some(o => promptText(o).length < 18000))
    assert.equal(Math.max(...calls.map(o => o.maxTokens)), cap ?? 16384)
  }
})

test('after a wait timeout, fast turns still get independent serial compression in the background', async t => {
  const dir = tempDir(t, 'dsh-slim-queue-serial-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000, compressionWaitMs: 50 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    const rounds = roundsIn(options)
    compressions.push({ rounds, options })
    if (compressions.length === 1) await firstGate
    return { kind: 'text', text: `## 记忆\nROUND-${rounds.join('-')}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-queue-serial-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  for (let turn = 1; turn <= 3; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `ANSWER-${turn}` })
    host.followup(handle.agent, `QUESTION-${turn}`)
    await handle.agent.whenIdle()
    if (turn === 1) await waitFor(() => compressions.length === 1)
  }
  assert.equal(compressions.length, 1, 'the first compression is still deliberately blocked while three turns finish')
  releaseFirst()
  await waitFor(() => compressions.length >= 3)
  await host.waitMemory('session-queue-serial-1', memory => memory?.coversThroughTurn === 3)

  assert.equal(compressions.length, 3, 'three normal turns must produce three serial compression calls, not one merged catch-up')
  assert.deepEqual(compressions.map(call => call.rounds), [[1], [2], [3]])
  assert.match(textOf(compressions[1].options.messages[1]), /## 记忆[\s\S]*ROUND-1/)
  assert.match(textOf(compressions[2].options.messages[1]), /## 记忆[\s\S]*ROUND-2/)

  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-4' })
  host.followup(handle.agent, 'QUESTION-4')
  await handle.agent.whenIdle()
  const request = textOf(mainCalls(host).at(-1).messages.find(message => message.role === 'user' && textOf(message).startsWith('[Slim 补充记忆')))
  assert.match(request, /\[Slim 补充记忆 · 更新至第 3 轮\]/)
  assert.match(request, /ROUND-3/)
})

test('after a failed first compression and its retry, already queued later turns still run automatically without losing the failed turn', async t => {
  const dir = tempDir(t, 'dsh-slim-queue-failure-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 1, compressionRetryDelayMs: 1, catchupBackoffMs: 60000, compressionWaitMs: 50 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let releaseErrors
  const errorGate = new Promise(resolve => { releaseErrors = resolve })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    const rounds = roundsIn(options)
    compressions.push({ rounds, options })
    if (compressions.length <= 2) {
      await errorGate
      return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated compression network failure' } }
    }
    return { kind: 'text', text: `## 记忆\nROUND-${rounds.join('-')}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-queue-failure-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  for (let turn = 1; turn <= 3; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `ANSWER-${turn}` })
    host.followup(handle.agent, `QUESTION-${turn}`)
    await handle.agent.whenIdle()
    if (turn === 1) await waitFor(() => compressions.length === 1)
  }
  assert.equal(compressions.length, 1, 'the first task is held while turns two and three queue behind it')
  releaseErrors()
  await waitFor(() => compressions.length >= 5, { timeout: 2500 })
  await host.waitMemory('session-queue-failure-1', memory => memory?.coversThroughTurn === 3)

  assert.deepEqual(compressions.map(call => call.rounds), [[1], [1], [1], [2], [3]])
  assert.match(textOf(compressions[2].options.messages[1]), /empty file, 0 lines/)
  assert.equal(promptText(compressions[2].options).includes('## Turn 2'), false)
  assert.match(textOf(compressions[3].options.messages[1]), /## 记忆[\s\S]*ROUND-1/)
  assert.match(promptText(compressions[3].options), /## Turn 2/)
  assert.equal(promptText(compressions[3].options).includes('## Turn 1'), false)
  assert.match(textOf(compressions[4].options.messages[1]), /## 记忆[\s\S]*ROUND-2/)
  assert.match(promptText(compressions[4].options), /## Turn 3/)

  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-4' })
  host.followup(handle.agent, 'QUESTION-4')
  await handle.agent.whenIdle()
  const request = textOf(mainCalls(host).at(-1).messages.find(message => message.role === 'user' && textOf(message).startsWith('[Slim 补充记忆')))
  assert.match(request, /\[Slim 补充记忆 · 更新至第 3 轮\]/)
  assert.match(request, /ROUND-3/)
})

test('overflow from an irreducibly huge current user input does not archive old Q&A or retry without a fitting reduction', async t => {
  const dir = tempDir(t, 'dsh-slim-overflow-unfixable-')
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      thresholdRatio: 0.95, safetyTokens: 20, reserveOutputTokens: 100, coldStartToolsReserveTokens: 0,
      maxOverflowRetries: 2, summaryMaxTokens: 512, compressionInputChars: 50000,
    },
    modelContext: { contextWindow: 20000, defaultMaxTokens: 100 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  host.adapter.compressionHandler = async (options) => {
    // Large inputs span batches. Only the first fragment has the body heading.
    const turn = /\[New records · Turn (\d+)/.exec(promptText(options))[1]
    return { kind: 'text', text: `## 记忆\nGUARD-${turn}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-overflow-unfixable-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  for (let turn = 1; turn <= 2; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `HISTORY-ANSWER-${turn}` })
    host.followup(handle.agent, `HISTORY-QUESTION-${turn}`)
    await handle.agent.whenIdle()
    await sleep(25)
  }
  const before = mainCalls(host).length
  const huge = '超大当前输入'.repeat(3400) // 20400 CJK characters, alone beyond the 20000-token window
  host.adapter.pending.push({ kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'simulated provider context overflow' } })
  host.followup(handle.agent, huge)
  await handle.agent.whenIdle()
  await sleep(80)
  assert.equal(mainCalls(host).length, before + 1, 'the impossible request must not be retried')
  const failedRequest = mainCalls(host).at(-1)
  assert.equal(textOf(failedRequest.messages.at(-1)), huge)
  assert.equal(textOf(failedRequest.messages).includes('[Slim 历史归档]'), false)
  const sidecarPath = join(dir, `${createHash('sha256').update('session-overflow-unfixable-1').digest('hex')}.json`)
  const savedAfterOverflow = JSON.parse(readFileSync(sidecarPath, 'utf8'))
  assert.equal(savedAfterOverflow.archive, null, 'overflow recovery must not persist a new archive')

  host.adapter.pending.push({ kind: 'text', text: 'LATER-NORMAL-ANSWER' })
  host.followup(handle.agent, 'LATER-NORMAL-QUESTION')
  await handle.agent.whenIdle()
  await sleep(80)
  const laterRequest = mainCalls(host).at(-1)
  const later = textOf(laterRequest.messages.find(message => message.role === 'user' && textOf(message).startsWith('[Slim 补充记忆')))
  assert.match(later, /GUARD-2|GUARD-3/, 'the latest valid compression memory is still present')
  const laterText = laterRequest.messages.map(textOf).join('\n')
  assert.match(laterText, /\[第 1 轮 · 工具调用 0 次\]\nHISTORY-QUESTION-1/, 'ordinary history from before the overflow stays visible')
  assert.match(laterText, /\[第 2 轮 · 工具调用 0 次\]\nHISTORY-QUESTION-2/)
  assert.match(laterText, /\[第 3 轮 · 用户消息（超出上下文容量，未进入模型）\]/)
  assert.equal(laterText.includes(huge), false, 'the oversized failed user message is not replayed verbatim into later requests')
  assert.equal(laterText.includes('[Slim 历史归档]'), false, 'a normal follow-up must not archive the earlier Q&A')
  const savedAfterLater = JSON.parse(readFileSync(sidecarPath, 'utf8'))
  assert.equal(savedAfterLater.archive, null)
})

test('a compression stream ending without a successful finish signal never commits partial memory, and a later queued turn recovers', async t => {
  const dir = tempDir(t, 'dsh-slim-incomplete-stream-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    if (compressions.length === 1) {
      return { chunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: '## 记忆\nPARTIAL-MEMORY-MUST-NOT-COMMIT' },
      ] }
    }
    return { kind: 'text', text: '## 记忆\nCOMPLETE-MEMORY-AFTER-INCOMPLETE' }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-incomplete-stream-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-1' })
  host.followup(handle.agent, 'QUESTION-1')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 1)
  await sleep(40)

  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-2' })
  host.followup(handle.agent, 'QUESTION-2')
  await handle.agent.whenIdle()
  const secondRequest = mainCalls(host).at(-1).messages.map(textOf).join('\n')
  assert.equal(secondRequest.includes('PARTIAL-MEMORY-MUST-NOT-COMMIT'), false)
  await host.waitMemory('session-incomplete-stream-1', memory => memory?.coversThroughTurn === 2)
  assert.deepEqual(compressions.map(roundsIn), [[1], [1], [2]])
  assert.doesNotMatch(promptText(compressions[1]), /PARTIAL-MEMORY-MUST-NOT-COMMIT/)
  assert.match(textOf(compressions[2].messages[1]), /COMPLETE-MEMORY-AFTER-INCOMPLETE/)
  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-3' })
  host.followup(handle.agent, 'QUESTION-3')
  await handle.agent.whenIdle()
  const thirdRequest = mainCalls(host).at(-1).messages.map(textOf).join('\n')
  assert.match(thirdRequest, /COMPLETE-MEMORY-AFTER-INCOMPLETE/)
  assert.match(thirdRequest, /\[Slim 补充记忆 · 更新至第 2 轮\]/)
  assert.equal(thirdRequest.includes('PARTIAL-MEMORY-MUST-NOT-COMMIT'), false)
})

test('overflow when the estimate already fits uses one minimal tentative cut and rolls it back if the retry still overflows', async t => {
  const dir = tempDir(t, 'dsh-slim-overflow-rollback-')
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      thresholdRatio: 0.95, safetyTokens: 20, reserveOutputTokens: 100, coldStartToolsReserveTokens: 0,
      maxOverflowRetries: 2, summaryMaxTokens: 512, compressionInputChars: 50000,
    },
    modelContext: { contextWindow: 20000, defaultMaxTokens: 100 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let compressions = 0
  host.adapter.compressionHandler = async () => {
    compressions += 1
    return { kind: 'text', text: `## 记忆\nHISTORY-MEMORY-${compressions}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-overflow-rollback-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const questions = []
  for (let turn = 1; turn <= 4; turn += 1) {
    const question = `HISTORY-QUESTION-${turn} ${'历史问题内容。'.repeat(90)}`
    const answer = `HISTORY-ANSWER-${turn} ${'历史回答内容。'.repeat(90)}`
    questions.push(question)
    host.adapter.pending.push({ kind: 'text', text: answer })
    host.followup(handle.agent, question)
    await handle.agent.whenIdle()
    await waitFor(() => compressions >= turn)
  }
  await sleep(30)
  assert.equal(compressions, 4)
  const before = mainCalls(host).length

  host.adapter.pending.push(
    { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'simulated real tokenizer mismatch' } },
    { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'still too large after one minimal cut' } },
  )
  host.followup(handle.agent, 'TRIGGER-OVERFLOW-WITH-FITTING-ESTIMATE')
  await handle.agent.whenIdle()
  await sleep(80)
  const attempts = mainCalls(host).slice(before)
  assert.equal(attempts.length, 2, 'one original request and exactly one tentative retry')
  const retryText = attempts[1].messages.map(textOf).join('\n')
  assert.match(retryText, /较早的 1 个已完成轮次（第 1 轮）已移出逐字问答区/, 'first attempt uses the smallest beneficial archive, not all four rounds')
  assert.match(retryText, /\[第 2 轮 · 工具调用 0 次\]/)
  assert.match(retryText, /\[第 4 轮 · 工具调用 0 次\]/)
  assert.equal(retryText.includes('HISTORY-QUESTION-1 '), false)
  const sidecarPath = join(dir, `${createHash('sha256').update('session-overflow-rollback-1').digest('hex')}.json`)
  await waitFor(() => JSON.parse(readFileSync(sidecarPath, 'utf8')).archive === null)

  host.adapter.pending.push({ kind: 'text', text: 'NORMAL-ANSWER-AFTER-ROLLBACK' })
  host.followup(handle.agent, 'NORMAL-QUESTION-AFTER-ROLLBACK')
  await handle.agent.whenIdle()
  await sleep(60)
  const normal = mainCalls(host).at(-1).messages.map(textOf).join('\n')
  assert.equal(normal.includes('[Slim 历史归档]'), false, 'failed tentative archive must not survive into the next normal turn')
  for (let turn = 1; turn <= 4; turn += 1) {
    assert.ok(normal.includes(questions[turn - 1]), `history question ${turn} must be restored after the failed retry`)
  }
  // The failed fifth turn is pending during turn six; it is not marked covered.
  assert.match(normal, /\[Slim 补充记忆 · 更新至第 4 轮\]/)
  assert.match(normal, /\[Slim 第 5 轮状态\]/)
  await waitFor(() => compressions >= 5)
  await host.waitMemory('session-overflow-rollback-1', memory => memory?.coversThroughTurn === 6)
  const groupPrompt = textOf(host.adapter.calls.filter(call => call.purpose === 'compaction').at(-1).messages[1])
  assert.match(groupPrompt, /\[New records · Turns 5–6 · Batch 1\/1\]/)
  assert.match(groupPrompt, /## Turn 5\nStatus: error \(CONTEXT_WINDOW_EXCEEDED\)/)
  assert.match(groupPrompt, /## Turn 6\nStatus: completed/)
})

test('CONTEXT_WINDOW_EXCEEDED persists bounded retry plan, stops on exhaustion without blocking later turns, and reports reason and coverage', async t => {
  const dir = tempDir(t, 'dsh-slim-overflow-exhaust-')
  const sessionId = 'session-overflow-exhaust'
  const store = new SlimStore(dir)
  const host = await createHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 6,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 0,
      compressionWaitMs: 30000,
    },
  })
  t.after(async () => { await host.dispose() })

  const compCalls = []
  host.adapter.compressionHandler = async options => {
    const prompt = textOf(options.messages[1])
    compCalls.push(prompt)
    if (prompt.includes('## Turn 1') && !prompt.includes('OVERFLOW_TURN_2')) {
      return { kind: 'text', text: '## 记忆\nVALID-TURN-1-MEMORY' }
    }
    return { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt exceeds compressor window' } }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 succeeds and commits valid memory.
  host.adapter.pending.push({ kind: 'text', text: '第一轮正常回答。' })
  host.followup(handle.agent, '第一轮正常问题。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Turn 2 triggers CONTEXT_WINDOW_EXCEEDED on compression.
  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, 'OVERFLOW_TURN_2_' + 'A'.repeat(2400))
  await handle.agent.whenIdle()
  await waitFor(() => { const r = store.load(sessionId)?.compression?.retry; return r?.targetTurn === 2 && (r.plan.chunkBudget !== null || r.exhausted) })

  // Retry plan persisted with omitHistory: true and reduced chunkBudget, while Turn 1 memory stays intact.
  let saved = store.load(sessionId)
  assert.equal(saved.memory.coversThroughTurn, 1)
  assert.match(saved.memory.summary, /VALID-TURN-1-MEMORY/)
  assert.equal(saved.compression.retry.plan.omitHistory, true)
  assert.ok(saved.compression.retry.plan.chunkBudget !== null || saved.compression.retry.exhausted)

  // Wait for bounded recovery to exhaust on its own, then verify /compact also fails cleanly while preserving coverage.
  await waitFor(() => store.load(sessionId)?.compression?.retry?.exhausted)
  saved = store.load(sessionId)
  assert.equal(saved.compression.retry.exhausted, true)
  assert.equal(saved.memory.coversThroughTurn, 1)
  const compactRes = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(compactRes.result.kind, 'error')
  assert.match(compactRes.result.text, /CONTEXT_WINDOW_EXCEEDED|prompt exceeds compressor window/)
  assert.match(compactRes.result.text, /覆盖至第 1 轮/)
  assert.match(compactRes.result.text, /保留/)

  // Next normal turn proceeds without being blocked by the exhausted Turn 2 failure and keeps Turn 1 memory.
  const callsBeforeTurn3 = compCalls.length
  host.adapter.pending.push({ kind: 'text', text: '第三轮正常回答。' })
  host.followup(handle.agent, '第三轮正常问题。')
  await handle.agent.whenIdle()
  const turn3Main = mainCalls(host).at(-1).messages.map(textOf).join('\n')
  assert.match(turn3Main, /VALID-TURN-1-MEMORY/)
  assert.match(turn3Main, /第三轮正常问题/)
  // No background probe on turn/end while the exhausted unit pauses auto-compression.
  await sleep(60)
  assert.equal(compCalls.length - callsBeforeTurn3, 0, `expected no probe while paused, got ${compCalls.length - callsBeforeTurn3}`)
  assert.equal(store.load(sessionId).memory.coversThroughTurn, 1)
})
