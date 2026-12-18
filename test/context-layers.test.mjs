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

test('native rule, catalog and time-context updates stay in place; only valid historical skills persist, and time-context stays out of compression', async t => {
  const dir = tempDir(t, 'dsh-slim-layers-')
  const host = await createHost({
    slimConfig: { storageDir: dir, mode: 'standard', keepTimeContext: true, compressionRetries: 0, compressionRetryDelayMs: 1 },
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

  // The plugin appended its rule, catalog and time-context after the native user/runtime pair.
  const first = main[0].messages
  assert.deepEqual(first.map(item => item.role), ['system', 'user', 'user', 'user', 'user', 'user'])
  assert.equal(first[1].source.kind, 'user')
  assert.equal(textOf(first[1]), '第一轮问题。')
  assert.equal(first[2].source.kind, 'runtime-context')
  assert.match(textOf(first[2]), /RUNTIME-OLD-V1/)
  assert.deepEqual(first.slice(3).map(m => m.source.kind), ['agent-instructions', 'skill-catalog', 'time-context'])
  assert.match(textOf(first[3]), /RULE-BASELINE-V1/)
  assert.match(textOf(first[4]), /CATALOG-OLD-V1/)
  assert.match(textOf(first[5]), /LEGACY-CLOCK-OLD-V1/)

  // The live turn after loading the skill keeps the native tool call/result.
  const liveAfterSkill = main[1].messages
  assert.ok(liveAfterSkill.some(item => item.role === 'tool' && textOf(item).includes('UNIQUE-SKILL-BODY-ALPHA')))

  // Second turn: the previous snapshot stays at its native position; the new one follows the current input.
  const second = main[2].messages
  const texts = second.map(textOf)
  const find = needle => second.findIndex((item, index) => item.role !== 'system' && texts[index].includes(needle))
  const systemText = texts[0]
  assert.ok(systemText.includes('You are a test agent.'))
  assert.ok(systemText.includes('Slim context policy'))
  assert.equal(second.filter(item => item.role === 'system').length, 1)

  const rule1 = find('RULE-BASELINE-V1')
  const rule2 = find('RULE-UPDATE-V2')
  const priorRuntime = find('RUNTIME-OLD-V1')
  const runtime = find('RUNTIME-NEW-V2')
  const catalog = find('CATALOG-NEW-V2')
  const skill = find('UNIQUE-SKILL-BODY-ALPHA')
  const historyUser = find('[第 1 轮 · 工具调用 1 次]\n第一轮问题。')
  const historyAssistant = second.findIndex(item => item.role === 'assistant' && textOf(item) === '第一轮最终回答。')
  const memory = find('LAYER-MEMORY')
  const currentUser = second.findLastIndex(item => item.source?.kind === 'user')
  for (const [name, index] of Object.entries({ rule1, rule2, runtime, catalog, skill, historyUser, historyAssistant, memory, currentUser })) {
    assert.ok(index > 0, `${name} missing`)
  }
  const oldCatalog = find('CATALOG-OLD-V1')
  const oldClock = find('LEGACY-CLOCK-OLD-V1')
  const newClock = find('LEGACY-CLOCK-NEW-V2')
  assert.deepEqual(
    [historyUser, priorRuntime, rule1, oldCatalog, oldClock, skill, historyAssistant, memory, currentUser, runtime, rule2, catalog, newClock],
    [historyUser, priorRuntime, rule1, oldCatalog, oldClock, skill, historyAssistant, memory, currentUser, runtime, rule2, catalog, newClock].toSorted((a,b) => a-b),
    'native messages stay on their original side of each other, including injected updates and time-context')
  assert.deepEqual(second[priorRuntime], first[2], 'the carried snapshot retains original content and identity')
  assert.equal(second[runtime].source.kind, 'runtime-context')
  assert.match(texts[runtime], /replaces earlier versions/)
  assert.equal(second.filter(item => item.source?.kind === 'slim-memory').length, 1)
  assert.equal(texts[currentUser], '第二轮问题。')
  assert.equal(second[currentUser].source.kind, 'user')

  // Native time-context stays in place in main requests (standard mode) while
  // never leaking into compression requests.
  const oldTimeEvents = handle.agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source?.kind === 'time-context')
  assert.deepEqual(oldTimeEvents.map(event => textOf(event.data)), ['LEGACY-CLOCK-OLD-V1', 'LEGACY-CLOCK-NEW-V2'])
  assert.deepEqual(second.filter(m => m.source?.kind === 'time-context').map(textOf), ['LEGACY-CLOCK-OLD-V1', 'LEGACY-CLOCK-NEW-V2'])
  for (const { messages } of compressions) {
    assert.ok(messages.every(message => message.source?.kind !== 'time-context'))
    assert.doesNotMatch(messages.map(textOf).join('\n'), /LEGACY-CLOCK-(?:OLD-V1|NEW-V2)/)
  }
  assert.ok(oldCatalog >= 0 && oldCatalog < catalog, 'Slim does not guess that arbitrary plugin catalogs can overwrite one another')
  assert.equal(texts.filter(text => text.includes('UNIQUE-SKILL-BODY-ALPHA')).length, 1, 'projected skill body appears once at the original result position')
  assert.equal(texts.filter(text => text.includes('RULE-BASELINE-V1')).length, 1)
  assert.equal(texts.filter(text => text.includes('RULE-UPDATE-V2')).length, 1)
  assert.equal(texts.filter(text => text.includes('第一轮问题。')).length, 1, 'historical user text appears only in historical Q&A')
  assert.equal(second.filter(item => item.source?.kind === 'agent-instructions' || item.source?.kind === 'skill-catalog').length, 4)
  assert.equal(second.some(item => item.role === 'tool'), false, 'historical skill load tool result/args not retained as tool protocol')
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
  host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## 记忆\nPREFIX-TEST-MEMORY' })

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
  assert.match(textOf(calls[0].messages.at(-1)), /ENVIRONMENT-START/)
  assert.equal(textOf(calls[2].messages.at(-2)), 'probe:update')
  assert.match(textOf(calls[2].messages.at(-1)), /ENVIRONMENT-CHANGED/)
  assert.equal(textOf(calls[4].messages.at(-2)), 'probe:clear')
  const cleared = calls[4].messages.at(-1)
  assert.match(textOf(cleared), /Current runtime context: none/)
  assert.deepEqual(cleared.source.sections, [])

  // Cross-turn compression can drop both old snapshots, but must carry the
  // clear marker. The native host need not send another when still cleared.
  host.followup(handle.agent, 'Start the next round after the environment was cleared.')
  await handle.agent.whenIdle()
  const next = main().at(-1).messages
  assert.deepEqual(runtimeMessages(next), [cleared])
  assert.doesNotMatch(next.map(textOf).join('\n'), /ENVIRONMENT-(?:START|CHANGED)/)
  assert.match(next.map(textOf).join('\n'), /PREFIX-TEST-MEMORY/)
})

test('standard mode collapses compacted time-context to at most one latest hidden snapshot and keeps prefix stable', async t => {
  const dir = tempDir(t, 'dsh-slim-time-compact-')
  const host = await createHost({
    slimConfig: { storageDir: dir, mode: 'standard', keepTimeContext: true, compressionRetries: 0, compressionRetryDelayMs: 1 },
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    const isActive = options.messages[1]?.source?.kind === 'slim-active-compaction'
    return { kind: 'text', text: isActive ? '## Historical Summary\nCOMPACT-SUMMARY' : '## Memory\nAUTO-MEMORY' }
  }
  const message = (text, source) => host.createUserMessage({ content: [{ type: 'text', text }], source })
  host.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.step !== 1) return decision
    if ([1, 2, 3, 5].includes(payload.turn)) {
      return {
        ...decision,
        messages: [...decision.messages, message(`CLOCK-T${payload.turn}`, { kind: 'time-context', form: 'snapshot', sections: [] })],
      }
    }
    return decision
  })

  const sessionId = 'session-time-compact'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  for (let turn = 1; turn <= 3; turn += 1) {
    host.adapter.pending.push({ kind: 'text', text: `回复 ${turn}` })
    host.followup(handle.agent, `问题 ${turn}`)
    await handle.agent.whenIdle()
    await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === turn)
  }

  // Run /compact covering turns 1-3.
  await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)

  // Turn 4 (no new clock): only CLOCK-T3 from the compacted turns should remain, not T1/T2.
  host.adapter.pending.push({ kind: 'text', text: '回复 4' })
  host.followup(handle.agent, '问题 4')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === 4)

  // Turn 5 (new CLOCK-T5): CLOCK-T3 stays in place so the compacted prefix does not mutate.
  host.adapter.pending.push({ kind: 'text', text: '回复 5' })
  host.followup(handle.agent, '问题 5')
  await handle.agent.whenIdle()

  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  const turn4Msgs = main[3].messages
  const turn5Msgs = main[4].messages
  assert.deepEqual(turn4Msgs.filter(m => m.source?.kind === 'time-context').map(textOf), ['CLOCK-T3'])
  assert.deepEqual(turn5Msgs.filter(m => m.source?.kind === 'time-context').map(textOf), ['CLOCK-T3', 'CLOCK-T5'])
  // Prefix up through CLOCK-T3 is byte-identical between turn 4 and turn 5.
  const t3Index4 = turn4Msgs.findIndex(m => textOf(m) === 'CLOCK-T3')
  const t3Index5 = turn5Msgs.findIndex(m => textOf(m) === 'CLOCK-T3')
  assert.equal(t3Index4, t3Index5)
  assert.deepEqual(turn5Msgs.slice(0, t3Index5 + 1), turn4Msgs.slice(0, t3Index4 + 1))
  // Time-context never leaks into compression/compaction requests.
  for (const { messages } of compressions) {
    assert.ok(messages.every(m => m.source?.kind !== 'time-context'))
    assert.doesNotMatch(messages.map(textOf).join('\n'), /CLOCK-T\d/)
  }
})

test('ptc mode hides inherited or legacy time-context from both main requests and compression', async t => {
  const dir = tempDir(t, 'dsh-slim-time-ptc-')
  const host = await createHost({
    slimConfig: { storageDir: dir, mode: 'ptc', keepTimeContext: false, compressionRetries: 0, compressionRetryDelayMs: 1 },
  })
  t.after(async () => { await host.dispose() })
  const compressions = []
  host.adapter.compressionHandler = async (options) => {
    compressions.push(options)
    return { kind: 'text', text: '## Memory\nPTC-MEMORY' }
  }
  const message = (text, source) => host.createUserMessage({ content: [{ type: 'text', text }], source })
  host.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.step !== 1) return decision
    return {
      ...decision,
      messages: [...decision.messages, message(`PTC-CLOCK-T${payload.turn}`, { kind: 'time-context', form: 'snapshot', sections: [] })],
    }
  })

  const sessionId = 'session-time-ptc'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: 'PTC 回复 1' })
  host.followup(handle.agent, 'PTC 问题 1')
  await handle.agent.whenIdle()
  await host.waitMemory(sessionId, memory => memory?.coversThroughTurn === 1)

  host.adapter.pending.push({ kind: 'text', text: 'PTC 回复 2' })
  host.followup(handle.agent, 'PTC 问题 2')
  await handle.agent.whenIdle()

  const main = host.adapter.calls.filter(call => call.purpose !== 'compaction')
  for (const call of main) {
    assert.equal(call.messages.some(m => m.source?.kind === 'time-context'), false)
    assert.doesNotMatch(call.messages.map(textOf).join('\n'), /PTC-CLOCK-T\d/)
  }
  for (const { messages } of compressions) {
    assert.equal(messages.some(m => m.source?.kind === 'time-context'), false)
  }
})
