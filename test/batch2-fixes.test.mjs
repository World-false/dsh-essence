import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { captureEffective } from '../src/effective.js'
import { textOf } from '../src/events.js'
import {
  commitCompactionPreview,
  enqueueTurnCompression,
  inspectCompactionRuler,
  startCompactionPreview,
} from '../src/compression.js'
import {
  CompressionHistoryRecorder,
  SlimHistoryService,
  SlimHistoryStore,
} from '../src/compression-history.js'
import { makeController, normalizeState } from '../src/controller.js'
import { apply as applySlimRuntime } from '../src/index.js'
import { effectiveDigests, emptyState, SlimStore } from '../src/store.js'
import { createHost, tempDir, toolCallChunks } from './helpers/host.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeout = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await sleep(10)
  }
  throw new Error('waitFor timed out')
}

// ---------------------------------------------------------------------------
// Mutable append-only session for direct-controller tests.
// ---------------------------------------------------------------------------
function makeMutableSession(id) {
  const events = []
  const session = {
    id,
    header: null,
    _events: events,
    get surface() {
      return {
        nodes: events.filter(e => e.surfaceOp === 'append').map(e => e.seq),
        contentGeneration: events.length,
      }
    },
    snapshotEvents: () => events.slice(),
    deriveEventMessage: e => (e.type === 'user/message' ? e.data : e?.data?.message ?? null),
    deriveMessages: () => session.surface.nodes
      .map(seq => session.deriveEventMessage(events[seq]))
      .filter(Boolean),
    requestHeader: () => ({ config: { provider: 'fake', model: 'fake-1' } }),
  }
  return session
}

function appendTurn(session, turn, user, assistant) {
  const events = session._events
  const push = (type, data, extra = {}) => {
    const event = { seq: events.length, type, data, ...extra }
    events.push(event)
    return event
  }
  push('turn/start', { turn })
  push('user/message', {
    id: `u-${session.id}-${turn}`, role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: user }],
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn, step: 1,
    message: {
      id: `a-${session.id}-${turn}`, role: 'assistant',
      source: { kind: 'model', provider: 'fake', model: 'fake-1' },
      content: [{ type: 'text', text: assistant }],
    },
  }, { surfaceOp: 'append' })
  push('turn/end', { turn, reason: { kind: 'completed' } })
}

function makeDirectCtl(session, dir, { config = {}, llm, logger } = {}) {
  const store = new SlimStore(dir)
  const view = captureEffective(session, 'run_code')
  const state = normalizeState(null, session.id, view.events, view.transcript.openRound, effectiveDigests(view), view.transcript)
  state.compressionDelayTurns = 0
  const ctl = makeController({
    agent: null,
    session,
    store,
    config: {
      mode: 'ptc',
      programToolName: 'run_code',
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionWaitMs: 300000,
      maxMemoryChars: undefined,
      maxCompressionInputChars: 1500000,
      compressionInputChars: undefined,
      summaryMaxTokens: undefined,
      compressionMaxOutputTokens: undefined,
      summarizationProvider: '',
      summarizationModel: '',
      ...config,
    },
    logger: logger ?? { info() {}, warn() {} },
    state,
  })
  ctl.ctx = {
    llm: llm ?? {
      async resolveModelInfo() { return { context: { contextWindow: 128000 }, defaultMaxTokens: 4096 } },
      stream() { throw new Error('unexpected stream call') },
    },
    get() { return undefined },
  }
  ctl.detached = new AbortController()
  return { ctl, store }
}

function stubHistory(capture = {}) {
  capture.failures = []
  capture.activeSegments = []
  capture.succeeds = []
  return {
    beginAttempt() {},
    succeed(turn, seq, summary) { capture.succeeds.push({ turn, seq, summary }) },
    failAttempt(turn, seq, error, final) {
      capture.failures.push({ turn, seq, code: error?.code, message: error?.message, final })
    },
    failTask() {},
    cancel() {},
    reconcile() {},
    checkpoint: () => null,
    restorePreviousFailure() {},
    recordActiveSegment(details) { capture.activeSegments.push(details) },
  }
}

function seedMemory(ctl, turn) {
  const view = ctl.view()
  const round = view.transcript.closedRounds.find(r => r.turn === turn)
  return ctl.mutate(current => ({
    ...current,
    memory: {
      summary: `## Memory\nOLD-MEM-TURN${turn}`,
      coversThroughTurn: round.turn,
      coversThroughSeq: round.endSeq,
      historyDigest: ctl.digests(view).get(round.endSeq),
      updatedAt: 1000,
      generator: { provider: 'fake', model: 'fake-1' },
    },
  }))
}

function activeTextChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// ---------------------------------------------------------------------------
// #2 Mixed tool-error rounds must not reset the no-progress counter.
// ---------------------------------------------------------------------------
test('#2: rounds mixing one successful edit with one tool error stall at the limit and keep old memory', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-mixed-stall-')
  const sessionId = 'session-batch2-mixed-stall'
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 },
  })
  t.after(() => host.dispose())

  let phase = 1
  let editRounds = 0
  host.adapter.compressionHandler = async () => {
    if (phase === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w1', name: 'write', args: { content: '## Memory\nSHORT-OK' } },
      ]) }
    }
    editRounds += 1
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: `w-mixed-${editRounds}`, name: 'write', args: { content: `## Memory\nROUND-${editRounds}-OK` } },
      { id: `e-mixed-${editRounds}`, name: 'edit', args: { old_string: 'NOT-PRESENT-XYZ', new_string: 'nope' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('SHORT-OK'))

  phase = 2
  host.adapter.pending.push({ kind: 'text', text: 'A2' })
  host.followup(handle.agent, 'Q2')
  await handle.agent.whenIdle()

  await waitFor(() => new SlimHistoryStore(dir).load(sessionId).records
    .some(r => r.turn === 2 && r.status === 'failed' && r.errorCode === 'MEMORY_EDIT_STALLED'))
  assert.equal(editRounds, 10, 'mixed success+error rounds must count as no-progress and stop at 10')
  assert.equal(new SlimStore(dir).load(sessionId).memory.summary, '## Memory\nSHORT-OK', 'old memory is preserved')
})

test('#2: a mixed round followed by a clean round still completes normally', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-mixed-recover-')
  const sessionId = 'session-batch2-mixed-recover'
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 },
  })
  t.after(() => host.dispose())

  let phase = 1
  let turn2Rounds = 0
  host.adapter.compressionHandler = async () => {
    if (phase === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w1', name: 'write', args: { content: '## Memory\nSHORT-OK' } },
      ]) }
    }
    turn2Rounds += 1
    if (turn2Rounds === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w-mixed-1', name: 'write', args: { content: '## Memory\nHALF-OK' } },
        { id: 'e-mixed-1', name: 'edit', args: { old_string: 'NOT-PRESENT-XYZ', new_string: 'nope' } },
      ]) }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'w-clean-2', name: 'write', args: { content: '## Memory\nRECOVERED-AFTER-ERROR' } },
      { id: 'f-clean-2', name: 'finish_memory', args: {} },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('SHORT-OK'))

  phase = 2
  host.adapter.pending.push({ kind: 'text', text: 'A2' })
  host.followup(handle.agent, 'Q2')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.coversThroughTurn === 2 && m?.summary?.includes('RECOVERED-AFTER-ERROR'))
  assert.equal(turn2Rounds, 2, 'one mixed round then one clean round completes in 2 rounds')
})

// ---------------------------------------------------------------------------
// #3 Local save failure is decoupled from model failure.
// ---------------------------------------------------------------------------
function makeSaveFailureCtl(t, prefix) {
  const dir = tempDir(t, prefix)
  const session = makeMutableSession('sess-batch2-savefail')
  appendTurn(session, 1, 'FIRST-Q', 'FIRST-A')
  appendTurn(session, 2, 'SECOND-Q', 'SECOND-A')
  let streamCalls = 0
  const llm = {
    async resolveModelInfo() { return { context: { contextWindow: 128000 }, defaultMaxTokens: 4096 } },
    async *stream() {
      streamCalls += 1
      for (const chunk of toolCallChunks([
        { id: `w-${streamCalls}`, name: 'write', args: { content: '## Memory\nNEW-MEM-TURN2' } },
      ])) yield chunk
    },
  }
  const { ctl, store } = makeDirectCtl(session, dir, {
    config: { compressionRetries: 2, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    llm,
  })
  const capture = {}
  ctl.history = stubHistory(capture)
  return { ctl, store, capture, streamCalls: () => streamCalls }
}

test('#3: persistent local save failure retries only the save (3x), runs the model once, keeps old memory, then backs off', async t => {
  const { ctl, store, capture, streamCalls } = makeSaveFailureCtl(t, 'dsh-slim-batch2-savefail-')
  const round2 = ctl.view().transcript.closedRounds.find(r => r.turn === 2)
  await seedMemory(ctl, 1)

  const origSave = store.save.bind(store)
  let saveCalls = 0
  store.save = async () => {
    saveCalls += 1
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
  }

  const pending = enqueueTurnCompression(ctl, 2, round2.endSeq)
  await pending
  await sleep(20)

  assert.equal(streamCalls(), 1, 'model must run exactly one pass despite compressionRetries=2')
  assert.ok(saveCalls >= 3, `expected bounded persist retries, got ${saveCalls} save calls`)
  assert.ok(saveCalls <= 4, `expected only the 3 persist retries plus one diagnostic save, got ${saveCalls}`)
  assert.equal(ctl.state.memory.summary, '## Memory\nOLD-MEM-TURN1')
  assert.equal(store.load(ctl.session.id)?.memory?.summary, '## Memory\nOLD-MEM-TURN1', 'disk still holds the old memory')
  const failure = capture.failures.find(f => f.code === 'LOCAL_SAVE_FAILED')
  assert.ok(failure, 'a LOCAL_SAVE_FAILED failure must be recorded distinctly from model failures')
  assert.match(failure.message, /本地保存失败/)
  assert.match(failure.message, /已保留旧记忆/)
  assert.equal(failure.final, true)
  assert.ok(ctl.worker.lastSaveFailureAt > 0, 'save-failure cooldown timestamp must be set')

  // During the cooldown a new turn end must not enqueue (and burn) another model pass.
  const blocked = enqueueTurnCompression(ctl, 2, round2.endSeq)
  assert.equal(blocked, null)
  await sleep(20)
  assert.equal(streamCalls(), 1, 'no new model pass during save-failure cooldown')
  assert.equal(ctl.worker.queue.length, 0)

  // After the cooldown elapses (simulated) and the disk works again, recovery succeeds.
  store.save = origSave
  ctl.worker.lastSaveFailureAt = 0
  await enqueueTurnCompression(ctl, 2, round2.endSeq)
  await sleep(20)
  assert.equal(streamCalls(), 2)
  assert.equal(ctl.state.memory.summary, '## Memory\nNEW-MEM-TURN2')
  assert.equal(store.load(ctl.session.id)?.memory?.summary, '## Memory\nNEW-MEM-TURN2')
})

test('#3: transient local save failure recovers within the bounded persist retries without re-running the model', async t => {
  const { ctl, store, capture, streamCalls } = makeSaveFailureCtl(t, 'dsh-slim-batch2-savetransient-')
  const round2 = ctl.view().transcript.closedRounds.find(r => r.turn === 2)
  await seedMemory(ctl, 1)

  const origSave = store.save.bind(store)
  let saveCalls = 0
  store.save = async (...args) => {
    saveCalls += 1
    if (saveCalls <= 2) throw Object.assign(new Error('device busy'), { code: 'EBUSY' })
    return origSave(...args)
  }

  await enqueueTurnCompression(ctl, 2, round2.endSeq)
  await sleep(20)

  assert.equal(streamCalls(), 1, 'transient save failure must not re-run the model')
  assert.equal(saveCalls, 3, 'third persist attempt succeeds')
  assert.equal(ctl.state.memory.summary, '## Memory\nNEW-MEM-TURN2')
  assert.equal(store.load(ctl.session.id)?.memory?.summary, '## Memory\nNEW-MEM-TURN2')
  assert.ok(!capture.failures.some(f => f.code === 'LOCAL_SAVE_FAILED'))
})

// ---------------------------------------------------------------------------
// #6 Full-compaction confirmation must not let stale-base in-flight auto work
// write its old memory back; work landed before confirmation stays preserved.
// ---------------------------------------------------------------------------
function makeGate() {
  let release
  let startedResolve
  const promise = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { startedResolve = resolve })
  return { promise, release, started, startedResolve }
}

test('#6: in-flight auto compression for N+1 does not write its stale-base memory back after full confirmation', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-full-stale-')
  const session = makeMutableSession('sess-batch2-full-stale')
  appendTurn(session, 1, 'FIRST-Q', 'FIRST-A')
  appendTurn(session, 2, 'SECOND-Q', 'SECOND-A')

  const autoPrompts = []
  let armGate = false
  let gate = null
  let turn3Calls = 0
  const llm = {
    async resolveModelInfo() { return { context: { contextWindow: 128000 }, defaultMaxTokens: 4096 } },
    async *stream(options) {
      if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
        for (const chunk of activeTextChunks('## Historical Summary\nFULL-SUMMARY-12')) yield chunk
        return
      }
      const joined = options.messages.map(textOf).join('\n')
      autoPrompts.push(joined)
      let content = '## Memory\nAUTO-DEFAULT'
      if (joined.includes('THIRD-QUESTION')) {
        turn3Calls += 1
        if (armGate) {
          armGate = false
          gate.startedResolve()
          await gate.promise
          content = '## Memory\nLATE-STALE-BASE'
        } else {
          content = '## Memory\nRECOMPRESSED-AFTER-FULL'
        }
      }
      for (const chunk of toolCallChunks([
        { id: `auto-${turn3Calls}-${autoPrompts.length}`, name: 'write', args: { content } },
      ])) yield chunk
    },
  }
  const { ctl, store } = makeDirectCtl(session, dir, { llm })
  ctl.history = stubHistory()
  await seedMemory(ctl, 2)

  // Full preview over turns 1-2, generated before turn 3 exists.
  const ruler = inspectCompactionRuler(ctl)
  const job = startCompactionPreview(ctl, {
    groups: [{ id: 'full-12', itemIds: ruler.items.map(item => item.id) }],
  })
  await ctl.pendingPreviews.get(job.previewId).promise

  // Turn 3 arrives; its auto compression starts (gated) from the old base.
  appendTurn(session, 3, 'THIRD-QUESTION', 'THIRD-A')
  const round3 = ctl.view().transcript.closedRounds.find(r => r.turn === 3)
  armGate = true
  gate = makeGate()
  enqueueTurnCompression(ctl, 3, round3.endSeq)
  await gate.started

  // Confirm the full preview while turn-3 auto compression is in flight.
  await commitCompactionPreview(ctl, { previewId: job.previewId, selectedGroupIds: ['full-12'] })
  assert.equal(ctl.state.memory, null, 'full commit clears the old base memory')
  assert.equal(ctl.state.compactions[0].mode, 'full')
  assert.equal(ctl.worker.abort?.signal.aborted, true, 'stale-base in-flight task must be aborted')

  gate.release()
  await waitFor(() => ctl.state.memory?.summary?.includes('RECOMPRESSED-AFTER-FULL'))
  assert.equal(ctl.state.memory.coversThroughTurn, 3)
  assert.doesNotMatch(ctl.state.memory.summary, /LATE-STALE-BASE/)
  assert.equal(store.load(session.id)?.memory?.summary, '## Memory\nRECOMPRESSED-AFTER-FULL')
  assert.ok(turn3Calls >= 2, 'turn 3 must be recompressed from the new state')
  const recompressedPrompt = autoPrompts.at(-1)
  assert.match(recompressedPrompt, /FULL-SUMMARY-12/, 'recompression must start from the new full summary')
})

test('#6: N+1 memory landed before full confirmation is preserved and its successor task is not aborted', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-full-preserved-')
  const session = makeMutableSession('sess-batch2-full-preserved')
  appendTurn(session, 1, 'FIRST-Q', 'FIRST-A')
  appendTurn(session, 2, 'SECOND-Q', 'SECOND-A')

  const autoPrompts = []
  let autoCallIndex = 0
  let armGate = false
  let gate = null
  const llm = {
    async resolveModelInfo() { return { context: { contextWindow: 128000 }, defaultMaxTokens: 4096 } },
    async *stream(options) {
      if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
        for (const chunk of activeTextChunks('## Historical Summary\nFULL-SUMMARY-12')) yield chunk
        return
      }
      autoPrompts.push(options.messages.map(textOf).join('\n'))
      autoCallIndex += 1
      if (armGate) {
        armGate = false
        gate.startedResolve()
        await gate.promise
      }
      const content = autoCallIndex === 1
        ? '## Memory\nPRESERVED-TURN3-MEM'
        : '## Memory\nTURN4-MEM'
      for (const chunk of toolCallChunks([
        { id: `auto-p-${autoCallIndex}`, name: 'write', args: { content } },
      ])) yield chunk
    },
  }
  const { ctl } = makeDirectCtl(session, dir, { llm })
  ctl.history = stubHistory()
  await seedMemory(ctl, 2)

  const ruler = inspectCompactionRuler(ctl)
  const job = startCompactionPreview(ctl, {
    groups: [{ id: 'full-12', itemIds: ruler.items.map(item => item.id) }],
  })
  await ctl.pendingPreviews.get(job.previewId).promise

  // Turn 3 auto memory lands BEFORE the user confirms the full preview.
  appendTurn(session, 3, 'THIRD-QUESTION', 'THIRD-A')
  const round3 = ctl.view().transcript.closedRounds.find(r => r.turn === 3)
  await enqueueTurnCompression(ctl, 3, round3.endSeq)
  await waitFor(() => ctl.state.memory?.coversThroughTurn === 3)

  // Turn 4 auto compression starts from the preserved turn-3 memory (gated).
  appendTurn(session, 4, 'FOURTH-QUESTION', 'FOURTH-A')
  const round4 = ctl.view().transcript.closedRounds.find(r => r.turn === 4)
  armGate = true
  gate = makeGate()
  enqueueTurnCompression(ctl, 4, round4.endSeq)
  await gate.started

  await commitCompactionPreview(ctl, { previewId: job.previewId, selectedGroupIds: ['full-12'] })
  assert.equal(ctl.state.memory?.summary, '## Memory\nPRESERVED-TURN3-MEM', 'pre-confirmation N+1 memory must be preserved')
  assert.equal(ctl.state.memory?.coversThroughTurn, 3)
  assert.notEqual(ctl.worker.abort?.signal.aborted, true, 'task based on the preserved memory must not be aborted')

  gate.release()
  await waitFor(() => ctl.state.memory?.coversThroughTurn === 4 && ctl.state.memory?.summary?.includes('TURN4-MEM'))
  assert.match(autoPrompts.at(-1), /PRESERVED-TURN3-MEM/, 'turn 4 compression built on the preserved memory')
})

// ---------------------------------------------------------------------------
// #14 Commit during dispose: no fake success; published writes stay truthful.
// ---------------------------------------------------------------------------
async function makePreviewCtl(t, prefix) {
  const dir = tempDir(t, prefix)
  const session = makeMutableSession('sess-batch2-dispose-commit')
  appendTurn(session, 1, 'FIRST-Q', 'FIRST-A')
  appendTurn(session, 2, 'SECOND-Q', 'SECOND-A')
  const llm = {
    async resolveModelInfo() { return { context: { contextWindow: 128000 }, defaultMaxTokens: 4096 } },
    async *stream(options) {
      if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
        for (const chunk of activeTextChunks('## Historical Summary\nFULL-SUMMARY-DISPOSE')) yield chunk
        return
      }
      for (const chunk of toolCallChunks([
        { id: 'auto-x', name: 'write', args: { content: '## Memory\nAUTO-X' } },
      ])) yield chunk
    },
  }
  const { ctl, store } = makeDirectCtl(session, dir, { llm })
  const capture = {}
  ctl.history = stubHistory(capture)
  // Keep the post-preview auto resume from starting extra work.
  ctl.worker.lastFailureAt = Date.now()
  const ruler = inspectCompactionRuler(ctl)
  const job = startCompactionPreview(ctl, {
    groups: [{ id: 'full-12', itemIds: ruler.items.map(item => item.id) }],
  })
  await ctl.pendingPreviews.get(job.previewId).promise
  return { ctl, store, capture, previewId: job.previewId }
}

test('#14: dispose before publish makes preview commit fail without recording history or segments', async t => {
  const { ctl, store, capture, previewId } = await makePreviewCtl(t, 'dsh-slim-batch2-dispose-before-')
  const origSave = store.save.bind(store)
  store.save = async (...args) => {
    ctl.disposed = true
    return origSave(...args)
  }

  await assert.rejects(
    () => commitCompactionPreview(ctl, { previewId, selectedGroupIds: ['full-12'] }),
    error => error?.code === 'SESSION_CLOSED' && /未写入/.test(error.message),
  )
  assert.equal(capture.activeSegments.length, 0, 'no active history may be recorded for an unpublished commit')
  assert.equal(store.load(ctl.session.id)?.compactions?.length ?? 0, 0, 'nothing was published to disk')
  assert.ok(ctl.pendingPreviews.has(previewId), 'preview stays pending instead of a fake success')
})

test('#14: dispose right after publish is reported as the real committed state', async t => {
  const { ctl, store, capture, previewId } = await makePreviewCtl(t, 'dsh-slim-batch2-dispose-after-')
  const origSave = store.save.bind(store)
  store.save = async (...args) => {
    const published = await origSave(...args)
    ctl.disposed = true
    return published
  }

  const result = await commitCompactionPreview(ctl, { previewId, selectedGroupIds: ['full-12'] })
  assert.equal(result.committedCount, 1)
  assert.equal(ctl.state.compactions.length, 1, 'in-memory state reflects the published commit')
  const saved = store.load(ctl.session.id)
  assert.equal(saved.compactions.length, 1, 'disk holds the committed segment')
  assert.match(saved.compactions[0].summary, /FULL-SUMMARY-DISPOSE/)
  assert.equal(capture.activeSegments.length, 1)
})

// ---------------------------------------------------------------------------
// #13 Summary-text write failure: bounded retry, honest index marking.
// ---------------------------------------------------------------------------
const tag = seq => 'effective-v1:' + String(seq).padStart(64, '0')
const fixtureProofs = (...seqs) => () => new Map(seqs.map(seq => [seq, tag(seq)]))
const clientSource = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('#13: summary text write succeeds after transient failures within bounded retries', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-summary-transient-')
  const store = new SlimHistoryStore(dir)
  const warnings = []
  const recorder = new CompressionHistoryRecorder(store, 'session-batch2-summary-transient', { warn: m => warnings.push(String(m)) }, undefined, fixtureProofs(10))
  const origSaveSummary = store.saveSummary.bind(store)
  let calls = 0
  store.saveSummary = async (...args) => {
    calls += 1
    if (calls <= 2) throw Object.assign(new Error('transient write failure'), { code: 'EBUSY' })
    return origSaveSummary(...args)
  }

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1000)
  recorder.succeed(1, 10, '## Memory\n完整结果', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1200)
  await recorder.chain

  assert.equal(calls, 3)
  const loaded = store.load('session-batch2-summary-transient')
  assert.equal(loaded.records[0].status, 'success')
  assert.equal(loaded.records[0].summarySaved, true)
  assert.equal(store.readSummary('session-batch2-summary-transient', 10), '## Memory\n完整结果')
  t.after(() => recorder.dispose())
})

test('#13: persistent summary text failure marks summarySaved=false while compression stays success', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-summary-persistent-')
  const store = new SlimHistoryStore(dir)
  const warnings = []
  const recorder = new CompressionHistoryRecorder(store, 'session-batch2-summary-persistent', { warn: m => warnings.push(String(m)) }, undefined, fixtureProofs(10))
  let calls = 0
  store.saveSummary = async () => {
    calls += 1
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  }

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1000)
  recorder.succeed(1, 10, '## Memory\n完整结果', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1200)
  await recorder.chain

  assert.equal(calls, 3, 'bounded retries only')
  const loaded = store.load('session-batch2-summary-persistent')
  assert.equal(loaded.records[0].status, 'success', 'compression succeeded; only the archived text is missing')
  assert.equal(loaded.records[0].errorCode, null)
  assert.equal(loaded.records[0].summarySaved, false)
  assert.equal(recorder.history.records[0].summarySaved, false, 'live snapshot carries the same marking')
  assert.equal(store.readSummary('session-batch2-summary-persistent', 10), null)
  assert.ok(warnings.some(w => /could not save compression memory/.test(w)))
  t.after(() => recorder.dispose())
})

test('#13: a later queued batch does not overwrite an earlier batch summarySaved marking', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-summary-queued-')
  const store = new SlimHistoryStore(dir)
  const recorder = new CompressionHistoryRecorder(store, 'session-batch2-summary-queued', { warn() {} }, undefined, fixtureProofs(10, 11))
  const origSaveSummary = store.saveSummary.bind(store)
  let releaseFirst
  let firstStartedResolve
  const gate = new Promise(resolve => { releaseFirst = resolve })
  const firstStarted = new Promise(resolve => { firstStartedResolve = resolve })
  store.saveSummary = async (...args) => {
    if (args[1] === 10) {
      firstStartedResolve()
      await gate
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return origSaveSummary(...args)
  }

  recorder.beginAttempt(1, 10, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1000)
  recorder.succeed(1, 10, '## Memory\nFIRST-TEXT', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 1200)
  await firstStarted // first batch is inside its retry window; its outcome is not decided yet

  // Second record is enqueued (snapshot taken with summarySaved still null
  // for the first record) while the first batch is still retrying.
  recorder.beginAttempt(2, 11, 'turn', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 2000)
  recorder.succeed(2, 11, '## Memory\nSECOND-TEXT', { inputChars: 100, maxTokens: 4096, chunkCount: 1 }, 2200)
  releaseFirst()
  await recorder.chain

  const loaded = new SlimHistoryStore(dir).load('session-batch2-summary-queued')
  const first = loaded.records.find(r => r.seq === 10)
  const second = loaded.records.find(r => r.seq === 11)
  assert.equal(first.status, 'success')
  assert.equal(first.summarySaved, false, 'first marking must survive the second batch saveIndex after a cold reload')
  assert.equal(second.summarySaved, true)
  assert.equal(recorder.history.records.find(r => r.seq === 10).summarySaved, false, 'live history agrees with disk')
  t.after(() => recorder.dispose())
})

test('#13: active segment summary failure is marked the same way, and the client can distinguish it', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-summary-active-')
  const store = new SlimHistoryStore(dir)
  const recorder = new CompressionHistoryRecorder(store, 'session-batch2-summary-active', {}, undefined, fixtureProofs(10))
  store.saveSummary = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }

  recorder.recordActiveSegment({
    segmentId: 'seg:batch2-active-1',
    startTurn: 1, endTurn: 1, startSeq: 10, endSeq: 10,
    roundEndSeqs: [10], rangeDigest: null, historyDigest: tag(10),
    mode: 'partial', generation: 1,
    summary: '## Historical Summary\nACTIVE-TEXT',
    startedAt: 1000, durationMs: 50, attempts: 1, inputChars: 100,
    generator: { provider: 'fake', model: 'fake-1' },
  }, 1200)
  await recorder.chain

  const loaded = store.load('session-batch2-summary-active')
  assert.equal(loaded.records[0].status, 'success')
  assert.equal(loaded.records[0].summarySaved, false)
  t.after(() => recorder.dispose())

  assert.match(clientSource, /record\.summarySaved === false/)
  assert.match(clientSource, /压缩成功，但归档正文保存失败/)
  assert.match(clientSource, /Compression succeeded, but the archived full text could not be saved/)
})

// ---------------------------------------------------------------------------
// #21 Corrupt session state file: backup + log, no silent overwrite/inherit.
// ---------------------------------------------------------------------------
test('#21: ENOENT loads as missing silently with no backup', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-store-missing-')
  const warnings = []
  const store = new SlimStore(dir, { warn: m => warnings.push(String(m)) })
  assert.deepEqual(store.loadDetailed('sess-missing'), { state: null, status: 'missing' })
  assert.equal(store.load('sess-missing'), null)
  assert.equal(warnings.length, 0)
  assert.equal(readdirSync(dir).filter(name => name.includes('.corrupt-')).length, 0)
})

test('#21: corrupt JSON is logged, backed up once by an attach-time load, and repeated loads do not pile up backups', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-store-corrupt-')
  const warnings = []
  const store = new SlimStore(dir, { warn: m => warnings.push(String(m)) })
  const path = store.pathFor('sess-corrupt')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, '{broken-json')

  const first = store.loadDetailed('sess-corrupt', { backupOnCorrupt: true })
  assert.equal(first.status, 'corrupt')
  assert.equal(first.state, null)
  assert.ok(warnings.some(w => /could not parse session state/.test(w)))
  const backups = readdirSync(dir).filter(name => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), '{broken-json', 'original content preserved in backup')

  const second = store.loadDetailed('sess-corrupt', { backupOnCorrupt: true })
  assert.equal(second.status, 'missing', 'original was moved aside, so the next load is a plain missing file')
  assert.equal(readdirSync(dir).filter(name => name.includes('.corrupt-')).length, 1, 'no duplicate backup on repeated load')
})

test('#21: structurally invalid state is backed up, and backups are capped per session file', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-store-cap-')
  const store = new SlimStore(dir, { warn() {} })
  const path = store.pathFor('sess-cap')
  mkdirSync(dir, { recursive: true })

  for (let i = 1; i <= 5; i += 1) {
    writeFileSync(path, `{bad-${i}`)
    assert.equal(store.loadDetailed('sess-cap', { backupOnCorrupt: true }).status, 'corrupt')
  }
  const backups = readdirSync(dir).filter(name => name.includes('.corrupt-'))
  assert.equal(backups.length, 3, 'at most 3 corrupt backups are kept')
  const contents = backups.map(name => readFileSync(join(dir, name), 'utf8'))
  assert.ok(contents.some(c => c.includes('bad-5')), 'newest backup kept')
  assert.ok(!contents.some(c => c.includes('bad-1')), 'oldest backups pruned')

  writeFileSync(path, JSON.stringify({ schema: 2, sessionId: 'sess-cap' }))
  assert.equal(store.loadDetailed('sess-cap', { backupOnCorrupt: true }).status, 'corrupt', 'invalid structure also counts as corrupt')
})

test('#21: read-only loads report corruption without renaming or backing up the file', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-store-readonly-')
  const warnings = []
  const store = new SlimStore(dir, { warn: m => warnings.push(String(m)) })
  mkdirSync(dir, { recursive: true })
  const path = store.pathFor('sess-readonly')
  writeFileSync(path, '{broken-readonly')

  // Default and explicit-false loads are pure reads: the damaged original
  // stays exactly where it was, however often it is queried.
  assert.equal(store.loadDetailed('sess-readonly').status, 'corrupt')
  assert.equal(store.loadDetailed('sess-readonly', { backupOnCorrupt: false }).status, 'corrupt')
  assert.equal(store.load('sess-readonly'), null)
  assert.equal(store.load('sess-readonly'), null)
  assert.equal(readFileSync(path, 'utf8'), '{broken-readonly', 'read-only loads leave the corrupt file untouched')
  assert.equal(readdirSync(dir).filter(name => name.includes('.corrupt-')).length, 0)
  assert.ok(warnings.some(w => /could not parse session state/.test(w)), 'corruption is still logged')

  // A corrupt parent file read for inheritance (store.load) is likewise untouched.
  const parentPath = store.pathFor('sess-readonly-parent')
  writeFileSync(parentPath, '{broken-parent')
  assert.equal(store.load('sess-readonly-parent'), null)
  assert.equal(readFileSync(parentPath, 'utf8'), '{broken-parent')
  assert.equal(readdirSync(dir).filter(name => name.includes('.corrupt-')).length, 0)
})

test('#21: a seeded child queried read-only before attach still does not inherit the parent state', async t => {
  const dir = tempDir(t, 'dsh-slim-batch2-seeded-corrupt-')
  const parentId = 'parent-batch2'
  const childId = 'child-batch2-corrupt'

  const childSession = makeMutableSession(childId)
  appendTurn(childSession, 1, 'SEEDED-Q', 'SEEDED-A')
  childSession.header = { isSeeded: true, parentSession: parentId }
  const childView = captureEffective(childSession, 'run_code')
  const round1 = childView.transcript.closedRounds[0]
  const digest = effectiveDigests(childView).get(round1.endSeq)

  const store = new SlimStore(dir)
  await store.save(parentId, {
    ...emptyState(parentId),
    memory: {
      summary: '## Memory\nPARENT-MEM',
      coversThroughTurn: 1, coversThroughSeq: round1.endSeq,
      historyDigest: digest, updatedAt: 1000,
      generator: { provider: 'fake', model: 'fake-1' },
    },
  })
  mkdirSync(dir, { recursive: true })
  writeFileSync(store.pathFor(childId), '{broken-child')

  // Read-only history-panel query BEFORE attachAgent: it must not rename the
  // corrupt child file away (that would make the later attach read it as
  // 'missing' and wrongly inherit the parent state).
  const historyService = new SlimHistoryService(
    dir,
    id => id === childId ? effectiveDigests(childView) : undefined,
    id => id === childId ? childView.transcript : null,
  )
  historyService._read(childId)
  assert.equal(new SlimStore(dir).load(childId), null, 'direct read-only load also sees no state')
  assert.equal(readFileSync(store.pathFor(childId), 'utf8'), '{broken-child', 'read-only queries leave the corrupt child file in place')
  assert.equal(readdirSync(dir).filter(name => name.includes('.corrupt-')).length, 0, 'no backup may be created by a read-only query')

  const handlers = new Map()
  const warnings = []
  applySlimRuntime({
    logger: { warn(msg) { warnings.push(String(msg)) }, info() {} },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 128000 } } },
      async *stream() { throw new Error('no model in this test') },
    },
    tools: { register() {} },
    systemPrompt: { section() {} },
    provide() {},
    inject() {},
    on(event, fn) { handlers.set(event, fn) },
    effect() {},
    get() { return undefined },
  }, { mode: 'ptc', storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 0 })

  handlers.get('agent/created')({ agent: { id: 'a-child', session: childSession, ctx: {} } })
  await sleep(120)

  assert.ok(readdirSync(dir).some(name => name.includes('.corrupt-')), 'corrupt child file was backed up')
  const childState = new SlimStore(dir).load(childId)
  assert.ok(childState, 'a fresh child state file was written after backup')
  assert.notEqual(childState.memory?.summary, '## Memory\nPARENT-MEM', 'corrupt child must not inherit parent memory')
  assert.equal(childState.memory ?? null, null)
})
