import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_OUTPUT_BUDGET_TOKENS } from '../src/guard.js'
import { createHost, tempDir } from './helpers/host.mjs'

function textOf(message) {
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}
function contentsOf(call) {
  return call.messages.map(message => textOf(message)).join('\n')
}

test('a huge completed round is sent to the compression model in sequential batches: no input loss, chained working memory, one committed memory record', async t => {
  const dir = tempDir(t, 'dsh-slim-chunk-')
  const huge = `HUGE_START_${'Z'.repeat(20000)}_HUGE_END`
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      compressionInputChars: 15000, summaryMaxTokens: 512,
    },
    extraTools: [{
      name: 'echo',
      description: 'Echo huge text.',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => args.text === 'BIG' ? huge : `echo:${args.text}`,
    }],
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    return { kind: 'text', text: `## 记忆\nFINAL-MEMORY-${compressions.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-chunk-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'BIG' }, id: 'huge-chunk-call' }] },
    { kind: 'text', text: '最终回复完整保留CHUNK-FINAL-MARKER。' },
  )
  host.followup(handle.agent, '用户的问题完整保留CHUNK-USER-MARKER。')
  await handle.agent.whenIdle()
  await host.waitMemory('session-chunk-1', 1)
  assert.ok(compressions.length >= 2, `expected the large input to be batched, got ${compressions.length} call(s)`)

  let previousIsEmpty = true
  let packedRecords = ''
  for (let index = 0; index < compressions.length; index += 1) {
    const options = compressions[index]
    assert.equal(options.purpose, 'compaction')
    const user = textOf(options.messages[1])
    assert.match(user, new RegExp(`Batch ${index + 1}/${compressions.length}`))
    const priorRead = textOf(options.messages[3])
    assert.ok(!user.includes('<previous-memory>'))
    if (previousIsEmpty) {
      assert.match(priorRead, /empty file, 0 lines/)
    } else {
      assert.ok(priorRead.includes('## 记忆') && priorRead.includes(`FINAL-MEMORY-${index}`), 'batch ' + index + ' prior read carries batch ' + (index - 1) + ' memory: ' + priorRead.slice(0, 120))
    }
    previousIsEmpty = false
    const records = /<new-records>\n([\s\S]*?)\n<\/new-records>/.exec(user)?.[1] ?? ''
    assert.ok(records.length > 0)
    packedRecords += `${records}\n`
  }
  const normalized = packedRecords.replace(/\(continued, part \d+\)/g, '')
  assert.match(normalized, /User \(verbatim\)\n<record-body>\n用户的问题完整保留CHUNK-USER-MARKER。\n<\/record-body>/)
  assert.match(normalized, /\[001\] · echo/)
  assert.match(normalized, /"text": "BIG"/)
  assert.match(normalized, /HUGE_START_/)
  assert.match(normalized, /_HUGE_END/)
  assert.ok((normalized.match(/Z/g) ?? []).length >= 20000, 'all Z bytes from the saved tool result reached the compression batches')
  assert.match(normalized, /Final assistant reply \(delivered, do not answer again\)\n<record-body>\n最终回复完整保留CHUNK-FINAL-MARKER。\n<\/record-body>/)

  // A subsequent main request carries only one latest memory, not intermediate batch memories.
  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  const secondMain = host.adapter.calls.filter(call => call.purpose !== 'compaction').at(-1)
  const contents = contentsOf(secondMain)
  assert.equal(secondMain.messages.filter(message => message.source?.kind === 'slim-memory').length, 1)
  assert.match(contents, new RegExp(`FINAL-MEMORY-${compressions.length}`))
  assert.equal(contents.includes('FINAL-MEMORY-1'), false, 'intermediate working memory must never be exposed as an additional memory block')
})

test('growing working memory between batches repacks remaining material cleanly without orphan tails or tiny header batches', async t => {
  const dir = tempDir(t, 'dsh-slim-chunk-repack-')
  const host = await createHost({
    modelContext: { contextWindow: 8000 },
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
      summaryMaxTokens: 512,
    },
  })
  t.after(async () => { await host.dispose() })

  const batchRecords = []
  host.adapter.compressionHandler = async options => {
    const user = textOf(options.messages[1])
    const records = /<new-records>\n([\s\S]*?)\n<\/new-records>/.exec(user)?.[1] ?? ''
    batchRecords.push(records)
    // Simulate realistic working memory growth across batches.
    return { kind: 'text', text: `## 记忆\nBATCH-${batchRecords.length}\n` + '记'.repeat(batchRecords.length * 120) }
  }

  const handle = await host.ctx.agents.create({ sessionId: 'session-chunk-repack', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  const payload = 'PACK_START_' + 'K'.repeat(20000) + '_PACK_END'
  host.adapter.pending.push({ kind: 'text', text: 'REPACK_FINAL_REPLY' })
  host.followup(handle.agent, payload)
  await handle.agent.whenIdle()
  await host.waitMemory('session-chunk-repack', 1)

  // Previously this produced 11 batches (a tiny header batch + alternating full/orphan-tail batches).
  assert.ok(batchRecords.length >= 4 && batchRecords.length <= 6, `expected 4-6 well-packed batches, got ${batchRecords.length}: ${batchRecords.map(r => r.length)}`)
  assert.ok(batchRecords[0].length >= 1000, `first batch must not be a tiny standalone header (${batchRecords[0].length} chars)`)
  for (let i = 0; i < batchRecords.length - 1; i += 1) {
    assert.ok(batchRecords[i].length >= 1000, `non-final batch ${i} should not be a tiny orphan tail (${batchRecords[i].length} chars)`)
  }
  const combined = batchRecords.join('\n').replace(/\n\(continued, part \d+\)\n/g, '')
  assert.ok(combined.includes('PACK_START_') && combined.includes('_PACK_END'))
  assert.ok((combined.match(/K/g) ?? []).length >= 20000)
  assert.ok(combined.includes('REPACK_FINAL_REPLY'))
})

test('full-window maxTokens (262144/262144) is capped at 128K so auto-compression stays single-batch and /compact succeeds', async t => {
  const dir = tempDir(t, 'dsh-slim-cap-128k-')
  const host = await createHost({
    modelContext: { contextWindow: 262144, defaultMaxTokens: 262144 },
    slimConfig: {
      storageDir: dir,
      compressionRetries: 0,
      compressionRetryDelayMs: 0,
      catchupBackoffMs: 60000,
    },
  })
  t.after(async () => { await host.dispose() })

  const autoCalls = []
  const activeCalls = []
  host.adapter.compressionHandler = async options => {
    if (options.messages[1]?.source?.kind === 'slim-active-compaction') {
      activeCalls.push(options)
      return { kind: 'text', text: '## 历史摘要\nACTIVE-CAPPED-OK' }
    }
    autoCalls.push(options)
    return { kind: 'text', text: `## 记忆\nAUTO-CAPPED-${autoCalls.length}` }
  }

  const handle = await host.ctx.agents.create({ sessionId: 'session-cap-128k', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  const payload = 'CAP_START_' + 'M'.repeat(27000) + '_CAP_END'
  host.adapter.pending.push({ kind: 'text', text: 'CAP_FINAL_REPLY' })
  host.followup(handle.agent, payload)
  await handle.agent.whenIdle()
  await host.waitMemory('session-cap-128k', 1)

  assert.equal(autoCalls.length, 1, `expected single auto-compression call, got ${autoCalls.length}`)
  assert.equal(autoCalls[0].maxTokens, MAX_OUTPUT_BUDGET_TOKENS)

  const compact = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(compact.result.kind, 'success')
  assert.equal(activeCalls.length, 1)
  assert.equal(activeCalls[0].maxTokens, MAX_OUTPUT_BUDGET_TOKENS)
})
