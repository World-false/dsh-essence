import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectStreamText } from '../src/compression.js'
import { buildSlimMessages } from '../src/context.js'
import { normalizeState } from '../src/controller.js'
import { expandStoredText, spillInfoForContent } from '../src/describe.js'
import { parseTranscript } from '../src/events.js'
import { reducePromptPressure } from '../src/guard.js'
import { buildCompressionMaterial, formatCallDetail, formatTurnOverview, packCompressionFragments } from '../src/history.js'
import { buildCompressionSystemPrompt } from '../src/prompts.js'
import { historyDigestFor, emptyState } from '../src/store.js'
import { tempDir } from './helpers/host.mjs'

function text(message) {
  return (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}

test('system prompt consolidation follows native section replacement/retirement and hoists a PTC-loaded skill once', () => {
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
  // A real PTC skill load is recorded only as dispatch events; no direct tool/call exists.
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
  assert.equal(system.length, 1)
  const systemText = text(system[0])
  assert.ok(systemText.includes('NEW-BASE-PROMPT'))
  assert.ok(systemText.includes('NEW-SECTION-TEXT'))
  assert.equal(systemText.startsWith('BASE-PROMPT'), false, 'the old base text must have been replaced, not concatenated')
  assert.equal(systemText.includes('OLD-SECTION'), false)
  assert.ok(messages.some(message => message.source?.kind === 'slim-context' && text(message).includes('RULE-BASELINE')))
  const skillMessages = messages.filter(message => text(message).includes('UNIQUE-PTC-SKILL-BODY'))
  assert.equal(skillMessages.length, 1)
  assert.equal(skillMessages[0].source.slot, 'loaded-skill')
  assert.match(text(skillMessages[0]), /已加载技能：alpha/)
  const historyUser = messages.find(message => text(message).startsWith('[第 1 轮 · 用户]'))
  const historyAssistant = messages.find(message => text(message).startsWith('[第 1 轮 · 助手最终回复]'))
  assert.ok(historyUser && historyAssistant)
  assert.equal(text(historyAssistant), '[第 1 轮 · 助手最终回复]\n第一轮最终回复')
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
  assert.equal(text(messages[0]), '[第 3 轮 · 用户]\nU1-初始提问')
  assert.equal(text(messages[1]), '[第 3 轮 · 助手先行回复（已发送给用户，随后同一轮继续）]\nREPLY-1-完整回复')
  assert.equal(text(messages[2]), '[第 3 轮 · 用户追加]\nU2-同一轮追加')
  assert.equal(text(messages[3]), '[第 3 轮 · 助手最终回复]\nREPLY-2-最终回复')
  assert.equal(messages[3].content.some(block => block.type === 'tool-call'), false)

  const transcript = parseTranscript(events)
  const round = transcript.rounds[0]
  const overview = formatTurnOverview(round)
  assert.match(overview, /用户：\nU1-初始提问/)
  assert.match(overview, /助手先行回复（已发送给用户，随后同一轮继续）：\nREPLY-1-完整回复/)
  assert.match(overview, /用户追加：\nU2-同一轮追加/)
  assert.match(overview, /助手最终回复：\nREPLY-2-最终回复/)
  assert.equal(overview.includes('中途汇报：'), false, 'a text-only reply is not a tool-step interim report')
  const packed = buildCompressionMaterial([round]).join('\n')
  assert.match(packed, /助手先行回复（已发送给用户；不是最终回复，同一轮随后继续）\nREPLY-1-完整回复/)
  assert.match(packed, /助手最终回复（已经发送给用户；不要再次发送或重新作答）\nREPLY-2-最终回复/)
  assert.match(packed, /用户追加原话（本轮进行中追加，原样保留）\nU2-同一轮追加/)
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

test('compression prompt states retention priority, no-op copying, source-status discipline and history lookup guidance', () => {
  const prompt = buildCompressionSystemPrompt(4096)
  assert.match(prompt, /When space is tight, keep in this order:/)
  assert.match(prompt, /copy the previous memory verbatim/)
  assert.match(prompt, /助手声称\/未验证/)
  assert.match(prompt, /future model knows when to call `read_chat_turn` or `read_tool_call`/)
  assert.match(prompt, /Keep the memory within about 4096 model tokens/)
  assert.match(prompt, /ALREADY been sent to the user/)
  assert.match(prompt, /1–4 short bullets/)
  assert.match(prompt, /Never enumerate all calls/)
  assert.match(prompt, /Never turn uncertainty into a new task/)
  assert.match(prompt, /Do not copy standing instructions/)
  assert.match(prompt, /describes that moment only/)
  assert.doesNotMatch(prompt, /^## 历史索引$/m)
})

test('memory and archive are bound to the exact raw prefix, so a same-seq/same-turn different branch is rejected', () => {
  const branchEvents = content => [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: content }] } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const branchA = branchEvents('BRANCH-A-CONTENT')
  const branchB = branchEvents('BRANCH-B-CONTENT')
  const digest = historyDigestFor(branchA, 2)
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
  const same = normalizeState(rawState, 's', branchA, null)
  assert.equal(same.memory.summary, 'BRANCH-A-MEMORY')
  assert.equal(same.archive.throughSeq, 2)
  const different = normalizeState(rawState, 's', branchB, null)
  assert.equal(different.memory, null, 'same seq/turn on another history branch must not inherit memory')
  assert.equal(different.archive, null, 'same seq/turn on another history branch must not inherit archive')
  const undocumented = normalizeState({ ...rawState, memory: { ...rawState.memory, historyDigest: undefined } }, 's', branchA, null)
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
  assert.match(material, /与上方 \[P1\]/)
  assert.match(material, /child-input/)
  assert.equal(round.operations.records.length, 2)
  for (const record of round.operations.records) assert.match(formatCallDetail(round, record), /UNIQUE-OUTPUT/)
  output.text += 'extra details'
  const distinct = buildCompressionMaterial(parseTranscript(events).rounds).join('\n')
  assert.equal(distinct.match(/UNIQUE-OUTPUT/g)?.length, 2)
  assert.doesNotMatch(distinct, /与上方 \[P1\]/)
})

test('long compression fragments keep the same usable budget across batches and preserve every character', () => {
  const body = 'a💡'.repeat(20000)
  const chunks = packCompressionFragments([body], 1200)
  assert.ok(chunks.length < 55)
  assert.ok(chunks.every(chunk => chunk.length <= 1200 && chunk.isWellFormed()))
  assert.equal(chunks.join('').replace(/\n（同一段材料续，第 \d+ 片）\n/g, ''), body)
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

  const runHistoryArgs = JSON.stringify({ code: "inspect(await tools.read_tool_call({turn:1,call:'001',limit:5000}))", description: '回查第一轮调用' })
  const assistantHistory = {
    id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' },
    content: [{ type: 'tool-call', id: 'rc-history', name: 'run_code', arguments: runHistoryArgs }],
  }
  add('assistant/message', { turn: 5, step: 1, message: assistantHistory })
  surfaceNodes.push(2)
  projectedBySeq.set(2, assistantHistory)
  add('tool/call', { turn: 5, step: 1, callId: 'rc-history', name: 'run_code', arguments: runHistoryArgs })
  add('tool/ptc-dispatch-start', { rootCallId: 'rc-history', parentCallId: 'rc-history', subCallId: 'rc-history:ptc:1', name: 'read_tool_call', arguments: { turn: 1, call: '001', limit: 5000 } })
  add('tool/ptc-dispatch', {
    rootCallId: 'rc-history', parentCallId: 'rc-history', subCallId: 'rc-history:ptc:1', name: 'read_tool_call',
    arguments: { turn: 1, call: '001', limit: 5000 }, isError: false, content: [{ type: 'text', text: 'INNER-HISTORY-PAYLOAD-' + 'H'.repeat(6000) }],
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

  // Surface node list order no longer matters: guard builds messages from it.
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
    snapshot: { events, surfaceNodes, projectedBySeq },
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
