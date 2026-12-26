import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { collapseDuplicatedSummary, cleanSummary } from '../src/compression.js'
import { normalizeState } from '../src/controller.js'
import { renderFixture as buildSlimMessages } from './helpers/projected.mjs'
import { proofsFor } from './helpers/memory-fixture.mjs'
import { SlimStore } from '../src/store.js'
import { createHost, tempDir } from './helpers/host.mjs'

const sleep = ms => new Promise(resolveApp => setTimeout(resolveApp, ms))
async function waitFor(predicate, { timeout = 5000, interval = 10 } = {}) {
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
function contentsOf(call) {
  return call.messages.map(message => textOf(message)).join('\n')
}

function fixtureEvents() {
  const at = seq => 1700000000000 + seq
  return [
    { type: 'turn/start', seq: 0, time: at(0), data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: at(1), data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题原文' }] } },
    { type: 'assistant/message', seq: 2, time: at(2), data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: '回答原文' }] } } },
    { type: 'turn/end', seq: 3, time: at(3), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

const SUMMARY = [
  '## 当前目标与约束',
  '- 保留原话，查清问题。',
  '',
  '## 已确认的事实与决定',
  '- 真实记忆第一段。',
  '- 重复段落：这不是整份重复，必须保留。',
  '',
  '## 失败尝试与教训',
  '- 重复段落：这不是整份重复，必须保留。',
  '',
  '```text',
  '## 这是代码示例里的标题，不是第二份摘要',
  '```',
  '',
  '## 历史索引',
  '- 第 8 轮，[P1]/[001]。',
].join('\n')

test('exact duplicated whole summaries collapse on read and on commit; ordinary repeated paragraphs stay intact', () => {
  assert.equal(collapseDuplicatedSummary(SUMMARY), SUMMARY)
  assert.equal(collapseDuplicatedSummary(`${SUMMARY}\n${SUMMARY}`), SUMMARY)
  assert.equal(collapseDuplicatedSummary(`${SUMMARY}\n\n\n${SUMMARY}`), SUMMARY, 'a joining newline run is not content')
  assert.equal(collapseDuplicatedSummary(`${SUMMARY.trim()}\r\n${SUMMARY.trim()}`), SUMMARY)
  assert.equal(cleanSummary(`\`\`\`markdown\n${SUMMARY}\n${SUMMARY}\n\`\`\``), SUMMARY, 'a fenced duplicate is cleaned before it is stored')
  assert.equal(cleanSummary(`\`\`\`markdown\n${SUMMARY}\n\`\`\`\n\`\`\`markdown\n${SUMMARY}\n\`\`\``), SUMMARY, 'two identical whole fenced copies are also one summary')
  // The observed real shape: first copy ends with two newlines, second copy
  // starts with the first heading and ends without a trailing newline.
  const observed = `${SUMMARY}\n\n${SUMMARY}`
  assert.equal(collapseDuplicatedSummary(observed).length, SUMMARY.length)
  assert.equal(collapseDuplicatedSummary(observed), SUMMARY)

  // Conservative: only two equal whole copies. Near copies and three copies
  // with a changed tail must not lose distinct content.
  const changedTail = `${SUMMARY}\n## 新发现\n- 第二份结尾多了这一条。`
  assert.equal(collapseDuplicatedSummary(changedTail), changedTail)
  const threeDifferent = `${SUMMARY}\n${SUMMARY}\n## 新发现\n- 结尾多了一条。`
  assert.equal(collapseDuplicatedSummary(threeDifferent), threeDifferent)
  const oneCharDifferent = `${SUMMARY}\n${SUMMARY.slice(0, -1)}X`
  assert.equal(collapseDuplicatedSummary(oneCharDifferent), oneCharDifferent)
  assert.equal(collapseDuplicatedSummary(''), '')
  // The guard requires a whole-summary shape (a level-2 heading followed by
  // content). Symmetric ordinary lists or repeated table rows are not memories.
  const todo = '- 待办 A\n- 待办 A\n'
  assert.equal(collapseDuplicatedSummary(todo), todo)
  const rows = '| 文件 | 状态 |\n| 文件 | 状态 |\n'
  assert.equal(collapseDuplicatedSummary(rows), rows)
  const single = `  ${SUMMARY}\n`
  assert.equal(collapseDuplicatedSummary(single), single, 'a single summary keeps its exact surrounding whitespace')
  // A real duplicate still collapses when each copy has a Markdown heading.
  const shortSummary = '## 当前目标与约束\n- 核对两个文件。\n## 历史索引\n- 第 8 轮。'
  assert.equal(collapseDuplicatedSummary(`${shortSummary}\n\n${shortSummary}`), shortSummary)
})

test('an already duplicated sidecar is collapsed at read time without rewriting the file; the next request sees one copy', async t => {
  const events = fixtureEvents()
  const digest = proofsFor(events).get(3)
  const rawState = {
    schema: 1,
    sessionId: 'dup-read',
    memory: {
      coversThroughTurn: 1, coversThroughSeq: 3,
      summary: `${SUMMARY}\n\n${SUMMARY}`,
      historyDigest: digest, updatedAt: 1, generator: { provider: 'fake', model: 'fake-1' },
    },
    archive: null,
    spill: null,
  }
  const normalized = normalizeState(rawState, 'dup-read', events, null, proofsFor(events))
  assert.equal(normalized.memory.summary, SUMMARY)
  assert.equal(normalized.memory.coversThroughSeq, 3)
  const singleWithWhitespace = normalizeState({
    ...rawState,
    memory: { ...rawState.memory, summary: `  ${SUMMARY}\n` },
  }, 'dup-read', events, null, proofsFor(events))
  assert.equal(singleWithWhitespace.memory.summary, `  ${SUMMARY}\n`, 'read normalization must not trim a single valid memory')

  // Build a real persisted Slim session, then replace its sidecar with the
  // exact duplicated shape observed on the user's machine. No real profile or
  // real memory file is touched: all paths are inside this test's temp dir.
  const root = tempDir(t, 'dsh-slim-dup-read-')
  const dir = join(root, 'state')
  const sessionRoot = join(root, 'sessions')
  const config = { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }
  let host = await createHost({ slimConfig: config, sessionRoot })
  host.adapter.compressionHandler = () => ({ kind: 'text', text: '## 记忆\n真实记忆第一段内容。' })
  let handle = await host.ctx.agents.create({ sessionId: 'dup-read', agentOptions: { provider: 'fake', model: 'fake-1' } })
  host.adapter.pending.push({ kind: 'text', text: '读回前的回答。' })
  host.followup(handle.agent, '读回前的问题。')
  await handle.agent.whenIdle()
  const store = new SlimStore(dir)
  await waitFor(() => store.load('dup-read')?.memory)
  await sleep(30)
  await handle.dispose()
  await host.dispose()

  const real = store.load('dup-read')
  real.memory.summary = `${SUMMARY}\n\n${SUMMARY}`
  writeFileSync(store.pathFor('dup-read'), `${JSON.stringify(real)}\n`)
  const onDisk = readFileSync(store.pathFor('dup-read'), 'utf8')
  assert.equal((onDisk.match(/真实记忆第一段/g) ?? []).length, 2)

  host = await createHost({ slimConfig: config, sessionRoot })
  t.after(async () => { await host.dispose() })
  let releaseCompression
  const compressionGate = new Promise(resolveGate => { releaseCompression = resolveGate })
  host.adapter.compressionHandler = async () => {
    await compressionGate
    return { kind: 'text', text: '## 记忆\nREAD-BACK-REFRESHED' }
  }
  handle = await host.ctx.agents.resume({ resumeSessionId: 'dup-read', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  await sleep(40)
  host.adapter.pending.push({ kind: 'text', text: '读回后的回答。' })
  host.followup(handle.agent, '读回后的问题。')
  await handle.agent.whenIdle()
  const main = host.adapter.calls.find(call => call.purpose === undefined)
  const memoryMessages = main.messages.filter(message => message.source?.kind === 'slim-memory')
  assert.equal(memoryMessages.length, 1)
  const memoryText = textOf(memoryMessages[0])
  assert.equal((memoryText.match(/真实记忆第一段/g) ?? []).length, 1, 'the model request must not carry the duplicate whole summary again')
  assert.equal((memoryText.match(/当前目标与约束/g) ?? []).length, 1)
  assert.match(memoryText, /重复段落：这不是整份重复，必须保留。/)
  assert.equal(readFileSync(store.pathFor('dup-read'), 'utf8'), onDisk, 'read-time normalization must not rewrite the existing file')
  // Let the post-turn compression finish; its commit persists the single copy.
  releaseCompression()
  await waitFor(() => store.load('dup-read')?.memory?.summary === '## 记忆\nREAD-BACK-REFRESHED')
  assert.equal(readFileSync(store.pathFor('dup-read'), 'utf8'), `${JSON.stringify(store.load('dup-read'))}\n`)
})

test('a duplicated whole-summary model output is collapsed before commit and does not accumulate in later memory', async t => {
  const dir = tempDir(t, 'dsh-slim-dup-commit-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 },
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    const one = `## 记忆\nFIRST-MEMORY-BODY\n- 重复段落：保留。\n- 重复段落：保留。`
    return { kind: 'text', text: compressions.length === 1 ? `${one}\n${one}` : `## 记忆\nSECOND-MEMORY-BODY\n- 重复段落：保留。\n- 重复段落：保留。` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'dup-commit', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '第一轮回答。' })
  host.followup(handle.agent, '第一轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 1)

  const store = new SlimStore(dir)
  await waitFor(() => store.load('dup-commit')?.memory?.summary?.includes('FIRST-MEMORY-BODY'))
  const firstStored = store.load('dup-commit')
  assert.equal(firstStored?.memory?.summary, '## 记忆\nFIRST-MEMORY-BODY\n- 重复段落：保留。\n- 重复段落：保留。')
  assert.equal((firstStored.memory.summary.match(/FIRST-MEMORY-BODY/g) ?? []).length, 1)
  assert.equal((firstStored.memory.summary.match(/重复段落：保留。/g) ?? []).length, 2, 'ordinary repeated lines inside one summary are kept')

  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 2)
  await waitFor(() => store.load('dup-commit')?.memory?.summary?.includes('SECOND-MEMORY-BODY'))
  const secondInput = textOf(compressions[1].messages[3])
  assert.ok(!textOf(compressions[1].messages[1]).includes('<previous-memory>'))
  assert.equal((secondInput.match(/FIRST-MEMORY-BODY/g) ?? []).length, 1, 'the next compression reads the committed single copy only')
  assert.match(secondInput, /## 记忆[\s\S]*FIRST-MEMORY-BODY/)
  const secondStored = store.load('dup-commit')
  assert.equal((secondStored.memory.summary.match(/SECOND-MEMORY-BODY/g) ?? []).length, 1)

  // The next normal turn reads the newly committed memory. The old version is
  // replaced, not accumulated, and the new body itself is still one copy.
  host.adapter.pending.push({ kind: 'text', text: '第三轮回答。' })
  host.followup(handle.agent, '第三轮问题。')
  await handle.agent.whenIdle()
  const main = host.adapter.calls.filter(call => call.purpose === undefined)
  const finalRequest = contentsOf(main.at(-1))
  assert.equal((finalRequest.match(/SECOND-MEMORY-BODY/g) ?? []).length, 1)
  assert.equal(finalRequest.includes('FIRST-MEMORY-BODY'), false)
})

test('Slim memory rendering with the real duplicated shape contains one copy of every heading', () => {
  const events = fixtureEvents()
  const state = normalizeState({
    schema: 1, sessionId: 'dup-render',
    memory: {
      coversThroughTurn: 1, coversThroughSeq: 3,
      summary: `${SUMMARY}\n${SUMMARY}`,
      historyDigest: proofsFor(events).get(3), updatedAt: 1, generator: { provider: 'fake', model: 'fake-1' },
    },
    archive: null, spill: null,
  }, 'dup-render', events, null, proofsFor(events))
  const projectedBySeq = new Map(events.filter(event => event.type === 'user/message' || event.type === 'assistant/message').map(event => [event.seq, event.data.message ?? event.data]))
  const messages = buildSlimMessages({
    events, state,
    surfaceNodes: events.filter(event => event.type === 'user/message' || event.type === 'assistant/message').map(event => event.seq),
    projectedBySeq, sessionId: 'dup-render', programToolName: 'run_code',
  })
  const memory = messages.find(message => message.source?.kind === 'slim-memory')
  assert.ok(memory)
  const body = textOf(memory)
  assert.equal((body.match(/^## 当前目标与约束$/gm) ?? []).length, 1)
  assert.equal((body.match(/^## 已确认的事实与决定$/gm) ?? []).length, 1)
  assert.equal((body.match(/^## 失败尝试与教训$/gm) ?? []).length, 1)
  assert.equal((body.match(/^## 历史索引$/gm) ?? []).length, 1)
})
