import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import { summaryDigestFor } from '../src/compression-history.js'
import { captureEffective } from '../src/effective.js'
import { computeRangeDigest, effectiveDigests } from '../src/store.js'
import {
  assertContextInvariants,
  auditDshHome,
  decompressMultiFrameZstd,
  detectGarbledTokens,
  formatReport,
  maskToken,
  sanitizeErrorMessage,
  sha256Hex,
} from '../scripts/audit-sessions.mjs'
import { appendOnlySession } from './helpers/memory-fixture.mjs'

const AUDIT_SCRIPT = fileURLToPath(new URL('../scripts/audit-sessions.mjs', import.meta.url))

function makeTempHome(t, prefix = 'dsh-audit-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} })
  return root
}

function makeTextMsg(role, text, source, extra = {}) {
  return {
    role,
    id: `${role}-${Math.random().toString(36).slice(2, 10)}`,
    source,
    content: [{ type: 'text', text }],
    ...extra,
  }
}

function buildLinearEvents({
  sessionId,
  turns = 2,
  preset = 'slim-standard',
  extraPerTurn = null,
  includeRewindPlaceholder = false,
  includeTimeContext = false,
  usageByTurn = null,
  runtimeByTurn = null,
  baseTs = Date.UTC(2027, 0, 1, 10, 0, 0),
}) {
  const header = {
    type: 'session/header',
    version: 4,
    id: sessionId,
    createdAt: baseTs,
    cwd: '/tmp/work',
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: preset,
  }
  const events = []
  let seq = 0
  const push = (type, data, extra = {}) => {
    const ev = { seq, type, ts: baseTs + seq * 1000, data, ...extra }
    seq += 1
    events.push(ev)
    return ev
  }
  push('system/message', {
    message: makeTextMsg('system', 'Base system prompt.\n## Slim context policy\nRules here.', { kind: 'system-prompt' }),
  }, { surfaceOp: 'append' })

  for (let t = 1; t <= turns; t += 1) {
    push('turn/start', { turn: t })
    if (t === 1) {
      push('user/message', makeTextMsg('user', 'Baseline project rules.', { kind: 'agent-instructions', baseline: true }), { surfaceOp: 'append' })
      push('user/message', makeTextMsg('user', 'Initial skill catalog.', { kind: 'skill-catalog' }), { surfaceOp: 'append' })
    }
    const rtText = runtimeByTurn?.(t) ?? 'Runtime: cwd=/tmp/work'
    push('user/message', makeTextMsg('user', rtText, { kind: 'runtime-context' }), { surfaceOp: 'append' })
    if (includeTimeContext) {
      push('user/message', makeTextMsg('user', `Current clock snapshot turn ${t}: 2027-01-01T10:0${t}:00Z`, { kind: 'time-context', form: 'snapshot' }), { surfaceOp: 'append' })
    }
    if (includeRewindPlaceholder && t === 1) {
      push('user/message', makeTextMsg('user', '(empty message)', { kind: 'dsh-rewind' }), { surfaceOp: 'append' })
    }
    push('user/message', makeTextMsg('user', `User question for turn ${t}.`, { kind: 'user' }), { surfaceOp: 'append' })
    if (extraPerTurn) extraPerTurn({ turn: t, push })
    const usage = usageByTurn?.(t) ?? { inputTokens: 1200, outputTokens: 200, cacheReadTokens: 800, totalTokens: 2200 }
    push('assistant/message', {
      turn: t,
      step: 1,
      message: makeTextMsg('assistant', `Assistant final reply for turn ${t}.`, { kind: 'model', provider: 'mock', model: 'mock-1' }),
      usage,
    }, { surfaceOp: 'append' })
    push('turn/end', { turn: t, reason: { kind: 'completed' } })
  }
  return { header, events }
}

function writeMultiFrameZstdLog(dshHome, workspace, sessionId, header, events, { frames = 2, appendJunkTail = false } = {}) {
  const dir = join(dshHome, 'sessions', workspace, sessionId)
  mkdirSync(dir, { recursive: true })
  const lines = [JSON.stringify(header), ...events.map(e => JSON.stringify(e))]
  const perFrame = Math.max(1, Math.ceil(lines.length / frames))
  const buffers = []
  for (let i = 0; i < lines.length; i += perFrame) {
    const chunkText = lines.slice(i, i + perFrame).join('\n') + '\n'
    buffers.push(zstdCompressSync(Buffer.from(chunkText, 'utf8')))
  }
  if (appendJunkTail) {
    // Valid zstd magic header followed by truncated garbage bytes.
    buffers.push(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x58, 0x99, 0x01]))
  }
  const filePath = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(filePath, Buffer.concat(buffers))
  return filePath
}

function writeHealthySidecar(dshHome, sessionId, events, {
  summaryText = '## Memory\n- Key decision recorded for turns.',
  delay = 0,
  mtimeMs = Date.now() - 10 * 60 * 1000,
  extraState = {},
  extraRecord = {},
} = {}) {
  const sessionsDir = join(dshHome, 'storages', 'dsh-slim', 'sessions')
  const compDir = join(sessionsDir, 'compression')
  const key = sha256Hex(sessionId)
  const sumDir = join(compDir, key)
  mkdirSync(sumDir, { recursive: true })

  const view = captureEffective(appendOnlySession(events, sessionId))
  const digests = effectiveDigests(view)
  const lastClosed = view.transcript.closedRounds.at(-1)
  const digest = digests.get(lastClosed.endSeq)
  const sDigest = summaryDigestFor(summaryText)
  const finishedAt = (events[lastClosed.endSeq]?.ts ?? Date.now()) + 2000

  const state = {
    schema: 1,
    sessionId,
    compressionDelayTurns: delay,
    compaction: null,
    compactions: [],
    memory: {
      coversThroughTurn: lastClosed.turn,
      coversThroughSeq: lastClosed.endSeq,
      summary: summaryText,
      historyDigest: digest,
      updatedAt: finishedAt,
      generator: { provider: 'mock', model: 'mock-1' },
    },
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
    ...extraState,
  }
  const statePath = join(sessionsDir, `${key}.json`)
  writeFileSync(statePath, JSON.stringify(state, null, 2))

  const record = {
    kind: 'auto',
    recordId: null,
    turn: lastClosed.turn,
    seq: lastClosed.endSeq,
    startTurn: 1,
    endTurn: lastClosed.turn,
    historyDigest: digest,
    summaryDigest: sDigest,
    status: 'success',
    reason: 'turn',
    queuedAt: finishedAt - 1500,
    startedAt: finishedAt - 1000,
    updatedAt: finishedAt,
    finishedAt,
    durationMs: 1000,
    attempts: 1,
    inputChars: 500,
    outputChars: summaryText.length,
    totalInputChars: 500,
    totalOutputChars: summaryText.length,
    inputTokens: 200,
    outputTokens: 60,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    coversThroughTurn: lastClosed.turn,
    coversThroughSeq: lastClosed.endSeq,
    memoryChars: summaryText.length,
    summarySaved: true,
    revision: 1,
    ...extraRecord,
  }
  const indexPath = join(compDir, `${key}.json`)
  writeFileSync(indexPath, JSON.stringify({
    schema: 1,
    sessionId,
    revision: 1,
    records: [record],
    usageEvents: [],
  }, null, 2))

  const summaryPath = join(sumDir, `${lastClosed.endSeq}.json`)
  writeFileSync(summaryPath, JSON.stringify({
    schema: 1,
    sessionId,
    seq: lastClosed.endSeq,
    kind: 'auto',
    recordId: null,
    historyDigest: digest,
    summary: summaryText,
  }, null, 2))

  const mtimeDate = new Date(mtimeMs)
  utimesSync(statePath, mtimeDate, mtimeDate)
  utimesSync(indexPath, mtimeDate, mtimeDate)
  return { key, statePath, indexPath, summaryPath, lastClosed, digest, sDigest, view }
}

function snapshotTree(dir) {
  const out = []
  const walk = (p) => {
    for (const entry of readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(p, entry.name)
      if (entry.isDirectory()) {
        out.push(`D:${full}`)
        walk(full)
      } else {
        const st = statSync(full)
        out.push(`F:${full}:${st.size}:${Math.trunc(st.mtimeMs)}`)
      }
    }
  }
  walk(dir)
  return out
}

// ---------------------------------------------------------------------------
// 1. Healthy session passes & strictly read-only
// ---------------------------------------------------------------------------

test('healthy session passes with zero errors/warnings and never modifies DSH_HOME', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-healthy-001'
  const { header, events } = buildLinearEvents({
    sessionId: sid,
    turns: 2,
    includeRewindPlaceholder: true,
    includeTimeContext: true,
  })
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events, { frames: 3 })
  const oldMs = Date.now() - 10 * 60 * 1000
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events, { mtimeMs: oldMs })

  const before = snapshotTree(dshHome)
  const report = await auditDshHome({ dshHome, recent: 30, disableSdk: true })
  const after = snapshotTree(dshHome)

  assert.deepEqual(after, before, 'audit must be strictly read-only')
  assert.equal(report.summary.errors, 0)
  assert.equal(report.summary.warnings, 0)
  assert.equal(report.summary.audited, 1)
  assert.equal(report.sessions[0].replayMode, 'fallback-append-only')

  const text = formatReport(report)
  assert.match(text, /全绿通过/)
  assert.equal(text.includes('User question for turn'), false, 'must never leak user dialogue')
  assert.equal(text.includes('Key decision recorded'), false, 'must never leak memory body')
})

// ---------------------------------------------------------------------------
// 2. Multi-frame zstd decompression + truncated tail tolerance
// ---------------------------------------------------------------------------

test('multi-frame zstd decompresses all frames and tolerates truncated tail frame with warning', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-zstd-tail-002'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 2 })
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events, { frames: 4, appendJunkTail: true })
  const oldMs = Date.now() - 10 * 60 * 1000
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events, { mtimeMs: oldMs })

  const raw = readFileSync(logPath)
  const dec = decompressMultiFrameZstd(raw)
  assert.equal(dec.ok, true)
  assert.equal(dec.frames, 4)
  assert.equal(dec.truncatedTail, true)

  const report = await auditDshHome({ dshHome, recent: 30, disableSdk: true })
  assert.equal(report.summary.errors, 0)
  assert.equal(report.summary.warnings, 1)
  assert.equal(report.sessions[0].findings[0].ruleId, 'log.truncated_tail')
  assert.equal(report.sessions[0].closedRounds, 2)
})

// ---------------------------------------------------------------------------
// 3. Corrupt JSON / UTF-8 / key mismatch / corrupt backup / summary hash mismatch
// ---------------------------------------------------------------------------

test('detects corrupt JSON, key mismatch, .corrupt backup, and summary SHA-256 mismatch', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Session A: bad summary hash + .corrupt backup
  const sidA = 'session-corrupt-a'
  const { header: hA, events: eA } = buildLinearEvents({ sessionId: sidA, turns: 1 })
  const logA = writeMultiFrameZstdLog(dshHome, 'ws-a', sidA, hA, eA)
  utimesSync(logA, new Date(oldMs), new Date(oldMs))
  const sideA = writeHealthySidecar(dshHome, sidA, eA, { mtimeMs: oldMs })
  // Tamper summary file text so SHA-256 mismatches index summaryDigest
  const sumDoc = JSON.parse(readFileSync(sideA.summaryPath, 'utf8'))
  sumDoc.summary = '## Memory\n- Tampered body.'
  writeFileSync(sideA.summaryPath, JSON.stringify(sumDoc))
  // Drop a .corrupt-* backup next to state file
  writeFileSync(`${sideA.statePath}.corrupt-2027-01-01`, '{broken')

  // Session B: invalid JSON state file
  const sidB = 'session-corrupt-b'
  const keyB = sha256Hex(sidB)
  const sessionsDir = join(dshHome, 'storages', 'dsh-slim', 'sessions')
  writeFileSync(join(sessionsDir, `${keyB}.json`), '{"schema":1, broken')

  // Session C: invalid UTF-8 in state file
  const sidC = 'session-corrupt-c'
  const keyC = sha256Hex(sidC)
  writeFileSync(join(sessionsDir, `${keyC}.json`), Buffer.from([0x7b, 0xff, 0xfe, 0x7d]))

  // Session D: key_mismatch (filename SHA-256 does not match internal sessionId)
  const sidD = 'session-key-mismatch-real'
  const wrongKey = sha256Hex('session-some-other-id')
  writeFileSync(join(sessionsDir, `${wrongKey}.json`), JSON.stringify({
    schema: 1,
    sessionId: sidD,
    compaction: null,
    compactions: [],
    memory: null,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }))

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))
  const rulesA = bySid.get(sidA).findings.map(f => f.ruleId)
  assert.ok(rulesA.includes('summary.digest_mismatch'), `expected summary.digest_mismatch, got ${rulesA}`)
  assert.ok(rulesA.includes('store.corrupt_backup'), `expected store.corrupt_backup, got ${rulesA}`)

  const rulesB = bySid.get(keyB).findings.map(f => f.ruleId)
  assert.ok(rulesB.includes('store.invalid_json'), `expected store.invalid_json, got ${rulesB}`)

  const rulesC = bySid.get(keyC).findings.map(f => f.ruleId)
  assert.ok(rulesC.includes('store.invalid_utf8'), `expected store.invalid_utf8, got ${rulesC}`)

  const rulesD = bySid.get(sidD).findings.map(f => f.ruleId)
  assert.ok(rulesD.includes('store.key_mismatch'), `expected store.key_mismatch, got ${rulesD}`)
})

// ---------------------------------------------------------------------------
// 4. Whole-summary duplication detection
// ---------------------------------------------------------------------------

test('detects whole-summary duplication using collapseDuplicatedSummary', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-dup-004'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 1 })
  const oldMs = Date.now() - 10 * 60 * 1000
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events)
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))

  const half = '## Memory\n- Item A\n- Item B'
  const doubled = `${half}\n\n${half}`
  writeHealthySidecar(dshHome, sid, events, { summaryText: doubled, mtimeMs: oldMs })

  const report = await auditDshHome({ dshHome, recent: 30, disableSdk: true })
  const dupFindings = report.sessions[0].findings.filter(f => f.ruleId === 'summary.duplicated')
  assert.ok(dupFindings.length >= 2, 'should detect duplication in both state.memory and summary file')
})

// ---------------------------------------------------------------------------
// 5. Stale historyDigest after retraction/edit + subagent & fork boundary checks
// ---------------------------------------------------------------------------

test('detects stale historyDigest after retraction and subagent/fork provenance violations', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Session 1: log modified after sidecar saved -> stale historyDigest
  const sid1 = 'session-retracted-005'
  const { header: h1, events: origEvents } = buildLinearEvents({ sessionId: sid1, turns: 2 })
  writeHealthySidecar(dshHome, sid1, origEvents, { mtimeMs: oldMs })
  // Now rewrite native log with different turn 1 user message (simulating retraction/replacement)
  const { events: editedEvents } = buildLinearEvents({ sessionId: sid1, turns: 2 })
  editedEvents.find(e => e.type === 'user/message' && e.data?.source?.kind === 'user').data.content[0].text = 'Rewritten turn 1 question.'
  const log1 = writeMultiFrameZstdLog(dshHome, 'ws-a', sid1, h1, editedEvents)
  utimesSync(log1, new Date(oldMs), new Date(oldMs))

  // Session 2: non-seeded subagent carrying parent's memory
  const parentId = 'session-parent-005'
  const childId = 'session-subagent-005'
  const { header: hp, events: ep } = buildLinearEvents({ sessionId: parentId, turns: 1 })
  const logP = writeMultiFrameZstdLog(dshHome, 'ws-a', parentId, hp, ep)
  utimesSync(logP, new Date(oldMs), new Date(oldMs))
  const parentSide = writeHealthySidecar(dshHome, parentId, ep, {
    summaryText: '## Memory\n- Secret parent context.',
    mtimeMs: oldMs,
  })
  const { header: hc, events: ec } = buildLinearEvents({ sessionId: childId, turns: 1 })
  hc.parentSession = parentId
  hc.isSeeded = false
  hc.createdAt = Date.UTC(2027, 0, 1, 12, 0, 0)
  const logC = writeMultiFrameZstdLog(dshHome, 'ws-a', childId, hc, ec)
  utimesSync(logC, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, childId, ec, {
    summaryText: '## Memory\n- Secret parent context.',
    mtimeMs: oldMs,
    extraState: {
      memory: {
        coversThroughTurn: parentSide.lastClosed.turn,
        coversThroughSeq: parentSide.lastClosed.endSeq,
        summary: '## Memory\n- Secret parent context.',
        historyDigest: parentSide.digest,
        updatedAt: Date.UTC(2027, 0, 1, 10, 5, 0),
        generator: { provider: 'mock', model: 'mock-1' },
      },
    },
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  const r1 = bySid.get(sid1).findings.map(f => f.ruleId)
  assert.ok(r1.includes('provenance.stale_memory'), `expected provenance.stale_memory, got ${r1}`)
  assert.ok(r1.includes('provenance.stale_record'), `expected provenance.stale_record, got ${r1}`)

  const rChild = bySid.get(childId).findings.map(f => f.ruleId)
  assert.ok(rChild.includes('provenance.subagent_memory_leak'), `expected provenance.subagent_memory_leak, got ${rChild}`)
})

// ---------------------------------------------------------------------------
// 6. Outbound context replay assertions: dsh-rewind, time-context, header order, orphan tool
// ---------------------------------------------------------------------------

test('detects leaked dsh-rewind placeholder, time-context, bad header order, orphan tool, and delay notice', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-context-leak-006'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 2 })
  const oldMs = Date.now() - 10 * 60 * 1000
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events)
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events, { mtimeMs: oldMs })

  // Inject a faulty buildMessages function that leaks dsh-rewind, time-context,
  // misordered header, deprecated delay notice, and an orphan tool result.
  const brokenBuilder = ({ view, state, sessionId }) => [
    makeTextMsg('user', 'Runtime before system', { kind: 'runtime-context' }),
    makeTextMsg('system', 'System prompt out of order', { kind: 'system-prompt' }),
    makeTextMsg('user', '(empty message)', { kind: 'dsh-rewind' }),
    makeTextMsg('user', 'Time snapshot', { kind: 'time-context' }),
    {
      role: 'user',
      id: `slim:memory:${sessionId}:1`,
      source: { kind: 'slim-memory' },
      content: [{
        type: 'text',
        text: '[Slim 补充记忆 · 更新至第 2 轮]\n<slim-memory>\n## Memory\n- ok\n</slim-memory>\n（注意：从第 2 轮起有尚未纳入这份记忆的有效记录；以有效问答与历史工具为准。）',
      }],
    },
    {
      role: 'tool',
      toolCallId: 'orphan-call-999',
      source: { kind: 'tool', callId: 'orphan-call-999' },
      content: [{ type: 'text', text: 'orphan output' }],
    },
  ]

  const report = await auditDshHome({
    dshHome,
    recent: 30,
    disableSdk: true,
    buildMessages: brokenBuilder,
  })
  const rules = new Set(report.sessions[0].findings.map(f => f.ruleId))
  assert.ok(rules.has('context.rewind_placeholder_leaked'))
  assert.ok(rules.has('context.time_context_leaked'))
  assert.ok(rules.has('context.header_order'))
  assert.ok(rules.has('context.memory_delay_notice'))
  assert.ok(rules.has('context.orphan_tool_result'))
})

// ---------------------------------------------------------------------------
// 7. Hanging record detection + 2-minute active session grace window + accounting checks
// ---------------------------------------------------------------------------

test('detects hanging compression records after 2min idle while exempting active sessions within 2min', async (t) => {
  const dshHome = makeTempHome(t)
  const now = Date.UTC(2027, 0, 2, 12, 0, 0)

  // Stale session (10 min old) with a record stuck in "compressing"
  const sidStale = 'session-hanging-stale'
  const { header: hs, events: es } = buildLinearEvents({ sessionId: sidStale, turns: 1 })
  const staleMs = now - 10 * 60 * 1000
  const logStale = writeMultiFrameZstdLog(dshHome, 'ws-a', sidStale, hs, es)
  utimesSync(logStale, new Date(staleMs), new Date(staleMs))
  writeHealthySidecar(dshHome, sidStale, es, {
    mtimeMs: staleMs,
    extraState: { memory: null },
    extraRecord: { status: 'compressing', finishedAt: null, summaryDigest: null, summarySaved: null },
  })

  // Active session (30 sec old) with a record in "compressing" -> MUST NOT false-positive
  const sidActive = 'session-hanging-active'
  const { header: ha, events: ea } = buildLinearEvents({ sessionId: sidActive, turns: 1 })
  const activeMs = now - 30 * 1000
  const logActive = writeMultiFrameZstdLog(dshHome, 'ws-a', sidActive, ha, ea)
  utimesSync(logActive, new Date(activeMs), new Date(activeMs))
  writeHealthySidecar(dshHome, sidActive, ea, {
    mtimeMs: activeMs,
    extraState: { memory: null },
    extraRecord: { status: 'compressing', finishedAt: null, summaryDigest: null, summarySaved: null },
  })

  // Session with accounting anomalies (negative tokens + zero totalInputChars)
  const sidAcct = 'session-accounting-bad'
  const { header: hac, events: eac } = buildLinearEvents({ sessionId: sidAcct, turns: 1 })
  const logAcct = writeMultiFrameZstdLog(dshHome, 'ws-a', sidAcct, hac, eac)
  utimesSync(logAcct, new Date(staleMs), new Date(staleMs))
  writeHealthySidecar(dshHome, sidAcct, eac, {
    mtimeMs: staleMs,
    extraRecord: { inputTokens: -5, totalInputChars: 0 },
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true, now })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  const staleRules = bySid.get(sidStale).findings.map(f => f.ruleId)
  assert.ok(staleRules.includes('history.hanging_record'), `expected history.hanging_record, got ${staleRules}`)

  const activeRules = bySid.get(sidActive).findings.map(f => f.ruleId)
  assert.equal(activeRules.includes('history.hanging_record'), false, 'active session within 2m must not false-positive')
  assert.equal(activeRules.includes('history.uncovered_unit'), false, 'active session within 2m must not flag uncovered_unit')

  const acctRules = bySid.get(sidAcct).findings.map(f => f.ruleId)
  assert.ok(acctRules.includes('accounting.negative_tokens'))
  assert.ok(acctRules.includes('accounting.zero_input_chars'))
})

// ---------------------------------------------------------------------------
// 8. Cache drop attribution: plugin prefix change vs upstream cache miss + missing cacheReadTokens
// ---------------------------------------------------------------------------

test('attributes cache prefix drop across baseline header, runtime refresh, expected Essence advancement, and upstream miss', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Case A: runtime-context changes between turn 1 and turn 2 -> runtime_context_change warning
  const sidRuntime = 'session-cache-runtime-change'
  const { header: hp, events: ep } = buildLinearEvents({
    sessionId: sidRuntime,
    turns: 2,
    runtimeByTurn: (turn) => turn === 1 ? 'Runtime: ' + 'A'.repeat(2000) : 'Runtime: ' + 'B'.repeat(2000),
    usageByTurn: (turn) => turn === 1
      ? { inputTokens: 60_000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 60_200 }
      : { inputTokens: 55_000, outputTokens: 200, cacheReadTokens: 5_000, totalTokens: 60_200 },
  })
  const logP = writeMultiFrameZstdLog(dshHome, 'ws-a', sidRuntime, hp, ep)
  utimesSync(logP, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidRuntime, ep, { delay: 2, mtimeMs: oldMs, extraState: { memory: null } })
  const idxP = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', `${sha256Hex(sidRuntime)}.json`)
  writeFileSync(idxP, JSON.stringify({ schema: 1, sessionId: sidRuntime, revision: 0, records: [], usageEvents: [] }))
  utimesSync(idxP, new Date(oldMs), new Date(oldMs))

  // Case B: delay=2 keeps turn 1 verbatim & runtime unchanged -> identical prefix, upstream cache miss!
  const sidUpstream = 'session-cache-upstream-miss'
  const { header: hu, events: eu } = buildLinearEvents({
    sessionId: sidUpstream,
    turns: 2,
    runtimeByTurn: () => 'Runtime: stable-env-text',
    extraPerTurn: ({ turn, push }) => {
      if (turn === 1) {
        push('user/message', makeTextMsg('user', 'Large stable payload '.repeat(200), { kind: 'user' }), { surfaceOp: 'append' })
      }
    },
    usageByTurn: (turn) => turn === 1
      ? { inputTokens: 60_000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 60_200 }
      : { inputTokens: 58_000, outputTokens: 200, cacheReadTokens: 2_000, totalTokens: 60_200 },
  })
  const logU = writeMultiFrameZstdLog(dshHome, 'ws-a', sidUpstream, hu, eu)
  utimesSync(logU, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidUpstream, eu, { delay: 2, mtimeMs: oldMs, extraState: { memory: null } })
  const idxU = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', `${sha256Hex(sidUpstream)}.json`)
  writeFileSync(idxU, JSON.stringify({ schema: 1, sessionId: sidUpstream, revision: 0, records: [], usageEvents: [] }))
  utimesSync(idxU, new Date(oldMs), new Date(oldMs))

  // Case C: delay=0 normal slimming of turn 1 + <slim-memory> insertion -> expected Essence behavior, NO warning!
  const sidExpected = 'session-cache-expected-slim'
  const { header: he, events: ee } = buildLinearEvents({
    sessionId: sidExpected,
    turns: 2,
    runtimeByTurn: () => 'Runtime: stable-env',
    extraPerTurn: ({ turn, push }) => {
      if (turn === 1) {
        push('user/message', makeTextMsg('user', 'Big turn 1 question '.repeat(300), { kind: 'user' }), { surfaceOp: 'append' })
      }
    },
    usageByTurn: (turn) => turn === 1
      ? { inputTokens: 60_000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 60_200 }
      : { inputTokens: 55_000, outputTokens: 200, cacheReadTokens: 5_000, totalTokens: 60_200 },
  })
  const logE = writeMultiFrameZstdLog(dshHome, 'ws-a', sidExpected, he, ee)
  utimesSync(logE, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidExpected, ee, { delay: 0, mtimeMs: oldMs })

  // Case D: baseline system prompt mutates between turn 1 and turn 2 -> baseline_header_change warning!
  const sidBaseline = 'session-cache-baseline-change'
  const { header: hb, events: eb } = buildLinearEvents({
    sessionId: sidBaseline,
    turns: 2,
    runtimeByTurn: () => 'Runtime: stable-env',
    usageByTurn: (turn) => turn === 1
      ? { inputTokens: 60_000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 60_200 }
      : { inputTokens: 55_000, outputTokens: 200, cacheReadTokens: 5_000, totalTokens: 60_200 },
  })
  const logB = writeMultiFrameZstdLog(dshHome, 'ws-a', sidBaseline, hb, eb)
  utimesSync(logB, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidBaseline, eb, { delay: 2, mtimeMs: oldMs, extraState: { memory: null } })
  const idxB = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', `${sha256Hex(sidBaseline)}.json`)
  writeFileSync(idxB, JSON.stringify({ schema: 1, sessionId: sidBaseline, revision: 0, records: [], usageEvents: [] }))
  utimesSync(idxB, new Date(oldMs), new Date(oldMs))

  // Case E: missing cacheReadTokens must be treated as unknown, NOT 0 -> zero cache.prefix_drop warnings
  const sidUnknown = 'session-cache-unknown'
  const { header: hk, events: ek } = buildLinearEvents({
    sessionId: sidUnknown,
    turns: 2,
    usageByTurn: () => ({ inputTokens: 60_000, outputTokens: 200, totalTokens: 60_200 }),
  })
  const logK = writeMultiFrameZstdLog(dshHome, 'ws-a', sidUnknown, hk, ek)
  utimesSync(logK, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidUnknown, ek, { delay: 2, mtimeMs: oldMs, extraState: { memory: null } })
  const idxK = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', `${sha256Hex(sidUnknown)}.json`)
  writeFileSync(idxK, JSON.stringify({ schema: 1, sessionId: sidUnknown, revision: 0, records: [], usageEvents: [] }))
  utimesSync(idxK, new Date(oldMs), new Date(oldMs))

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  const dropR = bySid.get(sidRuntime).findings.find(f => f.ruleId === 'cache.prefix_drop')
  assert.ok(dropR, 'expected cache.prefix_drop for runtime-context change')
  assert.equal(dropR.meta.cause, 'runtime_context_change')
  assert.match(dropR.summary, /运行环境刷新/)

  const dropU = bySid.get(sidUpstream).findings.find(f => f.ruleId === 'cache.prefix_drop')
  assert.ok(dropU, 'expected cache.prefix_drop for upstream cache miss')
  assert.equal(dropU.meta.cause, 'upstream_cache_miss')
  assert.match(dropU.summary, /消息前缀一致.*疑似上游缓存过期\/切换/)

  const dropE = bySid.get(sidExpected).findings.find(f => f.ruleId === 'cache.prefix_drop')
  assert.equal(dropE, undefined, 'expected Essence slimming/memory advancement must NOT trigger cache.prefix_drop warning')
  assert.equal(bySid.get(sidExpected).stats.expectedPrefixShifts, 1)

  const dropK = bySid.get(sidUnknown).findings.find(f => f.ruleId === 'cache.prefix_drop')
  assert.equal(dropK, undefined, 'missing cacheReadTokens must be treated as unknown, never 0')

  // Verify baseline header mutation via custom buildMessages that mutates system prompt on turn 2
  const baselineReport = await auditDshHome({
    dshHome,
    sessions: [sidBaseline],
    disableSdk: true,
    buildMessages: ({ view }) => {
      const sysText = view.transcript.closedRounds.length === 0 ? 'System prompt v1' : 'System prompt v2 CHANGED'
      return [
        makeTextMsg('system', sysText, { kind: 'system-prompt' }),
        makeTextMsg('user', 'Runtime: stable-env', { kind: 'runtime-context' }),
        makeTextMsg('user', 'Question', { kind: 'user' }),
      ]
    },
  })
  const dropB = baselineReport.sessions[0].findings.find(f => f.ruleId === 'cache.prefix_drop')
  assert.ok(dropB, 'expected cache.prefix_drop for baseline header mutation')
  assert.equal(dropB.meta.cause, 'baseline_header_change')
  assert.match(dropB.summary, /异常基线头部变动/)
})

// ---------------------------------------------------------------------------
// 9. Garbled cross-script detector + incomplete-without-SDK + CLI exit codes
// ---------------------------------------------------------------------------

test('garbled scanner catches novel cross-script gluing while ignoring source terms and normal CJK/code/URLs', () => {
  const source = 'User discussed https://example.com/path and C:\\Users\\dev\\file.js and legitTermПрив.'
  const summary = [
    '## Memory',
    '- Normal 中英混排 text with `code_block` and https://example.com/foo.',
    '- Source term legitTermПрив is allowed.',
    '- Corrupted token: 97.كون and abcПривет appeared out of nowhere.',
  ].join('\n')
  const hits = detectGarbledTokens(summary, source, '')
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map(h => h.script).sort(), ['Arabic', 'Cyrillic'])
})

test('marks sessions with surfaceOp replacement as incomplete when SDK is unavailable instead of passing', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-replace-nosdk'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 1 })
  events.push({
    seq: events.length,
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    data: makeTextMsg('user', 'Replaced message', { kind: 'user' }),
  })
  const oldMs = Date.now() - 10 * 60 * 1000
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events)
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events.slice(0, -1), { mtimeMs: oldMs })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  assert.equal(report.sessions[0].replayMode, 'incomplete-no-sdk')
  assert.equal(report.sessions[0].incomplete, true)
  assert.ok(report.sessions[0].findings.some(f => f.ruleId === 'replay.incomplete_without_sdk'))
})

test('detects seeded fork boundary exceeded, uncovered eligible unit, and stale retry.exhausted', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Session 1: seeded fork whose state.memory covers beyond inheritedEventCount
  const sidFork = 'session-fork-boundary'
  const { header: hf, events: ef } = buildLinearEvents({ sessionId: sidFork, turns: 2 })
  hf.isSeeded = true
  hf.parentSession = 'session-fork-parent'
  hf.inheritedEventCount = 6 // before turn 2 endSeq
  const logF = writeMultiFrameZstdLog(dshHome, 'ws-a', sidFork, hf, ef)
  utimesSync(logF, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sidFork, ef, {
    mtimeMs: oldMs,
    extraState: {
      memory: {
        coversThroughTurn: 2,
        coversThroughSeq: ef.at(-1).seq,
        summary: '## Memory\n- Inherited from beyond fork cut.',
        historyDigest: 'effective-v1:0000000000000000000000000000000000000000000000000000000000000000',
        updatedAt: hf.createdAt - 5000,
        generator: { provider: 'mock', model: 'mock-1' },
      },
    },
  })

  // Session 2: eligible uncovered unit (no memory, no failed record, no retry.exhausted)
  const sidMissed = 'session-missed-unit'
  const { header: hm, events: em } = buildLinearEvents({ sessionId: sidMissed, turns: 2 })
  const logM = writeMultiFrameZstdLog(dshHome, 'ws-a', sidMissed, hm, em)
  utimesSync(logM, new Date(oldMs), new Date(oldMs))
  const sideM = writeHealthySidecar(dshHome, sidMissed, em, {
    mtimeMs: oldMs,
    extraState: { memory: null },
  })
  writeFileSync(sideM.indexPath, JSON.stringify({ schema: 1, sessionId: sidMissed, revision: 0, records: [], usageEvents: [] }))
  utimesSync(sideM.indexPath, new Date(oldMs), new Date(oldMs))

  // Session 3: retry.exhausted === true on an already-covered unit
  const sidStaleRetry = 'session-stale-retry'
  const { header: hr, events: er } = buildLinearEvents({ sessionId: sidStaleRetry, turns: 1 })
  const logR = writeMultiFrameZstdLog(dshHome, 'ws-a', sidStaleRetry, hr, er)
  utimesSync(logR, new Date(oldMs), new Date(oldMs))
  const viewR = captureEffective(appendOnlySession(er, sidStaleRetry))
  const lastR = viewR.transcript.closedRounds.at(-1)
  const digestR = effectiveDigests(viewR).get(lastR.endSeq)
  writeHealthySidecar(dshHome, sidStaleRetry, er, {
    mtimeMs: oldMs,
    extraState: {
      compression: {
        last: null,
        retry: {
          targetTurn: lastR.turn,
          targetSeq: lastR.endSeq,
          historyDigest: digestR,
          exhausted: true,
          provider: 'mock',
          model: 'mock-1',
          plan: { level: 2, maxTokens: 4000, chunkBudget: null, omitHistory: false },
        },
      },
    },
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  assert.ok(bySid.get(sidFork).findings.some(f => f.ruleId === 'provenance.fork_boundary_exceeded'))
  assert.ok(bySid.get(sidMissed).findings.some(f => f.ruleId === 'history.uncovered_unit'))
  assert.ok(bySid.get(sidStaleRetry).findings.some(f => f.ruleId === 'history.stale_retry_exhausted'))
})

test('native SDK replay handles compact sourceEventSeqs ranges on surfaceOp replacement when SDK is available', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-sdk-compact-ranges'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 1 })
  // Replace user message at seq 4 with a compact range sourceEventSeqs: [[4, 4]]
  const userIdx = events.findIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'user')
  const targetSeq = events[userIdx].seq
  events.push({
    seq: events.length,
    type: 'user/message',
    time: Date.UTC(2027, 0, 1, 10, 5, 0),
    surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
    sourceEventSeqs: [[targetSeq, targetSeq]],
    data: makeTextMsg('user', '(empty message)', { kind: 'dsh-rewind' }),
  })
  // Normalize timestamps to `time` field matching real DSH v4 schema
  for (const ev of events) {
    if (ev.time === undefined) ev.time = ev.ts ?? Date.UTC(2027, 0, 1, 10, 0, 0)
    delete ev.ts
  }
  const oldMs = Date.now() - 10 * 60 * 1000
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events)
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  const sessionsDir = join(dshHome, 'storages', 'dsh-slim', 'sessions')
  mkdirSync(join(sessionsDir, 'compression'), { recursive: true })
  const key = sha256Hex(sid)
  const statePath = join(sessionsDir, `${key}.json`)
  writeFileSync(statePath, JSON.stringify({
    schema: 1,
    sessionId: sid,
    compressionDelayTurns: 1,
    compaction: null,
    compactions: [],
    memory: null,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }))
  utimesSync(statePath, new Date(oldMs), new Date(oldMs))

  const report = await auditDshHome({ dshHome, all: true })
  if (report.sdkAvailable) {
    assert.equal(report.sessions[0].replayMode, 'native-sdk')
    assert.equal(report.sessions[0].incomplete, false)
    assert.equal(report.summary.errors, 0)
  } else {
    assert.equal(report.sessions[0].replayMode, 'incomplete-no-sdk')
  }
})

// ---------------------------------------------------------------------------
// 10. Preset switch away, serial failure blocking, and settings.json delay fallback
// ---------------------------------------------------------------------------

test('preset switched away to non-Essence and serial failure blocking do not falsely report history.uncovered_unit', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Session A: blank session created with slim-standard, switched to native 'standard' before turn 1
  const sidSwitchedBefore = 'session-switched-before-turn1'
  const { header: hA, events: eA } = buildLinearEvents({ sessionId: sidSwitchedBefore, turns: 2, preset: 'slim-standard' })
  // Remove Slim policy from system message (native standard prompt) and insert agent-preset/selected before turn 1
  eA[0].data.message.content[0].text = 'Native standard system prompt.'
  const turn1Idx = eA.findIndex(e => e.type === 'turn/start')
  eA.splice(turn1Idx, 0, { seq: turn1Idx, type: 'agent-preset/selected', time: eA[0].ts + 500, data: { agentPreset: 'standard' } })
  for (let i = 0; i < eA.length; i += 1) eA[i].seq = i
  const logA = writeMultiFrameZstdLog(dshHome, 'ws-a', sidSwitchedBefore, hA, eA)
  utimesSync(logA, new Date(oldMs), new Date(oldMs))
  const sideA = writeHealthySidecar(dshHome, sidSwitchedBefore, eA, { mtimeMs: oldMs, extraState: { memory: null } })
  writeFileSync(sideA.indexPath, JSON.stringify({ schema: 1, sessionId: sidSwitchedBefore, revision: 0, records: [], usageEvents: [] }))
  utimesSync(sideA.indexPath, new Date(oldMs), new Date(oldMs))

  // Session B: 3 turns; turn 1 failed (status === 'failed'), turns 2 & 3 are legitimately blocked in serial queue
  const sidBlocked = 'session-serial-blocked'
  const { header: hB, events: eB } = buildLinearEvents({ sessionId: sidBlocked, turns: 3 })
  const logB = writeMultiFrameZstdLog(dshHome, 'ws-a', sidBlocked, hB, eB)
  utimesSync(logB, new Date(oldMs), new Date(oldMs))
  const viewB = captureEffective(appendOnlySession(eB, sidBlocked))
  const digestsB = effectiveDigests(viewB)
  const turn1End = viewB.transcript.closedRounds[0].endSeq
  const sideB = writeHealthySidecar(dshHome, sidBlocked, eB, {
    mtimeMs: oldMs,
    extraState: { memory: null },
  })
  writeFileSync(sideB.indexPath, JSON.stringify({
    schema: 1,
    sessionId: sidBlocked,
    revision: 1,
    records: [{
      kind: 'auto',
      recordId: null,
      turn: 1,
      seq: turn1End,
      startTurn: 1,
      endTurn: 1,
      historyDigest: digestsB.get(turn1End),
      summaryDigest: null,
      status: 'failed',
      reason: 'turn',
      updatedAt: oldMs,
      finishedAt: oldMs,
      durationMs: 1200,
      attempts: 2,
      errorCode: 'PROVIDER_ERROR',
      revision: 1,
    }],
    usageEvents: [],
  }))
  utimesSync(sideB.indexPath, new Date(oldMs), new Date(oldMs))
  // Remove leftover summary file written by helper so orphan check stays clean
  rmSync(sideB.summaryPath, { force: true })

  // Session C: state file omits compressionDelayTurns -> falls back to settings.json compressionDelayTurns: 2
  const slimRoot = join(dshHome, 'storages', 'dsh-slim')
  writeFileSync(join(slimRoot, 'settings.json'), JSON.stringify({ compressionDelayTurns: 2 }))
  const sidFallbackDelay = 'session-fallback-delay'
  const { header: hC, events: eC } = buildLinearEvents({ sessionId: sidFallbackDelay, turns: 2 })
  const logC = writeMultiFrameZstdLog(dshHome, 'ws-a', sidFallbackDelay, hC, eC)
  utimesSync(logC, new Date(oldMs), new Date(oldMs))
  const sideC = writeHealthySidecar(dshHome, sidFallbackDelay, eC, { mtimeMs: oldMs, extraState: { memory: null } })
  const stateC = JSON.parse(readFileSync(sideC.statePath, 'utf8'))
  delete stateC.compressionDelayTurns
  writeFileSync(sideC.statePath, JSON.stringify(stateC))
  utimesSync(sideC.statePath, new Date(oldMs), new Date(oldMs))
  writeFileSync(sideC.indexPath, JSON.stringify({ schema: 1, sessionId: sidFallbackDelay, revision: 0, records: [], usageEvents: [] }))
  utimesSync(sideC.indexPath, new Date(oldMs), new Date(oldMs))
  rmSync(sideC.summaryPath, { force: true })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  assert.equal(bySid.get(sidSwitchedBefore).status, 'non-essence')
  assert.equal(report.summary.nonEssence, 1)
  assert.equal(bySid.get(sidSwitchedBefore).findings.some(f => f.ruleId === 'history.uncovered_unit'), false)

  assert.equal(bySid.get(sidBlocked).findings.some(f => f.ruleId === 'history.uncovered_unit'), false,
    'turns blocked behind earliest failed unit must not trigger history.uncovered_unit')

  assert.equal(bySid.get(sidFallbackDelay).stats.delay, 2)
  assert.equal(bySid.get(sidFallbackDelay).findings.some(f => f.ruleId === 'history.uncovered_unit'), false)
})

// ---------------------------------------------------------------------------
// 11. Orphan summary file, summary header mismatch, schema !== 1, unmatched compactions[]
// ---------------------------------------------------------------------------

test('detects orphan summary file, summary header mismatch, missing summaryDigest, schema !== 1, and unmatched compactions[]', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Session 1: orphan summary file + mismatched header (wrong historyDigest & seq) + unmatched compaction segment
  const sid1 = 'session-summary-strict'
  const { header: h1, events: e1 } = buildLinearEvents({ sessionId: sid1, turns: 2 })
  const log1 = writeMultiFrameZstdLog(dshHome, 'ws-a', sid1, h1, e1)
  utimesSync(log1, new Date(oldMs), new Date(oldMs))
  const view1 = captureEffective(appendOnlySession(e1, sid1))
  const r1 = view1.transcript.closedRounds[0]
  const rangeDigest1 = computeRangeDigest(view1.transcript, [r1.endSeq])
  const side1 = writeHealthySidecar(dshHome, sid1, e1, {
    mtimeMs: oldMs,
    extraState: {
      compactions: [{
        id: 'seg-unmatched-1',
        startTurn: 1,
        endTurn: 1,
        startSeq: r1.endSeq,
        endSeq: r1.endSeq,
        turnNumbers: [1],
        roundEndSeqs: [r1.endSeq],
        rangeDigest: rangeDigest1,
        summary: '## Historical Summary\n- Turn 1 summary.',
        mode: 'partial',
        generation: 1,
        updatedAt: oldMs,
      }],
    },
  })
  // Corrupt summary file header (wrong historyDigest) while keeping body SHA-256 intact
  const sumDoc = JSON.parse(readFileSync(side1.summaryPath, 'utf8'))
  sumDoc.historyDigest = 'effective-v1:deadbeef'
  writeFileSync(side1.summaryPath, JSON.stringify(sumDoc))
  // Add an orphan summary file in compression/<key>/
  const sumDir = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', side1.key)
  writeFileSync(join(sumDir, '9999.json'), JSON.stringify({
    schema: 1,
    sessionId: sid1,
    seq: 9999,
    kind: 'auto',
    recordId: null,
    historyDigest: 'effective-v1:0000',
    summary: '## Memory\n- Orphan.',
  }))

  // Session 2: schema !== 1 on state & index + success record missing summaryDigest
  const sid2 = 'session-bad-schema'
  const { header: h2, events: e2 } = buildLinearEvents({ sessionId: sid2, turns: 1 })
  const log2 = writeMultiFrameZstdLog(dshHome, 'ws-a', sid2, h2, e2)
  utimesSync(log2, new Date(oldMs), new Date(oldMs))
  const side2 = writeHealthySidecar(dshHome, sid2, e2, { mtimeMs: oldMs })
  const st2 = JSON.parse(readFileSync(side2.statePath, 'utf8'))
  st2.schema = 2
  writeFileSync(side2.statePath, JSON.stringify(st2))
  utimesSync(side2.statePath, new Date(oldMs), new Date(oldMs))
  const idx2 = JSON.parse(readFileSync(side2.indexPath, 'utf8'))
  idx2.schema = 2
  writeFileSync(side2.indexPath, JSON.stringify(idx2))
  utimesSync(side2.indexPath, new Date(oldMs), new Date(oldMs))

  // Session 3: valid schema index with a success record missing summaryDigest
  const sid3 = 'session-missing-digest'
  const { header: h3, events: e3 } = buildLinearEvents({ sessionId: sid3, turns: 1 })
  const log3 = writeMultiFrameZstdLog(dshHome, 'ws-a', sid3, h3, e3)
  utimesSync(log3, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid3, e3, {
    mtimeMs: oldMs,
    extraRecord: { summaryDigest: null },
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  const rules1 = bySid.get(sid1).findings.map(f => f.ruleId)
  assert.ok(rules1.includes('summary.header_mismatch'), `expected summary.header_mismatch, got ${rules1}`)
  assert.ok(rules1.includes('summary.orphan_file'), `expected summary.orphan_file, got ${rules1}`)
  assert.ok(rules1.includes('summary.compaction_unmatched'), `expected summary.compaction_unmatched, got ${rules1}`)
  assert.equal(bySid.get(sid1).findings.find(f => f.ruleId === 'summary.orphan_file').severity, 'warn')

  const rules2 = bySid.get(sid2).findings.filter(f => f.ruleId === 'store.invalid_schema')
  assert.equal(rules2.length, 2, 'should flag schema !== 1 on both state and index')

  const rules3 = bySid.get(sid3).findings.map(f => f.ruleId)
  assert.ok(rules3.includes('summary.missing_digest'), `expected summary.missing_digest, got ${rules3}`)
})

// ---------------------------------------------------------------------------
// 12. Fork segmented /compact (no false positive) + subagent compactions[] leak
// ---------------------------------------------------------------------------

test('allows valid post-fork segmented compaction with rangeDigest and catches subagent compactions[] leak', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000

  // Parent session with a compactions[] segment
  const parentId = 'session-parent-seg'
  const { header: hp, events: ep } = buildLinearEvents({ sessionId: parentId, turns: 2 })
  const logP = writeMultiFrameZstdLog(dshHome, 'ws-a', parentId, hp, ep)
  utimesSync(logP, new Date(oldMs), new Date(oldMs))
  const viewP = captureEffective(appendOnlySession(ep, parentId))
  const pRound1 = viewP.transcript.closedRounds[0]
  const pSegRangeDigest = computeRangeDigest(viewP.transcript, [pRound1.endSeq])
  const parentSeg = {
    id: 'seg-parent-1',
    startTurn: 1,
    endTurn: 1,
    startSeq: pRound1.endSeq,
    endSeq: pRound1.endSeq,
    turnNumbers: [1],
    roundEndSeqs: [pRound1.endSeq],
    rangeDigest: pSegRangeDigest,
    summary: '## Historical Summary\n- Parent confidential summary.',
    mode: 'partial',
    generation: 1,
    updatedAt: Date.UTC(2027, 0, 1, 10, 5, 0),
  }
  writeHealthySidecar(dshHome, parentId, ep, {
    mtimeMs: oldMs,
    extraState: { compactions: [parentSeg] },
  })

  // Seeded fork with its own post-fork partial compaction segment (rangeDigest only, no historyDigest) -> MUST PASS!
  const forkId = 'session-fork-valid-seg'
  const { header: hf, events: ef } = buildLinearEvents({
    sessionId: forkId,
    turns: 2,
    extraPerTurn: ({ turn, push }) => {
      if (turn === 2) {
        push('user/message', makeTextMsg('user', 'Fork-only turn 2 follow-up.', { kind: 'user' }), { surfaceOp: 'append' })
      }
    },
  })
  hf.isSeeded = true
  hf.parentSession = parentId
  hf.inheritedEventCount = 6 // turn 1 inherited, turn 2 created after fork
  hf.createdAt = Date.UTC(2027, 0, 1, 10, 0, 6) // between turn 1 and turn 2
  // Give turn 2 events timestamps after fork createdAt
  for (let i = 6; i < ef.length; i += 1) ef[i].ts = Date.UTC(2027, 0, 1, 10, 1, i)
  const logF = writeMultiFrameZstdLog(dshHome, 'ws-a', forkId, hf, ef)
  utimesSync(logF, new Date(oldMs), new Date(oldMs))
  const viewF = captureEffective(appendOnlySession(ef, forkId))
  const fRound2 = viewF.transcript.closedRounds[1]
  const fRangeDigest = computeRangeDigest(viewF.transcript, [fRound2.endSeq])
  const fSegSummary = '## Historical Summary\n- Fork own turn 2 summary.'
  const fSeg = {
    id: 'seg-fork-own-2',
    startTurn: 2,
    endTurn: 2,
    startSeq: fRound2.endSeq,
    endSeq: fRound2.endSeq,
    turnNumbers: [2],
    roundEndSeqs: [fRound2.endSeq],
    rangeDigest: fRangeDigest,
    summary: fSegSummary,
    mode: 'partial',
    generation: 1,
    updatedAt: Date.UTC(2027, 0, 1, 10, 10, 0), // after fork createdAt
  }
  const sideF = writeHealthySidecar(dshHome, forkId, ef, {
    mtimeMs: oldMs,
    extraState: { compactions: [fSeg] },
  })
  // Also add matching active record + summary file for fSeg so summary alignment is clean
  const idxF = JSON.parse(readFileSync(sideF.indexPath, 'utf8'))
  idxF.records.push({
    kind: 'active',
    recordId: fSeg.id,
    turn: 2,
    seq: fRound2.endSeq,
    startTurn: 2,
    endTurn: 2,
    roundEndSeqs: [fRound2.endSeq],
    rangeDigest: fRangeDigest,
    mode: 'partial',
    generation: 1,
    summaryDigest: summaryDigestFor(fSegSummary),
    historyDigest: effectiveDigests(viewF).get(fRound2.endSeq),
    status: 'success',
    reason: 'active',
    updatedAt: fSeg.updatedAt,
    finishedAt: fSeg.updatedAt,
    durationMs: 500,
    attempts: 1,
    totalInputChars: 300,
    summarySaved: true,
    revision: 2,
  })
  writeFileSync(sideF.indexPath, JSON.stringify(idxF))
  utimesSync(sideF.indexPath, new Date(oldMs), new Date(oldMs))
  const fSegHash = sha256Hex(fSeg.id).slice(0, 24)
  writeFileSync(
    join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', sideF.key, `active-seg-${fSegHash}.json`),
    JSON.stringify({
      schema: 1,
      sessionId: forkId,
      seq: fRound2.endSeq,
      kind: 'active',
      recordId: fSeg.id,
      historyDigest: effectiveDigests(viewF).get(fRound2.endSeq),
      summary: fSegSummary,
    }),
  )

  // Non-seeded subagent leaking parent's compactions[] -> MUST FAIL with provenance.subagent_memory_leak!
  const subId = 'session-subagent-compaction-leak'
  const { header: hs, events: es } = buildLinearEvents({ sessionId: subId, turns: 1 })
  hs.parentSession = parentId
  hs.isSeeded = false
  hs.createdAt = Date.UTC(2027, 0, 1, 12, 0, 0)
  const logS = writeMultiFrameZstdLog(dshHome, 'ws-a', subId, hs, es)
  utimesSync(logS, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, subId, es, {
    mtimeMs: oldMs,
    extraState: { compactions: [parentSeg] },
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  assert.equal(bySid.get(forkId).findings.some(f => f.ruleId === 'provenance.fork_boundary_exceeded'), false,
    'valid post-fork segmented compaction with rangeDigest must not trigger fork_boundary_exceeded')
  assert.ok(bySid.get(subId).findings.some(f => f.ruleId === 'provenance.subagent_memory_leak'),
    'non-seeded subagent carrying parent compactions[] must trigger provenance.subagent_memory_leak')
})

// ---------------------------------------------------------------------------
// 13. <slim-memory> before runtime-context AND after deferred round + mid-stream corrupt zstd + redaction
// ---------------------------------------------------------------------------

test('catches <slim-memory> before runtime-context and after deferred round without [第 N 轮] prefix', () => {
  const { events } = buildLinearEvents({ sessionId: 'session-mem-order', turns: 2 })
  const view = captureEffective(appendOnlySession(events, 'session-mem-order'))
  const round1 = view.transcript.closedRounds[0]
  const state = {
    schema: 1,
    sessionId: 'session-mem-order',
    compressionDelayTurns: 1,
    compaction: null,
    compactions: [],
    memory: {
      coversThroughTurn: 1,
      coversThroughSeq: round1.endSeq,
      summary: '## Memory\n- Turn 1 covered.',
      historyDigest: effectiveDigests(view).get(round1.endSeq),
    },
  }
  const memMsg = {
    role: 'user',
    id: 'slim:memory:session-mem-order:1',
    source: { kind: 'slim-memory' },
    content: [{ type: 'text', text: '[Slim 补充记忆 · 更新至第 1 轮]\n<slim-memory>\n## Memory\n- Turn 1 covered.\n</slim-memory>' }],
  }

  // Case 1: [system, slim-memory, runtime-context] -> must catch context.memory_misplaced
  const beforeRuntime = assertContextInvariants({
    view,
    state,
    sessionId: 'session-mem-order',
    messages: [
      makeTextMsg('system', 'System prompt', { kind: 'system-prompt' }),
      memMsg,
      makeTextMsg('user', 'Runtime env', { kind: 'runtime-context' }),
    ],
  })
  assert.ok(beforeRuntime.some(f => f.ruleId === 'context.memory_misplaced'),
    'slim-memory before runtime-context must be caught')

  // Case 2: deferred turn 2 native user message (no [第 2 轮] prefix) placed BEFORE slim-memory (coversThroughTurn=1)
  const turn2UserEntry = view.entries.find(e => e.turn === 2 && e.message.source?.kind === 'user')
  assert.ok(turn2UserEntry)
  const afterDeferred = assertContextInvariants({
    view,
    state,
    sessionId: 'session-mem-order',
    messages: [
      makeTextMsg('system', 'System prompt', { kind: 'system-prompt' }),
      makeTextMsg('user', 'Runtime env', { kind: 'runtime-context' }),
      turn2UserEntry.message, // native deferred round 2 message without [第 2 轮] prefix
      memMsg,
    ],
  })
  assert.ok(afterDeferred.some(f => f.ruleId === 'context.memory_misplaced'),
    'slim-memory placed after deferred turn 2 must be caught')
})

test('mid-stream corrupt zstd frame reports hard error store.corrupt_zstd instead of truncatedTail warning', async (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-mid-corrupt-zstd'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 2 })
  const lines = [JSON.stringify(header), ...events.map(e => JSON.stringify(e))]
  const frame1 = zstdCompressSync(Buffer.from(lines.slice(0, 3).join('\n') + '\n', 'utf8'))
  // Corrupt middle frame with valid magic header followed by garbage
  const corruptMidFrame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x58, 0x99, 0x01, 0xff])
  const frame3 = zstdCompressSync(Buffer.from(lines.slice(3).join('\n') + '\n', 'utf8'))
  const combined = Buffer.concat([frame1, corruptMidFrame, frame3])

  const dec = decompressMultiFrameZstd(combined)
  assert.equal(dec.ok, false)
  assert.equal(dec.kind, 'corrupt_zstd')
  assert.equal(dec.truncatedTail, false)

  const dir = join(dshHome, 'sessions', 'ws-a', sid)
  mkdirSync(dir, { recursive: true })
  const logPath = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(logPath, combined)
  const oldMs = Date.now() - 10 * 60 * 1000
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events, { mtimeMs: oldMs })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  assert.equal(report.summary.errors >= 1, true)
  assert.ok(report.sessions[0].findings.some(f => f.severity === 'error' && f.ruleId === 'store.corrupt_zstd'))
  assert.equal(report.sessions[0].findings.some(f => f.ruleId === 'log.truncated_tail'), false)
})

test('maskToken and sanitizeErrorMessage tightly redact short tokens and quoted prose', () => {
  assert.equal(maskToken('abcПривет'), 'ab…т(len=9)')
  assert.equal(maskToken('97.كون'), '9***(len=6)')
  const err = new Error('Unexpected token "this is private user dialogue content" at pos 1')
  const sanitized = sanitizeErrorMessage(err)
  assert.equal(sanitized.includes('private user dialogue'), false)
  assert.match(sanitized, /\[redacted\]/)
})

test('CLI exit codes respect default (error=1, warn=0) and --strict (warn=1)', (t) => {
  const dshHome = makeTempHome(t)
  const sid = 'session-cli-warn-only'
  const { header, events } = buildLinearEvents({ sessionId: sid, turns: 1 })
  const oldMs = Date.now() - 10 * 60 * 1000
  const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events, { frames: 2, appendJunkTail: true })
  utimesSync(logPath, new Date(oldMs), new Date(oldMs))
  writeHealthySidecar(dshHome, sid, events, { mtimeMs: oldMs })

  const env = { ...process.env, DSH_AUDIT_DISABLE_SDK: '1' }
  const resDefault = spawnSync(process.execPath, [AUDIT_SCRIPT, '--dsh-home', dshHome, '--json'], { env, encoding: 'utf8' })
  assert.equal(resDefault.status, 0, `warn-only should exit 0 by default, stderr: ${resDefault.stderr}`)
  const parsed = JSON.parse(resDefault.stdout)
  assert.equal(parsed.summary.errors, 0)
  assert.equal(parsed.summary.warnings, 1)

  const resStrict = spawnSync(process.execPath, [AUDIT_SCRIPT, '--dsh-home', dshHome, '--strict'], { env, encoding: 'utf8' })
  assert.equal(resStrict.status, 1, '--strict should exit 1 on warnings')
})

// ---------------------------------------------------------------------------
// 14. memory.redundant_rewrite: tools finish_memory + hidden reasoning vs real rewrite
// ---------------------------------------------------------------------------

test('memory.redundant_rewrite ignores tools finish_memory no-ops with high hidden reasoning tokens and flags real large rewrites', async (t) => {
  const dshHome = makeTempHome(t)
  const oldMs = Date.now() - 10 * 60 * 1000
  const largeSummary = '## Memory\n' + '- Active fact line about project architecture.\n'.repeat(120)

  function writeTwoTurnSession(sid, summaryText, turn2Overrides) {
    const { header, events } = buildLinearEvents({ sessionId: sid, turns: 2 })
    const logPath = writeMultiFrameZstdLog(dshHome, 'ws-a', sid, header, events)
    utimesSync(logPath, new Date(oldMs), new Date(oldMs))
    const side = writeHealthySidecar(dshHome, sid, events, { summaryText, mtimeMs: oldMs })
    const view = side.view
    const digests = effectiveDigests(view)
    const r1 = view.transcript.closedRounds[0]
    const r2 = view.transcript.closedRounds[1]
    const sDigest = summaryDigestFor(summaryText)
    const rec1 = {
      kind: 'auto',
      recordId: null,
      turn: r1.turn,
      seq: r1.endSeq,
      startTurn: 1,
      endTurn: 1,
      compressionMode: 'tools',
      historyDigest: digests.get(r1.endSeq),
      summaryDigest: sDigest,
      status: 'success',
      reason: 'turn',
      updatedAt: oldMs - 1000,
      finishedAt: oldMs - 1000,
      durationMs: 1200,
      attempts: 1,
      inputChars: 800,
      outputChars: summaryText.length,
      totalInputChars: 1200,
      totalOutputChars: summaryText.length,
      inputTokens: 1000,
      outputTokens: 600,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      coversThroughTurn: r1.turn,
      coversThroughSeq: r1.endSeq,
      memoryChars: summaryText.length,
      summarySaved: true,
      revision: 1,
    }
    const rec2 = {
      ...rec1,
      turn: r2.turn,
      seq: r2.endSeq,
      startTurn: 2,
      endTurn: 2,
      historyDigest: digests.get(r2.endSeq),
      updatedAt: oldMs,
      finishedAt: oldMs,
      coversThroughTurn: r2.turn,
      coversThroughSeq: r2.endSeq,
      revision: 2,
      ...turn2Overrides,
    }
    writeFileSync(side.indexPath, JSON.stringify({
      schema: 1,
      sessionId: sid,
      revision: 2,
      records: [rec2, rec1],
      usageEvents: [],
    }, null, 2))
    utimesSync(side.indexPath, new Date(oldMs), new Date(oldMs))
    const sumDir = join(dshHome, 'storages', 'dsh-slim', 'sessions', 'compression', side.key)
    for (const r of [r1, r2]) {
      writeFileSync(join(sumDir, `${r.endSeq}.json`), JSON.stringify({
        schema: 1,
        sessionId: sid,
        seq: r.endSeq,
        kind: 'auto',
        recordId: null,
        historyDigest: digests.get(r.endSeq),
        summary: summaryText,
      }))
    }
  }

  // Case A: tools mode clean finish_memory({}) with huge hidden reasoning tokens -> MUST NOT warn
  writeTwoTurnSession('session-rr-tools-noop', largeSummary, {
    compressionMode: 'tools',
    totalInputChars: 45_000,
    totalOutputChars: 15, // finish_memory({})
    inputTokens: 35_000,
    outputTokens: 4800, // hidden reasoning tokens under reasoningEffort=max
  })

  // Case B: empty memory unchanged -> MUST NOT warn even if outputTokens is high
  writeTwoTurnSession('session-rr-empty-mem', '## Memory\nNothing to retain.', {
    compressionMode: 'tools',
    totalOutputChars: 400,
    outputTokens: 1200,
  })

  // Case C: real large rewrite producing identical SHA-256 -> MUST warn
  writeTwoTurnSession('session-rr-real-rewrite', largeSummary, {
    compressionMode: 'text',
    totalInputChars: 45_000,
    totalOutputChars: largeSummary.length,
    inputTokens: 35_000,
    outputTokens: 1800,
  })

  // Case D: legacy record without totalOutputChars still falls back and catches large rewrite
  writeTwoTurnSession('session-rr-legacy', largeSummary, {
    compressionMode: undefined,
    totalOutputChars: undefined,
    outputChars: largeSummary.length,
    inputTokens: 35_000,
    outputTokens: 900,
  })

  const report = await auditDshHome({ dshHome, all: true, disableSdk: true })
  const bySid = new Map(report.sessions.map(s => [s.sessionId, s]))

  assert.equal(
    bySid.get('session-rr-tools-noop').findings.some(f => f.ruleId === 'memory.redundant_rewrite'),
    false,
    'tools finish_memory({}) with high hidden reasoning tokens must not false-positive',
  )
  assert.equal(
    bySid.get('session-rr-empty-mem').findings.some(f => f.ruleId === 'memory.redundant_rewrite'),
    false,
    'empty memory must not trigger memory.redundant_rewrite',
  )
  assert.equal(
    bySid.get('session-rr-real-rewrite').findings.some(f => f.ruleId === 'memory.redundant_rewrite'),
    true,
    'genuine large rewrite with identical summary hash must still be caught',
  )
  assert.equal(
    bySid.get('session-rr-legacy').findings.some(f => f.ruleId === 'memory.redundant_rewrite'),
    true,
    'legacy record without totalOutputChars must fall back and catch large rewrite',
  )
})
