import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, totalInputChars: 0, maxTokens: 4096, chunkCount: 1 }, 1000)
  assert.equal(recorder.history.records[0].status, 'compressing')
  assert.equal(recorder.history.records[0].attempts, 1)
  assert.equal(recorder.history.records[0].totalInputChars, null, 'compressing record must not persist totalInputChars as 0')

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

test('automatic history records keep a multi-turn range for display and failure notices', async () => {
  const dir = tempDir(null, 'dsh-slim-history-range-')
  const store = new SlimHistoryStore(dir)
  const recorder = new CompressionHistoryRecorder(store, 'session-range', {}, undefined, fixtureProofs(40))
  recorder.markWaiting(4, 40, 'turn', 1000, 'auto', { startTurn: 2, endTurn: 4 })
  assert.equal(recorder.history.records[0].startTurn, 2)
  assert.equal(recorder.history.records[0].endTurn, 4)
  recorder.beginAttempt(4, 40, 'turn', { startTurn: 2, endTurn: 4, inputChars: 100 }, 1100)
  recorder.failAttempt(4, 40, errorWithCode('group failed', 'NETWORK'), true, { kind: 'auto' }, 1200)
  await recorder.chain

  const service = new SlimHistoryService(dir, fixtureProofs(40))
  const row = service.records('session-range').records[0]
  assert.equal(row.startTurn, 2)
  assert.equal(row.endTurn, 4)
  assert.equal(row.turn, 4)
  const notice = service.failureNotice('session-range')
  assert.equal(notice.startTurn, 2)
  assert.equal(notice.endTurn, 4)
  assert.equal(notice.turn, 4)
})

test('overview currentRevision tracks the memory turn range once the success record is visible', async t => {
  const dir = tempDir(t, 'dsh-slim-history-revision-')
  const sessionId = 'session-revision'
  const seq = 4
  const proofs = fixtureProofs(seq)
  await new SlimStore(dir).save(sessionId, {
    schema: 1,
    sessionId,
    compaction: null,
    compactions: [],
    memory: {
      coversThroughTurn: 4,
      coversThroughSeq: seq,
      summary: '## 记忆\nREVISION-MEMORY',
      historyDigest: tag(seq),
      updatedAt: 1500,
      generator: { provider: 'fake', model: 'fake-1' },
    },
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  })
  const historyStore = new SlimHistoryStore(dir)
  await historyStore.saveIndex(sessionId, { schema: 1, sessionId, revision: 0, records: [] })
  const service = new SlimHistoryService(dir, proofs)
  const before = service.current(sessionId)
  const beforeOverview = service.overview(sessionId)
  assert.equal(before.memory.startTurn, null)
  assert.equal(beforeOverview.currentRevision, before.revision)

  // The success record reaches the index slightly after the memory state (the commit race).
  await historyStore.saveIndex(sessionId, {
    schema: 1,
    sessionId,
    revision: 1,
    records: [{
      turn: 4,
      seq,
      startTurn: 2,
      endTurn: 4,
      status: 'success',
      reason: 'turn',
      historyDigest: tag(seq),
      updatedAt: 1500,
      finishedAt: 1500,
      coversThroughTurn: 4,
      coversThroughSeq: seq,
      revision: 1,
    }],
  })
  const after = service.current(sessionId)
  const afterOverview = service.overview(sessionId)
  assert.equal(after.memory.startTurn, 2)
  assert.equal(after.memory.endTurn, 4)
  assert.equal(afterOverview.currentRevision, after.revision)
  assert.notEqual(afterOverview.currentRevision, beforeOverview.currentRevision,
    'the memory range must change the revision so polling refreshes the compression tab')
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
  await host.ctx.plugin(await import('dsh-essence'))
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
  assert.equal(active.value.records[0].totalInputChars, null, 'in-flight compressing record keeps totalInputChars null until completed')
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
  assert.ok(done.value.records[0].totalInputChars > 0)
  assert.equal(done.value.records[0].outputChars, '## 记忆\nLIVE-MEMORY'.length)
  const current = await query('compressionCurrent', { sessionId: 'history-live-1' })
  assert.match(current.value.memory.summary, /LIVE-MEMORY/)
  const summary = await query('compressionSummary', {
    sessionId: 'history-live-1', seq: done.value.records[0].seq,
  })
  assert.match(summary.value.summary, /LIVE-MEMORY/)
})

test('recorder handoff during in-flight success write preserves success and fences stale old writes', async t => {
  const dir = tempDir(t, 'dsh-slim-history-handoff-')
  const store = new SlimHistoryStore(dir)
  const digests = new Map([[4, 'effective-v1:handoff-4']])
  const rec1 = new CompressionHistoryRecorder(store, 'sess-handoff', {}, () => null, () => digests)
  rec1.beginAttempt(1, 4, 'turn', { inputChars: 200, chunkCount: 1 }, 1000)
  await rec1.chain
  assert.equal(store.load('sess-handoff').records[0].status, 'compressing')

  // rec1 records success (async write still in flight), then immediately hands off to rec2.
  rec1.succeed(1, 4, '## 记忆\nHANDOFF-SUCCESS-1', { inputChars: 200, chunkCount: 1, generator: { provider: 'fake', model: 'm' } }, 1200)
  rec1.dispose()
  const rec2 = new CompressionHistoryRecorder(store, 'sess-handoff', {}, () => null, () => digests)
  assert.equal(rec2.history.records[0].status, 'success', 'handoff must not downgrade in-flight success to interrupted')
  // Disposed old recorder must ignore any further mutations.
  rec1.cancel(1, 4, 'late cancel', 1300)
  await Promise.all([rec1.chain, rec2.chain])

  const persisted = store.load('sess-handoff')
  assert.equal(persisted.records[0].status, 'success')
  assert.equal(store.readSummary('sess-handoff', 4, 'effective-v1:handoff-4'), '## 记忆\nHANDOFF-SUCCESS-1')
  rec2.dispose()
})

test('recorder recovery promotes a transient record to success when main memory already committed that turn', async t => {
  const dir = tempDir(t, 'dsh-slim-history-promote-')
  const store = new SlimHistoryStore(dir)
  const digests = new Map([[4, 'effective-v1:promote-4']])
  const rec1 = new CompressionHistoryRecorder(store, 'sess-promote', {}, () => null, () => digests)
  rec1.beginAttempt(1, 4, 'turn', { inputChars: 150, chunkCount: 1 }, 1000)
  await rec1.chain
  rec1.dispose()

  const committedMemory = {
    coversThroughTurn: 1,
    coversThroughSeq: 4,
    summary: '## 记忆\nALREADY-COMMITTED',
    historyDigest: 'effective-v1:promote-4',
    updatedAt: 1500,
    generator: { provider: 'fake', model: 'm' },
  }
  const rec2 = new CompressionHistoryRecorder(store, 'sess-promote', {}, () => committedMemory, () => digests)
  await rec2.chain
  assert.equal(rec2.history.records[0].status, 'success')
  assert.equal(store.load('sess-promote').records[0].status, 'success')
  assert.equal(store.readSummary('sess-promote', 4, 'effective-v1:promote-4'), '## 记忆\nALREADY-COMMITTED')
  rec2.dispose()
})

test('SlimStore serializes concurrent cross-instance saves per session and fences disposed old writers', async t => {
  const dir = tempDir(t, 'dsh-slim-store-handoff-')
  const store1 = new SlimStore(dir)
  const store2 = new SlimStore(dir)
  const sessionId = 'sess-store-handoff'
  let oldAlive = true
  const oldState = {
    schema: 1, sessionId,
    memory: { coversThroughTurn: 1, coversThroughSeq: 4, summary: '## 记忆\nOLD-1', historyDigest: 'effective-v1:d1', updatedAt: 100, generator: { provider: 'fake', model: 'm' } },
    archive: null, spill: null, compression: { last: null, retry: null },
  }
  const newState = {
    schema: 1, sessionId,
    memory: { coversThroughTurn: 2, coversThroughSeq: 8, summary: '## 记忆\nNEW-2', historyDigest: 'effective-v1:d2', updatedAt: 200, generator: { provider: 'fake', model: 'm' } },
    archive: null, spill: null, compression: { last: null, retry: null },
  }
  const firstWrite = store1.save(sessionId, oldState, () => oldAlive)
  oldAlive = false
  const secondWrite = store2.save(sessionId, newState, () => true)
  const [firstPublished, secondPublished] = await Promise.all([firstWrite, secondWrite])
  assert.equal(firstPublished, false)
  assert.equal(secondPublished, true)
  assert.equal(store2.load(sessionId).memory.coversThroughTurn, 2)
  assert.equal(store2.load(sessionId).memory.summary, '## 记忆\nNEW-2')
})

test('SlimHistoryService distinguishes active vs auto summaries and enforces one-time failure notices', async () => {
  const dir = tempDir(null, 'dsh-slim-active-and-notice-')
  const store = new SlimHistoryStore(dir)
  const proofs = fixtureProofs(10, 20)
  let currentMemory = null
  let currentCompaction = null
  const recorder = new CompressionHistoryRecorder(
    store,
    'session-notice',
    {},
    () => currentMemory,
    proofs,
    () => currentCompaction,
  )
  const service = new SlimHistoryService(dir, proofs)
  service.registerLive('session-notice', { snapshot: () => recorder.snapshot() })

  // Turn 1 auto-compression succeeds, then active compaction at same seq succeeds
  recorder.beginAttempt(1, 10, 'turn', { kind: 'auto', inputChars: 100 }, 1000)
  currentMemory = { coversThroughTurn: 1, coversThroughSeq: 10, summary: '## 记忆\nAUTO-1', historyDigest: tag(10), updatedAt: 1100 }
  recorder.succeed(1, 10, '## 记忆\nAUTO-1', { kind: 'auto', inputChars: 100 }, 1100)

  recorder.beginAttempt(1, 10, 'active', { kind: 'active', inputChars: 150 }, 1200)
  currentCompaction = { coversThroughTurn: 1, coversThroughSeq: 10, summary: '## 历史摘要\nACTIVE-1', historyDigest: tag(10), updatedAt: 1300 }
  currentMemory = null
  recorder.succeed(1, 10, '## 历史摘要\nACTIVE-1', { kind: 'active', inputChars: 150 }, 1300)
  await recorder.chain

  assert.equal(service.records('session-notice').records.length, 2)
  assert.equal(service.summary('session-notice', 10, 'auto'), '## 记忆\nAUTO-1')
  assert.equal(service.summary('session-notice', 10, 'active'), '## 历史摘要\nACTIVE-1')
  assert.equal(service.current('session-notice').compaction.summary, '## 历史摘要\nACTIVE-1')
  assert.equal(service.current('session-notice').memory, null)

  // Turn 2 auto-compression fails -> failureNotice returns once, then hides after dismissal
  recorder.beginAttempt(2, 20, 'turn', { kind: 'auto', inputChars: 200 }, 2000)
  recorder.failAttempt(2, 20, errorWithCode('context overflow', 'CONTEXT_WINDOW_EXCEEDED'), true, { kind: 'auto' }, 2100)
  const notice = service.failureNotice('session-notice')
  assert.ok(notice)
  assert.equal(notice.turn, 2)
  assert.equal(notice.errorCode, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(notice.coveredThroughTurn, 1)

  service.dismissNotice('session-notice', notice.id)
  assert.equal(service.failureNotice('session-notice'), null)
})

test('recordActiveSegment persists real startedAt, durationMs, attempts, char totals, and token fields with safe fallbacks', async t => {
  const dir = tempDir(t, 'dsh-slim-active-segment-stats-')
  const store = new SlimHistoryStore(dir)
  const proofs = fixtureProofs(10, 20)
  const recorder = new CompressionHistoryRecorder(store, 'sess-seg-stats', {}, () => null, proofs)

  recorder.recordActiveSegment({
    segmentId: 'seg:real',
    startTurn: 1,
    endTurn: 1,
    startSeq: 10,
    endSeq: 10,
    mode: 'partial',
    generation: 1,
    summary: 'ACTIVE-SEG-SUMMARY',
    startedAt: 1000,
    durationMs: 420,
    attempts: 2,
    inputChars: 500,
    totalInputChars: 980,
    totalOutputChars: 18,
    inputTokens: 120,
    outputTokens: 30,
    cacheReadTokens: 45,
    maxTokens: 4096,
    generator: { provider: 'fake', model: 'fake-1' },
  }, 1420)

  recorder.recordActiveSegment({
    segmentId: 'seg:fallback',
    startTurn: 2,
    endTurn: 2,
    startSeq: 20,
    endSeq: 20,
    mode: 'partial',
    generation: 1,
    summary: 'LEGACY-FALLBACK-SEG',
    inputChars: 200,
  }, 2000)
  await recorder.chain

  const loaded = store.load('sess-seg-stats')
  const real = loaded.records.find(r => r.recordId === 'seg:real')
  assert.equal(real.startedAt, 1000)
  assert.equal(real.finishedAt, 1420)
  assert.equal(real.durationMs, 420)
  assert.equal(real.attempts, 2)
  assert.equal(real.totalInputChars, 980)
  assert.equal(real.totalOutputChars, 18)
  assert.equal(real.inputTokens, 120)
  assert.equal(real.outputTokens, 30)
  assert.equal(real.cacheReadTokens, 45)

  const fb = loaded.records.find(r => r.recordId === 'seg:fallback')
  assert.equal(fb.startedAt, 2000)
  assert.equal(fb.durationMs, 0)
  assert.equal(fb.attempts, 1)
  assert.equal(fb.totalInputChars, null)
  assert.equal(fb.totalOutputChars, null)
  assert.equal(fb.inputTokens, null)
  assert.equal(fb.outputTokens, null)
  assert.equal(fb.cacheReadTokens, null)
})

test('compressionContext RPC is owner-only, matches buildSlimMessages order, omits huge deferred tool outputs, and reports cold sessions honestly', async t => {
  const dir = tempDir(t, 'dsh-slim-context-rpc-')
  const sessionId = 'history-context-1'
  const echoTool = {
    name: 'echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => `echo:${args.text}`,
  }
  const host = await createHost({
    slimConfig: {
      storageDir: dir,
      mode: 'standard',
      compressionDelayTurns: 1,
      compressionRetries: 0,
      compressionRetryDelayMs: 1,
      catchupBackoffMs: 60000,
    },
    extraTools: [echoTool],
  })
  t.after(async () => { await host.dispose() })
  host.ctx.provide('dshHomePath', (...parts) => join(dir, '_dsh_home', ...parts))
  const query = await enableHistoryRpc(host)
  host.ctx.get('slimSettings')?.update({ compressionDelayTurns: 1 })
  const { textOf } = await import('../src/events.js')

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'CONTEXT-ACTIVE-SEG-T1' }
    }
    return { kind: 'text', text: '## 记忆\nCONTEXT-AUTO-MEM-T2' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  // Turn 1 (will be active-compacted), Turn 2 (will be auto-compressed slim-round),
  // Turn 3 (deferred with huge tool output that must NOT leak full text over RPC)
  const hugeOutput = 'DEFERRED-HUGE-TOOL-SECRET-'.repeat(120)
  for (let turn = 1; turn <= 3; turn += 1) {
    if (turn === 3) {
      host.adapter.pending.push(
        { kind: 'tool-call', calls: [{ name: 'echo', args: { text: hugeOutput }, id: 't3-huge' }] },
        { kind: 'text', text: 'answer-3' },
      )
    } else {
      host.adapter.pending.push({ kind: 'text', text: `answer-${turn}` })
    }
    host.followup(handle.agent, `question-${turn}`)
    await handle.agent.whenIdle()
    if (turn === 2) await host.waitMemory(sessionId, 1)
    if (turn === 3) await host.waitMemory(sessionId, 2)
  }

  // Active compact Turn 1 via bridge
  const bridge = host.ctx.get('slimCompactBridge')?.get(sessionId)
  assert.ok(bridge)
  const ruler = bridge.inspect()
  const preview = bridge.generate({ groups: [{ id: 'g1', itemIds: [ruler.items[0].id] }] })
  await waitFor(() => bridge.progress(preview.previewId).status === 'ready')
  await bridge.commit({ previewId: preview.previewId, selectedGroupIds: ['g1'] })

  // Check compressionContext RIGHT NOW while Turn 3 (huge tool output) is deferred
  const ctxAtT3 = await query('compressionContext', { sessionId })
  assert.equal(ctxAtT3.ok, true)
  const defT3 = ctxAtT3.value.items.find(i => i.kind === 'deferred-round' && i.turn === 3)
  assert.ok(defT3, 'Turn 3 must be reported as deferred-round before Turn 4 closes')
  assert.equal('text' in defT3, false)
  assert.equal('messages' in defT3, false)
  assert.equal(defT3.preview, 'question-3')
  assert.equal(defT3.reason, 'delay-protect')
  assert.ok(defT3.toolCallCount >= 1)
  assert.ok(defT3.totalChars > hugeOutput.length)
  assert.doesNotMatch(JSON.stringify(ctxAtT3.value), /DEFERRED-HUGE-TOOL-SECRET/)

  // Trigger one more main call to inspect exact outgoing messages order
  host.adapter.pending.push({ kind: 'text', text: 'answer-4' })
  host.followup(handle.agent, 'question-4')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 3)
  const lastMain = host.adapter.calls.filter(c => c.purpose !== 'compaction').at(-1)
  const joinedMain = lastMain.messages.map(textOf).join('\n')

  // Owner-only access check
  const guestRes = await query('compressionContext', { sessionId }, 'guest')
  assert.equal(guestRes.ok, false)
  assert.equal(guestRes.error.code, 'forbidden')
  const missingId = await query('compressionContext', {})
  assert.equal(missingId.ok, false)
  assert.equal(missingId.error.code, 'invalid-request')

  const ctxRes = await query('compressionContext', { sessionId })
  assert.equal(ctxRes.ok, true)
  const ctxVal = ctxRes.value
  assert.equal(ctxVal.live, true)
  assert.equal(ctxVal.mode, 'standard')
  assert.equal(ctxVal.presetLabel, 'Essence-标准')
  assert.equal(ctxVal.compressionDelayTurns, 1)
  assert.ok(ctxVal.header && typeof ctxVal.header.totalChars === 'number')
  assert.ok(typeof ctxVal.revision === 'string' && ctxVal.revision.length > 0)

  // Verify chronological kinds and strict order parity with buildSlimMessages at the same snapshot
  const { buildSlimMessages } = await import('../src/context.js')
  const liveSnap = captureEffective(handle.agent.session)
  const savedState = new SlimStore(dir).load(sessionId)
  const projectedNow = buildSlimMessages({ view: liveSnap, state: savedState, sessionId, mode: 'standard' }).map(textOf).join('\n\n')

  const kinds = ctxVal.items.map(i => i.kind)
  assert.ok(kinds.includes('active-compaction'), `kinds=${kinds}`)
  assert.ok(kinds.includes('slim-round'), `kinds=${kinds}`)
  assert.ok(kinds.includes('auto-memory'), `kinds=${kinds}`)
  assert.ok(kinds.includes('deferred-round'), `kinds=${kinds}`)

  const idxActive = kinds.indexOf('active-compaction')
  const idxSlim = kinds.indexOf('slim-round')
  const idxMem = kinds.indexOf('auto-memory')
  const idxDef = kinds.indexOf('deferred-round')
  assert.ok(idxActive < idxSlim && idxSlim < idxMem && idxMem < idxDef,
    `expected active < slim < memory < deferred, got ${kinds.join(' -> ')}`)

  // Verify exact sent text matches buildSlimMessages output at the same state
  const activeItem = ctxVal.items[idxActive]
  const slimItem = ctxVal.items[idxSlim]
  const memItem = ctxVal.items[idxMem]
  const defItem = ctxVal.items[idxDef]
  assert.match(activeItem.text, /CONTEXT-ACTIVE-SEG-T1/)
  assert.match(slimItem.text, /\[第 2 轮 · 工具调用 0 次\]/)
  assert.match(memItem.text, /CONTEXT-AUTO-MEM-T2/)

  const posActive = projectedNow.indexOf(activeItem.text)
  const posSlim = projectedNow.indexOf(slimItem.text)
  const posMem = projectedNow.indexOf(memItem.text)
  const posDef = projectedNow.indexOf(defItem.preview)
  assert.ok(posActive >= 0 && posActive < posSlim && posSlim < posMem && posMem < posDef,
    `RPC item order must match exact buildSlimMessages output order (pos=${[posActive, posSlim, posMem, posDef]})`)

  // Also verify Turn 4's actual outgoing main request had active < slim < auto-memory < deferred Turn 3
  const mainPosActive = joinedMain.indexOf('CONTEXT-ACTIVE-SEG-T1')
  const mainPosSlim = joinedMain.indexOf('[第 2 轮 · 工具调用 0 次]')
  const mainPosMem = joinedMain.indexOf('CONTEXT-AUTO-MEM-T2')
  const mainPosDef = joinedMain.indexOf('question-3')
  assert.ok(mainPosActive >= 0 && mainPosActive < mainPosSlim && mainPosSlim < mainPosMem && mainPosMem < mainPosDef,
    'main request order must match active < slim < memory < deferred')

  assert.equal('text' in defItem, false)
  assert.equal('messages' in defItem, false)
  assert.doesNotMatch(JSON.stringify(ctxVal), /DEFERRED-HUGE-TOOL-SECRET/)

  // Verify cold session honestly returns live: false with empty items and no fabricated history
  const coldWithDigests = new SlimHistoryService(
    dir,
    () => effectiveDigests(liveSnap.transcript),
    () => liveSnap.transcript,
  )
  const coldValidated = coldWithDigests.context(sessionId)
  assert.equal(coldValidated.live, false)
  assert.deepEqual(coldValidated.items, [])
  assert.equal(coldValidated.header, null)
  assert.equal(coldValidated.compactions.length, 1)
  assert.match(coldValidated.compactions[0].summary, /CONTEXT-ACTIVE-SEG-T1/)

  await handle.dispose()
  await waitFor(() => host.ctx.get('slimHistory').context(sessionId).live === false)
  const coldRes = await query('compressionContext', { sessionId })
  assert.equal(coldRes.ok, true)
  assert.equal(coldRes.value.live, false)
  assert.deepEqual(coldRes.value.items, [])
  assert.equal(coldRes.value.header, null)
})
