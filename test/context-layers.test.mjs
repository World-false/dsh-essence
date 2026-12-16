import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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

test('rules, catalog and loaded skill precede history, then memory, latest environment, time and live messages', async t => {
  const dir = tempDir(t, 'dsh-slim-layers-')
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 },
    includeRuntimeContext: true,
    extraTools: [{
      name: 'skill',
      description: 'Load a skill for this test.',
      parameters: { name: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `<skill_content name="${args.name}">\nUNIQUE-SKILL-BODY-ALPHA\nFollow the alpha checklist.\n</skill_content>` },
    }],
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    return { kind: 'text', text: '## 记忆\nLAYER-MEMORY' }
  }
  const message = (text, source) => host.createUserMessage({ content: [{ type: 'text', text }], source })
  const runtimeValue = { text: 'RUNTIME-OLD-V1' }
  host.ctx.systemPrompt.context({ name: 'test-runtime', order: 100, text: () => runtimeValue.text, interpolate: false })

  // Stand-in for the real instruction/runtime/catalog producers, using the
  // exact durable message sources those plugins write.
  host.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.step !== 1) return decision
    if (payload.turn === 1) {
      return {
        ...decision,
        messages: [
          ...decision.messages,
          message('<system-reminder>\nRULE-BASELINE-V1\n</system-reminder>', { kind: 'agent-instructions', form: 'instructions', baseline: true, baselineIdentity: 'b1', changes: [] }),
          message('<system-reminder>\nCATALOG-OLD-V1\n</system-reminder>', { kind: 'skill-catalog', form: 'catalog', update: true, entries: [] }),
          message('TIME-OLD-V1', { kind: 'time-context', form: 'snapshot', sections: [] }),
        ],
      }
    }
    if (payload.turn === 2) {
      return {
        ...decision,
        messages: [
          ...decision.messages,
          message('<system-reminder>\nRULE-UPDATE-V2 (replaces the changed file only)\n</system-reminder>', { kind: 'agent-instructions', form: 'instructions', changes: [] }),
          message('<system-reminder>\nCATALOG-NEW-V2\n</system-reminder>', { kind: 'skill-catalog', form: 'catalog', update: true, entries: [] }),
          message('TIME-NEW-V2', { kind: 'time-context', form: 'snapshot', sections: [] }),
        ],
      }
    }
    return decision
  })

  const handle = await host.ctx.agents.create({ sessionId: 'session-layers-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'skill', args: { name: 'alpha' }, id: 'load-alpha' }] },
    { kind: 'text', text: '第一轮最终回答。' },
  )
  host.followup(handle.agent, '第一轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 1)
  await host.waitMemory('session-layers-1', memory => memory?.coversThroughTurn === 1)

  runtimeValue.text = 'RUNTIME-NEW-V2'
  host.adapter.pending.push({ kind: 'text', text: '第二轮最终回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions.length === 2)

  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  assert.equal(main.length, 3)

  // First step of the first turn: the base context is already at the top and
  // the current user input is native.
  const first = main[0].messages
  assert.deepEqual(first.map(item => item.role), ['system', 'user', 'user', 'user', 'user', 'user'])
  assert.ok(textOf(first[1]).includes('RULE-BASELINE-V1'))
  assert.ok(textOf(first[2]).includes('CATALOG-OLD-V1'))
  assert.ok(textOf(first[3]).includes('RUNTIME-OLD-V1'))
  assert.match(textOf(first[4]), /TIME-OLD-V1/)
  assert.equal(textOf(first[5]), '第一轮问题。')
  assert.equal(first[5].source.kind, 'user')

  // The live turn after loading the skill keeps the native tool call/result.
  const liveAfterSkill = main[1].messages
  assert.ok(liveAfterSkill.some(item => item.role === 'tool' && textOf(item).includes('UNIQUE-SKILL-BODY-ALPHA')))

  // Second-turn request: stable base -> historical Q&A -> memory -> current input.
  const second = main[2].messages
  const texts = second.map(textOf)
  const find = needle => second.findIndex((item, index) => item.role !== 'system' && texts[index].includes(needle))
  const systemText = texts[0]
  assert.ok(systemText.includes('You are a test agent.'))
  assert.ok(systemText.includes('Slim context policy'))
  assert.equal(second.filter(item => item.role === 'system').length, 1)

  const rule1 = find('RULE-BASELINE-V1')
  const rule2 = find('RULE-UPDATE-V2')
  const runtime = find('RUNTIME-NEW-V2')
  const time = second.findIndex(item => item.source?.slot === 'dynamic-time')
  assert.match(texts[time], /TIME-NEW-V2/)
  const catalog = find('CATALOG-NEW-V2')
  const skill = find('UNIQUE-SKILL-BODY-ALPHA')
  const historyUser = find('[第 1 轮 · 用户]\n第一轮问题。')
  const historyAssistant = find('[第 1 轮 · 助手最终回复')
  const memory = find('LAYER-MEMORY')
  const currentUser = second.findLastIndex(item => item.source?.kind === 'user')
  for (const [name, index] of Object.entries({ rule1, rule2, runtime, catalog, skill, historyUser, historyAssistant, memory, currentUser })) {
    assert.ok(index > 0, `${name} missing`)
  }
  assert.ok(rule1 < rule2 && rule2 < catalog && catalog < skill && skill < historyUser && historyUser < historyAssistant && historyAssistant < memory)
  assert.deepEqual([runtime, time, currentUser], [memory + 1, memory + 2, memory + 3])
  assert.equal(second.filter(item => item.source?.kind === 'slim-memory').length, 1)
  assert.equal(texts[currentUser], '第二轮问题。')
  assert.equal(second[currentUser].source.kind, 'user')

  // Stale snapshots/catalogs and the old inline context copies are gone.
  const joined = texts.join('\n')
  for (const stale of ['RUNTIME-OLD-V1', 'TIME-OLD-V1', 'CATALOG-OLD-V1']) {
    assert.equal(joined.includes(stale), false, `stale context survived: ${stale}`)
  }
  assert.equal(texts.filter(text => text.includes('UNIQUE-SKILL-BODY-ALPHA')).length, 1, 'loaded skill appears once, at the top, not again in history or current')
  assert.equal(texts.filter(text => text.includes('RULE-BASELINE-V1')).length, 1)
  assert.equal(texts.filter(text => text.includes('RULE-UPDATE-V2')).length, 1)
  assert.equal(texts.filter(text => text.includes('第一轮问题。')).length, 1, 'historical user text appears only in historical Q&A')
  assert.equal(second.filter(item => item.source?.kind === 'agent-instructions' || item.source?.kind === 'runtime-context' || item.source?.kind === 'skill-catalog').length, 0)
  assert.equal(second.some(item => item.role === 'tool'), false, 'historical skill load tool result/args not retained as tool protocol')
})
