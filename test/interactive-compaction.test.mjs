import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { captureEffective } from '../src/effective.js'
import { loadPackage } from './helpers/host.mjs'
import test from 'node:test'
import { textOf } from '../src/events.js'
import { SlimStore } from '../src/store.js'
import * as statusPlugin from '../src/status.js'
import { createHost, tempDir } from './helpers/host.mjs'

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

async function createInteractiveHost(opts = {}) {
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
  if (opts.slimConfig?.storageDir) {
    host.ctx.get('slimHistory')?.setDirectory?.(opts.slimConfig.storageDir)
  }
  if (opts.slimConfig?.compressionDelayTurns) {
    host.ctx.get('slimSettings')?.update({ compressionDelayTurns: opts.slimConfig.compressionDelayTurns })
  }
  const callRpc = (method, payload, peer = { principal: { kind: 'owner' } }) => {
    if (!rpcHandler) throw new Error('RPC handler not registered')
    return rpcHandler(method, payload, new AbortController().signal, peer)
  }
  const bridge = sessionId => {
    const b = host.ctx.get('slimCompactBridge')?.get(sessionId)
    if (!b) throw new Error(`No slimCompactBridge for session ${sessionId}`)
    return b
  }
  return { ...host, callRpc, bridge }
}

async function waitForPreviewDone(bridge, previewId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const progress = bridge.progress(previewId)
    if (progress && progress.status !== 'running') return progress
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for preview ${previewId}`)
}

async function runTurns(host, handle, sessionId, count, { withToolOn = new Set(), waitAuto = true, delay = false } = {}) {
  for (let i = 1; i <= count; i += 1) {
    if (withToolOn.has(i)) {
      host.adapter.pending.push(
        {
          kind: 'tool-call',
          reasoning: `SECRET-THINKING-TURN-${i}`,
          calls: [{ name: 'echo', args: { text: `TOOL-ARG-T${i}-${'X'.repeat(80)}` }, id: `t${i}-echo` }],
        },
        { kind: 'text', reasoning: `SECRET-FINAL-THINKING-${i}`, text: `第${i}轮助手完整回答-A${i}。` },
      )
    } else {
      host.adapter.pending.push({ kind: 'text', text: `第${i}轮助手完整回答-A${i}。` })
    }
    host.followup(handle.agent, `第${i}轮用户提问-Q${i}。`)
    await handle.agent.whenIdle()
    if (waitAuto) {
      const expected = delay ? i - 1 : i
      if (expected >= 1) await host.waitMemory(sessionId, expected)
    }
  }
}

test('interactive compaction: click vs drag grouping (Cases A, B, C), recursive compaction, and chronological main context', async t => {
  const dir = tempDir(t, 'dsh-slim-interactive-groups-')
  const sessionId = 'session-interactive-groups'
  const store = new SlimStore(dir)
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  const activeCalls = []
  host.adapter.compressionHandler = async options => {
    const sys = textOf(options.messages[0])
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls.push({ sys, user })
      return { kind: 'text', text: `SUMMARY-${activeCalls.length}` }
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${host.adapter.calls.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // Build 8 turns
  await runTurns(host, handle, sessionId, 8, { withToolOn: new Set([1, 3]) })

  // First compact 3~5 into a single summary segment
  const ruler0 = b.inspect()
  assert.equal(ruler0.items.length, 8)
  assert.equal(ruler0.totalClosedRounds, 8)

  const job35 = b.generate({
    groups: [{ id: 'g-35', itemIds: [ruler0.items[2].id, ruler0.items[3].id, ruler0.items[4].id] }],
  })
  const done35 = await waitForPreviewDone(b, job35.previewId)
  assert.equal(done35.status, 'ready')
  assert.equal(done35.groups.length, 1)
  assert.equal(done35.groups[0].label, '3–5')
  assert.equal(done35.groups[0].scopeKind, 'range')
  assert.match(activeCalls[0].user, /Target: Turns 3–5 only/)
  for (let turn = 1; turn <= 8; turn++) {
    assert.equal(activeCalls[0].user.split('用户提问-Q' + turn).length, 2, 'each visible turn appears once')
  }
  assert.doesNotMatch(activeCalls[0].user, /TOOL-ARG|SECRET-THINKING/)
  assert.doesNotMatch(done35.groups[0].beforeContent, /提问-Q[12678]|AUTO-MEM/)

  const callsBeforeCommit = activeCalls.length
  const commit35 = await b.commit({ previewId: job35.previewId, selectedGroupIds: ['g-35'] })
  assert.equal(commit35.committedCount, 1)
  assert.equal(activeCalls.length, callsBeforeCommit, 'commit must NOT invoke compaction model again')

  // Ruler now has 6 ticks: [1] [2] [3~5 summary] [6] [7] [8]
  const ruler1 = b.inspect()
  assert.equal(ruler1.items.length, 6)
  assert.deepEqual(
    ruler1.items.map(i => ({ kind: i.kind, start: i.startTurn, end: i.endTurn })),
    [
      { kind: 'round', start: 1, end: 1 },
      { kind: 'round', start: 2, end: 2 },
      { kind: 'summary', start: 3, end: 5 },
      { kind: 'round', start: 6, end: 6 },
      { kind: 'round', start: 7, end: 7 },
      { kind: 'round', start: 8, end: 8 },
    ],
  )

  // Case A: independent clicks on [1], [3~5 summary], [6] -> 3 independent summaries (even though 3~5 and 6 are adjacent!)
  const jobA = b.generate({
    groups: [
      { id: 'click-1', itemIds: [ruler1.items[0].id] },
      { id: 'click-35', itemIds: [ruler1.items[2].id] },
      { id: 'click-6', itemIds: [ruler1.items[3].id] },
    ],
  })
  const doneA = await waitForPreviewDone(b, jobA.previewId)
  assert.equal(doneA.status, 'ready')
  assert.equal(doneA.groups.length, 3)
  assert.equal(doneA.groups[0].scopeKind, 'single-turn')
  assert.equal(doneA.groups[1].scopeKind, 'recompact-summary')
  assert.equal(doneA.groups[1].nextGeneration, 2)
  assert.equal(doneA.groups[2].scopeKind, 'single-turn')

  // Single-turn, range and recursive tasks share the prefix, even when adjacent.
  const mixed = activeCalls.slice(-3)
  const prefix = mixed[0].user.split('[Task]')[0]
  assert.equal(new Set(mixed.map(c => c.sys)).size, 1)
  assert.equal(mixed[0].sys, activeCalls[0].sys)
  assert.ok(mixed.every(c => c.user.split('[Task]')[0] === prefix))
  assert.match(prefix, /提问-Q1[\s\S]*提问-Q2[\s\S]*SUMMARY-1[\s\S]*提问-Q6[\s\S]*提问-Q8[\s\S]*<reference-memory>[\s\S]*AUTO-MEM/)
  assert.equal(prefix.split('SUMMARY-1').length, 2)
  assert.deepEqual(mixed.map(c => c.user.match(/Target: (.*?) only/)[1]), ['Turn 1', 'Turns 3–5', 'Turn 6'])
  // Recompression sees the existing summary, never the underlying raw turns 3–5.
  const recompactCall = activeCalls[activeCalls.length - 2]
  assert.match(recompactCall.user, /SUMMARY-1/)
  assert.doesNotMatch(recompactCall.user, /第3轮用户提问-Q3/)
  assert.doesNotMatch(recompactCall.user, /TOOL-ARG-T3/)

  // Commit all 3 from Case A
  await b.commit({
    previewId: jobA.previewId,
    selectedGroupIds: ['click-1', 'click-35', 'click-6'],
  })

  // Ruler should now be: [1 summary] [2] [3~5 gen-2 summary] [6 summary] [7] [8]
  const ruler2 = b.inspect()
  assert.equal(ruler2.items.length, 6)
  assert.deepEqual(
    ruler2.items.map(i => ({ kind: i.kind, start: i.startTurn, end: i.endTurn, gen: i.generation ?? 0 })),
    [
      { kind: 'summary', start: 1, end: 1, gen: 1 },
      { kind: 'round', start: 2, end: 2, gen: 0 },
      { kind: 'summary', start: 3, end: 5, gen: 2 },
      { kind: 'summary', start: 6, end: 6, gen: 1 },
      { kind: 'round', start: 7, end: 7, gen: 0 },
      { kind: 'round', start: 8, end: 8, gen: 0 },
    ],
  )

  // Verify main-model context places all 3 summaries in exact chronological positions & preserves auto-memory!
  host.adapter.pending.push({ kind: 'text', text: '第9轮回答-A9。' })
  host.followup(handle.agent, '第9轮问题-Q9。')
  await handle.agent.whenIdle()
  const turn9Main = contentsOf(mainCalls(host).at(-1))
  const pSum1 = turn9Main.indexOf('[Slim 历史摘要 · 已替代第 1 轮原始问答]')
  const pTurn2 = turn9Main.indexOf('[第 2 轮 · 工具调用 0 次]')
  const pSum35 = turn9Main.indexOf('[Slim 历史摘要 · 已替代第 3–5 轮原始问答]')
  const pSum6 = turn9Main.indexOf('[Slim 历史摘要 · 已替代第 6 轮原始问答]')
  const pTurn7 = turn9Main.indexOf('[第 7 轮 · 工具调用 0 次]')
  const pTurn8 = turn9Main.indexOf('[第 8 轮 · 工具调用 0 次]')
  const pMem = turn9Main.indexOf('[Slim 补充记忆')
  assert.ok(pSum1 >= 0 && pTurn2 > pSum1 && pSum35 > pTurn2 && pSum6 > pSum35 && pTurn7 > pSum6 && pTurn8 > pTurn7 && pMem > pTurn8,
    'chronological order of segmented summaries, remaining Q&A, and auto-memory must be strictly preserved')
  assert.doesNotMatch(turn9Main, /第1轮用户提问-Q1/)
  assert.doesNotMatch(turn9Main, /第3轮用户提问-Q3/)
  assert.doesNotMatch(turn9Main, /第6轮用户提问-Q6/)

  // Case B: Drag across [1 summary, 2, 3~5 gen-2 summary, 6 summary] -> merges into 1 summary [1~6] with gen 3
  const ruler3 = b.inspect()
  const jobB = b.generate({
    groups: [{
      id: 'drag-16',
      itemIds: [ruler3.items[0].id, ruler3.items[1].id, ruler3.items[2].id, ruler3.items[3].id],
    }],
  })
  const doneB = await waitForPreviewDone(b, jobB.previewId)
  assert.equal(doneB.groups.length, 1)
  assert.equal(doneB.groups[0].label, '1–6')
  assert.equal(doneB.groups[0].nextGeneration, 3)
  await b.commit({ previewId: jobB.previewId, selectedGroupIds: ['drag-16'] })

  const ruler4 = b.inspect()
  assert.deepEqual(
    ruler4.items.map(i => ({ kind: i.kind, start: i.startTurn, end: i.endTurn })),
    [
      { kind: 'summary', start: 1, end: 6 },
      { kind: 'round', start: 7, end: 7 },
      { kind: 'round', start: 8, end: 8 },
      { kind: 'round', start: 9, end: 9 },
    ],
  )

  // Case C: adjacent separate groups (click [1~6 summary], drag [7~8], click [9]) -> 3 separate summaries, NEVER merged
  const jobC = b.generate({
    groups: [
      { id: 'c1', itemIds: [ruler4.items[0].id] },
      { id: 'c2', itemIds: [ruler4.items[1].id, ruler4.items[2].id] },
      { id: 'c3', itemIds: [ruler4.items[3].id] },
    ],
  })
  const doneC = await waitForPreviewDone(b, jobC.previewId)
  assert.equal(doneC.groups.length, 3)
  await b.commit({ previewId: jobC.previewId, selectedGroupIds: ['c1', 'c2', 'c3'] })

  const saved = store.load(sessionId)
  assert.equal(saved.compactions.length, 3)
  assert.deepEqual(saved.compactions.map(s => [s.startTurn, s.endTurn]), [[1, 6], [7, 8], [9, 9]])
})

test('interactive compaction: material selection (covered Q&A vs uncovered full work records vs summary vs selectAll)', async t => {
  const dir = tempDir(t, 'dsh-slim-material-')
  const sessionId = 'session-material'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionDelayTurns: 1,
    },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  const activeCalls = []
  host.adapter.compressionHandler = async options => {
    const sys = textOf(options.messages[0])
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls.push({ sys, user })
      return { kind: 'text', text: `COMPACT-OUT-${activeCalls.length}` }
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-ONLY-T1` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // With compressionDelayTurns=1, after 2 turns:
  // Turn 1 is covered by auto-memory (tool output should NOT be sent in active compaction)
  // Turn 2 is deferred/uncovered (full tool call + output MUST be sent, reasoning MUST be excluded)
  await runTurns(host, handle, sessionId, 2, { withToolOn: new Set([1, 2]), waitAuto: true, delay: true })

  const ruler = b.inspect()
  assert.equal(ruler.items.length, 2)
  assert.equal(ruler.items[0].coveredByMemory, true)
  assert.equal(ruler.items[1].coveredByMemory, false)
  assert.equal(ruler.items[1].deferred, true)

  // Compact Turn 1 (covered) and Turn 2 (uncovered) as two independent partial tasks
  const job = b.generate({
    groups: [
      { id: 't1', itemIds: [ruler.items[0].id] },
      { id: 't2', itemIds: [ruler.items[1].id] },
    ],
  })
  const done = await waitForPreviewDone(b, job.previewId)
  assert.equal(done.status, 'ready')

  // All tasks see the same Q&A and reference memory. Only the selected,
  // uncovered turn receives the extra work records.
  const call1 = activeCalls[0]
  assert.match(call1.user, /第1轮用户提问-Q1/)
  assert.match(call1.user, /第1轮助手完整回答-A1/)
  assert.doesNotMatch(call1.user, /TOOL-ARG-T1/, 'covered round must NOT resend tool call args/results')
  assert.match(call1.user, /提问-Q2[\s\S]*<reference-memory>\s*## Memory\nAUTO-MEM-ONLY-T1\s*<\/reference-memory>/)
  assert.doesNotMatch(call1.user, /TOOL-ARG-T2|SECRET-THINKING|SECRET-FINAL|<selected-work-records>/)
  assert.equal(done.groups[0].beforeTokens, ruler.items[0].estimatedMainTokens)
  assert.doesNotMatch(done.groups[0].beforeContent, /提问-Q2|AUTO-MEM/)

  // Turn 2 (uncovered/deferred): work records, no duplicated Q&A or hidden reasoning.
  const call2 = activeCalls[1]
  assert.match(call2.user, /第2轮用户提问-Q2/)
  assert.match(call2.user, /TOOL-ARG-T2/, 'uncovered round MUST include tool call args/output')
  assert.doesNotMatch(call2.user, /SECRET-THINKING-TURN-2/, 'must exclude hidden reasoning')
  assert.doesNotMatch(call2.user, /SECRET-FINAL-THINKING-2/, 'must exclude hidden reasoning')
  assert.equal(call1.user.split('[Task]')[0], call2.user.split('[Supplementary work records')[0])
  assert.equal(call2.user.split('第2轮用户提问-Q2').length, 2)
  assert.equal(call2.user.split('第2轮助手完整回答-A2').length, 2)
  assert.match(call2.user, /<reference-memory>[\s\S]*AUTO-MEM-ONLY-T1[\s\S]*<selected-work-records>[\s\S]*Target: Turn 2 only/)
  assert.doesNotMatch(call2.user, /TOOL-ARG-T1/)
  assert.equal(done.groups[1].beforeTokens, ruler.items[1].estimatedMainTokens)

  b.discard(job.previewId)

  // Select-all: MUST consolidate covered Q&A + auto-memory + uncovered full work records
  const fullJob = b.generate({ selectAll: true })
  const fullDone = await waitForPreviewDone(b, fullJob.previewId)
  assert.equal(fullDone.groups.length, 1)
  assert.equal(fullDone.groups[0].scopeKind, 'full')
  const fullCall = activeCalls.at(-1)
  assert.match(fullCall.user, /第1轮用户提问-Q1/)
  assert.doesNotMatch(fullCall.user, /TOOL-ARG-T1/)
  assert.match(fullCall.user, /TOOL-ARG-T2/)
  assert.match(fullCall.user, /AUTO-MEM-ONLY-T1/)
  b.discard(fullJob.previewId)
})

test('interactive compaction: token accounting, defaultChecked rules, partial failure isolation, and discard hygiene', async t => {
  const dir = tempDir(t, 'dsh-slim-preview-rules-')
  const sessionId = 'session-preview-rules'
  const store = new SlimStore(dir)
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  let activeIdx = 0
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeIdx += 1
      if (activeIdx === 1) return { kind: 'text', text: '短摘要。' } // shorter -> defaultChecked: true
      if (activeIdx === 2) return { kind: 'text', text: '这是一段比原文更长的冗长摘要。'.repeat(40) } // longer -> defaultChecked: false
      throw new Error('simulated model timeout on group 3') // failed -> isolated
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // Turn 1: long Q&A + huge tool output (already auto-compressed, so tool output is NOT in main request!)
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'HUGE-TOOL-'.repeat(400) }, id: 'huge-1' }] },
    { kind: 'text', text: '第1轮较长回复内容。'.repeat(25) },
  )
  host.followup(handle.agent, '第1轮较长问题内容。'.repeat(20))
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  // Turn 2 & Turn 3: short turns
  for (const n of [2, 3]) {
    host.adapter.pending.push({ kind: 'text', text: `简短回答${n}` })
    host.followup(handle.agent, `简短问题${n}`)
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, n)
  }

  const ruler = b.inspect()
  // Turn 1's estimatedMainTokens must NOT include the 4000-char tool output!
  assert.ok(ruler.items[0].estimatedMainTokens < 800,
    `expected main-only token estimate < 800 (excluding tool output), got ${ruler.items[0].estimatedMainTokens}`)

  const job = b.generate({
    groups: [
      { id: 'g1', itemIds: [ruler.items[0].id] },
      { id: 'g2', itemIds: [ruler.items[1].id] },
      { id: 'g3', itemIds: [ruler.items[2].id] },
    ],
  })
  const done = await waitForPreviewDone(b, job.previewId)
  assert.equal(done.status, 'ready')
  assert.equal(done.succeededCount, 2)
  assert.equal(done.failedCount, 1)

  const [g1, g2, g3] = done.groups
  assert.equal(g1.status, 'success')
  assert.equal(g1.defaultChecked, true)
  assert.ok(g1.afterTokens < g1.beforeTokens)
  assert.ok(g1.savedPercent > 0)

  assert.equal(g2.status, 'success')
  assert.equal(g2.defaultChecked, false)
  assert.ok(g2.afterTokens >= g2.beforeTokens)
  assert.ok(g2.uncheckedReason && g2.uncheckedReason.length > 0)

  assert.equal(g3.status, 'failed')
  assert.equal(g3.defaultChecked, false)
  assert.match(g3.errorMessage, /simulated model timeout/)

  // Before commit, state & Compression tab MUST NOT contain any unconfirmed previews
  assert.equal(store.load(sessionId).compactions.length, 0)
  const historySvc = host.ctx.get('slimHistory')
  const histBefore = await historySvc.records(sessionId)
  assert.equal(histBefore.records.filter(r => r.kind === 'active').length, 0)

  // Commit g1 AND manually override g2 (user checked longer summary) while g3 failed
  const committed = await b.commit({
    previewId: job.previewId,
    selectedGroupIds: ['g1', 'g2'],
  })
  assert.equal(committed.committedCount, 2)
  assert.equal(store.load(sessionId).compactions.length, 2)

  // Verify discard hygiene on a new preview for Turn 3
  activeIdx = 0
  const rulerAfter = b.inspect()
  const jobDiscard = b.generate({
    groups: [{ id: 'g3-retry', itemIds: [rulerAfter.items[2].id] }],
  })
  await waitForPreviewDone(b, jobDiscard.previewId)
  b.discard(jobDiscard.previewId)
  assert.equal(store.load(sessionId).compactions.length, 2, 'discard must not alter saved compactions')
  const histAfter = await historySvc.records(sessionId)
  assert.equal(histAfter.records.filter(r => r.kind === 'active').length, 2, 'discarded preview must not appear in history')
})

test('interactive compaction: concurrency — new turn during preview allowed; retraction during preview blocks commit atomically', async t => {
  const dir = tempDir(t, 'dsh-slim-concurrency-')
  const sessionId = 'session-concurrency'
  const store = new SlimStore(dir)
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'CONCURRENT-SUMMARY' }
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${host.adapter.calls.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 3)

  // Generate preview for Turn 1
  const ruler = b.inspect()
  const job = b.generate({ groups: [{ id: 'g1', itemIds: [ruler.items[0].id] }] })
  const done = await waitForPreviewDone(b, job.previewId)
  assert.equal(done.status, 'ready')

  // While preview is open, user continues chatting (Turn 4)! Session must NOT be locked.
  host.adapter.pending.push({ kind: 'text', text: '第4轮新回答-A4。' })
  host.followup(handle.agent, '第4轮新问题-Q4。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 4)

  // Commit Turn 1 preview -> MUST succeed and preserve Turn 4 & auto-memory!
  const res = await b.commit({ previewId: job.previewId, selectedGroupIds: ['g1'] })
  assert.equal(res.committedCount, 1)
  const saved = store.load(sessionId)
  assert.equal(saved.compactions.length, 1)
  assert.equal(saved.compactions[0].startTurn, 1)
  assert.equal(saved.memory.coversThroughTurn, 4, 'newly appended turn memory must be preserved')

  // Now generate preview for Turn 3, then simulate retraction of Turn 3 before commit
  const ruler2 = b.inspect()
  const turn3Item = ruler2.items.find(i => i.startTurn === 3)
  const jobStale = b.generate({ groups: [{ id: 'g3', itemIds: [turn3Item.id] }] })
  await waitForPreviewDone(b, jobStale.previewId)

  // Retract Turn 3 natively using real DSH surfaceOp replace
  const session = handle.agent.session
  const nodes = [...session.surface.nodes]
  const round3 = captureEffective(session).transcript.byTurn.get(3)
  const seqs3 = round3.events.filter(e => nodes.includes(e.seq)).map(e => e.seq)
  const first3 = nodes.indexOf(seqs3[0]), last3 = nodes.indexOf(seqs3.at(-1))
  session.append('user/message', host.createUserMessage({ source: { kind: 'test-retraction' }, content: [] }),
    { surfaceOp: { op: 'replace', startSeq: seqs3[0], endSeq: seqs3.at(-1) }, sourceEventSeqs: nodes.slice(first3, last3 + 1) })

  await assert.rejects(
    () => b.commit({ previewId: jobStale.previewId, selectedGroupIds: ['g3'] }),
    err => err?.code === 'PREVIEW_STALE',
    'commit must fail atomically with PREVIEW_STALE when selected history changed',
  )
  // State must remain unchanged (still only Turn 1 compacted)
  assert.equal(store.load(sessionId).compactions.length, 1)
})

test('interactive compaction: auto-compression skips compacted rounds without skipping uncompacted middle rounds, and history lookup works after recursive compaction', async t => {
  const dir = tempDir(t, 'dsh-slim-auto-skip-')
  const sessionId = 'session-auto-skip'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionDelayTurns: 1,
    },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  const autoSeqs = []
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'COMPACT-SEG' }
    }
    autoSeqs.push(user)
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${autoSeqs.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // 3 turns with delay=1: turns 1 & 2 auto-compressed, turn 3 deferred
  await runTurns(host, handle, sessionId, 3, { withToolOn: new Set([1]), waitAuto: true, delay: true })

  // Compact turn 1 twice (recursive gen 2), and compact turn 3 (deferred)
  const r0 = b.inspect()
  const j1 = b.generate({
    groups: [
      { id: 'g1', itemIds: [r0.items[0].id] },
      { id: 'g3', itemIds: [r0.items[2].id] },
    ],
  })
  await waitForPreviewDone(b, j1.previewId)
  await b.commit({ previewId: j1.previewId, selectedGroupIds: ['g1', 'g3'] })

  // Re-compact turn 1 summary -> generation 2
  const r1 = b.inspect()
  const j1b = b.generate({ groups: [{ id: 'g1b', itemIds: [r1.items[0].id] }] })
  await waitForPreviewDone(b, j1b.previewId)
  await b.commit({ previewId: j1b.previewId, selectedGroupIds: ['g1b'] })

  // Send Turn 4 -> with delay=1, Turn 3 is already compacted so auto-compression must NOT re-run on Turn 3!
  const autoCountBeforeT4 = autoSeqs.length
  host.adapter.pending.push({ kind: 'text', text: '第4轮回答-A4。' })
  host.followup(handle.agent, '第4轮问题-Q4。')
  await handle.agent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(autoSeqs.length, autoCountBeforeT4, 'auto-compression should skip already-compacted Turn 3')

  // Send Turn 5 -> Turn 4 becomes eligible and MUST be auto-compressed!
  host.adapter.pending.push({ kind: 'text', text: '第5轮回答-A5。' })
  host.followup(handle.agent, '第5轮问题-Q5。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 4)
  assert.equal(autoSeqs.length, autoCountBeforeT4 + 1)
  assert.match(autoSeqs.at(-1), /第4轮用户提问-Q4|第4轮问题-Q4/)

  // Verify history lookup tools (read_chat_turn & read_tool_call) still return original Turn 1 after 2 generations of compaction!
  const turn1Lookup = await host.ctx.tools.get('read_chat_turn').execute({ turn: 1 }, { agent: handle.agent })
  const tool1Lookup = await host.ctx.tools.get('read_tool_call').execute({ turn: 1, call: '001' }, { agent: handle.agent })
  assert.ok(JSON.stringify(turn1Lookup).includes('第1轮用户提问-Q1'))
  assert.ok(JSON.stringify(tool1Lookup).includes('TOOL-ARG-T1'))

  // Verify Compression tab (`SlimHistoryService`) shows active segmented summaries & active vs superseded badges
  const historySvc = host.ctx.get('slimHistory')
  const current = await historySvc.current(sessionId)
  assert.equal(current.compactions.length, 2)
  assert.equal(current.compactions[0].generation, 2)
  assert.equal(current.compactions[0].startTurn, 1)
  assert.equal(current.compactions[1].startTurn, 3)
  assert.ok(current.memory && current.memory.coversThroughTurn >= 4)

  const records = await historySvc.records(sessionId)
  const activeRecords = records.records.filter(r => r.kind === 'active')
  assert.equal(activeRecords.length, 3, '3 active commits: g1 gen1, g3 gen1, g1b gen2')
  assert.equal(activeRecords.filter(r => r.isCurrentActive).length, 2, 'only g1b and g3 are currently active')
  assert.equal(activeRecords.filter(r => !r.isCurrentActive).length, 1, 'g1 gen1 is superseded')
})

test('interactive compaction: dual preset RPC (slim-standard), legacy state upgrade, and client commandUi.decorate scoping', async t => {
  const dir = tempDir(t, 'dsh-slim-dual-rpc-')
  const sessionId = 'session-std-rpc'
  const store = new SlimStore(dir)
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      mode: 'standard',
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
    },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'STD-SUMMARY' }
    }
    return { kind: 'text', text: '## Memory\nSTD-AUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'fake', model: 'fake-1' },
  })
  t.after(async () => { await handle.dispose() })

  await runTurns(host, handle, sessionId, 2)

  // Verify RPC bridge works for slim-standard mode (and rejects non-owner)
  const nonOwner = await host.callRpc('compactInspect', { sessionId }, { principal: { kind: 'guest' } })
  assert.equal(nonOwner.ok, false)
  assert.equal(nonOwner.error.code, 'forbidden')

  const inspectRes = await host.callRpc('compactInspect', { sessionId })
  assert.equal(inspectRes.ok, true)
  assert.equal(inspectRes.value.items.length, 2)

  const genRes = await host.callRpc('compactGenerate', {
    sessionId,
    groups: [{ id: 'std-1', itemIds: [inspectRes.value.items[0].id] }],
  })
  assert.equal(genRes.ok, true)
  const previewId = genRes.value.previewId

  const b = host.bridge(sessionId)
  await waitForPreviewDone(b, previewId)

  const progRes = await host.callRpc('compactProgress', { sessionId, previewId })
  assert.equal(progRes.ok, true)
  assert.equal(progRes.value.status, 'ready')

  const commitRes = await host.callRpc('compactCommit', {
    sessionId,
    previewId,
    selectedGroupIds: ['std-1'],
  })
  assert.equal(commitRes.ok, true)
  assert.equal(commitRes.value.committedCount, 1)

  // Legacy state.compaction upgrade check: save legacy-only shape and inspect via bridge
  const raw = store.load(sessionId)
  const legacyOnly = {
    ...raw,
    compactions: undefined,
    compaction: {
      summary: 'LEGACY-PREFIX-SUMMARY',
      coversThroughSeq: raw.compactions[0].endSeq,
      coversThroughTurn: 1,
      historyDigest: raw.compactions[0].historyDigest,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  }
  delete legacyOnly.compactions
  store.save(sessionId, legacyOnly)

  const inspectedLegacy = b.inspect()
  assert.equal(inspectedLegacy.items[0].kind, 'summary')
  assert.equal(inspectedLegacy.items[0].startTurn, 1)
  assert.equal(inspectedLegacy.items[0].endTurn, 1)

  // Verify client commandUi.decorate scoping: hijacks /compact ONLY on slim & slim-standard, NOT on native ptc/standard
  let bundle
  runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController, setTimeout, clearTimeout,
  })
  const mockReact = { createElement: () => null, Fragment: 'fragment', useState: v => [v, () => {}], useEffect() {}, useRef: v => ({ current: v }), useMemo: f => f(), useCallback: f => f }
  const client = bundle.factory(() => mockReact)
  const { Context } = await loadPackage('cordis')
  const cctx = new Context()
  t.after(() => cctx.fiber.dispose())
  let compactDecorator = null
  let overlayComponent = null
  const mockReactWithEffect = {
    createElement: () => null,
    Fragment: 'fragment',
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: fn => { fn() },
    useRef: v => ({ current: v }),
    useMemo: f => f(),
    useCallback: f => f,
  }
  const clientWithEffect = bundle.factory(() => mockReactWithEffect)
  cctx.provide('locale', { register: () => () => {}, bind: () => k => k })
  cctx.provide('slots', {
    inject: (_n, fn) => fn(),
    register: (opts, comp) => {
      if (opts?.name === 'conversation.input.overlay') overlayComponent = comp
      return () => {}
    },
  })
  cctx.provide('connection', { rpc: { call: async () => ({ ok: true }) } })
  cctx.provide('commandUi', {
    decorate(def) {
      if (def?.name === 'compact') compactDecorator = def
      return () => {}
    },
  })
  await cctx.plugin(clientWithEffect)
  assert.ok(compactDecorator, 'client must decorate compact via commandUi.decorate')
  assert.equal(compactDecorator.ui?.kind, 'action')
  assert.ok(overlayComponent, 'client must register conversation.input.overlay')

  // Simulate session preset registration via the overlay slot for all 4 presets
  overlayComponent({ sessionId: 's1', useProjection: () => 'slim' })
  overlayComponent({ sessionId: 's2', useProjection: () => 'slim-standard' })
  overlayComponent({ sessionId: 's3', useProjection: () => 'ptc' })
  overlayComponent({ sessionId: 's4', useProjection: () => 'standard' })

  assert.equal(compactDecorator.available({ sessionId: 's1' }), true)
  assert.equal(compactDecorator.available({ sessionId: 's2' }), true)
  assert.equal(compactDecorator.available({ sessionId: 's3' }), false)
  assert.equal(compactDecorator.available({ sessionId: 's4' }), false)
})

test('interactive compaction regression (Issue 3): live token recalculation & defaultChecked flip after new turn updates auto-memory, and stale isFull never mixes unseen turn memory', async t => {
  const dir = tempDir(t, 'dsh-slim-issue3-')
  const sessionId = 'session-issue3'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
    },
  })
  t.after(async () => { await host.dispose() })

  const activePrompts = []
  let autoCount = 0
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activePrompts.push(user)
      // Return a summary slightly longer than the 2 short Q&A rounds alone,
      // but much shorter than Q&A + long auto-memory.
      return { kind: 'text', text: '摘要结论：' + '保留要点。'.repeat(28) }
    }
    autoCount += 1
    if (autoCount === 3) {
      return { kind: 'text', text: '## Memory\nAUTO-MEM-T3-SECRET ' + '第三轮最新自动补充记忆。'.repeat(60) }
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${autoCount} ` + '很长的自动补充记忆内容。'.repeat(90) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // 2 short turns with a long auto-memory
  await runTurns(host, handle, sessionId, 2, { waitAuto: true })
  const r0 = b.inspect()
  assert.equal(r0.items.length, 2)
  assert.ok(r0.memoryEstimatedTokens > 400)

  // Generate full preview at Turn 2: initially beforeTokens includes auto-memory -> net savings -> defaultChecked=true
  const jFull = b.generate({ selectAll: true })
  const readyBeforeT3 = await waitForPreviewDone(b, jFull.previewId)
  assert.equal(readyBeforeT3.groups[0].mode, 'full')
  assert.ok(readyBeforeT3.groups[0].savedTokens > 0, 'initially saves tokens when auto-memory would be reset')
  assert.equal(readyBeforeT3.groups[0].defaultChecked, true)

  // Keep preview alive, continue Turn 3, wait for auto-memory to advance to Turn 3
  host.adapter.pending.push({ kind: 'text', text: '第3轮回复-A3。' })
  host.followup(handle.agent, '第3轮提问-Q3。')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 3)

  // Live refresh of preview must no longer count auto-memory as freed -> net increase -> defaultChecked=false!
  const refreshed = b.progress(jFull.previewId)
  assert.equal(refreshed.groups[0].memoryPreserved, true)
  assert.ok(refreshed.groups[0].beforeTokens < readyBeforeT3.groups[0].beforeTokens, 'beforeTokens dropped preserved auto-memory')
  assert.ok(refreshed.groups[0].savedTokens < 0, 'actual delta is now a net increase')
  assert.equal(refreshed.groups[0].defaultChecked, false, 'defaultChecked flipped to false')
  assert.match(refreshed.groups[0].uncheckedReason ?? '', /保留|增加/)
  b.discard(jFull.previewId)

  // Subcase B: stale isFull: true from old 2-turn ruler must NOT pull Turn 3 auto-memory into Turns 1-2
  activePrompts.length = 0
  const jStaleFull = b.generate({
    groups: [{ id: 'g12', itemIds: [r0.items[0].id, r0.items[1].id], isFull: true }],
  })
  const staleRes = await waitForPreviewDone(b, jStaleFull.previewId)
  assert.equal(staleRes.groups[0].mode, 'partial', 'stale isFull flag must be downgraded to partial when Turn 3 exists')
  assert.ok(!activePrompts[0].includes('AUTO-MEM-T3-SECRET'), 'Turn 3 auto-memory must never leak into Turns 1-2 compaction')
  b.discard(jStaleFull.previewId)
})

test('interactive compaction regression (Issue 4): commit while resumed auto-compression is running (late success, late failure, and partial uncovered continuation)', async t => {
  const dir = tempDir(t, 'dsh-slim-issue4-')
  const sessionId = 'session-issue4'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
    },
  })
  t.after(async () => { await host.dispose() })

  let autoGate = null
  let autoMode = 'normal' // 'normal' | 'gate-succeed' | 'gate-fail'
  let autoStarted = null
  const autoPrompts = []
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'ACTIVE-SUMMARY-OK' }
    }
    autoPrompts.push(user)
    if (autoMode === 'gate-succeed' || autoMode === 'gate-fail') {
      const mode = autoMode
      autoMode = 'normal'
      autoStarted?.()
      await new Promise(resolve => { autoGate = resolve })
      if (mode === 'gate-fail') {
        throw Object.assign(new Error('late network error'), { code: 'NETWORK_ERROR' })
      }
      return { kind: 'text', text: '## Memory\nLATE-AUTO-MEMORY' }
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${autoPrompts.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)
  const historySvc = host.ctx.get('slimHistory')

  // Subcase A: late success after full commit must not leave overview.active=true or stuck compressing
  autoMode = 'gate-succeed'
  let startedP = new Promise(resolve => { autoStarted = resolve })
  host.adapter.pending.push({ kind: 'text', text: '第1轮回答-A1。' })
  host.followup(handle.agent, '第1轮提问-Q1。')
  await handle.agent.whenIdle()
  await startedP

  // Start preview (supersedes gated auto-compression). Arm gate again for the resumed auto-compression after preview finishes!
  autoMode = 'gate-succeed'
  let resumedP = new Promise(resolve => { autoStarted = resolve })
  const j1 = b.generate({ selectAll: true })
  // Unblock the first superseded auto call if needed
  autoGate?.()
  await waitForPreviewDone(b, j1.previewId)
  await resumedP

  // Commit Turn 1 while resumed auto-compression is in-flight, then release gate to succeed
  await b.commit({ previewId: j1.previewId, selectedGroupIds: [j1.groups[0].id] })
  autoGate?.()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(historySvc.overview(sessionId).active, false, 'overview.active must be false after commit + late auto success')
  assert.equal(historySvc.failureNotice(sessionId), null)

  // Subcase B: Turn 2 arrives, auto-compression starts and will late-fail after Turn 2 active commit
  autoMode = 'gate-fail'
  startedP = new Promise(resolve => { autoStarted = resolve })
  host.adapter.pending.push({ kind: 'text', text: '第2轮回答-A2。' })
  host.followup(handle.agent, '第2轮提问-Q2。')
  await handle.agent.whenIdle()
  await startedP

  const r2 = b.inspect()
  autoMode = 'gate-fail'
  resumedP = new Promise(resolve => { autoStarted = resolve })
  const j2 = b.generate({ groups: [{ id: 'g2', itemIds: [r2.items[1].id] }] })
  autoGate?.()
  await waitForPreviewDone(b, j2.previewId)
  await resumedP

  await b.commit({ previewId: j2.previewId, selectedGroupIds: ['g2'] })
  autoGate?.()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(historySvc.overview(sessionId).active, false, 'overview.active must be false after commit + late auto failure')
  assert.equal(historySvc.failureNotice(sessionId), null, 'late auto failure on compacted turn must not raise failureNotice')
  const failedAutoOnT2 = historySvc.records(sessionId).records.filter(r => r.kind === 'auto' && r.turn === 2 && r.status === 'failed')
  assert.equal(failedAutoOnT2.length, 0, 'late auto failure must not pollute Turn 2 auto history')
})

function retractTurn(host, session, turn) {
  const nodes = [...session.surface.nodes]
  const round = captureEffective(session).transcript.byTurn.get(turn)
  const seqs = round.events.filter(e => nodes.includes(e.seq)).map(e => e.seq)
  const first = nodes.indexOf(seqs[0]), last = nodes.indexOf(seqs.at(-1))
  session.append('user/message', host.createUserMessage({ source: { kind: 'test-retraction' }, content: [] }),
    { surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1) }, sourceEventSeqs: nodes.slice(first, last + 1) })
}

test('partial compaction: small windows drop distant context first, never truncate the selection, and isolate oversized groups', async t => {
  const dir = tempDir(t, 'dsh-slim-reference-budget-')
  const sessionId = 'session-ref-budget'
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, mode: 'standard', compressionRetries: 0, summaryMaxTokens: 256 },
  })
  t.after(() => host.dispose())
  const calls = []
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      calls.push(textOf(options.messages[1]))
      return { kind: 'text', text: 'TARGET-ONLY' }
    }
    return { kind: 'text', text: '## Memory\nWORKING-MEMORY' }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => handle.dispose())
  const b = host.bridge(sessionId)
  for (let i = 1; i <= 5; i++) {
    const body = i === 1 || i === 5 ? '远'.repeat(5000) : '近'.repeat(100)
    host.adapter.pending.push({ kind: 'text', text: `A${i}-${body}-END${i}` })
    host.followup(handle.agent, `Q${i}`)
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, i)
  }
  const { items } = b.inspect()
  const original = host.ctx.llm.resolveModelInfo.bind(host.ctx.llm)
  host.ctx.llm.resolveModelInfo = async (...args) => ({
    ...await original(...args), context: { contextWindow: 3000 },
  })
  const job = b.generate({ groups: [0, 2].map(i => ({ id: 'g' + i, itemIds: [items[i].id] })) })
  const result = await waitForPreviewDone(b, job.previewId)
  assert.equal(result.groups[0].errorCode, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(result.groups[1].status, 'success')
  assert.equal(calls.length, 1)
  assert.match(calls[0], /Q2[\s\S]*END2[\s\S]*Q3[\s\S]*END3[\s\S]*Q4[\s\S]*END4[\s\S]*WORKING-MEMORY[\s\S]*Target: Turn 3 only/)
  assert.doesNotMatch(calls[0], /Q1|Q5|远/)
  assert.ok(result.groups[1].inputChars > calls[0].length, 'inputChars includes system prompt + user prompt total')
  assert.equal(result.groups[1].beforeTokens, items[2].estimatedMainTokens)
  assert.doesNotMatch(result.groups[1].beforeContent, /Q2|Q4|WORKING-MEMORY/)
  b.discard(job.previewId)
  assert.equal(b.inspect().items.length, 5)
})

test('partial compaction: server overflow retries once with less context, rechecking withdrawals before sending', async t => {
  const dir = tempDir(t, 'dsh-slim-reference-live-')
  const sessionId = 'session-ref-live'
  const host = await createInteractiveHost({ slimConfig: { storageDir: dir, compressionRetries: 0 } })
  t.after(() => host.dispose())
  const calls = []
  const overflow = { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'limited' } }
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind !== 'slim-active-compaction') {
      return { kind: 'text', text: '## Memory\nMEM-' + options.messages[1].content[0].text.slice(-12).trim() }
    }
    calls.push(textOf(options.messages[1]))
    if (calls.length === 1) retractTurn(host, handle.agent.session, 5)
    if (calls.length === 2) return { kind: 'text', text: 'OK' }
    return overflow
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => handle.dispose())
  const b = host.bridge(sessionId)
  await runTurns(host, handle, sessionId, 5)
  const { items } = b.inspect()
  const launch = () => b.generate({ groups: [{ id: 'g3', itemIds: [items[2].id] }] })
  const success = await waitForPreviewDone(b, launch().previewId)
  assert.equal(success.groups[0].status, 'success')
  assert.equal(calls.length, 2)
  assert.match(calls[0], /提问-Q5/)
  assert.doesNotMatch(calls[1], /提问-Q5|回答-A5/)
  assert.ok(calls[1].length < calls[0].length)
  assert.ok(success.groups[0].inputChars > calls[0].length + calls[1].length, 'inputChars sums total input of all preview calls')
  b.discard(success.previewId)
  const failed = await waitForPreviewDone(b, launch().previewId)
  assert.equal(calls.length, 4, 'no unbounded retry')
  for (const input of calls) assert.match(input, /提问-Q3[\s\S]*回答-A3[\s\S]*Target: Turn 3 only/)
  assert.equal(failed.groups[0].errorCode, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(failed.groups[0].afterContent, null)
})

test('partial compaction: an unrelated retraction during model resolution removes obsolete reference dialogue and memory', async t => {
  const dir = tempDir(t, 'dsh-slim-ref-retract-')
  const sessionId = 'session-ref-retract'
  const host = await createInteractiveHost({ slimConfig: { storageDir: dir, compressionRetries: 0 } })
  t.after(() => host.dispose())
  const calls = []
  let auto = 0
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      calls.push(textOf(options.messages[1]))
      return { kind: 'text', text: 'TARGET' }
    }
    return { kind: 'text', text: '## Memory\nMEMORY-' + (++auto) }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => handle.dispose())
  const b = host.bridge(sessionId)
  await runTurns(host, handle, sessionId, 3)
  const { items } = b.inspect()
  const original = host.ctx.llm.resolveModelInfo.bind(host.ctx.llm)
  host.ctx.llm.resolveModelInfo = async (...args) => {
    const info = await original(...args)
    retractTurn(host, handle.agent.session, 3)
    return info
  }
  const job = b.generate({ groups: [{ id: 'g1', itemIds: [items[0].id] }] })
  const done = await waitForPreviewDone(b, job.previewId)
  assert.equal(done.groups[0].status, 'success')
  assert.equal(calls.length, 1)
  assert.match(calls[0], /提问-Q1[\s\S]*提问-Q2/)
  assert.doesNotMatch(calls[0], /提问-Q3|回答-A3|MEMORY-3/)
})

test('interactive compaction regression (Issue 5.1): retracting Turn 3 mid-generation skips LLM call for Group 2 and marks it stale', async t => {
  const dir = tempDir(t, 'dsh-slim-issue51-')
  const sessionId = 'session-issue51'
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  let releaseG1 = null
  let g1Started = null
  const activeSent = []
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeSent.push(user)
      if (activeSent.length === 1) {
        g1Started?.()
        await new Promise(resolve => { releaseG1 = resolve })
      }
      return { kind: 'text', text: `SEG-OUT-${activeSent.length}` }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 3, { waitAuto: true })
  const r0 = b.inspect()
  assert.equal(r0.items.length, 3)

  const g1Ready = new Promise(resolve => { g1Started = resolve })
  const job = b.generate({
    groups: [
      { id: 'g1', itemIds: [r0.items[0].id] },
      { id: 'g3', itemIds: [r0.items[2].id] },
    ],
  })
  await g1Ready

  // Retract Turn 3 while Group 1 is still generating
  retractTurn(host, handle.agent.session, 3)

  releaseG1()
  const finalSnap = await waitForPreviewDone(b, job.previewId)
  assert.equal(activeSent.length, 1, 'Group 2 must NOT be sent to the LLM after Turn 3 was retracted')
  const g1 = finalSnap.groups.find(g => g.id === 'g1')
  const g3 = finalSnap.groups.find(g => g.id === 'g3')
  assert.equal(g1.status, 'success')
  assert.equal(g3.status, 'failed')
  assert.equal(g3.stale, true)
  assert.equal(g3.errorCode, 'PREVIEW_STALE')
  assert.equal(g3.defaultChecked, false)

  // Group 1 can still be committed cleanly
  const res = await b.commit({ previewId: job.previewId, selectedGroupIds: ['g1'] })
  assert.equal(res.committedCount, 1)
})

test('interactive compaction regression (Issue 5.2): retraction during store.save rejects entire multi-segment commit atomically with zero partial write', async t => {
  const dir = tempDir(t, 'dsh-slim-issue52-')
  const sessionId = 'session-issue52'
  const store = new SlimStore(dir)
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'ATOMIC-SEG' }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 3, { waitAuto: true })
  const r0 = b.inspect()
  const job = b.generate({
    groups: [
      { id: 'g1', itemIds: [r0.items[0].id] },
      { id: 'g3', itemIds: [r0.items[2].id] },
    ],
  })
  await waitForPreviewDone(b, job.previewId)

  // Intercept SlimStore.prototype.save once to retract Turn 3 mid-save right before canPublish()
  const origSave = SlimStore.prototype.save
  let intercepted = false
  SlimStore.prototype.save = async function patchedSave(sid, state, canPublish) {
    if (!intercepted && sid === sessionId && Array.isArray(state?.compactions) && state.compactions.length === 2) {
      intercepted = true
      retractTurn(host, handle.agent.session, 3)
    }
    return origSave.call(this, sid, state, canPublish)
  }
  t.after(() => { SlimStore.prototype.save = origSave })

  await assert.rejects(
    () => b.commit({ previewId: job.previewId, selectedGroupIds: ['g1', 'g3'] }),
    err => err?.code === 'PREVIEW_STALE',
  )
  assert.equal(intercepted, true)

  // Verify ZERO partial write on disk and in live state!
  const persisted = store.load(sessionId)
  assert.equal(persisted?.compactions?.length ?? 0, 0, 'disk must not have partial Turn 1 segment')
  const historySvc = host.ctx.get('slimHistory')
  assert.equal(historySvc.current(sessionId).compactions.length, 0, 'live state must not have partial Turn 1 segment')
})

test('interactive compaction regression (Issue 5.3): retracting Turn 2 preserves Turn 3 active history record and summary readability', async t => {
  const dir = tempDir(t, 'dsh-slim-issue53-')
  const sessionId = 'session-issue53'
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  let activeIdx = 0
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeIdx += 1
      return { kind: 'text', text: `ACTIVE-SEG-BODY-${activeIdx}` }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)
  const historySvc = host.ctx.get('slimHistory')

  await runTurns(host, handle, sessionId, 3, { waitAuto: true })
  const r0 = b.inspect()
  const job = b.generate({
    groups: [
      { id: 'g2', itemIds: [r0.items[1].id] },
      { id: 'g3', itemIds: [r0.items[2].id] },
    ],
  })
  await waitForPreviewDone(b, job.previewId)
  const committed = await b.commit({ previewId: job.previewId, selectedGroupIds: ['g2', 'g3'] })
  const seg3Id = committed.segments.find(s => s.startTurn === 3).id
  await new Promise(resolve => setTimeout(resolve, 60))

  // Retract Turn 2
  retractTurn(host, handle.agent.session, 2)

  // Live check: Turn 2 active record dropped, Turn 3 active record preserved & readable!
  const liveCurrent = historySvc.current(sessionId)
  assert.equal(liveCurrent.compactions.length, 1)
  assert.equal(liveCurrent.compactions[0].id, seg3Id)

  const liveRecords = historySvc.records(sessionId).records.filter(r => r.kind === 'active')
  assert.equal(liveRecords.length, 1, 'Turn 3 active history record must survive Turn 2 retraction')
  assert.equal(liveRecords[0].recordId, seg3Id)
  assert.equal(historySvc.summary(sessionId, liveRecords[0].seq, 'active', seg3Id), 'ACTIVE-SEG-BODY-2')
})

test('interactive compaction regression (Issue 6.1): deferred round with tool calls exposes full work records in beforeDetails while keeping beforeTokens separate from inputChars', async t => {
  const dir = tempDir(t, 'dsh-slim-issue61-')
  const sessionId = 'session-issue61'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionDelayTurns: 1,
    },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'DEFERRED-SUMMARY' }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 1, { withToolOn: new Set([1]), waitAuto: false, delay: true })
  const r0 = b.inspect()
  assert.equal(r0.items[0].deferred, true)

  const job = b.generate({ groups: [{ id: 'g1', itemIds: [r0.items[0].id] }] })
  const ready = await waitForPreviewDone(b, job.previewId)
  const g1 = ready.groups[0]
  assert.equal(g1.status, 'success')
  assert.ok(g1.inputChars > 0, 'inputChars should reflect actual compression prompt input length')
  assert.ok(Array.isArray(g1.beforeDetails) && g1.beforeDetails.length === 1, 'beforeDetails must expose full tool records for deferred round')
  assert.match(g1.beforeDetails[0].content, /Tool call.*echo/)
  assert.match(g1.beforeDetails[0].content, /TOOL-ARG-T1/)
  b.discard(job.previewId)
})

// ============================================================================
// Targeted regression tests for d8262f2 independent acceptance findings
// ============================================================================

test('interactive compaction regression (Round 2 Issue 1A): retracted preview group scrubs beforeContent, beforeDetails, and afterContent from preview API', async t => {
  const dir = tempDir(t, 'dsh-slim-r2-1a-')
  const sessionId = 'session-r2-1a'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionDelayTurns: 1,
    },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'SECRET-CANDIDATE-SUMMARY-T2' }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 2, { withToolOn: new Set([2]), waitAuto: true, delay: true })

  const r0 = b.inspect()
  assert.equal(r0.items.length, 2)
  const job = b.generate({ groups: [{ id: 'g2', itemIds: [r0.items[1].id] }] })
  const ready = await waitForPreviewDone(b, job.previewId)
  const beforeRetract = ready.groups[0]
  assert.equal(beforeRetract.stale, false)
  assert.ok(beforeRetract.beforeContent?.includes('第2轮用户提问-Q2'))
  assert.ok(beforeRetract.beforeDetails.length === 1 && beforeRetract.beforeDetails[0].content.includes('TOOL-ARG-T2'))
  assert.equal(beforeRetract.afterContent, 'SECRET-CANDIDATE-SUMMARY-T2')

  // Retract Turn 2 while preview is kept (e.g. minimized)
  retractTurn(host, handle.agent.session, 2)

  // Polling/restoring preview must mark stale and completely scrub retracted Q&A, tool records, and summary
  const afterRetract = b.progress(job.previewId)
  const g2 = afterRetract.groups[0]
  assert.equal(g2.stale, true)
  assert.ok(g2.staleReason, 'staleReason must explain why candidate is invalidated')
  assert.equal(g2.defaultChecked, false)
  assert.equal(g2.beforeContent, null, 'retracted beforeContent must be scrubbed')
  assert.deepEqual(g2.beforeDetails, [], 'retracted beforeDetails (tool records) must be scrubbed')
  assert.equal(g2.afterContent, null, 'retracted afterContent must be scrubbed')
  assert.equal(g2.beforeTokens, null, 'retracted beforeTokens must be cleared')
  assert.equal(g2.afterTokens, null, 'retracted afterTokens must be cleared')
  b.discard(job.previewId)
})

test('interactive compaction regression (Round 2 Issue 1B): retracting Turn 3 while awaiting resolveModelInfo prevents LLM request from being sent', async t => {
  const dir = tempDir(t, 'dsh-slim-r2-1b-')
  const sessionId = 'session-r2-1b'
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  const activePromptInputs = []
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activePromptInputs.push(JSON.stringify(options.messages))
      return { kind: 'text', text: 'SHOULD-NOT-BE-CALLED' }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 3, { waitAuto: true })
  const r0 = b.inspect()
  assert.equal(r0.items.length, 3)

  // Block resolveModelInfo until we retract Turn 3
  let resolveModelEntered
  const modelEntered = new Promise(resolve => { resolveModelEntered = resolve })
  let releaseModelInfo
  const modelGate = new Promise(resolve => { releaseModelInfo = resolve })
  const origResolveModelInfo = host.ctx.llm.resolveModelInfo.bind(host.ctx.llm)
  host.ctx.llm.resolveModelInfo = async (...args) => {
    resolveModelEntered()
    await modelGate
    return origResolveModelInfo(...args)
  }

  const job = b.generate({ groups: [{ id: 'g3', itemIds: [r0.items[2].id] }] })
  await modelEntered

  // Retract Turn 3 while awaiting resolveModelInfo
  retractTurn(host, handle.agent.session, 3)
  assert.equal(b.inspect().items.length, 2, 'live ruler should only have Turns 1-2')

  // Release resolveModelInfo and wait for job to settle
  releaseModelInfo()
  const finished = await waitForPreviewDone(b, job.previewId)

  assert.equal(activePromptInputs.length, 0, 'compaction LLM must NOT be called with retracted Turn 3 material')
  assert.equal(finished.groups[0].status, 'failed')
  assert.equal(finished.groups[0].stale, true)
  assert.equal(finished.groups[0].errorCode, 'PREVIEW_STALE')
  assert.equal(finished.groups[0].beforeContent, null)
  assert.deepEqual(finished.groups[0].beforeDetails, [])
  assert.equal(finished.groups[0].afterContent, null)
  b.discard(job.previewId)
})

test('interactive compaction regression (Round 2 Issue 2): discontinuous active compaction on Turns 1 and 3 still auto-compresses uncovered middle Turn 2', async t => {
  const dir = tempDir(t, 'dsh-slim-r2-2-')
  const sessionId = 'session-r2-2'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      compressionDelayTurns: 1,
      compressionWaitMs: 30,
    },
  })
  t.after(async () => { await host.dispose() })

  let turn1Started
  const turn1StartedPromise = new Promise(resolve => { turn1Started = resolve })
  let turn1Resumed
  const turn1ResumedPromise = new Promise(resolve => { turn1Resumed = resolve })
  let blockPhase = 'initial'
  let autoCalls = []
  let activeCalls = 0

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls += 1
      return { kind: 'text', text: `ACTIVE-DISCONT-${activeCalls}` }
    }
    const text = JSON.stringify(options.messages)
    autoCalls.push(text)
    if (text.includes('第1轮用户提问-Q1') && (blockPhase === 'initial' || blockPhase === 'resumed')) {
      const phase = blockPhase
      blockPhase = 'none'
      if (phase === 'initial') turn1Started()
      else turn1Resumed()
      await new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    }
    return { kind: 'text', text: `## Memory\nAUTO-MEM-${autoCalls.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  // Complete 4 turns with compressionDelayTurns=1 (Turns 1-3 eligible, Turn 4 deferred)
  // Turn 1 auto-compression starts on Turn 2 and stays blocked while Turns 3 & 4 finish.
  await runTurns(host, handle, sessionId, 4, { waitAuto: false, delay: true })
  await turn1StartedPromise

  // Generate preview for Turns 1 & 3 (discontinuous). Starting preview supersedes Turn 1 auto-task;
  // once preview finishes, Turn 1 auto-task resumes with throughSeq covering through Turn 3.
  blockPhase = 'resumed'
  const r0 = b.inspect()
  assert.equal(r0.items.length, 4)
  const job = b.generate({
    groups: [
      { id: 'g1', itemIds: [r0.items[0].id] },
      { id: 'g3', itemIds: [r0.items[2].id] },
    ],
  })
  await waitForPreviewDone(b, job.previewId)
  await turn1ResumedPromise

  // Commit discontinuous Turns 1 & 3 while Turn 1 auto-task is running
  await b.commit({ previewId: job.previewId, selectedGroupIds: ['g1', 'g3'] })

  // Turn 2 MUST be automatically compressed right away (without waiting for Turn 5)
  await host.waitMemory(sessionId, 2)
  await new Promise(resolve => setTimeout(resolve, 60))

  const afterRuler = b.inspect()
  const turn2Item = afterRuler.items.find(it => it.kind === 'round' && it.startTurn === 2)
  const turn4Item = afterRuler.items.find(it => it.kind === 'round' && it.startTurn === 4)
  assert.ok(turn2Item, 'Turn 2 should remain a round item')
  assert.equal(turn2Item.coveredByMemory, true, 'uncovered middle Turn 2 MUST be auto-compressed after discontinuous commit')
  assert.ok(turn4Item, 'Turn 4 should remain a round item')
  assert.equal(turn4Item.deferred, true, 'Turn 4 must still remain deferred by one turn')
  assert.equal(turn4Item.coveredByMemory, false, 'deferred Turn 4 must not be auto-compressed early')
})

test('interactive compaction regression (Round 2 Issue 3): retracting unrelated Turn 2 allows valid independent Turn 3 segment to commit', async t => {
  const dir = tempDir(t, 'dsh-slim-r2-3-')
  const sessionId = 'session-r2-3'
  const host = await createInteractiveHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 0, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })

  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: 'TURN-3-INDEPENDENT-SUMMARY' }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 4, { waitAuto: true })
  const r0 = b.inspect()
  assert.equal(r0.items.length, 4)

  // Generate preview for Turn 3 only
  const job = b.generate({ groups: [{ id: 'g3', itemIds: [r0.items[2].id] }] })
  await waitForPreviewDone(b, job.previewId)

  // Retract unrelated Turn 2
  retractTurn(host, handle.agent.session, 2)

  // Progress reports Turn 3 as still valid & non-stale
  const progress = b.progress(job.previewId)
  assert.equal(progress.groups[0].status, 'success')
  assert.equal(progress.groups[0].stale, false)

  // Commit MUST succeed cleanly instead of throwing PREVIEW_STALE
  const committed = await b.commit({ previewId: job.previewId, selectedGroupIds: ['g3'] })
  assert.equal(committed.committedCount, 1)
  assert.equal(committed.segments[0].startTurn, 3)
  assert.equal(committed.segments[0].endTurn, 3)

  // Verify persisted segment is active on the ruler and in history
  const rAfter = b.inspect()
  const segItem = rAfter.items.find(it => it.kind === 'summary' && it.startTurn === 3 && it.endTurn === 3)
  assert.ok(segItem, 'Turn 3 committed summary must appear on ruler after Turn 2 retraction')
})

test('interactive compaction ruler algebra: whole-task click cancel, whole-task drag overlap replacement, live backtrack restore, and non-merging adjacency', () => {
  const clientCode = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  let exported = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        exported = def.factory(id => {
          if (id === 'react') return { createElement: () => null, Fragment: Symbol('Fragment') }
          throw new Error('unexpected require: ' + id)
        })
      },
    },
  }
  new Function('window', clientCode)(fakeWindow)
  const { toggleSingleTick, applyDragRange, previewDragTasks } = exported._testing
  const spans = list => list.map(item => [item.startIdx, item.endIdx])

  // 1. Click unselected creates independent task; adjacent clicks NEVER auto-merge; click again cancels
  let tasks = []
  tasks = toggleSingleTick(tasks, 1)
  tasks = toggleSingleTick(tasks, 2)
  assert.deepEqual(spans(tasks), [[1, 1], [2, 2]])
  tasks = toggleSingleTick(tasks, 1)
  assert.deepEqual(spans(tasks), [[2, 2]])

  // 2. Clicking ANY tick inside a multi-tick range (4..6, i.e. turns 5..7) cancels the ENTIRE group with zero remnants
  const base = [
    { id: 't-keep', startIdx: 0, endIdx: 0, kind: 'click' },
    { id: 't-range', startIdx: 4, endIdx: 6, kind: 'drag' },
    { id: 't-after', startIdx: 9, endIdx: 9, kind: 'click' },
  ]
  for (const hit of [4, 5, 6]) {
    assert.deepEqual(spans(toggleSingleTick(base, hit)), [[0, 0], [9, 9]], `clicking ${hit} inside 4..6 must cancel whole group`)
  }

  // 3. Adjacent drag (2..3) next to 4..6 coexists independently without merging
  assert.deepEqual(spans(applyDragRange(base, 2, 3)), [[0, 0], [2, 3], [4, 6], [9, 9]])

  // 4. Overlapping drag (2..4) cancels entire 4..6 as a whole unit (5 and 6 become unselected)
  assert.deepEqual(spans(applyDragRange(base, 2, 4)), [[0, 0], [2, 4], [9, 9]])

  // 5. Reverse drag spanning multiple existing groups (9 -> 4) cancels ALL overlapped groups
  assert.deepEqual(spans(applyDragRange(base, 9, 4)), [[0, 0], [4, 9]])

  // 6. Live drag preview: pointerdown without movement keeps baseTasks intact;
  // dragging 2->4 replaces 4..6 live; backtracking 4->3 restores 4..6 automatically!
  assert.deepEqual(
    spans(previewDragTasks(base, { anchorIdx: 5, currentIdx: 5, hasDragged: false, baseTasks: base })),
    [[0, 0], [4, 6], [9, 9]],
  )
  assert.deepEqual(
    spans(previewDragTasks(base, { anchorIdx: 2, currentIdx: 4, hasDragged: true, baseTasks: base })),
    [[0, 0], [2, 4], [9, 9]],
  )
  assert.deepEqual(
    spans(previewDragTasks(base, { anchorIdx: 2, currentIdx: 3, hasDragged: true, baseTasks: base })),
    [[0, 0], [2, 3], [4, 6], [9, 9]],
  )

  // 7. Starting a drag from inside an existing selected range (5 -> 7) replaces 4..6 with 5..7
  assert.deepEqual(spans(applyDragRange(base, 5, 7)), [[0, 0], [5, 7], [9, 9]])

  // 8. Select-all task follows the exact same whole-task rules
  const allSelected = [{ id: 't-all', startIdx: 0, endIdx: 9, kind: 'all' }]
  assert.deepEqual(spans(toggleSingleTick(allSelected, 4)), [])
  assert.deepEqual(spans(applyDragRange(allSelected, 2, 4)), [[2, 4]])
})

test('interactive compaction ruler click vs drag commit: drag-and-return-to-anchor restores baseTasks without toggling', () => {
  const clientCode = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  let exported = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        exported = def.factory(id => {
          if (id === 'react') return { createElement: () => null, Fragment: Symbol('Fragment') }
          throw new Error('unexpected require: ' + id)
        })
      },
    },
  }
  new Function('window', clientCode)(fakeWindow)
  const { previewDragTasks, commitDragInteraction } = exported._testing
  const spans = list => list.map(item => [item.startIdx, item.endIdx])

  const base = [
    { id: 't-keep', startIdx: 0, endIdx: 0, kind: 'click' },
    { id: 't-range', startIdx: 4, endIdx: 6, kind: 'drag' },
    { id: 't-after', startIdx: 9, endIdx: 9, kind: 'click' },
  ]

  // 1. True click (hasDragged: false) on unselected tick creates single task; on selected range cancels entire range
  assert.deepEqual(
    spans(commitDragInteraction(base, { anchorIdx: 2, currentIdx: 2, hasDragged: false, baseTasks: base })),
    [[0, 0], [2, 2], [4, 6], [9, 9]],
  )
  assert.deepEqual(
    spans(commitDragInteraction(base, { anchorIdx: 5, currentIdx: 5, hasDragged: false, baseTasks: base })),
    [[0, 0], [9, 9]],
  )

  // 2. Dragged away from selected range (anchor 5 -> 2) and returned to anchor 5:
  //    both live preview AND commit on pointerup must preserve 4..6 intact (never toggle/cancel it!)
  const returnOnSelected = { anchorIdx: 5, currentIdx: 5, hasDragged: true, baseTasks: base }
  assert.deepEqual(spans(previewDragTasks(base, returnOnSelected)), [[0, 0], [4, 6], [9, 9]])
  assert.deepEqual(spans(commitDragInteraction(base, returnOnSelected)), [[0, 0], [4, 6], [9, 9]])

  // 3. Dragged away from unselected tick (anchor 2 -> 4) and returned to anchor 2:
  //    both live preview AND commit on pointerup must preserve baseTasks (no stray single-turn task!)
  const returnOnUnselected = { anchorIdx: 2, currentIdx: 2, hasDragged: true, baseTasks: base }
  assert.deepEqual(spans(previewDragTasks(base, returnOnUnselected)), [[0, 0], [4, 6], [9, 9]])
  assert.deepEqual(spans(commitDragInteraction(base, returnOnUnselected)), [[0, 0], [4, 6], [9, 9]])

  // 4. Valid drag ending on a different tick (anchor 2 -> 4): preview and commit produce identical spans
  const validDrag = { anchorIdx: 2, currentIdx: 4, hasDragged: true, baseTasks: base }
  assert.deepEqual(spans(previewDragTasks(base, validDrag)), [[0, 0], [2, 4], [9, 9]])
  assert.deepEqual(spans(commitDragInteraction(base, validDrag)), [[0, 0], [2, 4], [9, 9]])

  // 5. Crossing adjacent tick boundary with < 6px horizontal movement must NOT bypass threshold
  const { advanceDragOnPointerEnter } = exported._testing
  const pressNearEdge = { anchorIdx: 33, currentIdx: 33, anchorClientX: 740, hasDragged: false, baseTasks: [] }
  const jitterRight = advanceDragOnPointerEnter(pressNearEdge, 34, 743) // +3px across right boundary
  assert.equal(jitterRight.hasDragged, false, '+3px cross-boundary jitter must NOT confirm drag')
  assert.equal(jitterRight.currentIdx, 33, '+3px cross-boundary jitter must keep anchorIdx')
  assert.deepEqual(spans(commitDragInteraction([], jitterRight)), [[33, 33]], 'releasing after +3px cross-boundary jitter must click original pressed tick')

  const jitterLeft = advanceDragOnPointerEnter(pressNearEdge, 32, 737) // -3px across left boundary
  assert.equal(jitterLeft.hasDragged, false, '-3px cross-boundary jitter must NOT confirm drag')
  assert.equal(jitterLeft.currentIdx, 33)

  // 6. Crossing >= 6px confirms drag; once confirmed, entering ticks updates currentIdx without re-checking threshold
  const confirmed = advanceDragOnPointerEnter(pressNearEdge, 34, 746) // +6px
  assert.equal(confirmed.hasDragged, true)
  assert.equal(confirmed.currentIdx, 34)
  const returnedClose = advanceDragOnPointerEnter(confirmed, 33, 741) // back within 1px of anchorClientX
  assert.equal(returnedClose.hasDragged, true, 'once confirmed, returning near anchorClientX keeps hasDragged=true')
  assert.equal(returnedClose.currentIdx, 33, 'once confirmed, entering anchor tick immediately tracks back to anchorIdx')
  assert.deepEqual(spans(commitDragInteraction([], returnedClose)), [], 'releasing at anchor after confirmed drag restores baseTasks')
})

test('interactive and non-interactive active /compact persist real durationMs, char totals, and streaming tokens (including overflow retry)', async t => {
  const dir = tempDir(t, 'dsh-slim-active-stats-')
  const sessionId = 'session-active-stats'
  const host = await createInteractiveHost({
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
    },
  })
  t.after(async () => { await host.dispose() })

  let activeCalls = 0
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls += 1
      await new Promise(resolve => setTimeout(resolve, 25))
      if (activeCalls === 1) {
        return {
          chunks: [
            { type: 'usage', usage: { inputTokens: 90, outputTokens: 0, cacheReadTokens: 15 } },
            { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' } } },
          ],
        }
      }
      const text = activeCalls === 2 ? 'INTERACTIVE-SUMMARY-BODY' : 'FULL-SUMMARY-BODY'
      const inTok = activeCalls === 2 ? 210 : 320
      const outTok = activeCalls === 2 ? 42 : 55
      const cacheTok = activeCalls === 2 ? 60 : 80
      return {
        chunks: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text },
          { type: 'block-end', index: 0, block: { type: 'text', text } },
          { type: 'usage', usage: { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok } },
          { type: 'finish', reason: { kind: 'stop' } },
        ],
      }
    }
    return { kind: 'text', text: '## Memory\nAUTO-MEM-STATS' }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  const b = host.bridge(sessionId)

  await runTurns(host, handle, sessionId, 2)

  // 1. Interactive preview + commit (triggers 1 overflow retry + 1 success = 2 attempts)
  const ruler = b.inspect()
  const job = b.generate({ groups: [{ id: 'g1', itemIds: [ruler.items[0].id] }] })
  const done = await waitForPreviewDone(b, job.previewId)
  assert.equal(done.status, 'ready')
  await b.commit({ previewId: job.previewId, selectedGroupIds: ['g1'] })

  const historySvc = host.ctx.get('slimHistory')
  await new Promise(resolve => setTimeout(resolve, 30))
  const recAfterInteractive = historySvc.records(sessionId).records.find(r => r.kind === 'active')
  assert.ok(recAfterInteractive, 'interactive active record must exist')
  assert.ok(recAfterInteractive.durationMs > 0, `expected non-zero durationMs, got ${recAfterInteractive.durationMs}`)
  assert.ok(recAfterInteractive.startedAt > 0 && recAfterInteractive.startedAt <= recAfterInteractive.finishedAt)
  assert.equal(recAfterInteractive.attempts, 2)
  assert.ok(recAfterInteractive.totalInputChars > recAfterInteractive.inputChars, 'overflow retry must accumulate totalInputChars')
  assert.equal(recAfterInteractive.totalOutputChars, 'INTERACTIVE-SUMMARY-BODY'.length)
  assert.equal(recAfterInteractive.inputTokens, 300, '90 (retry) + 210 (success)')
  assert.equal(recAfterInteractive.outputTokens, 42)
  assert.equal(recAfterInteractive.cacheReadTokens, 75, '15 (retry) + 60 (success)')

  // 2. Non-interactive full /compact command
  const compactRes = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(compactRes.result.kind, 'success')
  await new Promise(resolve => setTimeout(resolve, 30))
  const activeRecords = historySvc.records(sessionId).records.filter(r => r.kind === 'active')
  const recFull = activeRecords.find(r => r.mode === 'full')
  assert.ok(recFull, 'non-interactive full active record must exist')
  assert.ok(recFull.durationMs > 0, `expected non-zero durationMs on full /compact, got ${recFull.durationMs}`)
  assert.equal(recFull.totalInputChars, recFull.inputChars)
  assert.equal(recFull.totalOutputChars, 'FULL-SUMMARY-BODY'.length)
  assert.equal(recFull.inputTokens, 320)
  assert.equal(recFull.outputTokens, 55)
  assert.equal(recFull.cacheReadTokens, 80)
})
