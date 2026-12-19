import assert from 'node:assert/strict'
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

test('both modes follow the 10-layer main-request order and hide time-context from main and compression requests', async t => {
  for (const mode of ['ptc', 'standard']) {
    await t.test(`mode=${mode}`, async t => {
      const dir = tempDir(t, `dsh-slim-layers-${mode}-`)
      const host = await createHost({
        slimConfig: { storageDir: dir, mode, compressionRetries: 0, compressionRetryDelayMs: 1 },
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
        const isActive = options.messages[1]?.source?.kind === 'slim-active-compaction'
        return { kind: 'text', text: isActive ? '## Historical Summary\nLAYER-COMPACT-SUMMARY' : '## Memory\nLAYER-MEMORY' }
      }
      const message = (text, source) => host.createUserMessage({ content: [{ type: 'text', text }], source })
      const runtimeValue = { text: 'RUNTIME-OLD-V1' }
      host.ctx.systemPrompt.context({ name: 'test-runtime', order: 100, text: () => runtimeValue.text, interpolate: false })

      // Stand-in for real instruction/runtime/catalog/time producers using their
      // durable message sources. DSH appends these after the user message on pre-step.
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
              message('LEGACY-CLOCK-OLD-V1', { kind: 'time-context', form: 'snapshot', sections: [] }),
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
              message('LEGACY-CLOCK-NEW-V2', { kind: 'time-context', form: 'snapshot', sections: [] }),
            ],
          }
        }
        return decision
      })

      const sessionId = `session-layers-${mode}`
      const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
      t.after(async () => { await handle.dispose() })
      host.adapter.pending.push(
        { kind: 'tool-call', calls: [{ name: 'skill', args: { name: 'alpha' }, id: 'load-alpha' }] },
        { kind: 'text', text: '第一轮最终回答。' },
      )
      host.followup(handle.agent, '第一轮问题（提到 2026-04-12 下午三点）。')
      await handle.agent.whenIdle()
      await waitFor(() => compressions.length === 1)
      await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === 1)

      runtimeValue.text = 'RUNTIME-NEW-V2'
      host.adapter.pending.push({ kind: 'text', text: '第二轮最终回答。' })
      host.followup(handle.agent, '第二轮问题。')
      await handle.agent.whenIdle()
      await waitFor(() => compressions.length === 2)
      await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === 2)

      // Compact turns 1-2, then run turn 3 and turn 4 to verify Layers 1..10 after /compact.
      await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
      host.adapter.pending.push({ kind: 'text', text: '第三轮最终回答。' })
      host.followup(handle.agent, '第三轮问题。')
      await handle.agent.whenIdle()
      await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === 3)

      runtimeValue.text = 'RUNTIME-NEW-V4'
      host.adapter.pending.push({ kind: 'text', text: '第四轮最终回答。' })
      host.followup(handle.agent, '第四轮问题。')
      await handle.agent.whenIdle()

      const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
      assert.equal(main.length, 5)

      // Turn 1 Step 1: System -> Rules -> Skill Catalog -> Runtime -> User Prompt (NO time-context).
      const first = main[0].messages
      assert.deepEqual(first.map(item => item.role), ['system', 'user', 'user', 'user', 'user'])
      assert.deepEqual(first.slice(1).map(m => m.source.kind), ['agent-instructions', 'skill-catalog', 'runtime-context', 'user'])
      assert.match(textOf(first[1]), /RULE-BASELINE-V1/)
      assert.match(textOf(first[2]), /CATALOG-OLD-V1/)
      assert.match(textOf(first[3]), /RUNTIME-OLD-V1/)
      assert.equal(textOf(first[4]), '第一轮问题（提到 2026-04-12 下午三点）。')

      // Turn 1 Step 2: prefix up through Turn 1 Step 1 is byte-identical, followed by live skill tool call/result.
      const liveAfterSkill = main[1].messages
      assert.deepEqual(liveAfterSkill.slice(0, first.length), first)
      assert.ok(liveAfterSkill.some(item => item.role === 'tool' && textOf(item).includes('UNIQUE-SKILL-BODY-ALPHA')))

      // Turn 2: System -> Rules (V1, V2) -> Catalogs (V1, V2) -> Loaded Skill -> Turn 1 Q&A -> Memory -> Latest Runtime (V2 only) -> Current User.
      const second = main[2].messages
      const texts2 = second.map(textOf)
      const find2 = needle => second.findIndex((item, index) => item.role !== 'system' && texts2[index].includes(needle))
      assert.equal(second[0].role, 'system')
      assert.ok(texts2[0].includes('Slim context policy'))
      assert.equal(second.filter(item => item.role === 'system').length, 1)

      const rule1 = find2('RULE-BASELINE-V1')
      const rule2 = find2('RULE-UPDATE-V2')
      const oldCatalog = find2('CATALOG-OLD-V1')
      const catalog = find2('CATALOG-NEW-V2')
      const skill = find2('UNIQUE-SKILL-BODY-ALPHA')
      const historyUser = find2('[第 1 轮 · 工具调用 1 次]\n第一轮问题（提到 2026-04-12 下午三点）。')
      const historyAssistant = second.findIndex(item => item.role === 'assistant' && textOf(item) === '第一轮最终回答。')
      const memory = find2('LAYER-MEMORY')
      const runtime = find2('RUNTIME-NEW-V2')
      const currentUser = second.findLastIndex(item => item.source?.kind === 'user')
      const order2 = [0, rule1, rule2, oldCatalog, catalog, skill, historyUser, historyAssistant, memory, runtime, currentUser]
      assert.deepEqual(order2, order2.toSorted((a, b) => a - b))
      assert.equal(second.filter(m => m.source?.kind === 'runtime-context').length, 1, 'only latest runtime snapshot carries into Layer 8')
      assert.doesNotMatch(texts2.join('\n'), /RUNTIME-OLD-V1/)
      assert.equal(texts2[currentUser], '第二轮问题。')
      assert.equal(second.some(item => item.role === 'tool'), false, 'historical skill load tool protocol not retained')

      // Turn 4 (after /compact of turns 1-2 + Turn 3 Q&A + Turn 3 memory):
      // System -> Rules -> Catalogs -> Loaded Skill -> Compaction Summary -> Turn 3 Q&A -> Memory -> Latest Runtime (V4) -> Turn 4 User.
      const fourth = main[4].messages
      const texts4 = fourth.map(textOf)
      const find4 = needle => fourth.findIndex((item, index) => item.role !== 'system' && texts4[index].includes(needle))
      const fRule1 = find4('RULE-BASELINE-V1')
      const fRule2 = find4('RULE-UPDATE-V2')
      const fCat1 = find4('CATALOG-OLD-V1')
      const fCat2 = find4('CATALOG-NEW-V2')
      const fSkill = find4('UNIQUE-SKILL-BODY-ALPHA')
      const fCompact = find4('LAYER-COMPACT-SUMMARY')
      const fHist3User = find4('[第 3 轮 · 工具调用 0 次]\n第三轮问题。')
      const fHist3Asst = fourth.findIndex(item => item.role === 'assistant' && textOf(item) === '第三轮最终回答。')
      const fMem = find4('LAYER-MEMORY')
      const fRuntime = find4('RUNTIME-NEW-V4')
      const fCurUser = fourth.findLastIndex(item => item.source?.kind === 'user')
      const order4 = [0, fRule1, fRule2, fCat1, fCat2, fSkill, fCompact, fHist3User, fHist3Asst, fMem, fRuntime, fCurUser]
      assert.ok(order4.every(i => i >= 0), `missing layer in turn 4: ${JSON.stringify(order4)}`)
      assert.deepEqual(order4, order4.toSorted((a, b) => a - b))
      assert.equal(fourth.filter(m => m.source?.kind === 'runtime-context').length, 1)
      assert.doesNotMatch(texts4.join('\n'), /第二轮问题。/)

      // Raw log still holds legacy time-context events, but neither main requests
      // nor auto/active compression requests ever include them. User-mentioned
      // dates remain intact.
      const rawClockEvents = handle.agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message' && event.data.source?.kind === 'time-context')
      assert.deepEqual(rawClockEvents.map(event => textOf(event.data)), ['LEGACY-CLOCK-OLD-V1', 'LEGACY-CLOCK-NEW-V2'])
      for (const call of main) {
        assert.equal(call.messages.some(m => m.source?.kind === 'time-context'), false)
        assert.doesNotMatch(call.messages.map(textOf).join('\n'), /LEGACY-CLOCK-(?:OLD-V1|NEW-V2)/)
      }
      for (const { messages } of compressions) {
        assert.equal(messages.some(m => m.source?.kind === 'time-context'), false)
        assert.doesNotMatch(messages.map(textOf).join('\n'), /LEGACY-CLOCK-(?:OLD-V1|NEW-V2)/)
      }
    })
  }
})

test('native runtime updates and clears append after consecutive tool steps without changing the request prefix', async t => {
  const dir = tempDir(t, 'dsh-slim-runtime-prefix-')
  let runtime = 'ENVIRONMENT-START'
  const host = await createHost({
    slimConfig: { storageDir: dir, compressionRetries: 0 },
    includeRuntimeContext: true,
    extraTools: [{
      name: 'probe_runtime',
      description: 'Simulate an environment change between requests.',
      parameters: { action: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute({ action }) {
        if (action === 'update') runtime = 'ENVIRONMENT-CHANGED'
        if (action === 'clear') runtime = ''
        return `probe:${action}`
      },
    }],
  })
  t.after(async () => { await host.dispose() })
  host.ctx.systemPrompt.context({ name: 'test-runtime', order: 100, text: () => runtime, interpolate: false })
  host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## Memory\nPREFIX-TEST-MEMORY' })

  const sessionId = 'session-runtime-prefix'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push(
    ...['first', 'update', 'third', 'clear'].map(action => ({
      kind: 'tool-call',
      calls: [{ name: 'probe_runtime', args: { action }, id: `probe-${action}` }],
    })),
    { kind: 'text', text: 'All four tool calls complete.' },
  )
  host.followup(handle.agent, 'Run the four synthetic tool calls.')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, 1)

  const main = () => host.adapter.calls.filter(call => call.purpose !== 'compaction')
  const runtimeMessages = messages => messages.filter(message => message.source?.kind === 'runtime-context')
  const calls = main()
  assert.equal(calls.length, 5)
  for (let i = 1; i < calls.length; i++) {
    const prefix = calls[i].messages.slice(0, calls[i - 1].messages.length)
    assert.deepEqual(prefix, calls[i - 1].messages, `prefix changed at step ${i + 1}`)
    assert.deepEqual(calls[i].tools, calls[i - 1].tools)
  }
  assert.deepEqual(calls.map(call => runtimeMessages(call.messages).length), [1, 1, 2, 2, 3])
  // On Step 1, initial runtime sits before the current user prompt (Layer 8 -> Layer 9).
  assert.match(textOf(calls[0].messages.at(-2)), /ENVIRONMENT-START/)
  assert.equal(textOf(calls[0].messages.at(-1)), 'Run the four synthetic tool calls.')
  // Mid-turn updates and clears stay appended in Layer 10 without touching the prefix.
  assert.equal(textOf(calls[2].messages.at(-2)), 'probe:update')
  assert.match(textOf(calls[2].messages.at(-1)), /ENVIRONMENT-CHANGED/)
  assert.equal(textOf(calls[4].messages.at(-2)), 'probe:clear')
  const cleared = calls[4].messages.at(-1)
  assert.match(textOf(cleared), /Current runtime context: none/)
  assert.deepEqual(cleared.source.sections, [])

  // On the next turn, only the clear marker is placed in Layer 8 (after working
  // memory, before the current user prompt); old snapshots are dropped.
  host.followup(handle.agent, 'Start the next round after the environment was cleared.')
  await handle.agent.whenIdle()
  const next = main().at(-1).messages
  assert.deepEqual(runtimeMessages(next), [cleared])
  assert.doesNotMatch(next.map(textOf).join('\n'), /ENVIRONMENT-(?:START|CHANGED)/)
  const memIdx = next.findIndex(m => m.source?.kind === 'slim-memory')
  const rtIdx = next.findIndex(m => m.source?.kind === 'runtime-context')
  const userIdx = next.findLastIndex(m => m.source?.kind === 'user')
  assert.ok(memIdx > 0 && memIdx < rtIdx && rtIdx < userIdx)
})
