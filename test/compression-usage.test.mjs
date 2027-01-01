import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { tempDir, toolCallChunks } from './helpers/host.mjs'
import { appendOnlySession, proofsFor } from './helpers/memory-fixture.mjs'
import {
  CompressionHistoryRecorder,
  SlimHistoryService,
  SlimHistoryStore,
  normalizeHistory,
} from '../src/compression-history.js'
import { collectStreamText, maybeStartCatchup } from '../src/compression.js'
import { makeController, normalizeState } from '../src/controller.js'
import { normalizeConfig } from '../src/index.js'
import { collectMemoryStream, MEMORY_EDIT_TOOLS_JSON_CHARS } from '../src/memory-editor.js'
import {
  DEFAULT_SLIM_SETTINGS,
  SlimSettingsStore,
  normalizeSlimSettings,
} from '../src/settings.js'
import {
  billedInputTokens,
  bucketsFromProviderUsage,
  bucketsFromRecord,
  cacheHitPercentText,
  mergeTokenUsage,
  summarizeCompressionUsage,
  totalUsageTokens,
} from '../src/usage.js'

// ---------------------------------------------------------------------------
// Bucket口径: disjoint buckets, host cache-hit rounding, legacy records
// ---------------------------------------------------------------------------
test('usage buckets: provider usage is disjoint and invalid counts become zero', () => {
  assert.deepEqual(
    bucketsFromProviderUsage({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 10 }),
    { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 10, outputTokens: 40 },
  )
  assert.deepEqual(
    bucketsFromProviderUsage({ inputTokens: -1, outputTokens: Number.NaN, cacheReadTokens: 1.5, cacheWriteTokens: 'x' }),
    { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  )
  assert.deepEqual(bucketsFromProviderUsage(undefined), {
    uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
  })
})

test('usage buckets: legacy records without cacheWriteTokens summarize without NaN or negatives', () => {
  const legacy = { inputTokens: 120, outputTokens: 40, cacheReadTokens: 10 }
  assert.deepEqual(bucketsFromRecord(legacy), {
    uncachedInputTokens: 120, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 40,
  })
  assert.deepEqual(bucketsFromRecord({ inputTokens: null, outputTokens: null, cacheReadTokens: null }), {
    uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
  })
  const totals = summarizeCompressionUsage([
    legacy,
    { inputTokens: -5, outputTokens: Number.NaN, cacheReadTokens: 20, cacheWriteTokens: 3 },
    null,
  ], [
    { uncachedInputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 3 },
  ])
  assert.deepEqual(totals, {
    uncachedInputTokens: 127, cacheReadTokens: 32, cacheWriteTokens: 4, outputTokens: 43, totalTokens: 206,
  })
  assert.equal(billedInputTokens(totals), 163)
  assert.equal(totalUsageTokens(totals), 206)
})

test('usage merge and cache-hit percent match the native UsagePill formulas', () => {
  const main = { uncachedInputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 500 }
  const comp = { uncachedInputTokens: 200, cacheReadTokens: 1800, cacheWriteTokens: 100, outputTokens: 300 }
  const merged = mergeTokenUsage(main, comp)
  assert.deepEqual(merged, { uncachedInputTokens: 1200, cacheReadTokens: 9800, cacheWriteTokens: 100, outputTokens: 800 })
  assert.equal(totalUsageTokens(merged), 11900)
  assert.equal(cacheHitPercentText(merged), '88')
  assert.equal(cacheHitPercentText({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 9 }), null)
  assert.equal(cacheHitPercentText({ uncachedInputTokens: 0, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 0 }), '100')
  assert.equal(cacheHitPercentText({ uncachedInputTokens: 1, cacheReadTokens: 999, cacheWriteTokens: 0, outputTokens: 0 }), '99.9')
  assert.equal(cacheHitPercentText({ uncachedInputTokens: 1, cacheReadTokens: 1999, cacheWriteTokens: 0, outputTokens: 0 }), '99.95')
  assert.equal(cacheHitPercentText({ uncachedInputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 0 }), '33')
  assert.deepEqual(mergeTokenUsage(undefined, undefined), {
    uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
  })
})

// ---------------------------------------------------------------------------
// Settings: includeCompactionInUsage defaults on, persists, validates
// ---------------------------------------------------------------------------
test('settings: includeCompactionInUsage defaults to true and persists through the store', t => {
  assert.equal(DEFAULT_SLIM_SETTINGS.includeCompactionInUsage, true)
  assert.equal(normalizeSlimSettings({}).includeCompactionInUsage, true)
  assert.equal(normalizeSlimSettings({ includeCompactionInUsage: false }).includeCompactionInUsage, false)
  assert.equal(normalizeSlimSettings({ includeCompactionInUsage: 'yes' }).includeCompactionInUsage, true)

  const dir = tempDir(t, 'dsh-slim-usage-settings-')
  const filePath = join(dir, 'settings.json')
  const store = new SlimSettingsStore(filePath)
  assert.equal(store.get().includeCompactionInUsage, true)
  assert.equal(store.update({ includeCompactionInUsage: 'no' }).changed, false)
  assert.equal(store.update({ includeCompactionInUsage: false }).changed, true)
  assert.equal(store.update({ includeCompactionInUsage: false }).changed, false)
  assert.equal(new SlimSettingsStore(filePath).get().includeCompactionInUsage, false)
  assert.equal(store.update({ includeCompactionInUsage: true }).changed, true)
  assert.equal(new SlimSettingsStore(filePath).get().includeCompactionInUsage, true)
})

// ---------------------------------------------------------------------------
// Stream collection: last usage chunk wins per stream, cacheWrite captured
// ---------------------------------------------------------------------------
async function* fakeStream(chunks) {
  for (const chunk of chunks) yield chunk
}

test('collectMemoryStream: only the last usage chunk counts and cacheWriteTokens is captured', async () => {
  const usageOut = {}
  const result = await collectMemoryStream(fakeStream([
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 } },
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'hi' },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 7 } },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]), undefined, usageOut)
  assert.equal(result.text, 'hi')
  assert.equal(result.inputTokens, 20)
  assert.equal(result.outputTokens, 9)
  assert.equal(result.cacheReadTokens, 4)
  assert.equal(result.cacheWriteTokens, 7)
  assert.deepEqual(usageOut.inputTokens, 20)
  assert.equal(usageOut.cacheWriteTokens, 7)
})

test('collectStreamText: only the last usage chunk counts and cacheWriteTokens is captured', async () => {
  const usageOut = {}
  const text = await collectStreamText(fakeStream([
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 } },
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text: 'summary' },
    { type: 'usage', usage: { inputTokens: 30, outputTokens: 11, cacheReadTokens: 6, cacheWriteTokens: 8 } },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'summary' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]), undefined, usageOut)
  assert.equal(text, 'summary')
  assert.equal(usageOut.inputTokens, 30)
  assert.equal(usageOut.outputTokens, 11)
  assert.equal(usageOut.cacheReadTokens, 6)
  assert.equal(usageOut.cacheWriteTokens, 8)
})

// ---------------------------------------------------------------------------
// Recorder + service: records and ledger events fold into one session total
// ---------------------------------------------------------------------------
test('history: compressionUsage sums success, failed-attempt tokens, and ledger events', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-history-')
  const store = new SlimHistoryStore(dir)
  const digests = () => new Map([[10, 'effective-v1:test-10'], [11, 'effective-v1:test-11']])
  const rec = new CompressionHistoryRecorder(store, 'sess-usage', { warn() {} }, undefined, digests)

  rec.markWaiting(1, 10, 'turn', 1000)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom'), { code: 'UPSTREAM' }), true, {
    inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5,
  }, 1100)

  rec.markWaiting(2, 11, 'turn', 1200)
  rec.beginAttempt(2, 11, 'turn', { inputChars: 100 }, 1200)
  rec.succeed(2, 11, '## Memory\nkept', {
    inputTokens: 50, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 7,
  }, 1300)

  assert.equal(rec.addUsageEvent({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 }), true)
  assert.equal(rec.addUsageEvent({ inputTokens: 0, outputTokens: 0 }), false)
  await rec.chain

  const failed = rec.history.records.find(r => r.seq === 10)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.cacheWriteTokens, 5)
  assert.equal(rec.history.usageEvents.length, 1)

  const service = new SlimHistoryService(dir, () => digests(), () => null)
  const unregister = service.registerLive('sess-usage', rec)
  const live = service.compressionUsage('sess-usage')
  assert.equal(live.uncachedInputTokens, 157)
  assert.equal(live.cacheReadTokens, 42)
  assert.equal(live.cacheWriteTokens, 13)
  assert.equal(live.outputTokens, 63)
  assert.equal(live.totalTokens, 275)
  assert.ok(typeof live.revision === 'string' && live.revision.length > 0)
  unregister()

  const cold = service.compressionUsage('sess-usage')
  assert.equal(cold.totalTokens, 275)
  assert.equal(cold.cacheWriteTokens, 13)

  const loaded = new SlimHistoryStore(dir).load('sess-usage')
  assert.equal(loaded.usageEvents.length, 1)
  assert.equal(loaded.usageEvents[0].cacheWriteTokens, 1)
  assert.equal(loaded.records.find(r => r.seq === 11).cacheWriteTokens, 7)

  // A pre-feature index (no cacheWriteTokens, no usageEvents) still loads.
  const legacy = normalizeHistory({
    schema: 1, sessionId: 'sess-usage', revision: 1,
    records: [{
      turn: 3, seq: 12, status: 'success', kind: 'auto', historyDigest: 'effective-v1:test-12',
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, revision: 1,
    }],
  }, 'sess-usage')
  assert.equal(legacy.records[0].cacheWriteTokens, null)
  assert.deepEqual(legacy.usageEvents, [])
  assert.equal(summarizeCompressionUsage(legacy.records, legacy.usageEvents).totalTokens, 16)
  rec.dispose()
})

// ---------------------------------------------------------------------------
// Issue #20: same group across triggers accumulates; one run never double-counts
// ---------------------------------------------------------------------------
test('history #20: single run retries report per-attempt deltas without double-counting', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-delta-')
  const store = new SlimHistoryStore(dir)
  const digests = () => new Map([[10, 'effective-v1:test-10']])
  const rec = new CompressionHistoryRecorder(store, 'sess-delta', { warn() {} }, undefined, digests)

  rec.markWaiting(1, 10, 'turn', 1000)
  // Attempt 1 of run 1 fails after consuming delta A (caller reports delta only).
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom-1'), { code: 'UPSTREAM' }), false, {
    accumulateUsage: true, totalInputChars: 500, totalOutputChars: 80,
    inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5,
  }, 1100)
  // Attempt 2 succeeds consuming delta B. Reporting the run cumulative
  // (A+B) here would double-count A; the delta protocol reports B only.
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1200)
  rec.succeed(1, 10, '## Memory\nkept', {
    accumulateUsage: true, totalInputChars: 300, totalOutputChars: 60,
    inputTokens: 50, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 7,
  }, 1300)
  await rec.chain

  const record = rec.history.records.find(r => r.seq === 10)
  assert.equal(record.status, 'success')
  assert.equal(record.totalInputChars, 800)
  assert.equal(record.totalOutputChars, 140)
  assert.equal(record.inputTokens, 150)
  assert.equal(record.outputTokens, 60)
  assert.equal(record.cacheReadTokens, 40)
  assert.equal(record.cacheWriteTokens, 12)
  rec.dispose()
})

test('history #20: cross-trigger retries accumulate onto the failed record, including identical errors', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-cross-')
  const store = new SlimHistoryStore(dir)
  const digests = () => new Map([[10, 'effective-v1:test-10']])
  const rec = new CompressionHistoryRecorder(store, 'sess-cross', { warn() {} }, undefined, digests)
  const service = new SlimHistoryService(dir, () => digests(), () => null)
  const unregister = service.registerLive('sess-cross', rec)

  // Run 1 fails finally after consuming A.
  rec.markWaiting(1, 10, 'turn', 1000)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom'), { code: 'UPSTREAM' }), true, {
    accumulateUsage: true, totalInputChars: 500, totalOutputChars: 80,
    inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5,
  }, 1100)
  assert.equal(service.compressionUsage('sess-cross').totalTokens, 155)

  // Run 2 (later trigger) fails again with the identical error after consuming B.
  rec.beginAttempt(1, 10, 'catch-up', { inputChars: 100 }, 2000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom'), { code: 'UPSTREAM' }), true, {
    accumulateUsage: true, totalInputChars: 200, totalOutputChars: 40,
    inputTokens: 30, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3,
  }, 2100)
  let record = rec.history.records.find(r => r.seq === 10)
  assert.equal(record.totalInputChars, 700)
  assert.equal(record.inputTokens, 130)
  assert.equal(record.cacheWriteTokens, 8)
  assert.equal(service.compressionUsage('sess-cross').totalTokens, 218)

  // Run 3 succeeds after consuming C; totals are A+B+C everywhere.
  rec.beginAttempt(1, 10, 'catch-up', { inputChars: 100 }, 3000)
  rec.succeed(1, 10, '## Memory\nkept', {
    accumulateUsage: true, totalInputChars: 100, totalOutputChars: 20,
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 1,
  }, 3100)
  await rec.chain
  record = rec.history.records.find(r => r.seq === 10)
  assert.equal(record.status, 'success')
  assert.equal(record.totalInputChars, 800)
  assert.equal(record.totalOutputChars, 140)
  assert.equal(record.inputTokens, 140)
  assert.equal(record.outputTokens, 55)
  assert.equal(record.cacheReadTokens, 31)
  assert.equal(record.cacheWriteTokens, 9)
  const usage = service.compressionUsage('sess-cross')
  assert.equal(usage.uncachedInputTokens, 140)
  assert.equal(usage.outputTokens, 55)
  assert.equal(usage.cacheReadTokens, 31)
  assert.equal(usage.cacheWriteTokens, 9)
  assert.equal(usage.totalTokens, 235)

  // Cold read from disk agrees (no double-count after reload).
  unregister()
  assert.equal(service.compressionUsage('sess-cross').totalTokens, 235)
  rec.dispose()
})

test('history #20: legacy callers without accumulateUsage keep replace semantics', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-legacy-')
  const store = new SlimHistoryStore(dir)
  const digests = () => new Map([[10, 'effective-v1:test-10']])
  const rec = new CompressionHistoryRecorder(store, 'sess-legacy', { warn() {} }, undefined, digests)
  rec.markWaiting(1, 10, 'turn', 1000)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom'), { code: 'UPSTREAM' }), true, {
    totalInputChars: 500, inputTokens: 100,
  }, 1100)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 2000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom-2'), { code: 'UPSTREAM' }), true, {
    totalInputChars: 200, inputTokens: 30,
  }, 2100)
  const record = rec.history.records.find(r => r.seq === 10)
  assert.equal(record.totalInputChars, 200)
  assert.equal(record.inputTokens, 30)
  rec.dispose()
})

test('history #20: cancel accumulates observed chars and token buckets onto earlier attempts', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-cancel-')
  const store = new SlimHistoryStore(dir)
  const digests = () => new Map([[10, 'effective-v1:test-10']])
  const rec = new CompressionHistoryRecorder(store, 'sess-cancel', { warn() {} }, undefined, digests)
  rec.markWaiting(1, 10, 'turn', 1000)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 1000)
  rec.failAttempt(1, 10, Object.assign(new Error('boom'), { code: 'UPSTREAM' }), true, {
    accumulateUsage: true, totalInputChars: 500, totalOutputChars: 80,
    inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5,
  }, 1100)
  rec.beginAttempt(1, 10, 'turn', { inputChars: 100 }, 2000)
  rec.cancel(1, 10, '已取消', 2100, 'auto', {
    accumulateUsage: true, totalInputChars: 300, totalOutputChars: 20,
    inputTokens: 30, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 3,
  })
  const record = rec.history.records.find(r => r.seq === 10)
  assert.equal(record.status, 'cancelled')
  assert.equal(record.totalInputChars, 800)
  assert.equal(record.totalOutputChars, 100)
  assert.equal(record.inputTokens, 130)
  assert.equal(record.outputTokens, 50)
  assert.equal(record.cacheReadTokens, 30)
  assert.equal(record.cacheWriteTokens, 8)
  rec.dispose()
})

function usageCompressionFixture(dir, responses, overrides = {}) {
  const events = []
  const calls = []
  const session = appendOnlySession(events, 'sess-20-e2e')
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
  const config = normalizeConfig({
    compressionRetryDelayMs: 0,
    summaryMaxTokens: 4096,
    compressionMaxOutputTokens: 16384,
    catchupBackoffMs: 0,
    ...overrides,
  })
  const ctl = makeController({
    session, config, logger: { info() {}, warn() {} }, store,
    state: normalizeState(null, session.id, events, null, proofsFor(events)),
  })
  ctl.ctx = {
    llm: {
      resolveModelInfo: async () => ({ context: { contextWindow: 1000000 } }),
      async *stream(request) {
        calls.push(request)
        const chunks = responses[calls.length - 1]
        if (!chunks) throw new Error(`unexpected compression call ${calls.length}`)
        for (const chunk of chunks) yield chunk
      },
    },
    get() { return undefined },
  }
  ctl.history = new CompressionHistoryRecorder(
    new SlimHistoryStore(dir), session.id, { warn() {} },
    () => ctl.state.memory, () => ctl.digests(), () => ctl.state.compaction,
    () => ctl.state.compactions ?? [], () => ctl.view().transcript,
  )
  return { ctl, appendTurn, calls, events, persisted: () => persisted }
}

test('e2e #20: auto-compression retries within one run and a later trigger accumulate exact usage without double-counting', async t => {
  const dir = tempDir(t, 'dsh-slim-usage-e2e-')
  const content = '## Memory\nKEPT'
  const writeArgs = JSON.stringify({ content })
  const successChunks = [
    ...toolCallChunks([
      { id: 'w-20', name: 'write', args: { content } },
      { id: 'f-20', name: 'finish_memory', args: {} },
    ]).filter(chunk => chunk.type !== 'usage' && chunk.type !== 'finish'),
    { type: 'usage', usage: { inputTokens: 50, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 9 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const responses = [
    [
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'attempt A failed' } } },
    ],
    [
      { type: 'usage', usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 7 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'attempt B failed' } } },
    ],
    successChunks,
  ]
  const { ctl, appendTurn, calls } = usageCompressionFixture(dir, responses, { compressionRetries: 1 })
  const endSeq1 = appendTurn(1, 'Q1')
  await maybeStartCatchup(ctl)
  await ctl.history.chain
  const recordAfterRun1 = ctl.history.history.records.find(r => r.seq === endSeq1)
  assert.equal(calls.length, 2, 'one run must perform both bounded attempts')
  assert.equal(recordAfterRun1.status, 'failed')
  assert.equal(recordAfterRun1.attempts, 2)
  // Attempt A + attempt B exactly once each (not B, and not A + (A + B)).
  assert.equal(recordAfterRun1.inputTokens, 300)
  assert.equal(recordAfterRun1.outputTokens, 30)
  assert.equal(recordAfterRun1.cacheReadTokens, 50)
  assert.equal(recordAfterRun1.cacheWriteTokens, 12)

  // A later trigger re-runs the same still-uncovered group (as happens after
  // the next turn, restart or catch-up); the new run starts at attempt 1.
  await maybeStartCatchup(ctl)
  await ctl.history.chain
  assert.equal(calls.length, 3)
  const record = ctl.history.history.records.find(r => r.seq === endSeq1)
  assert.equal(record.status, 'success')
  assert.equal(record.attempts, 3)
  assert.equal(record.inputTokens, 350)
  assert.equal(record.outputTokens, 60)
  assert.equal(record.cacheReadTokens, 90)
  assert.equal(record.cacheWriteTokens, 21)

  // Characters are the true sum across all three attempts.
  const messageChars = messages => messages.reduce((sum, message) => sum + (message.content ?? []).reduce((blockSum, block) => {
    let n = blockSum
    if (typeof block.text === 'string') n += block.text.length
    if (typeof block.arguments === 'string') n += block.arguments.length + (block.name?.length ?? 0)
    return n
  }, 0), 0)
  const expectedInputChars = calls.reduce((sum, call) => sum + messageChars(call.messages) + MEMORY_EDIT_TOOLS_JSON_CHARS, 0)
  const expectedOutputChars = writeArgs.length + 'write'.length + '{}'.length + 'finish_memory'.length
  assert.equal(record.totalInputChars, expectedInputChars)
  assert.equal(record.totalOutputChars, expectedOutputChars)

  // compressionUsage() sums the same record from disk (cold read).
  const service = new SlimHistoryService(dir, () => ctl.digests(), () => ctl.view().transcript)
  const usage = service.compressionUsage(ctl.session.id)
  assert.equal(usage.uncachedInputTokens, 350)
  assert.equal(usage.cacheReadTokens, 90)
  assert.equal(usage.cacheWriteTokens, 21)
  assert.equal(usage.outputTokens, 60)
  assert.equal(usage.totalTokens, 521)
  assert.equal(service.records(ctl.session.id).records.find(r => r.seq === endSeq1).totalInputChars, expectedInputChars)
  ctl.history.dispose()
})

// ---------------------------------------------------------------------------
// Client pill: merged display, setting off, compact mode, zero hiding
// ---------------------------------------------------------------------------
const clientSource = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function mountUsagePill({ mainUsage, compUsage, include = true, preset = 'slim', performanceUsage } = {}) {
  let bundle, component, registration, messages, tree
  let index = 0
  let dirty = true
  let effects = []
  const hooks = []
  const timers = new Map()
  let nextTimer = 0
  const calls = []
  const t = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(tag, props, ...children) { return { tag, props, children } },
    useRef(initial) { return hooks[index++] ??= { current: initial } },
    useState(initial) {
      const slot = hooks[index++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slot.value, update => {
        const next = typeof update === 'function' ? update(slot.value) : update
        if (Object.is(slot.value, next)) return
        slot.value = next
        dirty = true
      }]
    },
    useEffect(effect, deps) {
      const slot = hooks[index++] ??= {}
      if (slot.deps && deps.length === slot.deps.length
        && deps.every((dep, i) => Object.is(dep, slot.deps[i]))) return
      slot.deps = deps
      effects.push(() => {
        slot.cleanup?.()
        slot.cleanup = effect()
      })
    },
  }
  runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController,
    setTimeout(fn) {
      timers.set(++nextTimer, fn)
      return nextTimer
    },
    clearTimeout(timer) { timers.delete(timer) },
  })
  const applied = bundle.factory(name => {
    assert.equal(name, 'react')
    return React
  })
  applied.apply({
    effect(fn) { return fn() },
    locale: {
      register(_namespace, dictionaries) { messages = dictionaries.zh },
      bind() { return t },
    },
    slots: {
      inject(_name, mount) { mount() },
      register(slot, comp) { if (slot.id === 'usage') { registration = slot; component = comp } },
    },
    connection: { rpc: { async call(channel, method) {
      assert.equal(channel, '/dsh-slim')
      calls.push(method)
      if (method === 'getSettings') return { ok: true, value: { includeCompactionInUsage: include } }
      if (method === 'compressionUsage') return { ok: true, value: compUsage }
      throw new Error(`unexpected rpc ${method}`)
    } } },
  })

  function render() {
    index = 0
    return component({
      sessionId: 'sess-pill',
      useSession: select => select({ running: false }),
      useProjection: key => (key === 'tokenUsage' ? mainUsage : key === 'agentPreset' ? preset : undefined),
      ...(performanceUsage !== undefined ? { usePerformanceUsage: () => performanceUsage } : {}),
    })
  }

  async function settle() {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (dirty) {
        dirty = false
        tree = render()
        const pending = effects
        effects = []
        for (const effect of pending) effect()
      }
      await nextTick()
      if (!dirty) return
    }
    assert.fail('usage pill did not settle')
  }

  return {
    get registration() { return registration },
    get testing() { return applied._testing },
    calls,
    text: () => textOf(tree),
    nodes: () => collectNodes(tree),
    settle,
    async openDialog() {
      const button = collectNodes(tree).find(node => node.tag === 'button' && node.props?.className === 'slim-usage-pill')
      assert.ok(button, 'usage pill button should exist')
      button.props.onClick()
      await settle()
    },
  }
}

function textOf(value) {
  if (value?.tag === 'style') return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join(' ')
  return value?.children ? textOf(value.children) : ''
}

function collectNodes(value) {
  if (Array.isArray(value)) return value.flatMap(collectNodes)
  return value?.tag ? [value, ...collectNodes(value.children)] : []
}

const MAIN = { uncachedInputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0, outputTokens: 500 }
const COMP = { uncachedInputTokens: 200, cacheReadTokens: 1800, cacheWriteTokens: 100, outputTokens: 300, totalTokens: 2400, revision: 'x:0' }

test('client usage pill: registers over the native usage cell at lowest priority', async () => {
  const pill = mountUsagePill({ mainUsage: MAIN, compUsage: COMP })
  await pill.settle()
  assert.equal(pill.registration.name, 'conversation.composer.dock')
  assert.equal(pill.registration.id, 'usage')
  assert.equal(pill.registration.order, 1)
  assert.equal(pill.registration.priority, -1)
})

test('client usage pill: merges compression buckets and shows the compaction subtotal', async () => {
  const pill = mountUsagePill({ mainUsage: MAIN, compUsage: COMP })
  await pill.settle()
  assert.ok(pill.calls.includes('compressionUsage'))
  const button = pill.nodes().find(node => node.tag === 'button')
  assert.ok(button)
  assert.match(pill.text(), /11\.9K tok/)
  assert.match(pill.text(), /缓存命中 88%/)
  await pill.openDialog()
  const panel = pill.nodes().find(node => node.props?.role === 'dialog')
  assert.ok(panel, 'dialog panel should render after opening')
  const panelText = textOf(panel)
  assert.match(panelText, /未缓存输入 1,200 tok/)
  assert.match(panelText, /缓存读取 9,800 tok/)
  assert.match(panelText, /缓存写入 100 tok/)
  assert.match(panelText, /输出 800 tok/)
  assert.match(panelText, /其中压缩用量 2,400 tok/)
})

test('client usage pill: setting off restores native-only totals without a subtotal', async () => {
  const pill = mountUsagePill({ mainUsage: MAIN, compUsage: COMP, include: false })
  await pill.settle()
  assert.match(pill.text(), /9\.5K tok/)
  assert.match(pill.text(), /缓存命中 89%/)
  await pill.openDialog()
  const panelText = textOf(pill.nodes().find(node => node.props?.role === 'dialog'))
  assert.match(panelText, /未缓存输入 1,000 tok/)
  assert.doesNotMatch(panelText, /其中压缩用量/)
  assert.doesNotMatch(panelText, /缓存写入/)
})

test('client usage pill: hides at zero usage and keeps compact mode cache-hit only', async () => {
  const zero = mountUsagePill({
    mainUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    compUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  })
  await zero.settle()
  assert.equal(zero.text(), '')

  const compact = mountUsagePill({ mainUsage: MAIN, compUsage: COMP, performanceUsage: 'compact' })
  await compact.settle()
  assert.match(compact.text(), /缓存命中 88%/)
  assert.doesNotMatch(compact.text(), /tok/)
  assert.ok(!compact.nodes().some(node => node.tag === 'button'))
})

test('client usage pill helpers: token formatting matches the native pill', async () => {
  const pill = mountUsagePill({ mainUsage: MAIN, compUsage: COMP })
  const testing = pill.testing
  assert.equal(testing.formatTokensForPill(517), '517')
  assert.equal(testing.formatTokensForPill(12200), '12.2K')
  assert.equal(testing.formatTokensForPill(517000), '517K')
  assert.equal(testing.formatTokensForPill(1200000), '1.2M')
  assert.equal(testing.formatExactTokensForPill(11900), '11,900')
  assert.equal(testing.cacheHitPercentForPill({ uncachedInputTokens: 1, cacheReadTokens: 999, cacheWriteTokens: 0, outputTokens: 0 }), '99.9')
  assert.deepEqual({ ...testing.mergeUsageForPill(MAIN, COMP) }, {
    uncachedInputTokens: 1200, cacheReadTokens: 9800, cacheWriteTokens: 100, outputTokens: 800,
  })
})
