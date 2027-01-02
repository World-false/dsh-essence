import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectStreamText } from '../src/compression.js'
import { normalizeConfig } from '../src/index.js'
import { compactionDialogue, compressionHistory } from '../src/context.js'
import { renderFixture as buildSlimMessages, projectedFixture } from './helpers/projected.mjs'
import { normalizeState } from '../src/controller.js'
import { expandStoredText, spillInfoForContent } from '../src/describe.js'
import { parseTranscript } from '../src/events.js'
import { MAX_OUTPUT_BUDGET_TOKENS, promptBudgetForRoute, reducePromptPressure } from '../src/guard.js'
import { buildCompressionMaterial, formatCallDetail, formatTurnOverview, packCompressionFragments } from '../src/history.js'
import {
  buildActiveCompactionSystemPrompt, buildActiveCompactionUserPrompt,
  buildCompressionSystemPrompt, buildCompressionUserPrompt, buildSlimPolicyText, isEmptyMemory, SLIM_POLICY_TEXT,
} from '../src/prompts.js'
import { proofsFor } from './helpers/memory-fixture.mjs'
import { emptyState } from '../src/store.js'
import { tempDir } from './helpers/host.mjs'

function text(message) {
  return (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}

test('Slim keeps native system update messages and instruction order and never hoists an unanchored PTC outcome', () => {
  const events = []
  const add = (type, data = {}) => {
    const event = { type, seq: events.length, data }
    events.push(event)
    return event
  }
  add('turn/start', { turn: 1 })
  add('system/message', { message: {
    id: 'sys1', role: 'system', source: { kind: 'system-prompt', sections: [
      { name: 'base', order: 10, state: 'active', contentIndex: 0 },
      { name: 'old', order: 20, state: 'active', contentIndex: 1 },
    ] }, content: [{ type: 'text', text: 'BASE-PROMPT' }, { type: 'text', text: 'OLD-SECTION' }],
  } })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮用户原话' }] })
  add('user/message', { id: 'ctx-rules', role: 'user', source: { kind: 'agent-instructions', form: 'instructions', baseline: true, baselineIdentity: 'b', changes: [] }, content: [{ type: 'text', text: 'RULE-BASELINE' }] })
  // A log-only PTC outcome with no visible run_code parent is not evidence of an accessible skill.
  add('tool/ptc-dispatch', {
    rootCallId: 'program-1', parentCallId: 'program-1', subCallId: 'program-1:ptc:1', name: 'skill',
    arguments: { name: 'alpha' }, isError: false, content: [{ type: 'text', text: 'UNIQUE-PTC-SKILL-BODY' }],
  })
  add('assistant/message', { turn: 1, step: 2, message: {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: '第一轮最终回复' }],
  } })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  add('system/message', { message: {
    id: 'sys2', role: 'system', source: { kind: 'system-prompt', sections: [
      { name: 'base', order: 10, state: 'active', contentIndex: 0 },
      { name: 'old', order: 20, state: 'retired', noticeIndex: [1] },
      { name: 'new-section', order: 30, state: 'active', contentIndex: 2 },
    ] }, content: [
      { type: 'text', text: 'NEW-BASE-PROMPT' },
      { type: 'text', text: 'section old was retired' },
      { type: 'text', text: 'NEW-SECTION-TEXT' },
    ],
  } })
  add('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮用户输入' }] })

  const projectedBySeq = new Map()
  for (const event of events) {
    if (event.type === 'user/message') projectedBySeq.set(event.seq, event.data)
    else if (event.type === 'assistant/message') projectedBySeq.set(event.seq, event.data.message)
  }
  const surfaceNodes = events
    .filter(event => event.type === 'system/message' || event.type === 'user/message' || event.type === 'assistant/message')
    .map(event => event.seq)
  const messages = buildSlimMessages({
    events,
    state: { schema: 1, sessionId: 's', memory: null, archive: null, spill: null },
    surfaceNodes,
    projectedBySeq,
    sessionId: 's',
    programToolName: 'run_code',
  })
  const system = messages.filter(message => message.role === 'system')
  // A provider can request in-history updates or combine sections itself.
  // Slim must deliver both messages in their native positions, unchanged.
  assert.deepEqual(system, events.filter(e => e.type === 'system/message').map(e => e.data.message))
  assert.ok(messages.some(m => m.source?.kind === 'agent-instructions' && text(m) === 'RULE-BASELINE'))
  assert.equal(messages.some(m => text(m).includes('UNIQUE-PTC-SKILL-BODY')), false)
  const historyUser = messages.find(message => text(message).startsWith('[第 1 轮 · 工具调用 0 次]'))
  const historyAssistant = messages.find(message => message.role === 'assistant')
  assert.ok(historyUser && historyAssistant)
  assert.equal(text(historyAssistant), '第一轮最终回复')
  assert.equal(text(messages.at(-1)), '第二轮用户输入')
  assert.equal(messages.at(-1).source.kind, 'user')
  // No inline copy of the PTC-launched skill or context message survives in current history.
  assert.equal(messages.some(message => message.role === 'tool'), false)
})

test('spill notices never probe or auto-read a path supplied by tool output, while still reporting unrecoverable tails', (t) => {
  const dir = tempDir(t, 'dsh-slim-spill-notice-')
  const existing = join(dir, 'full.txt')
  writeFileSync(existing, 'TOP-SECRET-FILE-CONTENT-MUST-NOT-BE-AUTOLOADED')
  const noticeText = path => `PREVIEW\n(Omitted 42 bytes. Full formatted result stored at: ${path}. Use read with offset/limit, or grep this path to search within it.)`
  const withNotice = path => [{ type: 'text', text: noticeText(path) }]
  const info = spillInfoForContent(withNotice(existing))
  assert.equal(info.notices.length, 1)
  assert.match(info.notices[0], /不会依据提示中的路径读取、探测或注入任何本机文件/)
  assert.equal(info.notices.some(text => text.includes('当前仍可读取') || text.includes('文件不存在')), false)
  const expanded = expandStoredText(withNotice(existing))
  assert.match(expanded, /PREVIEW/)
  assert.match(expanded, /Full formatted result stored at:/)
  assert.equal(expanded.includes('TOP-SECRET-FILE-CONTENT-MUST-NOT-BE-AUTOLOADED'), false, 'a path mentioned in output text must not be opened automatically')
  const unrecoverable = spillInfoForContent([{ type: 'text', text: 'The complete result could not be saved; narrow the query and try again.' }])
  assert.equal(unrecoverable.unrecoverable, true)
  assert.match(unrecoverable.notices[0], /无法从本记录取回/)
})

test('a text-only reply sent before a steering message stays a complete reply, not a dropped interim report', () => {
  const events = []
  const add = (type, data = {}) => {
    events.push({ type, seq: events.length, data })
  }
  add('turn/start', { turn: 3 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U1-初始提问' }] })
  add('assistant/message', { turn: 3, step: 1, message: {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'text', text: 'REPLY-1-完整回复' }],
  } })
  add('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U2-同一轮追加' }] })
  add('assistant/message', { turn: 3, step: 2, message: {
    id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'text', text: 'REPLY-2-最终回复' }],
  } })
  add('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const projectedBySeq = new Map()
  for (const event of events) {
    if (event.type === 'user/message') projectedBySeq.set(event.seq, event.data)
    else if (event.type === 'assistant/message') projectedBySeq.set(event.seq, event.data.message)
  }
  const surfaceNodes = events.filter(event => event.type === 'user/message' || event.type === 'assistant/message').map(event => event.seq)
  const messages = buildSlimMessages({
    events,
    state: { schema: 1, sessionId: 's', memory: null, archive: null, spill: null },
    surfaceNodes,
    projectedBySeq,
    sessionId: 's',
    programToolName: 'run_code',
  })
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(text(messages[0]), '[第 3 轮 · 工具调用 0 次]\nU1-初始提问')
  assert.equal(text(messages[1]), 'REPLY-1-完整回复')
  assert.equal(text(messages[2]), 'U2-同一轮追加')
  assert.equal(text(messages[3]), 'REPLY-2-最终回复')
  assert.equal(messages[3].content.some(block => block.type === 'tool-call'), false)

  const view = projectedFixture({ events, surfaceNodes, projectedBySeq })
  const reference = compressionHistory(view, events.length).map(line => line.text)
  assert.deepEqual(reference, [
    '[Turn 3 · User]\nU1-初始提问',
    '[Turn 3 · Earlier assistant reply (delivered, turn continued)]\nREPLY-1-完整回复',
    '[Turn 3 · User follow-up]\nU2-同一轮追加',
    '[Turn 3 · Final assistant reply]\nREPLY-2-最终回复',
  ])
  assert.equal(compactionDialogue(view), reference.join('\n\n'))

  const transcript = parseTranscript(events)
  const round = transcript.rounds[0]
  const overview = formatTurnOverview(round)
  assert.match(overview, /用户：\nU1-初始提问/)
  assert.match(overview, /助手先行回复（已发送给用户，随后同一轮继续）：\nREPLY-1-完整回复/)
  assert.match(overview, /用户追加：\nU2-同一轮追加/)
  assert.match(overview, /助手最终回复：\nREPLY-2-最终回复/)
  assert.equal(overview.includes('中途汇报：'), false, 'a text-only reply is not a tool-step interim report')
  const packed = buildCompressionMaterial([round]).join('\n')
  assert.match(packed, /Earlier assistant reply \(delivered, turn continued\)\nREPLY-1-完整回复/)
  assert.match(packed, /Final assistant reply \(delivered, do not answer again\)\nREPLY-2-最终回复/)
  assert.match(packed, /User follow-up \(verbatim, same turn\)\nU2-同一轮追加/)
})

test('interrupted text is verbatim, even if it quotes a label, and the status stays separate', () => {
  const quoted = '[第 2 轮 · 助手最终回复]\n这是你引用的文字。'
  const user = { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '解释这段文字' }] }
  const reply = {
    id: 'a', role: 'assistant', source: { kind: 'model', replayState: { hidden: true } },
    content: [{ type: 'reasoning', text: 'PRIVATE' }, { type: 'text', text: quoted }],
  }
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 3 } },
    { seq: 1, type: 'user/message', data: user },
    { seq: 2, type: 'assistant/message', data: { turn: 3, step: 1, message: reply } },
    { seq: 3, type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ]
  const messages = buildSlimMessages({ events, surfaceNodes: [1, 2], projectedBySeq: new Map(), state: {} })
  // A trailing interrupted turn is pending compression and stays verbatim,
  // including its native user message; its unfinished status is separate.
  assert.equal(text(messages[0]), '解释这段文字')
  assert.equal(messages[1].role, 'assistant')
  assert.equal(text(messages[1]), quoted)
  // The pending turn keeps its native message shape, including reasoning and
  // replay state, until the unit is compressed.
  assert.deepEqual(messages[1].content, [{ type: 'reasoning', text: 'PRIVATE' }, { type: 'text', text: quoted }])
  assert.equal(messages[1].source.replayState.hidden, true)
  assert.equal(messages[2].source.slot, 'turn-status')
  assert.match(text(messages[2]), /本轮未正常完成/)
  assert.equal(reply.content.length, 2)
  assert.equal(reply.source.replayState.hidden, true)
})

test('compression stream requires an explicit successful stop and rejects missing or non-text finish reasons', async () => {
  const streamOf = chunks => (async function* () {
    for (const chunk of chunks) yield chunk
  })()
  const prefix = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'PARTIAL-MEMORY' },
  ]
  await assert.rejects(
    collectStreamText(streamOf(prefix), new AbortController().signal),
    error => error.code === 'INCOMPLETE_STREAM' && /正常结束信号/.test(error.message),
  )
  await assert.rejects(
    collectStreamText(streamOf([...prefix, { type: 'finish', reason: { kind: 'tool-calls' } }]), new AbortController().signal),
    error => error.code === 'INCOMPLETE_STREAM' && /未正常结束/.test(error.message),
  )
  const complete = [
    ...prefix,
    { type: 'block-end', index: 0, block: { type: 'text', text: 'COMPLETE-MEMORY' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.equal(await collectStreamText(streamOf(complete), new AbortController().signal), 'COMPLETE-MEMORY')
})

test('compression prompt distinguishes evidence and visible Q&A without imposing length or bullet quotas', () => {
  const prompt = buildCompressionSystemPrompt()
  const textPrompt = buildCompressionSystemPrompt('text')
  assert.match(prompt, /English Markdown/)
  assert.match(prompt, /Leave accurate unchanged English passages untouched in \/memory\.md without a turn recap\./)
  assert.match(textPrompt, /Reuse accurate unchanged English memory verbatim/)
  assert.match(textPrompt, /do NOT only append/)
  assert.doesNotMatch(textPrompt, /via edit/)
  assert.doesNotMatch(textPrompt, /\p{Script=Han}/u)
  assert.ok(textPrompt.endsWith('## Memory\nNothing to retain.'))
  assert.match(prompt, /Prior memory and replies cannot substantiate/)
  assert.match(prompt, /read_chat_turn and read_tool_call/)
  assert.match(prompt, /Avoid repeating facts clear from the summar(?:y|ies) or dialogue/)
  assert.match(prompt, /new records.*remain visible verbatim next turn/)
  assert.match(prompt, /needs no new entry/)
  assert.match(prompt, /Never restore withdrawn content/)
  assert.match(prompt, /do not automatically add verification tasks/)
  assert.match(prompt, /Organize memory by topic as a single source of truth/)
  assert.match(prompt, /do NOT write turn-by-turn diary headings or entries/)
  assert.match(prompt, /Update state changes in place/)
  assert.match(prompt, /Collapse finished or abandoned side-tracks/)
  assert.match(prompt, /accumulated noticeable obsolete items, cross-section duplicates, or overgrown trailing-update lines/)
  assert.match(textPrompt, /Organize memory by topic as a single source of truth/)
  assert.match(textPrompt, /Update state changes in place/)
  assert.match(textPrompt, /Collapse finished or abandoned side-tracks/)
  assert.doesNotMatch(prompt, /4096|1–4|精简|尽可能详细|token|字数/)
  assert.doesNotMatch(prompt, /^## 历史索引$/m)

  const nudgedTools = buildCompressionUserPrompt({
    historySummary: '', history: '', currentMemoryRead: '1 ## Memory\n2 x', records: 'r',
    startTurn: 7, endTurn: 7, batchIndex: 1, batchCount: 1, mode: 'tools', consolidationNudge: true,
  })
  assert.match(nudgedTools, /Consolidation reminder:/)
  assert.match(nudgedTools, /no hard length quota/)
  assert.doesNotMatch(nudgedTools, /\p{Script=Han}/u)
  const nudgedText = buildCompressionUserPrompt({
    historySummary: '', history: '', previousMemory: '## Memory\nx', records: 'r',
    startTurn: 7, endTurn: 7, batchIndex: 1, batchCount: 1, mode: 'text', consolidationNudge: true,
  })
  assert.doesNotMatch(nudgedText, /Consolidation reminder:/)

  const warnings = []
  const logger = { warn: msg => warnings.push(msg) }
  assert.equal(normalizeConfig({}, logger).memoryConsolidationThresholdChars, 24000)
  assert.equal(normalizeConfig({ memoryConsolidationThresholdChars: 0 }, logger).memoryConsolidationThresholdChars, 0)
  assert.equal(normalizeConfig({ memoryConsolidationThresholdChars: 12000 }, logger).memoryConsolidationThresholdChars, 12000)
  assert.equal(warnings.length, 0, '0 and positive integers must not log warnings')
  assert.equal(normalizeConfig({ memoryConsolidationThresholdChars: -5 }, logger).memoryConsolidationThresholdChars, 24000)
  assert.equal(warnings.length, 1, 'negative threshold logs warning and falls back to default')
})

test('both compressors issue English instructions and preserve Chinese source material', () => {
  const source = '请保留「原文」和 v1.2.3，见 https://example.org/a'
  const previous = { summary: source, coversThroughTurn: 1 }
  const auto = buildCompressionUserPrompt({
    historySummary: source, history: source, records: source, turn: 3, batchIndex: 1, batchCount: 2,
  })
  assert.ok(!auto.includes('<previous-memory>'))
  const active = buildActiveCompactionUserPrompt({
    previousCompaction: previous, dialogueHistory: source, previousMemory: previous,
    uncoveredRecords: source, uncoveredFromTurn: 2, throughTurn: 3,
  })
  for (const [system, input, expectedCount] of [[buildCompressionSystemPrompt(), auto, 4], [buildActiveCompactionSystemPrompt(), active, 5]]) {
    assert.match(system, /English Markdown/)
    assert.match(input, /English/)
    assert.equal(input.split(source).length, expectedCount)
    assert.doesNotMatch(system + input.replaceAll(source, ''), /\p{Script=Han}/u)
  }
  assert.equal(isEmptyMemory('## 记忆\n暂无需要保留的信息。'), true)
})

test('both compressors prefer turn-level references and require evidence for tool IDs', () => {
  for (const prompt of [buildCompressionSystemPrompt(), buildActiveCompactionSystemPrompt()]) {
    assert.match(prompt, /prefer the turn number and what to check/)
    assert.match(prompt, /original tool records confirm the turn, ID and call content/)
    assert.match(prompt, /Never infer IDs from order or counts/)
    assert.match(prompt, /If unverified, omit the ID/)
  }
})

test('the automatic prompt ends with a two-line empty response recognized by Slim', () => {
  const prompt = buildCompressionSystemPrompt()
  const example = prompt.slice(prompt.lastIndexOf('## Memory'))
  assert.equal(example, '## Memory\nNothing to retain.')
  assert.equal(isEmptyMemory(example), true)
  assert.equal(isEmptyMemory(example + '\n（本轮只是问候。）'), false)
  assert.match(prompt, /Only if the entire memory has nothing worth retaining.*\n## Memory\nNothing to retain\.$/)
  assert.doesNotMatch(buildActiveCompactionSystemPrompt(), /Nothing to retain/)
})

test('automatic compression prompt labels a multi-turn unit and keeps single-turn wording intact', () => {
  const multi = buildCompressionUserPrompt({
    historySummary: 'SUMMARY', history: 'HISTORY', previousMemory: 'MEMORY', records: 'RECORDS',
    startTurn: 2, endTurn: 4, batchIndex: 2, batchCount: 3,
  })
  assert.match(multi, /\[New records · Turns 2–4 · Batch 2\/3\]/)
  assert.match(multi, /More batches follow/)
  const last = buildCompressionUserPrompt({
    historySummary: 'SUMMARY', history: 'HISTORY', previousMemory: 'MEMORY', records: 'RECORDS',
    startTurn: 2, endTurn: 4, batchIndex: 3, batchCount: 3,
  })
  assert.match(last, /This is the last batch of this group/)
  const single = buildCompressionUserPrompt({
    historySummary: 'SUMMARY', history: 'HISTORY', previousMemory: 'MEMORY', records: 'RECORDS',
    turn: 5, batchIndex: 1, batchCount: 1,
  })
  assert.match(single, /\[New records · Turn 5 · Batch 1\/1\]/)
  assert.match(single, /This is the last batch of this turn/)
  const system = buildCompressionSystemPrompt()
  assert.match(system, /New records may cover several turns/)
  assert.match(system, /Each turn states its actual end status/)
  assert.match(system, /Failed, aborted or interrupted turns are not completed work/)
  assert.match(SLIM_POLICY_TEXT, /normally completed turn/)
})

test('the main policy separates memory coverage from replacement of Q&A by /compact', () => {
  assert.match(SLIM_POLICY_TEXT, /Memory coverage indicates update progress only/)
  assert.match(SLIM_POLICY_TEXT, /Active `\/compact` can replace either the full completed history or selected turn ranges/)
  assert.match(SLIM_POLICY_TEXT, /Full compaction also replaces working memory so it starts fresh; partial compaction leaves working memory and unselected turns intact/)
})

test('memory and archive are bound to their effective input prefix, so a same-seq/same-turn different branch is rejected', () => {
  const branchEvents = content => [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: content }] } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const branchA = branchEvents('BRANCH-A-CONTENT')
  const branchB = branchEvents('BRANCH-B-CONTENT')
  const digest = proofsFor(branchA).get(2)
  const rawState = {
    schema: 1,
    sessionId: 's',
    memory: {
      coversThroughTurn: 1, coversThroughSeq: 2, summary: 'BRANCH-A-MEMORY', historyDigest: digest,
      updatedAt: 1, generator: { provider: 'p', model: 'm' },
    },
    archive: { throughTurn: 1, throughSeq: 2, historyDigest: digest },
    spill: null,
  }
  const same = normalizeState(rawState, 's', branchA, null, proofsFor(branchA))
  assert.equal(same.memory.summary, 'BRANCH-A-MEMORY')
  assert.equal(same.archive.throughSeq, 2)
  const different = normalizeState(rawState, 's', branchB, null, proofsFor(branchB))
  assert.equal(different.memory, null, 'same seq/turn on another history branch must not inherit memory')
  assert.equal(different.archive, null, 'same seq/turn on another history branch must not inherit archive')
  const undocumented = normalizeState({ ...rawState, memory: { ...rawState.memory, historyDigest: undefined } }, 's', branchA, null, proofsFor(branchA))
  assert.equal(undocumented.memory, null, 'a legacy or forged memory without a matching prefix fingerprint is not trusted')
})

test('history formatting preserves original blank-line runs in user text, reports, tool results and final replies', () => {
  const events = []
  let seq = 0
  const add = (type, data) => events.push({ type, seq: seq++, data })
  const userBody = 'USER-A\n\n\n\nUSER-B'
  const interimBody = 'INTERIM-A\n\n\n\nINTERIM-B'
  const resultBody = 'RESULT-A\n\n\n\nRESULT-B'
  const finalBody = 'FINAL-A\n\n\n\nFINAL-B'
  add('turn/start', { turn: 7 })
  add('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userBody }] })
  add('assistant/message', { turn: 7, step: 1, message: {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'text', text: interimBody }, { type: 'tool-call', id: 'call-1', name: 'echo', arguments: '{"text":"x"}' }],
  } })
  add('tool/call', { turn: 7, step: 1, callId: 'call-1', name: 'echo', arguments: '{"text":"x"}' })
  add('tool/result', { turn: 7, step: 1, message: {
    id: 'r1', role: 'tool', toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' }, isError: false,
    content: [{ type: 'text', text: resultBody }],
  } })
  add('assistant/message', { turn: 7, step: 2, message: {
    id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'text', text: finalBody }],
  } })
  add('turn/end', { turn: 7, reason: { kind: 'completed' } })
  const round = parseTranscript(events).rounds[0]
  const overview = formatTurnOverview(round)
  assert.ok(overview.includes(userBody), 'user text must keep every saved newline')
  assert.ok(overview.includes(interimBody), 'interim report must keep every saved newline')
  assert.ok(overview.includes(finalBody), 'final reply must keep every saved newline')
  const detail = formatCallDetail(round, round.operations.byDisplayId.get('001'))
  assert.ok(detail.includes(resultBody), 'tool result must keep every saved newline')
  const packed = buildCompressionMaterial([round]).join('\n')
  assert.ok(packed.includes(userBody) && packed.includes(interimBody) && packed.includes(finalBody) && packed.includes(resultBody))
})

test('compression only references matching PTC results, preserving both historical tool records', () => {
  const events = []
  const add = (type, data) => events.push({ type, seq: events.length, data })
  add('turn/start', { turn: 1 })
  add('tool/call', { turn: 1, step: 1, callId: 'program', name: 'run_code', arguments: '{"code":"inspect(result)"}' })
  const args = { rootCallId: 'program', parentCallId: 'program', subCallId: 'inner', name: 'echo', arguments: { text: 'child-input' } }
  add('tool/ptc-dispatch-start', args)
  add('tool/ptc-dispatch', { ...args, isError: false, content: [{ type: 'text', text: 'UNIQUE-OUTPUT\nline2' }] })
  const output = { type: 'text', text: '  UNIQUE-OUTPUT\r\nline2\n' }
  add('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'program', content: [output], isError: false } })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const round = parseTranscript(events).rounds[0]
  const material = buildCompressionMaterial([round]).join('\n')
  assert.equal(material.match(/UNIQUE-OUTPUT/g)?.length, 1)
  assert.match(material, /Same result as \[P1\]/)
  assert.match(material, /child-input/)
  assert.equal(round.operations.records.length, 2)
  for (const record of round.operations.records) assert.match(formatCallDetail(round, record), /UNIQUE-OUTPUT/)
  output.text += 'extra details'
  const distinct = buildCompressionMaterial(parseTranscript(events).rounds).join('\n')
  assert.equal(distinct.match(/UNIQUE-OUTPUT/g)?.length, 2)
  assert.doesNotMatch(distinct, /Same result as \[P1\]/)
})

test('long compression fragments keep the same usable budget across batches and preserve every character', () => {
  const body = 'a💡'.repeat(20000)
  const chunks = packCompressionFragments([body], 1200)
  assert.ok(chunks.length < 55)
  assert.ok(chunks.every(chunk => chunk.length <= 1200 && chunk.isWellFormed()))
  assert.equal(chunks.join('').replace(/\n\(continued, part \d+\)\n/g, ''), body)
})

test('PTC history query pressure trimming protects both the inner read_tool_call result and its outer run_code wrapper', async () => {
  const events = []
  const surfaceNodes = []
  const projectedBySeq = new Map()
  let seq = 0
  const add = (type, data) => {
    const event = { type, seq: seq++, data }
    events.push(event)
    return event
  }
  add('turn/start', { turn: 5 })
  const userMessage = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请通过历史工具回查第一轮。' }] }
  add('user/message', userMessage)
  surfaceNodes.push(1)
  projectedBySeq.set(1, userMessage)

  const runHistoryArgs = JSON.stringify({ code: "inspect(await tools.read_tool_call({turn:1,call:'001'}))", description: '回查第一轮调用' })
  const assistantHistory = {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'rc-history', name: 'run_code', arguments: runHistoryArgs }],
  }
  add('assistant/message', { turn: 5, step: 1, message: assistantHistory })
  surfaceNodes.push(2)
  projectedBySeq.set(2, assistantHistory)
  add('tool/call', { turn: 5, step: 1, callId: 'rc-history', name: 'run_code', arguments: runHistoryArgs })
  add('tool/ptc-dispatch-start', { rootCallId: 'rc-history', parentCallId: 'rc-history', subCallId: 'rc-history:ptc:1', name: 'read_tool_call', arguments: { turn: 1, call: '001' } })
  add('tool/ptc-dispatch', {
    rootCallId: 'rc-history', parentCallId: 'rc-history', subCallId: 'rc-history:ptc:1', name: 'read_tool_call',
    arguments: { turn: 1, call: '001' }, isError: false, content: [{ type: 'text', text: 'INNER-HISTORY-PAYLOAD-' + 'H'.repeat(6000) }],
  })
  const historyWrapperMessage = {
    id: 't-history', role: 'tool', toolCallId: 'rc-history', source: { kind: 'tool', callId: 'rc-history' }, isError: false,
    content: [{ type: 'text', text: '程序输出：INNER-HISTORY-PAYLOAD-' + 'H'.repeat(6000) + ' ' + 'X'.repeat(12000) }],
  }
  const historyWrapperEvent = add('tool/result', { turn: 5, step: 1, message: historyWrapperMessage })
  surfaceNodes.push(historyWrapperEvent.seq)
  projectedBySeq.set(historyWrapperEvent.seq, historyWrapperMessage)

  const otherArgs = JSON.stringify({ code: "inspect(await tools.echo({text:'ordinary'}))", description: '调用普通工具' })
  const assistantOther = {
    id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'rc-ordinary', name: 'run_code', arguments: otherArgs }],
  }
  add('assistant/message', { turn: 5, step: 2, message: assistantOther })
  surfaceNodes.push(assistantOther.seq ?? events.length - 1)
  projectedBySeq.set(events.length - 1, assistantOther)
  add('tool/call', { turn: 5, step: 2, callId: 'rc-ordinary', name: 'run_code', arguments: otherArgs })
  add('tool/ptc-dispatch-start', { rootCallId: 'rc-ordinary', parentCallId: 'rc-ordinary', subCallId: 'rc-ordinary:ptc:1', name: 'echo', arguments: { text: 'ordinary' } })
  add('tool/ptc-dispatch', { rootCallId: 'rc-ordinary', parentCallId: 'rc-ordinary', subCallId: 'rc-ordinary:ptc:1', name: 'echo', arguments: { text: 'ordinary' }, isError: false, content: [{ type: 'text', text: 'echo:ordinary' }] })
  const ordinaryWrapperMessage = {
    id: 't-ordinary', role: 'tool', toolCallId: 'rc-ordinary', source: { kind: 'tool', callId: 'rc-ordinary' }, isError: false,
    content: [{ type: 'text', text: 'ORDINARY-WRAPPER-OUTPUT-' + 'O'.repeat(12000) }],
  }
  const ordinaryWrapperEvent = add('tool/result', { turn: 5, step: 2, message: ordinaryWrapperMessage })
  surfaceNodes.push(ordinaryWrapperEvent.seq)
  projectedBySeq.set(ordinaryWrapperEvent.seq, ordinaryWrapperMessage)

  // Keep these append-only fixture nodes in the native surface order.
  surfaceNodes.sort((a, b) => a - b)
  let state = emptyState('session-guard-ptc')
  const ctl = {
    session: { id: 'session-guard-ptc' },
    config: { programToolName: 'run_code' },
    async mutate(fn) {
      const proposed = await fn(state)
      if (proposed === state) return { changed: false, state }
      state = proposed
      return { changed: true, state }
    },
  }
  const result = await reducePromptPressure(ctl, {
    snapshot: projectedFixture({ events, surfaceNodes, projectedBySeq }),
    targetSlimTokens: 100,
  })
  assert.equal(result.changed, true, 'the large ordinary run_code result should still be trimmed to make room')
  assert.equal(result.state.spill.resultSeqs.includes(historyWrapperEvent.seq), false, 'the outer PTC wrapper containing the history query result must never be replaced by another pointer')
  assert.equal(result.state.spill.resultSeqs.includes(ordinaryWrapperEvent.seq), true, 'ordinary PTC tool output remains eligible for pointer replacement')
  const messages = buildSlimMessages({
    events, state: result.state, surfaceNodes, projectedBySeq,
    sessionId: 'session-guard-ptc', programToolName: 'run_code',
  })
  const wrapper = messages.find(message => message.toolCallId === 'rc-history')
  assert.ok(wrapper && text(wrapper).includes('INNER-HISTORY-PAYLOAD-'), 'the history answer remains readable in the live model context')
  assert.equal(text(wrapper).includes('[Slim 上下文保护]'), false)
})


test('main Slim policy guides proactive history lookup, narrowest query path including search, and live-state boundaries', () => {
  assert.match(SLIM_POLICY_TEXT, /Proactively check original history/)
  assert.match(SLIM_POLICY_TEXT, /why a past decision was made/)
  assert.match(SLIM_POLICY_TEXT, /resumes interrupted work/)
  assert.match(SLIM_POLICY_TEXT, /repeating a costly investigation/)
  assert.match(SLIM_POLICY_TEXT, /read_chat_turn\(\{mode:"search", keywords:\[\.\.\.\]\}\)/)
  assert.match(SLIM_POLICY_TEXT, /English and Chinese equivalents/)
  assert.match(SLIM_POLICY_TEXT, /Skip history lookup when current context already answers/)
  assert.match(SLIM_POLICY_TEXT, /inspect current files, environment or config when live state matters/)
  assert.match(SLIM_POLICY_TEXT, /never re-execute completed, canceled or withdrawn instructions/)
})



test('standard-mode direct tool pressure trimming spills large ordinary tool outputs while protecting direct read_tool_call results', async () => {
  const events = []
  const surfaceNodes = []
  const projectedBySeq = new Map()
  let seq = 0
  const add = (type, data) => {
    const event = { type, seq: seq++, data }
    events.push(event)
    return event
  }
  add('turn/start', { turn: 1 })
  const userMessage = { id: 'u-direct', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check history and read the large file directly' }] }
  const userEv = add('user/message', userMessage)
  surfaceNodes.push(userEv.seq)
  projectedBySeq.set(userEv.seq, userMessage)

  const historyArgs = JSON.stringify({ turn: 1, call: '001', mode: 'result' })
  const assistantHist = {
    id: 'a-direct-hist', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'call-hist', name: 'read_tool_call', arguments: historyArgs }],
  }
  const aHistEv = add('assistant/message', { turn: 1, step: 1, message: assistantHist })
  surfaceNodes.push(aHistEv.seq)
  projectedBySeq.set(aHistEv.seq, assistantHist)
  add('tool/call', { turn: 1, step: 1, callId: 'call-hist', name: 'read_tool_call', arguments: historyArgs })
  const histMsg = {
    id: 't-direct-hist', role: 'tool', toolCallId: 'call-hist', source: { kind: 'tool', callId: 'call-hist' }, isError: false,
    content: [{ type: 'text', text: `DIRECT_HISTORY_ANSWER ${'H'.repeat(5000)}` }],
  }
  const histEv = add('tool/result', { turn: 1, step: 1, message: histMsg })
  surfaceNodes.push(histEv.seq)
  projectedBySeq.set(histEv.seq, histMsg)

  const readArgs = JSON.stringify({ path: '/tmp/large.log' })
  const assistantRead = {
    id: 'a-direct-read', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'call-read', name: 'read', arguments: readArgs }],
  }
  const aReadEv = add('assistant/message', { turn: 1, step: 2, message: assistantRead })
  surfaceNodes.push(aReadEv.seq)
  projectedBySeq.set(aReadEv.seq, assistantRead)
  add('tool/call', { turn: 1, step: 2, callId: 'call-read', name: 'read', arguments: readArgs })
  const readMsg = {
    id: 't-direct-read', role: 'tool', toolCallId: 'call-read', source: { kind: 'tool', callId: 'call-read' }, isError: false,
    content: [{ type: 'text', text: `DIRECT_LARGE_READ ${'L'.repeat(10000)}` }],
  }
  const readEv = add('tool/result', { turn: 1, step: 2, message: readMsg })
  surfaceNodes.push(readEv.seq)
  projectedBySeq.set(readEv.seq, readMsg)

  surfaceNodes.sort((a, b) => a - b)
  const snapshot = projectedFixture({ events, surfaceNodes, projectedBySeq })
  let state = emptyState('session-guard-standard')
  const ctl = {
    session: { id: 'session-guard-standard' },
    config: { programToolName: 'run_code' },
    async mutate(fn) {
      const proposed = await fn(state)
      if (proposed === state) return { changed: false, state }
      state = proposed
      return { changed: true, state }
    },
  }

  const result = await reducePromptPressure(ctl, { snapshot, targetSlimTokens: 2200 })
  assert.equal(result.changed, true, 'the large direct read tool result should be spilled to make room')
  assert.equal(result.fit, true)
  const rendered = buildSlimMessages({ events, surfaceNodes, projectedBySeq, state: result.state, sessionId: 'session-guard-standard', programToolName: 'run_code' })
  const texts = rendered.map(m => (m.content ?? []).map(b => b.text ?? '').join('')).join('\n')
  assert.match(texts, /DIRECT_HISTORY_ANSWER/, 'direct read_tool_call result must stay protected')
  assert.doesNotMatch(texts, /DIRECT_LARGE_READ/, 'large direct read result should be replaced with a Slim pointer')
  assert.match(texts, /read_tool_call\(\{turn:1, call:"002"\}\)/)
})

test('buildSlimPolicyText adapts tool invocation guidance between ptc and standard modes', () => {
  const ptc = buildSlimPolicyText('ptc')
  const std = buildSlimPolicyText('standard')
  assert.match(ptc, /run_code/)
  assert.match(ptc, /PTC code/)
  assert.doesNotMatch(std, /run_code/)
  assert.doesNotMatch(std, /PTC code/)
  assert.match(std, /call `read_tool_call/)
  assert.match(std, /read_chat_turn\(\{mode:"search", keywords:\[\.\.\.\]\}\)/)
})

test('standard-mode parallel multi-tool calls, failed calls, and interrupted calls without results preserve accurate numbering, status, and compression material', () => {
  const events = []
  const surfaceNodes = []
  const projectedBySeq = new Map()
  let seq = 0
  const add = (type, data) => {
    const ev = { type, seq: seq++, data }
    events.push(ev)
    return ev
  }
  const addMsg = (type, data, msg) => {
    const ev = add(type, data)
    surfaceNodes.push(ev.seq)
    projectedBySeq.set(ev.seq, msg)
    return ev
  }

  add('turn/start', { turn: 1 })
  const u1 = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run parallel checks' }] }
  addMsg('user/message', u1, u1)

  // Step 1: parallel calls — c1 succeeds, c2 fails.
  const a1 = {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [
      { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
      { type: 'tool-call', id: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'exit 1' }) },
    ],
  }
  addMsg('assistant/message', { turn: 1, step: 1, message: a1 }, a1)
  add('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) })
  add('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'exit 1' }) })
  const r1 = { id: 'tr1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, isError: false, content: [{ type: 'text', text: 'FILE-A-OK' }] }
  const r2 = { id: 'tr2', role: 'tool', toolCallId: 'c2', source: { kind: 'tool', callId: 'c2' }, isError: true, content: [{ type: 'text', text: 'CMD-FAILED-1' }] }
  addMsg('tool/result', { turn: 1, step: 1, message: r1 }, r1)
  addMsg('tool/result', { turn: 1, step: 1, message: r2 }, r2)

  // Step 2: c3 starts but turn is aborted before tool/result arrives.
  const a2 = {
    id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'c3', name: 'grep', arguments: JSON.stringify({ pattern: 'TODO' }) }],
  }
  addMsg('assistant/message', { turn: 1, step: 2, message: a2 }, a2)
  add('tool/call', { turn: 1, step: 2, callId: 'c3', name: 'grep', arguments: JSON.stringify({ pattern: 'TODO' }) })
  add('turn/end', { turn: 1, reason: 'aborted' })

  const transcript = parseTranscript(events, { surfaceNodes, projectedBySeq })
  assert.equal(transcript.closedRounds.length, 1)
  const round = transcript.closedRounds[0]
  assert.equal(round.endReason, 'aborted')
  const ops = round.operations.records
  assert.equal(ops.length, 3)
  assert.deepEqual(ops.map(o => [o.displayId, o.name, o.status]), [
    ['001', 'read', 'ok'],
    ['002', 'bash', 'error'],
    ['003', 'grep', 'incomplete'],
  ])
  const overview = formatTurnOverview(round)
  assert.match(overview, /\[001\]/)
  assert.match(overview, /\[002\].*失败/)
  assert.match(overview, /\[003\].*结果未记录/)
  const material = buildCompressionMaterial([round]).join('\n')
  assert.match(material, /\[001\]/)
  assert.match(material, /FILE-A-OK/)
  assert.match(material, /\[002\]/)
  assert.match(material, /CMD-FAILED-1/)
  assert.match(material, /\[003\]/)
  assert.match(material, /grep/)
})

test('promptBudgetForRoute caps output reserve at 128K (131072) tokens', () => {
  const cfg = { thresholdRatio: 0.82, safetyTokens: 1024 }
  const qwen = promptBudgetForRoute(
    { context: { contextWindow: 262144 }, defaultMaxTokens: 262144 },
    cfg,
    262144,
  )
  assert.ok(qwen)
  assert.equal(qwen.reserve, MAX_OUTPUT_BUDGET_TOKENS)

  const ds = promptBudgetForRoute(
    { context: { contextWindow: 1000000 }, defaultMaxTokens: 384000 },
    cfg,
    384000,
  )
  assert.ok(ds)
  assert.equal(ds.reserve, MAX_OUTPUT_BUDGET_TOKENS)

  const under = promptBudgetForRoute(
    { context: { contextWindow: 1000000 }, defaultMaxTokens: 128000 },
    cfg,
    128000,
  )
  assert.ok(under)
  assert.equal(under.reserve, 128000)
})
