import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  CompressionHistoryRecorder,
  SlimHistoryService,
  SlimHistoryStore,
  summaryDigestFor,
} from '../src/compression-history.js'
import { captureEffective } from '../src/effective.js'
import { effectiveDigests, SlimStore } from '../src/store.js'
import { createHost, tempDir } from './helpers/host.mjs'

// The recorder tests only exercise storage lifecycles; production signatures
// are checked against real DSH projected history in the integration cases.
const tag = seq => 'effective-v1:' + String(seq).padStart(64, '0')
const fixtureProofs = (...seqs) => () => new Map(seqs.map(seq => [seq, tag(seq)]))

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
async function waitFor(predicate, { timeout = 5000, interval = 10 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await sleep(interval)
  }
  throw new Error('waitFor timed out')
}

function errorWithCode(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

test('compression history recorder folds waiting, retrying, and success without storing memory in the index', async () => {
  const dir = tempDir(null, 'dsh-slim-history-recorder-')
  const store = new SlimHistoryStore(dir)
  const recorder = new CompressionHistoryRecorder(store, 'session-recorder', {}, undefined, fixtureProofs(10))

  recorder.markWaiting(1, 10, 'turn', 1000)
  assert.equal(recorder.history.records[0].status, 'waiting')

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1000)
  assert.equal(recorder.history.records[0].status, 'compressing')
  assert.equal(recorder.history.records[0].attempts, 1)

  recorder.failAttempt(1, 10, errorWithCode('temporary network failure', 'NETWORK'), false,
    { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1200)
  const retrying = recorder.history.records[0]
  assert.equal(retrying.status, 'retrying')
  assert.equal(retrying.durationMs, 200)
  assert.equal(retrying.errorCode, 'NETWORK')
  assert.equal(retrying.errorMessage, 'temporary network failure')

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 2000)
  recorder.succeed(1, 10, '## 记忆\n完整结果', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 2500)
  await recorder.chain

  const loaded = store.load('session-recorder')
  assert.equal(loaded.records.length, 1)
  assert.equal(loaded.records[0].status, 'success')
  assert.equal(loaded.records[0].attempts, 2)
  assert.equal(loaded.records[0].durationMs, 700)
  assert.equal(loaded.records[0].outputChars, '## 记忆\n完整结果'.length)
  assert.equal(loaded.records[0].memoryChars, '## 记忆\n完整结果'.length)
  assert.equal(loaded.records[0].errorCode, 'NETWORK')
  assert.equal(store.readSummary('session-recorder', 10), '## 记忆\n完整结果')
  assert.doesNotMatch(readFileSync(store.indexPath('session-recorder'), 'utf8'), /完整结果/)
})

test('cold history reads show transient states as interrupted, then the next recorder persists that recovery', async () => {
  const dir = tempDir(null, 'dsh-slim-history-recovery-')
  const store = new SlimHistoryStore(dir)
  const recorder = new CompressionHistoryRecorder(store, 'session-recovery', {}, undefined, fixtureProofs(12))
  recorder.markWaiting(1, 12, 'turn', 1000)
  recorder.beginAttempt(1, 12, 'turn', { inputChars: 10 }, 1000)
  await recorder.chain

  const cold = new SlimHistoryService(dir, fixtureProofs(12))
  assert.equal(cold.records('session-recovery').records[0].status, 'interrupted')
  assert.equal(cold.overview('session-recovery').active, false)

  const recovered = new CompressionHistoryRecorder(store, 'session-recovery', {}, undefined, fixtureProofs(12))
  assert.equal(recovered.history.records[0].status, 'interrupted')
  assert.match(recovered.history.records[0].errorMessage, /DSH/)
  await recovered.chain
  assert.equal(store.load('session-recovery').records[0].status, 'interrupted')
})

test('legacy sidecars have no evidence of current visibility and cannot be displayed or fabricated', async () => {
  const dir = tempDir(null, 'dsh-slim-history-legacy-')
  await new SlimStore(dir).save('legacy-session', {
    schema: 1,
    sessionId: 'legacy-session',
    memory: {
      coversThroughTurn: 3,
      coversThroughSeq: 7,
      summary: '## 记忆\nLEGACY-MEMORY',
      historyDigest: 'legacy-digest',
      updatedAt: 123456,
      generator: { provider: 'fake', model: 'fake-1' },
    },
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  })
  const service = new SlimHistoryService(dir)
  assert.equal(service.overview('legacy-session').total, 0)
  assert.equal(service.records('legacy-session').records.length, 0)
  assert.equal(service.current('legacy-session').memory, null)
  assert.equal(new SlimHistoryService(dir, fixtureProofs(7)).current('legacy-session').memory, null)
  assert.equal(service.summary('legacy-session', 7), null)
})

test('metadata indexes stay small and full summaries are read only on demand', async () => {
  const dir = tempDir(null, 'dsh-slim-history-large-')
  const store = new SlimHistoryStore(dir)
  const records = Array.from({ length: 500 }, (_, index) => ({
    turn: 500 - index,
    seq: 1000 - index,
    historyDigest: tag(1000 - index),
    summaryDigest: summaryDigestFor(index ? String(index) : '## 记忆\nONE-SUMMARY'),
    status: 'success',
    reason: 'turn',
    updatedAt: 1000 + index,
    finishedAt: 1000 + index,
    durationMs: 25,
    attempts: 1,
    inputChars: 1000,
    outputChars: 2000,
    coversThroughTurn: 500 - index,
    coversThroughSeq: 1000 - index,
    memoryChars: 2000,
    revision: 500 - index,
  }))
  await store.saveIndex('large-session', { schema: 1, sessionId: 'large-session', revision: 500, records })
  const service = new SlimHistoryService(dir, fixtureProofs(...records.map(r => r.seq)))
  const overview = service.overview('large-session')
  const listed = service.records('large-session')
  assert.equal(overview.total, 500)
  assert.equal(listed.records.length, 500)
  assert.equal('summary' in listed.records[0], false)
  assert.equal(service.summary('large-session', 1000), null)
  await store.saveSummary('large-session', 1000, '## 记忆\nSTALE-FILE', tag(999))
  assert.equal(service.summary('large-session', 1000), null, 'a stale body at the same seq cannot be paired with a new record')
  await store.saveSummary('large-session', 1000, '## 记忆\nONE-SUMMARY', tag(1000))
  assert.equal(service.summary('large-session', 1000), '## 记忆\nONE-SUMMARY')
  assert.doesNotMatch(readFileSync(store.indexPath('large-session'), 'utf8'), /ONE-SUMMARY/)
})

test('real compression commits persist one success record and full memory per round', async t => {
  const dir = tempDir(t, 'dsh-slim-history-integration-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  let compressions = 0
  host.adapter.compressionHandler = async () => ({
    kind: 'text', text: `## 记忆\nMEMORY-${++compressions}`,
  })
  const handle = await host.ctx.agents.create({
    sessionId: 'history-integration-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })

  for (let turn = 1; turn <= 2; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `answer-${turn}` })
    host.followup(handle.agent, `question-${turn}`)
    await handle.agent.whenIdle()
    await host.waitMemory('history-integration-1', turn)
    await waitFor(() => new SlimHistoryStore(dir).load('history-integration-1')
      .records.find(record => record.turn === turn)?.status === 'success')
  }

  const store = new SlimHistoryStore(dir)
  const history = store.load('history-integration-1')
  assert.deepEqual(history.records.map(record => record.turn), [2, 1])
  for (const record of history.records) {
    assert.equal(record.status, 'success')
    assert.equal(record.attempts, 1)
    assert.ok(record.inputChars > 0)
    assert.ok(record.durationMs >= 0)
    const summary = store.readSummary('history-integration-1', record.seq)
    assert.ok(summary)
    assert.equal(record.outputChars, summary.length)
    assert.equal(record.memoryChars, summary.length)
    assert.equal(record.coversThroughTurn, record.turn)
  }
  assert.match(store.readSummary('history-integration-1', history.records[0].seq), /MEMORY-2/)
  assert.doesNotMatch(readFileSync(store.indexPath('history-integration-1'), 'utf8'), /MEMORY-/)
  assert.equal(new SlimHistoryService(dir).current('history-integration-1').memory, null, 'a closed view without a native source fails closed')
  const service = new SlimHistoryService(dir, () => effectiveDigests(captureEffective(handle.agent.session)))
  assert.match(service.current('history-integration-1').memory.summary, /MEMORY-2/)
})

test('a retry records the failure reason and still exposes the successful memory', async t => {
  const dir = tempDir(t, 'dsh-slim-history-retry-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 1, compressionRetryDelayMs: 250, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  let calls = 0
  host.adapter.compressionHandler = async () => {
    calls += 1
    if (calls === 1) {
      return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated retryable failure' } }
    }
    return { kind: 'text', text: '## 记忆\nAFTER-RETRY' }
  }
  const handle = await host.ctx.agents.create({
    sessionId: 'history-retry-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'answer' })
  host.followup(handle.agent, 'question')
  await handle.agent.whenIdle()
  await waitFor(() => new SlimHistoryStore(dir).load('history-retry-1').records[0]?.status === 'retrying')
  const retrying = new SlimHistoryStore(dir).load('history-retry-1').records[0]
  assert.equal(retrying.errorCode, 'NETWORK')
  assert.match(retrying.errorMessage, /simulated retryable failure/)
  await waitFor(() => new SlimHistoryStore(dir).load('history-retry-1').records[0]?.status === 'success')
  const record = new SlimHistoryStore(dir).load('history-retry-1').records[0]
  assert.equal(record.attempts, 2)
  assert.equal(record.errorCode, 'NETWORK')
  assert.match(record.errorMessage, /simulated retryable failure/)
  assert.equal(record.outputChars, '## 记忆\nAFTER-RETRY'.length)
  assert.equal(new SlimHistoryStore(dir).readSummary('history-retry-1', record.seq), '## 记忆\nAFTER-RETRY')
})

test('a final compression failure is visible with its reason and no fabricated output', async t => {
  const dir = tempDir(t, 'dsh-slim-history-failure-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  host.adapter.compressionHandler = async () => ({
    kind: 'error', failure: { code: 'NETWORK', message: 'simulated final compression failure' },
  })
  const handle = await host.ctx.agents.create({
    sessionId: 'history-failure-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'answer' })
  host.followup(handle.agent, 'question')
  await handle.agent.whenIdle()
  await waitFor(() => new SlimHistoryStore(dir).load('history-failure-1').records[0]?.status === 'failed')
  const record = new SlimHistoryStore(dir).load('history-failure-1').records[0]
  assert.equal(record.attempts, 1)
  assert.equal(record.errorCode, 'NETWORK')
  assert.match(record.errorMessage, /simulated final compression failure/)
  assert.equal(record.outputChars, null)
  assert.equal(new SlimHistoryStore(dir).readSummary('history-failure-1', record.seq), null)
})

async function enableHistoryRpc(host) {
  let query
  host.ctx.provide('webServer', {})
  host.ctx.provide('connection', {
    rpc: {
      handle(channel, handler) {
        assert.equal(channel, '/dsh-slim')
        query = handler
      },
    },
  })
  await host.ctx.plugin(await import('dsh-slim'))
  await waitFor(() => Boolean(query))
  return (method, payload, kind = 'owner') => query(method, payload, null, { principal: { kind } })
}

test('the host RPC serves overview, current memory, records, and summaries to the owner only', async t => {
  const dir = tempDir(t, 'dsh-slim-history-rpc-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  const query = await enableHistoryRpc(host)
  host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## 记忆\nRPC-MEMORY' })
  const handle = await host.ctx.agents.create({
    sessionId: 'history-rpc-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'answer' })
  host.followup(handle.agent, 'question')
  await handle.agent.whenIdle()
  await host.waitMemory('history-rpc-1', 1)
  await waitFor(() => new SlimHistoryStore(dir).load('history-rpc-1').records[0]?.status === 'success')

  const overview = await query('compressionOverview', { sessionId: 'history-rpc-1' })
  assert.equal(overview.ok, true)
  assert.equal(overview.value.total, 1)
  assert.equal(overview.value.active, false)
  assert.equal(overview.value.live, true)

  const records = await query('compressionRecords', { sessionId: 'history-rpc-1' })
  assert.equal(records.ok, true)
  assert.equal(records.value.records[0].status, 'success')
  assert.equal('summary' in records.value.records[0], false)

  const current = await query('compressionCurrent', { sessionId: 'history-rpc-1' })
  assert.equal(current.ok, true)
  assert.match(current.value.memory.summary, /RPC-MEMORY/)

  const summary = await query('compressionSummary', {
    sessionId: 'history-rpc-1', seq: records.value.records[0].seq,
  })
  assert.equal(summary.ok, true)
  assert.match(summary.value.summary, /RPC-MEMORY/)

  const forbidden = await query('compressionRecords', { sessionId: 'history-rpc-1' }, 'guest')
  assert.equal(forbidden.ok, false)
  const invalid = await query('compressionSummary', { sessionId: 'history-rpc-1', seq: -1 })
  assert.equal(invalid.ok, false)
})

test('the live RPC reports an in-flight round and then its persisted success without a manual refresh', async t => {
  const dir = tempDir(t, 'dsh-slim-history-live-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  const query = await enableHistoryRpc(host)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  host.adapter.compressionHandler = async () => {
    started.resolve()
    await gate.promise
    return { kind: 'text', text: '## 记忆\nLIVE-MEMORY' }
  }
  const handle = await host.ctx.agents.create({
    sessionId: 'history-live-1',
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'answer' })
  host.followup(handle.agent, 'question')
  await handle.agent.whenIdle()
  await started.promise

  const activeOverview = await query('compressionOverview', { sessionId: 'history-live-1' })
  assert.equal(activeOverview.ok, true)
  assert.equal(activeOverview.value.live, true)
  assert.equal(activeOverview.value.active, true)
  const active = await query('compressionRecords', { sessionId: 'history-live-1' })
  assert.equal(active.value.records[0].status, 'compressing')
  assert.equal(active.value.records[0].turn, 1)
  assert.equal(active.value.records[0].attempts, 1)
  assert.ok(active.value.records[0].inputChars > 0)
  assert.ok(active.value.records[0].durationMs >= 0)
  const before = await query('compressionCurrent', { sessionId: 'history-live-1' })
  assert.equal(before.value.memory, null)

  gate.resolve()
  await host.waitMemory('history-live-1', 1)
  await waitFor(async () => {
    const result = await query('compressionRecords', { sessionId: 'history-live-1' })
    return result.ok && result.value.records[0]?.status === 'success'
  })
  const doneOverview = await query('compressionOverview', { sessionId: 'history-live-1' })
  assert.equal(doneOverview.value.active, false)
  assert.ok(doneOverview.value.revision > activeOverview.value.revision)
  const done = await query('compressionRecords', { sessionId: 'history-live-1' })
  assert.equal(done.value.records[0].status, 'success')
  assert.equal(done.value.records[0].outputChars, '## 记忆\nLIVE-MEMORY'.length)
  const current = await query('compressionCurrent', { sessionId: 'history-live-1' })
  assert.match(current.value.memory.summary, /LIVE-MEMORY/)
  const summary = await query('compressionSummary', {
    sessionId: 'history-live-1', seq: done.value.records[0].seq,
  })
  assert.match(summary.value.summary, /LIVE-MEMORY/)
})
