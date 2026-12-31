import assert from 'node:assert/strict'
import test from 'node:test'
import { createHost, tempDir, textChunks, toolCallChunks } from './helpers/host.mjs'
import { SlimHistoryStore } from '../src/compression-history.js'
import { SlimStore } from '../src/store.js'
import { SlimSettingsStore } from '../src/settings.js'
import { collectMemoryStream, runMemoryEditTool, MEMORY_EDIT_TOOLS, formatMemoryReadResult } from '../src/memory-editor.js'

const textOf = message => (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('')

async function waitForRecords(dir, sessionId, expectedCount) {
  const store = new SlimHistoryStore(dir)
  const started = Date.now()
  for (;;) {
    const records = store.load(sessionId).records.filter(r => r.status === 'success')
    if (records.length >= expectedCount) return records
    if (Date.now() - started > 6000) throw new Error(`expected ${expectedCount} success records, got ${records.length}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('virtual tools: 4 DSH-native names without file_path, read returns full numbered text without truncation', () => {
  assert.deepEqual(MEMORY_EDIT_TOOLS.map(t => t.name), ['read', 'write', 'edit', 'finish_memory'])
  for (const tool of MEMORY_EDIT_TOOLS) {
    assert.ok(!('file_path' in (tool.parameters.properties ?? {})))
    assert.ok(!JSON.stringify(tool.parameters).includes('file_path'))
  }
  const readSchema = MEMORY_EDIT_TOOLS.find(t => t.name === 'read').parameters
  assert.deepEqual(readSchema.properties, {})

  const longLine = 'x'.repeat(45000)
  const state = { text: `line1\n${longLine}\nline3` }
  const read = runMemoryEditTool('read', '{}', state)
  assert.equal(read.isError, false)
  assert.ok(read.content.startsWith('1 line1\n'))
  assert.ok(read.content.includes(longLine), 'no truncation on long read')
  assert.ok(!read.content.includes('|'), 'no pipe delimiter in native-style line numbers')
  assert.match(read.content, /never include the line number prefix/)

  const short = formatMemoryReadResult('aaa\nbb\nccc')
  assert.match(short, /^1 aaa\n2 bb\n3 ccc\n/)
  const empty = runMemoryEditTool('read', '{}', { text: '' })
  assert.match(empty.content, /empty file, 0 lines/)
})

test('write and edit follow native semantics with explicit error feedback', () => {
  const state = { text: '## Memory\nalpha beta alpha' }
  const badWrite = runMemoryEditTool('write', { content: '   ' }, state)
  assert.equal(badWrite.isError, true)
  assert.equal(state.text, '## Memory\nalpha beta alpha')

  const w = runMemoryEditTool('write', JSON.stringify({ content: '## Memory\nNEW-INITIAL' }), state)
  assert.equal(w.mutated, true)
  assert.equal(w.content, 'The file /memory.md has been updated successfully.')
  assert.ok(!w.content.includes('NEW-INITIAL'), 'write confirmation does not echo content')

  const notFound = runMemoryEditTool('edit', { old_string: 'absent', new_string: 'x' }, state)
  assert.equal(notFound.isError, true)
  assert.match(notFound.content, /Call read to inspect/)

  runMemoryEditTool('write', { content: 'foo bar foo baz' }, state)
  const nonUnique = runMemoryEditTool('edit', { old_string: 'foo', new_string: 'qux' }, state)
  assert.equal(nonUnique.isError, true)
  assert.match(nonUnique.content, /2 times/)

  const all = runMemoryEditTool('edit', { old_string: 'foo', new_string: 'qux', replace_all: true }, state)
  assert.equal(all.isError, false)
  assert.equal(all.mutated, true)
  assert.match(all.content, /All occurrences were successfully replaced/)
  assert.equal(state.text, 'qux bar qux baz')

  runMemoryEditTool('edit', { old_string: ' qux', new_string: '' }, state)
  assert.equal(state.text, 'qux bar baz', 'empty new_string deletes')

  assert.equal(runMemoryEditTool('edit', { old_string: '', new_string: 'x' }, state).isError, true)
  assert.equal(runMemoryEditTool('edit', { old_string: 'qux', new_string: 'qux' }, state).isError, true)
  const fin = runMemoryEditTool('finish_memory', {}, state)
  assert.equal(fin.finished, true)
  assert.equal(fin.mutated, false)
})

test('auto compression: current memory embedded in initial user message, clean edit commits in 1 request and records totals', async t => {
  const dir = tempDir(t, 'dsh-slim-mem-editor-clean-')
  const sessionId = 'session-mem-clean'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())

  const seen = []
  host.adapter.compressionHandler = async options => {
    seen.push(options)
    if (seen.length === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w1', name: 'write', args: { content: '## Memory\nALPHA is active. STATIC-NOTES.\n' } },
      ]) }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'e1', name: 'edit', args: { old_string: 'STATIC-NOTES.', new_string: 'See docs/static.md.' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  for (const text of ['Q1', 'Q2']) {
    host.adapter.pending.push({ kind: 'text', text: `A-${text}` })
    host.followup(handle.agent, text)
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, m => m?.summary?.includes(text === 'Q1' ? 'ALPHA is active' : 'docs/static.md'))
  }

  assert.equal(seen.length, 2, 'exactly 1 model request per clean batch')
  const second = seen[1]
  assert.deepEqual(second.tools.map(t => t.name), ['read', 'write', 'edit', 'finish_memory'])
  assert.deepEqual(second.messages.map(m => m.role), ['system', 'user'])
  const embeddedText = textOf(second.messages[1])
  assert.match(embeddedText, /<current-memory>\n1 ## Memory\n/)
  assert.match(embeddedText, /ALPHA is active\. STATIC-NOTES\./)
  assert.doesNotMatch(embeddedText, /<previous-memory>/)
  assert.ok(!second.messages.some(m => (m.content ?? []).some(b => b.type === 'tool-call')), 'no synthetic assistant tool-call prefill')
  const sysPrompt = textOf(second.messages[0])
  for (const oldName of ['view_memory', 'write_memory', 'str_replace', 'append_memory']) assert.ok(!sysPrompt.includes(oldName))
  assert.ok(sysPrompt.endsWith('## Memory\nNothing to retain.'))

  const mem = new SlimStore(dir).load(sessionId).memory.summary
  assert.match(mem, /docs\/static\.md/)
  assert.ok(!mem.includes('STATIC-NOTES'))
  const records = await waitForRecords(dir, sessionId, 2)
  const last = records.at(-1)
  assert.ok(last.totalInputChars > 0, 'totalInputChars persisted')
  assert.ok(last.totalOutputChars > 0, 'totalOutputChars persisted')
  assert.ok(last.inputTokens > 0)
})

test('auto compression: tool error triggers one extra round, keeps successes, skips calls after finish_memory', async t => {
  const dir = tempDir(t, 'dsh-slim-mem-editor-err-')
  const sessionId = 'session-mem-err'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())

  let phase = 1
  let batch2Calls = 0
  const batch2Seen = []
  host.adapter.compressionHandler = async options => {
    if (phase === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w1', name: 'write', args: { content: '## Memory\nITEM_A KEEP.\nITEM_B ORIGINAL.\n' } },
      ]) }
    }
    batch2Calls += 1
    batch2Seen.push(options)
    if (batch2Calls === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'bad-edit', name: 'edit', args: { old_string: 'NOT-IN-MEMORY', new_string: 'x' } },
        { id: 'good-edit', name: 'edit', args: { old_string: 'ITEM_A KEEP.', new_string: 'ITEM_A UPDATED.' } },
      ]) }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'fin', name: 'finish_memory', args: {} },
      { id: 'after-fin', name: 'edit', args: { old_string: 'ITEM_B ORIGINAL.', new_string: 'SHOULD-NOT-APPLY' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'Answer Turn 1' })
  host.followup(handle.agent, 'Turn 1 question')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('ITEM_A KEEP.'))
  phase = 2
  host.adapter.pending.push({ kind: 'text', text: 'Answer Turn 2' })
  host.followup(handle.agent, 'Turn 2 question')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('ITEM_A UPDATED'))

  assert.equal(batch2Calls, 2, 'error round + one clean finish round, no third request')
  const secondReq = batch2Seen[1]
  const callIds = []
  for (const msg of secondReq.messages) {
    if (msg.role === 'tool') callIds.push(msg.toolCallId)
  }
  assert.ok(callIds.includes('bad-edit') && callIds.includes('good-edit'), 'every round-1 toolCallId paired in round 2 request')
  const badResult = secondReq.messages.find(m => m.role === 'tool' && m.toolCallId === 'bad-edit')
  assert.equal(badResult.isError, true)

  const mem = new SlimStore(dir).load(sessionId).memory.summary
  assert.match(mem, /ITEM_A UPDATED\./)
  assert.match(mem, /ITEM_B ORIGINAL\./)
  assert.ok(!mem.includes('SHOULD-NOT-APPLY'))
})

test('auto compression: read-only does not end batch early; real read sees latest edited text', async t => {
  const dir = tempDir(t, 'dsh-slim-mem-editor-readonly-')
  const sessionId = 'session-mem-readonly'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())
  const seen = []
  host.adapter.compressionHandler = async options => {
    seen.push(options)
    if (seen.length === 1) return { kind: 'chunks', chunks: toolCallChunks([{ id: 'w1', name: 'write', args: { content: '## Memory\nFACT\n' } }]) }
    if (seen.length === 2) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'e1', name: 'edit', args: { old_string: 'FACT', new_string: 'FACT-1' } },
        { id: 'e1bad', name: 'edit', args: { old_string: 'MISSING', new_string: 'x' } },
      ]) }
    }
    if (seen.length === 3) return { kind: 'chunks', chunks: toolCallChunks([{ id: 'r1', name: 'read', args: {} }]) }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'e2', name: 'edit', args: { old_string: 'FACT-1', new_string: 'FACT-2' } },
    ]) }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('FACT'))
  host.adapter.pending.push({ kind: 'text', text: 'A2' })
  host.followup(handle.agent, 'Q2')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('FACT-2'))

  assert.equal(seen.length, 4, 'edit-only round ends early; read-only round in middle does not end batch')
  const realReadResult = seen[3].messages.find(m => m.role === 'tool' && m.toolCallId === 'r1')
  assert.ok(realReadResult, 'read result appended before round 3 request')
  assert.match(textOf(realReadResult), /FACT-1/)
})

test('auto compression safeguards: repeated plain text or stalled errors preserve previous memory; multi-batch embedded memory gets updated memory', async t => {
  // (A) plain text fallback removed: model replies raw text 3 times -> failure keeps T1 memory.
  {
    const dir = tempDir(t, 'dsh-slim-mem-plain-')
    const sessionId = 'session-mem-plain'
    const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
    t.after(() => host.dispose())
    let phase = 1
    let textRounds = 0
    host.adapter.compressionHandler = async options => {
      if (phase === 1) return { kind: 'chunks', chunks: toolCallChunks([{ id: 'w1', name: 'write', args: { content: '## Memory\nSAFE-ORIGINAL\n' } }]) }
      textRounds += 1
      return { kind: 'text', rawText: true, text: '## Memory\nRAW-TEXT-OVERWRITE' }
    }
    const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
    t.after(async () => { await handle.dispose() })
    host.adapter.pending.push({ kind: 'text', text: 'A1' })
    host.followup(handle.agent, 'Q1')
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, m => m?.summary?.includes('SAFE-ORIGINAL'))
    phase = 2
    host.adapter.pending.push({ kind: 'text', text: 'A2' })
    host.followup(handle.agent, 'Q2')
    await handle.agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(textRounds, 3, 'aborted after 3 consecutive text-only replies')
    const current = new SlimStore(dir).load(sessionId).memory
    assert.equal(current.summary, '## Memory\nSAFE-ORIGINAL')
    assert.equal(current.coversThroughTurn, 1)
  }

  // (A2) continuous error-only rounds (10 rounds with 0 mutations) must abort and preserve old memory.
  {
    const dir = tempDir(t, 'dsh-slim-mem-stall-')
    const sessionId = 'session-mem-stall'
    const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
    t.after(() => host.dispose())
    let phase = 1
    let errRounds = 0
    host.adapter.compressionHandler = async () => {
      if (phase === 1) return { kind: 'chunks', chunks: toolCallChunks([{ id: 'w1', name: 'write', args: { content: '## Memory\nSTALL-SAFE\n' } }]) }
      errRounds += 1
      return { kind: 'chunks', chunks: toolCallChunks([{ id: `bad-${errRounds}`, name: 'edit', args: { old_string: 'NEVER-FOUND', new_string: 'x' } }]) }
    }
    const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
    t.after(async () => { await handle.dispose() })
    host.adapter.pending.push({ kind: 'text', text: 'A1' })
    host.followup(handle.agent, 'Q1')
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, m => m?.summary?.includes('STALL-SAFE'))
    phase = 2
    host.adapter.pending.push({ kind: 'text', text: 'A2' })
    host.followup(handle.agent, 'Q2')
    await handle.agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(errRounds, 10, 'stops after 10 consecutive no-progress rounds')
    const current = new SlimStore(dir).load(sessionId).memory
    assert.equal(current.summary, '## Memory\nSTALL-SAFE')
  }

  // (B) multi-batch: batch 2's embedded current memory shows batch 1's edits.
  {
    const dir = tempDir(t, 'dsh-slim-mem-multibatch-')
    const sessionId = 'session-mem-mb'
    const host = await createHost({
      modelContext: { contextWindow: 100000, defaultMaxTokens: 4096 },
      slimConfig: { storageDir: dir, compressionRetries: 0, compressionInputChars: 50000, compressionDelayTurns: 0 },
    })
    t.after(() => host.dispose())
    let compressCalls = 0
    const batchReads = []
    host.adapter.compressionHandler = async options => {
      compressCalls += 1
      batchReads.push(textOf(options.messages[1]))
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: `w-${compressCalls}`, name: 'write', args: { content: `## Memory\nBATCH-${compressCalls}-MARK\n` } },
      ]) }
    }
    // Force multiple batches via small chunk budget when window is unknown.
    const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
    t.after(async () => { await handle.dispose() })
    const huge = 'HUGE_'.repeat(60000)
    host.adapter.pending.push({ kind: 'text', text: huge })
    host.followup(handle.agent, 'Q-big')
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, m => (m?.endTurn ?? m?.coversThroughTurn) >= 1)
    assert.ok(compressCalls >= 2, `expected multi-batch compression, got ${compressCalls}`)
    assert.match(batchReads[1], /BATCH-1-MARK/, 'batch 2 embedded memory carries batch 1 updated memory')
  }
})

test('settings compressionMode: defaults to tools, switches live to legacy text mode and back', async t => {
  const dir = tempDir(t, 'dsh-slim-compression-mode-')
  const sessionId = 'session-mode-switch'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())
  const settingsStore = new SlimSettingsStore(`${dir}/settings.json`)
  host.ctx.provide('slimSettings', settingsStore)
  assert.equal(settingsStore.get().compressionMode, 'tools')

  const seen = []
  host.adapter.compressionHandler = async options => {
    seen.push(options)
    if (seen.length === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'mode-w1', name: 'write', args: { content: '## Memory\nTOOLS-MODE-MEMORY' } },
        { id: 'mode-f1', name: 'finish_memory', args: {} },
      ]) }
    }
    if (seen.length === 2) {
      assert.ok(!Array.isArray(options.tools), 'text mode sends no tools parameter')
      return { kind: 'text', text: '## Memory\nTEXT-MODE-MEMORY replaces prior text' }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'mode-e3', name: 'edit', args: { old_string: 'TEXT-MODE-MEMORY', new_string: 'BACK-TO-TOOLS-MEMORY' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: 'Answer 1' })
  host.followup(handle.agent, 'Question 1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('TOOLS-MODE-MEMORY'))

  settingsStore.update({ compressionMode: 'text' })
  host.adapter.pending.push({ kind: 'text', text: 'Answer 2' })
  host.followup(handle.agent, 'Question 2')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('TEXT-MODE-MEMORY'))

  const textReq = seen[1]
  assert.deepEqual(textReq.messages.map(m => m.role), ['system', 'user'])
  const textSys = textOf(textReq.messages[0])
  assert.match(textSys, /## Output\n/)
  assert.match(textSys, /Do not execute tasks, call tools/)
  assert.match(textSys, /Return only the complete working memory starting with "## Memory"/)
  assert.ok(!textSys.includes('## Memory editing and output'))
  const textUser = textOf(textReq.messages[1])
  assert.match(textUser, /<previous-memory>[\s\S]*TOOLS-MODE-MEMORY[\s\S]*<\/previous-memory>/)
  assert.match(textUser, /Return only the complete updated working memory in English\./)

  settingsStore.update({ compressionMode: 'tools' })
  host.adapter.pending.push({ kind: 'text', text: 'Answer 3' })
  host.followup(handle.agent, 'Question 3')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('BACK-TO-TOOLS-MEMORY'))

  assert.equal(seen.length, 3, 'one request per turn in both modes')
  assert.deepEqual(seen[2].tools.map(tool => tool.name), ['read', 'write', 'edit', 'finish_memory'])
  assert.match(textOf(seen[2].messages[1]), /TEXT-MODE-MEMORY replaces prior text/)

  const records = await waitForRecords(dir, sessionId, 3)
  const textRecord = records.find(r => r.coversThroughTurn === 2) ?? records[1]
  assert.ok(textRecord.totalInputChars > 0)
  assert.ok(textRecord.totalOutputChars > 0)
})

test('same-batch tool error + finish_memory rejects finish, triggers remediation round, and preserves all edits', async t => {
  const dir = tempDir(t, 'dsh-slim-mem-err-finish-')
  const sessionId = 'session-mem-err-finish'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())

  let phase = 1
  let batch2Calls = 0
  const batch2Seen = []
  host.adapter.compressionHandler = async options => {
    if (phase === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'w1', name: 'write', args: { content: '## Memory\nALPHA OLD\nBETA OLD\n' } },
        { id: 'f1', name: 'finish_memory', args: {} },
      ]) }
    }
    batch2Calls += 1
    batch2Seen.push(options)
    if (batch2Calls === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'e-fail', name: 'edit', args: { old_string: 'NON-EXISTENT', new_string: 'X' } },
        { id: 'e-ok', name: 'edit', args: { old_string: 'ALPHA OLD', new_string: 'ALPHA NEW' } },
        { id: 'f-premature', name: 'finish_memory', args: {} },
      ]) }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'e-fix', name: 'edit', args: { old_string: 'BETA OLD', new_string: 'BETA NEW' } },
      { id: 'f-final', name: 'finish_memory', args: {} },
      { id: 'e-after-final', name: 'edit', args: { old_string: 'ALPHA NEW', new_string: 'SHOULD-SKIP' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('ALPHA OLD'))

  phase = 2
  host.adapter.pending.push({ kind: 'text', text: 'A2' })
  host.followup(handle.agent, 'Q2')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('BETA NEW'))

  assert.equal(batch2Calls, 2, 'must not finish on round 1 when an earlier edit failed')
  const round2ToolResults = batch2Seen[1].messages.filter(m => m.role === 'tool')
  const prematureFinishRes = round2ToolResults.find(m => m.toolCallId === 'f-premature')
  assert.ok(prematureFinishRes, 'premature finish_memory result passed to remediation round')
  assert.equal(prematureFinishRes.isError, true)
  assert.match(textOf(prematureFinishRes), /earlier tool call in this batch failed/)

  const mem = new SlimStore(dir).load(sessionId).memory.summary
  assert.match(mem, /ALPHA NEW/)
  assert.match(mem, /BETA NEW/)
  assert.ok(!mem.includes('SHOULD-SKIP'))
})

test('overSize edits that fail to shrink below maxMemoryChars trigger stall guard instead of looping forever', async t => {
  const dir = tempDir(t, 'dsh-slim-mem-oversize-stall-')
  const sessionId = 'session-mem-oversize-stall'
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0, maxMemoryChars: 4000 },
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
      { id: `w-over-${editRounds}`, name: 'write', args: { content: `## Memory\nROUND-${editRounds}-${'X'.repeat(4100)}` } },
      { id: `f-over-${editRounds}`, name: 'finish_memory', args: {} },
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

  const store = new SlimHistoryStore(dir)
  const started = Date.now()
  while (Date.now() - started < 5000) {
    const failed = store.load(sessionId).records.find(r => r.turn === 2 && r.status === 'failed')
    if (failed) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const failedRecord = store.load(sessionId).records.find(r => r.turn === 2)
  assert.equal(failedRecord?.status, 'failed')
  assert.equal(failedRecord?.errorCode, 'MEMORY_EDIT_STALLED')
  assert.equal(editRounds, 10, 'overSize mutations must not reset noProgressRounds')
  assert.equal(new SlimStore(dir).load(sessionId).memory.summary, '## Memory\nSHORT-OK')
})

test('empty /memory.md finish_memory gets in-loop error recovery, and consecutive empty-memory turns reuse placeholder without rewrite', async t => {
  // Unit check for runMemoryEditTool on empty text.
  const emptyFinish = runMemoryEditTool('finish_memory', {}, { text: '' })
  assert.equal(emptyFinish.isError, true)
  assert.equal(emptyFinish.finished, false)
  assert.match(emptyFinish.content, /currently empty/)

  const dir = tempDir(t, 'dsh-slim-mem-empty-recovery-')
  const sessionId = 'session-mem-empty-recovery'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())

  const seen = []
  host.adapter.compressionHandler = async options => {
    seen.push(options)
    // Turn 1, round 1: model mistakenly calls finish_memory on empty /memory.md.
    if (seen.length === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([{ id: 'empty-fin-1', name: 'finish_memory', args: {} }]) }
    }
    // Turn 1, round 2: model recovers using write with two-line empty memory + finish_memory.
    if (seen.length === 2) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 'empty-w1', name: 'write', args: { content: '## Memory\nNothing to retain.' } },
        { id: 'empty-fin-2', name: 'finish_memory', args: {} },
      ]) }
    }
    // Turn 2: /memory.md already holds "## Memory\nNothing to retain.", so calling finish_memory directly succeeds in 1 request.
    if (seen.length === 3) {
      return { kind: 'chunks', chunks: toolCallChunks([{ id: 't2-fin', name: 'finish_memory', args: {} }]) }
    }
    // Turn 3, round 1: edit deletes the entire file without calling finish_memory -> loop nudges instead of failing.
    if (seen.length === 4) {
      return { kind: 'chunks', chunks: toolCallChunks([
        { id: 't3-wipe', name: 'edit', args: { old_string: '## Memory\nNothing to retain.', new_string: '' } },
      ]) }
    }
    // Turn 3, round 2: model writes valid memory after empty-file nudge.
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 't3-write', name: 'write', args: { content: '## Memory\nRECOVERED-AFTER-WIPE' } },
      { id: 't3-fin', name: 'finish_memory', args: {} },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: 'Hi!' })
  host.followup(handle.agent, 'Hello')
  await handle.agent.whenIdle()
  await waitForRecords(dir, sessionId, 1)

  assert.equal(seen.length, 2, 'empty finish_memory triggered 1 recovery round instead of failing the attempt')
  const recoveryToolResult = seen[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'empty-fin-1')
  assert.equal(recoveryToolResult?.isError, true)
  assert.match(textOf(recoveryToolResult), /Nothing to retain/)
  assert.equal(new SlimStore(dir).load(sessionId).memory.coversThroughTurn, 1)
  assert.equal(new SlimStore(dir).load(sessionId).memory.summary, '## Memory\nNothing to retain.')

  host.adapter.pending.push({ kind: 'text', text: 'Still nothing.' })
  host.followup(handle.agent, 'Thanks')
  await handle.agent.whenIdle()
  await waitForRecords(dir, sessionId, 2)

  assert.equal(seen.length, 3, 'turn 2 finished in 1 request without forcing a rewrite')
  assert.match(textOf(seen[2].messages[1]), /1 ## Memory\n2 Nothing to retain\./)
  assert.equal(new SlimStore(dir).load(sessionId).memory.coversThroughTurn, 2)
  assert.equal(new SlimStore(dir).load(sessionId).memory.summary, '## Memory\nNothing to retain.')

  host.adapter.pending.push({ kind: 'text', text: 'Now keep something.' })
  host.followup(handle.agent, 'Remember X')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('RECOVERED-AFTER-WIPE'))

  assert.equal(seen.length, 5, 'edit-wiped empty file triggered 1 recovery nudge round instead of failing')
  assert.match(textOf(seen[4].messages.at(-1)), /is now empty/)
})

test('reasoning-only empty replies never append empty assistant content blocks, and collectMemoryStream rejects unexpected finish kinds', async t => {
  // collectMemoryStream finish.kind whitelist check.
  async function* chunks(list) { for (const c of list) yield c }
  await assert.rejects(
    () => collectMemoryStream(chunks([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'partial' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'partial' } },
      { type: 'finish', reason: { kind: 'content-filter' } },
    ])),
    err => err.code === 'INCOMPLETE_STREAM' && /content-filter/.test(err.message),
  )
  const okStop = await collectMemoryStream(chunks([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]))
  assert.equal(okStop.text, '')
  assert.equal(okStop.toolCalls.length, 0)

  const dir = tempDir(t, 'dsh-slim-mem-reasoning-only-')
  const sessionId = 'session-mem-reasoning-only'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())

  const seen = []
  host.adapter.compressionHandler = async options => {
    seen.push(options)
    if (seen.length <= 2) {
      return {
        kind: 'chunks',
        chunks: [
          { type: 'block-start', index: 0, blockType: 'reasoning' },
          { type: 'reasoning-delta', index: 0, text: `silent thought ${seen.length}` },
          { type: 'block-end', index: 0, block: { type: 'reasoning', text: `silent thought ${seen.length}` } },
          { type: 'finish', reason: { kind: 'stop' } },
        ],
      }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'w-recover', name: 'write', args: { content: '## Memory\nRECOVERED-AFTER-REASONING' } },
    ]) }
  }

  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('RECOVERED-AFTER-REASONING'))

  assert.equal(seen.length, 3)
  for (const req of seen.slice(1)) {
    for (const msg of req.messages) {
      assert.ok(Array.isArray(msg.content) && msg.content.length > 0, 'no empty content[] message sent upstream')
    }
    for (let i = 1; i < req.messages.length; i += 1) {
      assert.notEqual(
        req.messages[i - 1].role === 'user' && req.messages[i].role === 'user',
        true,
        'no consecutive user messages after repeated empty replies',
      )
    }
  }
})

test('tools multi-round preserves whitespace reasoning blocks and replayState for thinking-mode replay', async t => {
  // Unit: a whitespace-only reasoning block plus a tool call keeps both the
  // block and replayState (previously the block was filtered out and
  // replayState discarded on count mismatch).
  async function* chunks(list) { for (const c of list) yield c }
  const replayState = { blocks: [{ type: 'reasoning' }, { type: 'tool-call' }] }
  const collected = await collectMemoryStream(chunks([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '  ' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '  ' } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'ws-edit', name: 'edit', argumentsDelta: '{"old_string":"NOPE","new_string":"x"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'ws-edit', name: 'edit', arguments: '{"old_string":"NOPE","new_string":"x"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState },
  ]))
  assert.equal(collected.orderedBlocks.length, 2)
  assert.deepEqual(collected.orderedBlocks[0], { type: 'reasoning', text: '  ' })
  assert.equal(collected.toolCalls[0].id, 'ws-edit')
  assert.equal(collected.replayState, replayState)

  // Integration: round 1 returns whitespace reasoning + a failing edit, so
  // round 2 must replay the reasoning block and replayState verbatim.
  // The initial batch request itself stays a clean [system, user] pair.
  const dir = tempDir(t, 'dsh-slim-thinking-replay-')
  const sessionId = 'session-thinking-replay'
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 } })
  t.after(() => host.dispose())
  let phase = 1
  let batch2Calls = 0
  const batch2Seen = []
  host.adapter.compressionHandler = async options => {
    if (phase === 1) {
      return { kind: 'chunks', chunks: toolCallChunks([{ id: 'w1', name: 'write', args: { content: '## Memory\nTHINK-SEED\n' } }]) }
    }
    batch2Calls += 1
    batch2Seen.push(options)
    if (batch2Calls === 1) {
      return { kind: 'chunks', chunks: [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: 0, text: '  ' },
        { type: 'block-end', index: 0, block: { type: 'reasoning', text: '  ' } },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 1, id: 'ws-bad', name: 'edit', argumentsDelta: '{"old_string":"MISSING","new_string":"x"}' },
        { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'ws-bad', name: 'edit', arguments: '{"old_string":"MISSING","new_string":"x"}' } },
        { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { blocks: [{ type: 'reasoning' }, { type: 'tool-call' }] } },
      ] }
    }
    return { kind: 'chunks', chunks: toolCallChunks([
      { id: 'ws-fix', name: 'edit', args: { old_string: 'THINK-SEED', new_string: 'THINK-UPDATED' } },
    ]) }
  }
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'A1' })
  host.followup(handle.agent, 'Q1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('THINK-SEED'))
  phase = 2
  host.adapter.pending.push({ kind: 'text', text: 'A2' })
  host.followup(handle.agent, 'Q2')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, m => m?.summary?.includes('THINK-UPDATED'))

  assert.equal(batch2Calls, 2)
  assert.deepEqual(batch2Seen[0].messages.map(m => m.role), ['system', 'user'])
  const replayed = batch2Seen[1].messages.find(m => m.role === 'assistant' && (m.content ?? []).some(b => b.type === 'tool-call' && b.id === 'ws-bad'))
  assert.ok(replayed, 'round-1 assistant message replayed in round 2')
  assert.ok((replayed.content ?? []).some(b => b.type === 'reasoning' && b.text === '  '), 'whitespace reasoning block preserved')
  assert.deepEqual(replayed.source.replayState, { blocks: [{ type: 'reasoning' }, { type: 'tool-call' }] })
})
