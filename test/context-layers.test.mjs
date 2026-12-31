import assert from 'node:assert/strict'
import test from 'node:test'
import { createHost, tempDir } from './helpers/host.mjs'
import { buildSlimMessages, mainMessagesForRound } from '../src/context.js'
import { captureEffective } from '../src/effective.js'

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

      // Turn 2: System -> Baseline Rules (V1 only) -> Initial Catalog -> Latest Runtime (V2 only)
      // -> Turn 1 Q&A -> Memory -> Current User. Later rule/catalog updates and skill bodies
      // belong to their turn and are NOT hoisted into the header once that turn is slimmed.
      const second = main[2].messages
      const texts2 = second.map(textOf)
      const find2 = needle => second.findIndex((item, index) => item.role !== 'system' && texts2[index].includes(needle))
      assert.equal(second[0].role, 'system')
      assert.ok(texts2[0].includes('Slim context policy'))
      assert.equal(second.filter(item => item.role === 'system').length, 1)

      // Turn 2 is the turn where RULE-UPDATE-V2 / CATALOG-NEW-V2 were injected,
      // so they stay native at the end of Turn 2's live input (not in header),
      // while Turn 1's skill body is already omitted from slimmed Turn 1.
      const rule1 = find2('RULE-BASELINE-V1')
      const oldCatalog = find2('CATALOG-OLD-V1')
      const runtime = find2('RUNTIME-NEW-V2')
      const historyUser = find2('[第 1 轮 · 工具调用 1 次]\n第一轮问题（提到 2026-04-12 下午三点）。')
      const historyAssistant = second.findIndex(item => item.role === 'assistant' && textOf(item) === '第一轮最终回答。')
      const memory = find2('LAYER-MEMORY')
      const currentUser = second.findLastIndex(item => item.source?.kind === 'user' && textOf(item) === '第二轮问题。')
      const rule2 = find2('RULE-UPDATE-V2')
      const catalog2 = find2('CATALOG-NEW-V2')
      const order2 = [0, rule1, oldCatalog, runtime, historyUser, historyAssistant, memory, currentUser, rule2, catalog2]
      assert.ok(order2.every(i => i >= 0), `missing layer in turn 2: ${JSON.stringify(order2)}`)
      assert.deepEqual(order2, order2.toSorted((a, b) => a - b))
      assert.equal(find2('UNIQUE-SKILL-BODY-ALPHA'), -1, 'loaded skill body not retained after round slims')
      assert.equal(second.filter(m => m.source?.kind === 'runtime-context').length, 1, 'only latest runtime snapshot carries into header layer')
      assert.doesNotMatch(texts2.join('\n'), /RUNTIME-OLD-V1/)
      assert.equal(texts2[currentUser], '第二轮问题。')
      assert.equal(second.some(item => item.role === 'tool'), false, 'historical skill load tool protocol not retained')

      // Turn 4 (after /compact of turns 1-2 + Turn 3 Q&A + Turn 3 memory):
      // System -> Baseline Rules -> Initial Catalog -> Latest Runtime (V4) -> Compaction Summary -> Turn 3 Q&A -> Memory -> Turn 4 User.
      const fourth = main[4].messages
      const texts4 = fourth.map(textOf)
      const find4 = needle => fourth.findIndex((item, index) => item.role !== 'system' && texts4[index].includes(needle))
      const fRule1 = find4('RULE-BASELINE-V1')
      const fCat1 = find4('CATALOG-OLD-V1')
      const fRuntime = find4('RUNTIME-NEW-V4')
      const fCompact = find4('LAYER-COMPACT-SUMMARY')
      const fHist3User = find4('[第 3 轮 · 工具调用 0 次]\n第三轮问题。')
      const fHist3Asst = fourth.findIndex(item => item.role === 'assistant' && textOf(item) === '第三轮最终回答。')
      const fMem = find4('LAYER-MEMORY')
      const fCurUser = fourth.findLastIndex(item => item.source?.kind === 'user')
      const order4 = [0, fRule1, fCat1, fRuntime, fCompact, fHist3User, fHist3Asst, fMem, fCurUser]
      assert.ok(order4.every(i => i >= 0), `missing layer in turn 4: ${JSON.stringify(order4)}`)
      assert.deepEqual(order4, order4.toSorted((a, b) => a - b))
      assert.equal(find4('RULE-UPDATE-V2'), -1)
      assert.equal(find4('CATALOG-NEW-V2'), -1)
      assert.equal(find4('UNIQUE-SKILL-BODY-ALPHA'), -1)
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

  // On the next turn, only the clear marker is placed in the header layer
  // (before historical Q&A and working memory); old snapshots are dropped.
  host.followup(handle.agent, 'Start the next round after the environment was cleared.')
  await handle.agent.whenIdle()
  const next = main().at(-1).messages
  // Initial runtime snapshot is from pre-dialogue; mid-turn update/clear of Turn 1
  // belong to Turn 1 and drop with it, leaving only the latest header snapshot.
  assert.deepEqual(runtimeMessages(next), [cleared])
  assert.doesNotMatch(next.map(textOf).join('\n'), /ENVIRONMENT-(?:START|CHANGED)/)
  const rtIdx = next.findIndex(m => m.source?.kind === 'runtime-context')
  const histIdx = next.findIndex(m => textOf(m).includes('Run the four synthetic tool calls.'))
  const memIdx = next.findIndex(m => m.source?.kind === 'slim-memory')
  const userIdx = next.findLastIndex(m => m.source?.kind === 'user')
  assert.ok(rtIdx > 0 && rtIdx < histIdx && histIdx < memIdx && memIdx < userIdx)
})

function buildSyntheticSession(turnSpecs, { openTurn = null, interTurnMessages = [], replacements = [] } = {}) {
  const events = []
  const surfaceNodes = []
  const turnEndSeq = new Map()
  const append = (type, data, { surface = false, surfaceOp = 'append' } = {}) => {
    const seq = events.length
    const event = { seq, type, data }
    if (surface) {
      event.surfaceOp = surfaceOp
      surfaceNodes.push(seq)
    }
    events.push(event)
    return seq
  }

  for (const spec of turnSpecs) {
    append('turn/start', { turn: spec.turn })
    if (spec.preUserMessages) {
      for (const msg of spec.preUserMessages) {
        const type = msg.role === 'developer' ? 'developer/message' : msg.role === 'system' ? 'system/message' : 'user/message'
        const payload = msg.role === 'user' ? msg : { turn: spec.turn, step: 1, message: msg }
        append(type, payload, { surface: true })
      }
    }
    append('user/message', {
      role: 'user',
      id: `u-${spec.turn}`,
      source: { kind: 'user' },
      content: [{ type: 'text', text: spec.user }],
    }, { surface: true })
    if (spec.tool) {
      const callId = `c-${spec.turn}`
      append('assistant/message', {
        turn: spec.turn,
        step: 1,
        message: {
          role: 'assistant',
          id: `a-call-${spec.turn}`,
          content: [{ type: 'tool-call', id: callId, name: spec.tool.name, arguments: JSON.stringify(spec.tool.args ?? {}) }],
        },
      }, { surface: true })
      append('tool/call', { turn: spec.turn, step: 1, callId, name: spec.tool.name, arguments: JSON.stringify(spec.tool.args ?? {}) })
      append('tool/result', {
        turn: spec.turn,
        step: 1,
        message: {
          role: 'tool',
          id: `tr-${spec.turn}`,
          toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: spec.tool.result }],
        },
      }, { surface: true })
    }
    if (spec.assistant !== null && spec.assistant !== undefined) {
      append('assistant/message', {
        turn: spec.turn,
        step: spec.tool ? 2 : 1,
        message: {
          role: 'assistant',
          id: `a-${spec.turn}`,
          content: [{ type: 'text', text: spec.assistant }],
        },
      }, { surface: true })
    }
    if (spec.postMessages) {
      for (const msg of spec.postMessages) {
        const type = msg.role === 'developer' ? 'developer/message' : msg.role === 'system' ? 'system/message' : 'user/message'
        const payload = msg.role === 'user' ? msg : { turn: spec.turn, step: 1, message: msg }
        append(type, payload, { surface: true })
      }
    }
    const endSeq = append('turn/end', { turn: spec.turn, reason: spec.endReason ?? { kind: 'completed' } })
    turnEndSeq.set(spec.turn, endSeq)

    for (const extra of interTurnMessages.filter(item => item.afterTurn === spec.turn)) {
      const type = extra.message.role === 'developer' ? 'developer/message' : extra.message.role === 'system' ? 'system/message' : 'user/message'
      const payload = extra.message.role === 'user' ? extra.message : { step: 1, message: extra.message }
      append(type, payload, { surface: true })
    }
  }

  for (const rep of replacements) {
    const oldSeq = events.findIndex(e => (e.data?.id ?? e.data?.message?.id) === rep.targetId)
    if (oldSeq < 0) throw new Error(`missing replacement target ${rep.targetId}`)
    const nodeIdx = surfaceNodes.indexOf(oldSeq)
    if (nodeIdx < 0) throw new Error(`target ${rep.targetId} not on surface`)
    const seq = events.length
    const type = rep.message.role === 'developer' ? 'developer/message' : rep.message.role === 'system' ? 'system/message' : 'user/message'
    const payload = rep.message.role === 'user' ? rep.message : { step: 1, message: rep.message }
    events.push({ seq, type, surfaceOp: { op: 'replace', startSeq: oldSeq, endSeq: oldSeq }, data: payload })
    surfaceNodes[nodeIdx] = seq
  }

  if (openTurn) {
    append('turn/start', { turn: openTurn.turn })
    if (openTurn.runtime) {
      append('user/message', {
        role: 'user',
        id: `rt-${openTurn.turn}`,
        source: { kind: 'runtime-context', sections: [] },
        content: [{ type: 'text', text: openTurn.runtime }],
      }, { surface: true })
    }
    append('user/message', {
      role: 'user',
      id: `u-${openTurn.turn}`,
      source: { kind: 'user' },
      content: [{ type: 'text', text: openTurn.user }],
    }, { surface: true })
  }

  const session = {
    id: 'session-mem-pos',
    surface: { nodes: surfaceNodes },
    snapshotEvents: () => events,
    deriveEventMessage: e => e.type === 'user/message' ? e.data : e.data?.message ?? null,
  }
  const view = captureEffective(session, 'run_code')
  return { view, turnEndSeq, sessionId: session.id }
}

const findText = (messages, needle) => messages.findIndex(m => textOf(m).includes(needle))
const assertSingleMemory = (messages, label) => {
  assert.equal(messages.filter(m => m.source?.kind === 'slim-memory').length, 1, `${label}: expected exactly one slim-memory`)
}

test('working memory sits immediately after covered turns across delay=0, delay=1, delay=3, lagging, and abnormal cases', () => {
  const mkTurn = (turn, extra = {}) => ({
    turn,
    user: `USER-T${turn}`,
    assistant: `ASST-T${turn}`,
    tool: { name: 'echo', args: { turn }, result: `TOOL-RES-T${turn}` },
    ...extra,
  })

  // 1) delay=0, all closed turns covered: runtime -> covered -> memory -> open turn
  {
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [mkTurn(1), mkTurn(2)],
      { openTurn: { turn: 3, runtime: 'RT-T3', user: 'OPEN-T3' } },
    )
    const state = {
      compressionDelayTurns: 0,
      memory: { coversThroughTurn: 2, coversThroughSeq: turnEndSeq.get(2), summary: 'MEM-THROUGH-2' },
    }
    for (const mode of ['ptc', 'standard']) {
      const msgs = buildSlimMessages({ view, state, sessionId, mode })
      assertSingleMemory(msgs, `delay=0 mode=${mode}`)
      const idx = [findText(msgs, 'RT-T3'), findText(msgs, 'USER-T1'), findText(msgs, 'USER-T2'), findText(msgs, 'MEM-THROUGH-2'), findText(msgs, 'OPEN-T3')]
      assert.ok(idx.every(i => i >= 0), `mode=${mode} missing: ${JSON.stringify(idx)}`)
      assert.deepEqual(idx, idx.toSorted((a, b) => a - b))
      assert.doesNotMatch(textOf(msgs[idx[3]]), /尚未纳入/)
    }
  }

  // 2) delay=1 and delay=3 for both ptc and standard
  for (const delay of [1, 3]) {
    const totalClosed = delay + 2
    const coveredTurn = 2
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      Array.from({ length: totalClosed }, (_, i) => mkTurn(i + 1)),
      { openTurn: { turn: totalClosed + 1, runtime: 'RT-OPEN', user: 'OPEN-Q' } },
    )
    const state = {
      compressionDelayTurns: delay,
      memory: { coversThroughTurn: coveredTurn, coversThroughSeq: turnEndSeq.get(coveredTurn), summary: `MEM-THROUGH-${coveredTurn}` },
    }
    for (const mode of ['ptc', 'standard']) {
      const msgs = buildSlimMessages({ view, state, sessionId, mode })
      assertSingleMemory(msgs, `delay=${delay} mode=${mode}`)
      const iRt = findText(msgs, 'RT-OPEN')
      const iT1 = findText(msgs, '[第 1 轮 · 工具调用 1 次]')
      const iT2 = findText(msgs, '[第 2 轮 · 工具调用 1 次]')
      const iMem = findText(msgs, `MEM-THROUGH-${coveredTurn}`)
      const iFirstDeferredUser = findText(msgs, `USER-T${coveredTurn + 1}`)
      const iFirstDeferredTool = findText(msgs, `TOOL-RES-T${coveredTurn + 1}`)
      const iLastDeferredTool = findText(msgs, `TOOL-RES-T${totalClosed}`)
      const iOpen = findText(msgs, 'OPEN-Q')
      const seq = [iRt, iT1, iT2, iMem, iFirstDeferredUser, iFirstDeferredTool, iLastDeferredTool, iOpen]
      assert.ok(seq.every(i => i >= 0), `delay=${delay} mode=${mode} missing: ${JSON.stringify(seq)}`)
      assert.deepEqual(seq, seq.toSorted((a, b) => a - b), `delay=${delay} mode=${mode} wrong order`)
      // Covered turns stay stripped (no tool results), deferred turns keep raw tool results.
      assert.equal(findText(msgs, 'TOOL-RES-T1'), -1)
      assert.equal(findText(msgs, 'TOOL-RES-T2'), -1)
      assert.doesNotMatch(textOf(msgs[iMem]), /尚未纳入/)
    }
  }

  // 3) Trailing abnormal turns (with delay=0 and delay=2) AND earlier bundled abnormal turn
  for (const delay of [0, 2]) {
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [
        mkTurn(1, { endReason: { kind: 'aborted', reason: { kind: 'user' } } }),
        mkTurn(2), // bundled unit [1, 2] -> covered by memory
        mkTurn(3, { endReason: { kind: 'aborted', reason: { kind: 'user' } } }), // trailing abnormal
        mkTurn(4, { assistant: null, endReason: { kind: 'error', error: { code: 'NETWORK' } } }), // trailing abnormal with no reply
      ],
      { openTurn: { turn: 5, runtime: 'RT-T5', user: 'OPEN-T5' } },
    )
    const state = {
      compressionDelayTurns: delay,
      memory: { coversThroughTurn: 2, coversThroughSeq: turnEndSeq.get(2), summary: 'MEM-UNIT-1-2' },
    }
    for (const mode of ['ptc', 'standard']) {
      const msgs = buildSlimMessages({ view, state, sessionId, mode })
      assertSingleMemory(msgs, `abnormal delay=${delay} mode=${mode}`)
      const seq = [
        findText(msgs, 'RT-T5'),
        findText(msgs, 'USER-T1'),
        findText(msgs, '[Slim 第 1 轮状态]'),
        findText(msgs, 'USER-T2'),
        findText(msgs, 'MEM-UNIT-1-2'),
        findText(msgs, 'USER-T3'),
        findText(msgs, '[Slim 第 3 轮状态]'),
        findText(msgs, 'USER-T4'),
        findText(msgs, '[Slim 第 4 轮状态]'),
        findText(msgs, 'OPEN-T5'),
      ]
      assert.ok(seq.every(i => i >= 0), `delay=${delay} mode=${mode} missing: ${JSON.stringify(seq)}`)
      assert.deepEqual(seq, seq.toSorted((a, b) => a - b))
    }
  }

  // 4) Lagging/failed compression: delay=0, T1-T2 covered, T3-T4 uncovered stripped Q&A
  {
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [mkTurn(1), mkTurn(2), mkTurn(3), mkTurn(4)],
      { openTurn: { turn: 5, runtime: 'RT-T5', user: 'OPEN-T5' } },
    )
    const state = {
      compressionDelayTurns: 0,
      memory: { coversThroughTurn: 2, coversThroughSeq: turnEndSeq.get(2), summary: 'MEM-T2-LAG' },
    }
    const msgs = buildSlimMessages({ view, state, sessionId, mode: 'standard' })
    assertSingleMemory(msgs, 'lagging')
    const iMem = findText(msgs, 'MEM-T2-LAG')
    const seq = [
      findText(msgs, 'RT-T5'),
      findText(msgs, '[第 1 轮 · 工具调用 1 次]'),
      findText(msgs, '[第 2 轮 · 工具调用 1 次]'),
      iMem,
      findText(msgs, '[第 3 轮 · 工具调用 1 次]'),
      findText(msgs, '[第 4 轮 · 工具调用 1 次]'),
      findText(msgs, 'OPEN-T5'),
    ]
    assert.ok(seq.every(i => i >= 0), `missing: ${JSON.stringify(seq)}`)
    assert.deepEqual(seq, seq.toSorted((a, b) => a - b))
    assert.match(textOf(msgs[iMem]), /从第 3 轮起有尚未纳入这份记忆的有效记录/)
  }

  // 5) Partial /compact segments around memory.coversThroughSeq
  {
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [mkTurn(1), mkTurn(2), mkTurn(3), mkTurn(4), mkTurn(5), mkTurn(6), mkTurn(7)],
      { openTurn: { turn: 8, runtime: 'RT-T8', user: 'OPEN-T8' } },
    )
    // Segment ending at/before memory (T2-T3, T3-T4) -> BEFORE memory.
    const stateBefore = {
      compressionDelayTurns: 0,
      memory: { coversThroughTurn: 4, coversThroughSeq: turnEndSeq.get(4), summary: 'MEM-T4' },
      compactions: [
        { id: 'seg-23', mode: 'partial', startTurn: 2, endTurn: 3, startSeq: turnEndSeq.get(2), endSeq: turnEndSeq.get(3), roundEndSeqs: [turnEndSeq.get(2), turnEndSeq.get(3)], turnNumbers: [2, 3], summary: 'SUM-2-3' },
        { id: 'seg-4', mode: 'partial', startTurn: 4, endTurn: 4, startSeq: turnEndSeq.get(4), endSeq: turnEndSeq.get(4), roundEndSeqs: [turnEndSeq.get(4)], turnNumbers: [4], summary: 'SUM-4' },
        { id: 'seg-67', mode: 'partial', startTurn: 6, endTurn: 7, startSeq: turnEndSeq.get(6), endSeq: turnEndSeq.get(7), roundEndSeqs: [turnEndSeq.get(6), turnEndSeq.get(7)], turnNumbers: [6, 7], summary: 'SUM-6-7' },
      ],
    }
    const msgsBefore = buildSlimMessages({ view, state: stateBefore, sessionId, mode: 'standard' })
    const seqBefore = [
      findText(msgsBefore, 'RT-T8'),
      findText(msgsBefore, 'USER-T1'),
      findText(msgsBefore, 'SUM-2-3'),
      findText(msgsBefore, 'SUM-4'),
      findText(msgsBefore, 'MEM-T4'),
      findText(msgsBefore, 'USER-T5'),
      findText(msgsBefore, 'SUM-6-7'),
      findText(msgsBefore, 'OPEN-T8'),
    ]
    assert.ok(seqBefore.every(i => i >= 0), `seg-before missing: ${JSON.stringify(seqBefore)}`)
    assert.deepEqual(seqBefore, seqBefore.toSorted((a, b) => a - b))

    // Segment crossing memory.coversThroughSeq (T4-T5 when memory covers T4) -> memory BEFORE SUM-4-5.
    const stateCross = {
      compressionDelayTurns: 0,
      memory: { coversThroughTurn: 4, coversThroughSeq: turnEndSeq.get(4), summary: 'MEM-T4' },
      compactions: [
        { id: 'seg-45', mode: 'partial', startTurn: 4, endTurn: 5, startSeq: turnEndSeq.get(4), endSeq: turnEndSeq.get(5), roundEndSeqs: [turnEndSeq.get(4), turnEndSeq.get(5)], turnNumbers: [4, 5], summary: 'SUM-4-5' },
      ],
    }
    const msgsCross = buildSlimMessages({ view, state: stateCross, sessionId, mode: 'standard' })
    assertSingleMemory(msgsCross, 'seg-cross')
    const seqCross = [
      findText(msgsCross, 'RT-T8'),
      findText(msgsCross, 'USER-T3'),
      findText(msgsCross, 'MEM-T4'),
      findText(msgsCross, 'SUM-4-5'),
      findText(msgsCross, 'USER-T6'),
    ]
    assert.ok(seqCross.every(i => i >= 0), `seg-cross missing: ${JSON.stringify(seqCross)}`)
    assert.deepEqual(seqCross, seqCross.toSorted((a, b) => a - b))
    assert.equal(findText(msgsCross, 'USER-T4'), -1)
    assert.equal(findText(msgsCross, 'USER-T5'), -1)
  }

  // 6) Pressure archive crossing memory.coversThroughSeq (T1-T5 archived, memory covers T3)
  {
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [mkTurn(1), mkTurn(2), mkTurn(3), mkTurn(4), mkTurn(5), mkTurn(6)],
      { openTurn: { turn: 7, runtime: 'RT-T7', user: 'OPEN-T7' } },
    )
    const state = {
      compressionDelayTurns: 0,
      archive: { throughTurn: 5, throughSeq: turnEndSeq.get(5) },
      memory: { coversThroughTurn: 3, coversThroughSeq: turnEndSeq.get(3), summary: 'MEM-T3' },
    }
    const msgs = buildSlimMessages({ view, state, sessionId, mode: 'standard' })
    const seq = [
      findText(msgs, 'RT-T7'),
      findText(msgs, '第 1–5 轮'),
      findText(msgs, 'MEM-T3'),
      findText(msgs, 'USER-T6'),
      findText(msgs, 'OPEN-T7'),
    ]
    assert.ok(seq.every(i => i >= 0), `archive-cross missing: ${JSON.stringify(seq)}`)
    assert.deepEqual(seq, seq.toSorted((a, b) => a - b))
  }

  // 7) Inter-turn & in-place replaced non-dialogue plugin messages (including exact boundary & turn=undefined)
  {
    const devMsg = (id, text) => ({ role: 'developer', id, content: [{ type: 'text', text }] })
    const { view, turnEndSeq, sessionId } = buildSyntheticSession(
      [
        mkTurn(1, { postMessages: [devMsg('plug-in-t1', 'PLUGIN-T1-OLD')] }),
        mkTurn(2, { postMessages: [devMsg('plug-in-t2', 'PLUGIN-T2-OLD')] }),
        mkTurn(3, { preUserMessages: [devMsg('plug-in-t3', 'PLUGIN-T3')] }),
      ],
      {
        interTurnMessages: [
          { afterTurn: 1, message: devMsg('plug-inter-12', 'PLUGIN-INTER-12-OLD') },
          { afterTurn: 2, message: devMsg('plug-after-t2', 'PLUGIN-AFTER-T2') },
        ],
        replacements: [
          { targetId: 'plug-in-t1', message: devMsg('plug-in-t1-v2', 'PLUGIN-T1-REPLACED') },
          { targetId: 'plug-inter-12', message: devMsg('plug-inter-12-v2', 'PLUGIN-INTER-12-REPLACED') },
          { targetId: 'plug-in-t2', message: devMsg('plug-in-t2-v2', 'PLUGIN-T2-REPLACED') },
        ],
        openTurn: { turn: 4, runtime: 'RT-T4', user: 'OPEN-T4' },
      },
    )
    const state = {
      compressionDelayTurns: 1,
      memory: { coversThroughTurn: 2, coversThroughSeq: turnEndSeq.get(2), summary: 'MEM-T2-PLUG' },
    }
    for (const mode of ['ptc', 'standard']) {
      const msgs = buildSlimMessages({ view, state, sessionId, mode })
      assertSingleMemory(msgs, `plugin-msg mode=${mode}`)
      const seq = [
        findText(msgs, 'RT-T4'),
        findText(msgs, 'USER-T1'),
        findText(msgs, 'PLUGIN-T1-REPLACED'),
        findText(msgs, 'PLUGIN-INTER-12-REPLACED'),
        findText(msgs, 'USER-T2'),
        findText(msgs, 'PLUGIN-T2-REPLACED'),
        findText(msgs, 'MEM-T2-PLUG'),
        findText(msgs, 'PLUGIN-AFTER-T2'),
        findText(msgs, 'PLUGIN-T3'),
        findText(msgs, 'USER-T3'),
      ]
      assert.ok(seq.every(i => i >= 0), `plugin-msg mode=${mode} missing: ${JSON.stringify(seq)}`)
      assert.deepEqual(seq, seq.toSorted((a, b) => a - b))
    }
  }
})

test('delay=2 keeps covered turns, memory, and prior deferred turns prefix-identical across an aborted turn', async t => {
  const dir = tempDir(t, 'dsh-slim-prefix-delay-')
  const host = await createHost({
    slimConfig: { storageDir: dir, mode: 'standard', compressionDelayTurns: 2, compressionRetries: 0, compressionRetryDelayMs: 1 },
    extraTools: [{
      name: 'lookup_item',
      description: 'Lookup item',
      parameters: { key: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `ITEM-VAL:${args.key}` },
    }],
  })
  t.after(async () => { await host.dispose() })
  let compCalls = 0
  host.adapter.compressionHandler = async () => {
    compCalls += 1
    return { kind: 'text', text: `## Memory\nDELAY-MEM-${compCalls}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-prefix-delay-2', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  const runToolTurn = async (n) => {
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ name: 'lookup_item', args: { key: `k${n}` }, id: `li-${n}` }] },
      { kind: 'text', text: `DONE-T${n}` },
    )
    host.followup(handle.agent, `ASK-T${n}`)
    await handle.agent.whenIdle()
  }

  // T1, T2, T3 -> after T3 completes, T1 compresses (delay=2 leaves T2, T3 deferred).
  await runToolTurn(1)
  await runToolTurn(2)
  await runToolTurn(3)
  await host.waitMemory('session-prefix-delay-2', memory => memory?.coversThroughTurn === 1)

  // T4 completes with a tool call -> after T4 completes, T2 compresses (delay=2 leaves T3, T4 deferred).
  const mainBeforeT4 = host.adapter.calls.filter(c => c.purpose !== 'compaction').length
  await runToolTurn(4)
  // Check T4's first main call: T1 -> DELAY-MEM-1 -> T2 (full) -> T3 (full) -> T4.
  const t4First = host.adapter.calls.filter(c => c.purpose !== 'compaction')[mainBeforeT4].messages
  assertSingleMemory(t4First, 't4First')
  const t4Order = [
    findText(t4First, '[第 1 轮 · 工具调用 1 次]'),
    findText(t4First, 'DELAY-MEM-1'),
    findText(t4First, 'ITEM-VAL:k2'),
    findText(t4First, 'ITEM-VAL:k3'),
    findText(t4First, 'ASK-T4'),
  ]
  assert.ok(t4Order.every(i => i >= 0), `t4Order missing: ${JSON.stringify(t4Order)}`)
  assert.deepEqual(t4Order, t4Order.toSorted((a, b) => a - b))
  assert.equal(findText(t4First, 'ITEM-VAL:k1'), -1)

  // Now run a real aborted trailing turn T5 (no compression advances).
  const runAbortedTurn = async (text) => {
    const before = host.adapter.calls.filter(c => c.purpose !== 'compaction').length
    host.adapter.pending.push({ hang: true })
    host.followup(handle.agent, text)
    await waitFor(() => host.adapter.calls.filter(c => c.purpose !== 'compaction').length > before)
    handle.agent.cancel({ kind: 'user' })
    await handle.agent.whenIdle()
  }
  await runAbortedTurn('ASK-T5-ABORTED')

  // T6 starts: T1 -> T2 (now compressed after T4 completed) -> memory covers T2 -> T3 -> T4 -> T5 aborted.
  await waitFor(() => compCalls === 2)
  await host.waitMemory('session-prefix-delay-2', memory => memory?.coversThroughTurn === 2)
  const beforeT6 = host.adapter.calls.filter(c => c.purpose !== 'compaction').length
  host.adapter.pending.push({ kind: 'text', text: 'DONE-T6' })
  host.followup(handle.agent, 'ASK-T6')
  await handle.agent.whenIdle()
  const t6First = host.adapter.calls.filter(c => c.purpose !== 'compaction')[beforeT6].messages
  assertSingleMemory(t6First, 't6First')
  const t6Order = [
    findText(t6First, '[第 1 轮 · 工具调用 1 次]'),
    findText(t6First, '[第 2 轮 · 工具调用 1 次]'),
    findText(t6First, 'DELAY-MEM-2'),
    findText(t6First, 'ITEM-VAL:k3'),
    findText(t6First, 'ITEM-VAL:k4'),
    findText(t6First, 'ASK-T5-ABORTED'),
    findText(t6First, '[Slim 第 5 轮状态]'),
    findText(t6First, 'ASK-T6'),
  ]
  assert.ok(t6Order.every(i => i >= 0), `t6Order missing: ${JSON.stringify(t6Order)}`)
  assert.deepEqual(t6Order, t6Order.toSorted((a, b) => a - b))
  assert.equal(findText(t6First, 'ITEM-VAL:k1'), -1)
  assert.equal(findText(t6First, 'ITEM-VAL:k2'), -1)

  // After T6 completes, unit [T3] compresses (delay=2 leaves units [T4] and [T5-aborted, T6]).
  await waitFor(() => compCalls === 3)
  await host.waitMemory('session-prefix-delay-2', memory => memory?.coversThroughTurn === 3)

  // Now run T7 and abort it; capture T7's first main call to compare its prefix with T8's first main call.
  const beforeT7 = host.adapter.calls.filter(c => c.purpose !== 'compaction').length
  await runAbortedTurn('ASK-T7-ABORTED')
  const t7First = host.adapter.calls.filter(c => c.purpose !== 'compaction')[beforeT7].messages
  assertSingleMemory(t7First, 't7First')
  const t7Order = [
    findText(t7First, '[第 1 轮 · 工具调用 1 次]'),
    findText(t7First, '[第 2 轮 · 工具调用 1 次]'),
    findText(t7First, '[第 3 轮 · 工具调用 1 次]'),
    findText(t7First, 'DELAY-MEM-3'),
    findText(t7First, 'ITEM-VAL:k4'),
    findText(t7First, 'ASK-T5-ABORTED'),
    findText(t7First, '[Slim 第 5 轮状态]'),
    findText(t7First, 'ASK-T6'),
    findText(t7First, 'ASK-T7-ABORTED'),
  ]
  assert.ok(t7Order.every(i => i >= 0), `t7Order missing: ${JSON.stringify(t7Order)}`)
  assert.deepEqual(t7Order, t7Order.toSorted((a, b) => a - b))
  assert.equal(findText(t7First, 'ITEM-VAL:k1'), -1)
  assert.equal(findText(t7First, 'ITEM-VAL:k2'), -1)
  assert.equal(findText(t7First, 'ITEM-VAL:k3'), -1)

  const beforeT8 = host.adapter.calls.filter(c => c.purpose !== 'compaction').length
  host.adapter.pending.push({ kind: 'text', text: 'DONE-T8' })
  host.followup(handle.agent, 'ASK-T8')
  await handle.agent.whenIdle()
  const t8First = host.adapter.calls.filter(c => c.purpose !== 'compaction')[beforeT8].messages
  assertSingleMemory(t8First, 't8First')
  // Aborting T7 must not advance compression or shift memory/deferred prefix before T7.
  const t7MemIdx = findText(t7First, 'DELAY-MEM-3')
  const t7PrefixEnd = findText(t7First, 'DONE-T6')
  assert.ok(t7MemIdx > 0 && t7PrefixEnd > t7MemIdx)
  assert.deepEqual(t8First.slice(0, t7PrefixEnd + 1), t7First.slice(0, t7PrefixEnd + 1))
  assert.ok(findText(t8First, 'ASK-T7-ABORTED') > t7PrefixEnd)
  assert.ok(findText(t8First, '[Slim 第 7 轮状态]') > findText(t8First, 'ASK-T7-ABORTED'))
})

test('delay=1 keeps Turn 1 full request prefix byte-identical into Turn 2 when runtime context is unchanged', async t => {
  const dir = tempDir(t, 'dsh-slim-runtime-delay1-')
  const host = await createHost({
    slimConfig: { storageDir: dir, mode: 'standard', compressionDelayTurns: 1, compressionRetries: 0 },
    includeRuntimeContext: true,
    extraTools: [{
      name: 'lookup_item',
      description: 'Lookup item',
      parameters: { key: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `ITEM-VAL:${args.key}` },
    }],
  })
  t.after(async () => { await host.dispose() })
  host.ctx.systemPrompt.context({ name: 'test-runtime', order: 100, text: () => 'STATIC-ENV-V1', interpolate: false })
  host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## Memory\nSHOULD-NOT-RUN-YET' })

  const handle = await host.ctx.agents.create({ sessionId: 'session-runtime-delay1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'lookup_item', args: { key: 'a1' }, id: 'call-1' }] },
    { kind: 'text', text: 'TURN-1-FINAL' },
  )
  host.followup(handle.agent, 'TURN-1-QUESTION')
  await handle.agent.whenIdle()

  host.adapter.pending.push({ kind: 'text', text: 'TURN-2-FINAL' })
  host.followup(handle.agent, 'TURN-2-QUESTION')
  await handle.agent.whenIdle()

  const main = host.adapter.calls.filter(c => c.purpose !== 'compaction')
  assert.equal(main.length, 3)
  const turn1Last = main[1].messages
  const turn2First = main[2].messages
  // Turn 2 Step 1 must preserve Turn 1's entire prefix (including runtime-context in place before Turn 1).
  assert.deepEqual(turn2First.slice(0, turn1Last.length), turn1Last)
  assert.equal(textOf(turn2First[turn1Last.length]), 'TURN-1-FINAL')
  assert.equal(textOf(turn2First[turn1Last.length + 1]), 'TURN-2-QUESTION')
})

test('dsh-rewind empty placeholder is filtered from main requests while literal user text stays intact', () => {
  const { view, sessionId } = buildSyntheticSession(
    [
      {
        turn: 1,
        preUserMessages: [{
          role: 'user',
          id: 'rewind-placeholder-1',
          source: { kind: 'dsh-rewind' },
          content: [{ type: 'text', text: '(empty message)' }],
        }],
        user: 'REAL-Q1',
        assistant: 'REAL-A1',
      },
      {
        turn: 2,
        user: '(empty message)',
        assistant: 'REAL-A2',
      },
    ],
    { openTurn: { turn: 3, user: 'OPEN-Q3' } },
  )

  for (const mode of ['ptc', 'standard']) {
    const msgs = buildSlimMessages({ view, state: { compressionDelayTurns: 0 }, sessionId, mode })
    assert.equal(msgs.some(m => m.source?.kind === 'dsh-rewind'), false, `mode=${mode}: dsh-rewind placeholder must be filtered`)
    assert.equal(msgs.some(m => m.id === 'rewind-placeholder-1'), false)
    assert.ok(msgs.some(m => m.source?.kind === 'user' && textOf(m).includes('(empty message)')), `mode=${mode}: literal user message must remain`)
  }
  const round1 = view.transcript.closedRounds[0]
  const round1Msgs = mainMessagesForRound({ view, state: { compressionDelayTurns: 1 }, round: round1, isDeferred: true })
  assert.equal(round1Msgs.some(m => m.source?.kind === 'dsh-rewind'), false)
})

test('deferred round subdirectory AGENTS.md and skill-catalog omit after /compact or pressure archive while baseline stays in header', () => {
  const baselineRule = {
    role: 'user',
    id: 'rule-base',
    source: { kind: 'agent-instructions', baseline: true },
    content: [{ type: 'text', text: 'BASELINE-RULE-HEADER' }],
  }
  const baselineCatalog = {
    role: 'user',
    id: 'cat-base',
    source: { kind: 'skill-catalog', update: true },
    content: [{ type: 'text', text: 'BASELINE-CATALOG-HEADER' }],
  }
  const subRule = {
    role: 'user',
    id: 'rule-sub-t2',
    source: { kind: 'agent-instructions', changes: [] },
    content: [{ type: 'text', text: 'SUBDIR-AGENTS-T2' }],
  }
  const laterCatalog = {
    role: 'user',
    id: 'cat-sub-t2',
    source: { kind: 'skill-catalog', update: true },
    content: [{ type: 'text', text: 'LATER-CATALOG-T2' }],
  }

  const { view, turnEndSeq, sessionId } = buildSyntheticSession(
    [
      {
        turn: 1,
        preUserMessages: [baselineRule, baselineCatalog],
        user: 'USER-T1',
        assistant: 'ASST-T1',
      },
      {
        turn: 2,
        user: 'USER-T2',
        tool: { name: 'read_file', args: { path: 'sub/a.js' }, result: 'TOOL-SUB-T2' },
        assistant: 'ASST-T2',
        postMessages: [subRule, laterCatalog],
      },
    ],
    { openTurn: { turn: 3, user: 'OPEN-T3' } },
  )

  // Baseline: when Turn 2 is deferred (delay=1) and uncompacted/unarchived, subRule & laterCatalog are retained in place.
  const deferredMsgs = buildSlimMessages({
    view,
    state: { compressionDelayTurns: 1 },
    sessionId,
  })
  assert.ok(findText(deferredMsgs, 'BASELINE-RULE-HEADER') >= 0)
  assert.ok(findText(deferredMsgs, 'SUBDIR-AGENTS-T2') >= 0)
  assert.ok(findText(deferredMsgs, 'LATER-CATALOG-T2') >= 0)

  // Case A: Turn 2 is replaced by /compact -> subRule & laterCatalog must not leak.
  const compactedMsgs = buildSlimMessages({
    view,
    state: {
      compressionDelayTurns: 1,
      compactions: [{
        id: 'seg-t2',
        mode: 'partial',
        startTurn: 2,
        endTurn: 2,
        startSeq: turnEndSeq.get(2),
        endSeq: turnEndSeq.get(2),
        roundEndSeqs: [turnEndSeq.get(2)],
        turnNumbers: [2],
        summary: 'COMPACT-SUMMARY-T2',
      }],
    },
    sessionId,
  })
  assert.ok(findText(compactedMsgs, 'BASELINE-RULE-HEADER') >= 0)
  assert.ok(findText(compactedMsgs, 'BASELINE-CATALOG-HEADER') >= 0)
  assert.ok(findText(compactedMsgs, 'COMPACT-SUMMARY-T2') >= 0)
  assert.equal(findText(compactedMsgs, 'SUBDIR-AGENTS-T2'), -1, 'compacted deferred round must not leak subdirectory AGENTS.md')
  assert.equal(findText(compactedMsgs, 'LATER-CATALOG-T2'), -1, 'compacted deferred round must not leak later skill-catalog')

  // Case B: Turn 2 is pressure-archived (even while still inside delay=1 window) -> subRule & laterCatalog must not leak.
  const archivedMsgs = buildSlimMessages({
    view,
    state: {
      compressionDelayTurns: 1,
      archive: { throughTurn: 2, throughSeq: turnEndSeq.get(2) },
    },
    sessionId,
  })
  assert.ok(findText(archivedMsgs, 'BASELINE-RULE-HEADER') >= 0)
  assert.ok(findText(archivedMsgs, 'BASELINE-CATALOG-HEADER') >= 0)
  assert.ok(findText(archivedMsgs, '第 1–2 轮') >= 0)
  assert.equal(findText(archivedMsgs, 'SUBDIR-AGENTS-T2'), -1, 'archived deferred round must not leak subdirectory AGENTS.md')
  assert.equal(findText(archivedMsgs, 'LATER-CATALOG-T2'), -1, 'archived deferred round must not leak later skill-catalog')

  // mainMessagesForRound stays consistent: excludes Turn 1 baseline header rules and excludes archived/compacted structured messages.
  const round1 = view.transcript.closedRounds[0]
  const round2 = view.transcript.closedRounds[1]
  const r1Msgs = mainMessagesForRound({ view, state: { compressionDelayTurns: 2 }, round: round1, isDeferred: true })
  assert.equal(findText(r1Msgs, 'BASELINE-RULE-HEADER'), -1, 'header baseline rule must not be counted in Turn 1 round messages')
  assert.equal(findText(r1Msgs, 'BASELINE-CATALOG-HEADER'), -1)
  const r2ArchivedMsgs = mainMessagesForRound({ view, state: { compressionDelayTurns: 1, archive: { throughTurn: 2, throughSeq: turnEndSeq.get(2) } }, round: round2, isDeferred: true })
  assert.deepEqual(r2ArchivedMsgs, [])
  const r2CompactedMsgs = mainMessagesForRound({
    view,
    state: {
      compressionDelayTurns: 1,
      compactions: [{ id: 'seg-t2', mode: 'partial', startTurn: 2, endTurn: 2, startSeq: turnEndSeq.get(2), endSeq: turnEndSeq.get(2), roundEndSeqs: [turnEndSeq.get(2)], turnNumbers: [2], summary: 'COMPACT-SUMMARY-T2' }],
    },
    round: round2,
    isDeferred: true,
  })
  assert.equal(findText(r2CompactedMsgs, 'SUBDIR-AGENTS-T2'), -1)
  assert.equal(findText(r2CompactedMsgs, 'LATER-CATALOG-T2'), -1)
})
