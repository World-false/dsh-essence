import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { loadPackage, tempDir, textChunks, toolCallChunks } from './helpers/host.mjs'
import { SlimStore } from '../src/store.js'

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

/**
 * Mount the real DSH preset registry, the real AgentPreset declaration plugin,
 * the real Loader and AgentLoop. Only the model adapter is scripted. The Slim
 * preset is the real source plugin loaded by file URL, exactly as the registry
 * mounts a declared preset.
 */
async function createPresetHost(t, { root: sharedRoot, sessionRoot } = {}) {
  const root = sharedRoot ?? tempDir(t, 'dsh-slim-preset-switch-')
  mkdirSync(root, { recursive: true })
  const { Context } = await loadPackage('cordis')
  const llmMod = await loadPackage('dsh-llm')
  const { createUserMessage, LlmAdapter } = llmMod
  const SessionStore = (await loadPackage('dsh-session-store')).default
  const PersistedSessionDataService = (await loadPackage('dsh-session-data-persisted')).default
  const SessionProjectionRegistry = (await loadPackage('dsh-session-projection')).default
  const SystemPrompt = (await loadPackage('dsh-system-prompt')).default
  const ToolsService = (await loadPackage('dsh-tools')).default
  const NativeRegistry = await loadPackage('dsh-tool-registry-native')
  const AgentRegistry = (await loadPackage('dsh-agent')).default
  const AgentLoop = (await loadPackage('dsh-agent-loop')).default
  const timerMod = await loadPackage('cordis-plugin-timer')
  const CommandRuntime = (await loadPackage('dsh-commands')).default
  const { Loader } = await loadPackage('cordis-plugin-loader')
  const AgentPresetRegistry = (await loadPackage('dsh-agent-preset-registry')).default
  const AgentPreset = (await loadPackage('dsh-agent-preset')).default

  const markerPath = join(root, 'marker.mjs')
  writeFileSync(markerPath, [
    "export const name = 'preset-marker'",
    "export const inject = ['tools']",
    'export function apply(ctx) {',
    '  ctx.tools.register({',
    "    name: 'probe_marker',",
    "    description: 'A marker tool that belongs only to the PTC test composition.',",
    '    parameters: {},',
    "    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },",
    "    async execute() { return 'marker-result' },",
    '  })',
    '}',
    '',
  ].join('\n'))

  class ScriptedAdapter extends LlmAdapter {
    constructor() {
      super()
      this.calls = []
      this.mainQueue = []
      this.compressionCount = 0
    }

    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }

    async *stream(options) {
      this.calls.push(options)
      if (options.purpose === 'compaction') {
        if (options.tools?.some(t => t.name === 'finish_memory')) {
          this.compressionCount += 1
          yield* toolCallChunks([{ id: 'ps-write-' + this.compressionCount, name: 'write', args: { content: `## 记忆\nPRESET-MEMORY-${this.compressionCount}` } }])
        } else {
          yield* textChunks(`## 历史摘要\nPRESET-SUMMARY`)
        }
        return
      }
      if (options.purpose !== undefined) {
        yield* textChunks('auxiliary')
        return
      }
      const spec = this.mainQueue.shift() ?? { text: 'PRESET-REPLY' }
      if (spec.calls) yield* toolCallChunks(spec.calls)
      else yield* textChunks(spec.text)
    }
  }

  const adapter = new ScriptedAdapter()
  const ctx = new Context()
  await ctx.plugin(timerMod.default ?? timerMod)
  await ctx.plugin(llmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: 'You are a test agent.' })
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  if (sessionRoot) {
    const persistence = await loadPackage('dsh-session-persistence-jsonl')
    await ctx.plugin(persistence, { root: sessionRoot, compression: 'none' })
  }
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(Loader, { baseUrl: `${pathToFileURL(root).href}/` })
  await ctx.plugin(AgentPresetRegistry, { default: 'standard', selectedDefault: 'standard' })
  await ctx.plugin(AgentPreset, { id: 'standard', name: 'Standard', plugins: [{ name: pathToFileURL(markerPath).href }] })
  await ctx.plugin(AgentPreset, { id: 'ptc', name: 'PTC', plugins: [{ name: pathToFileURL(markerPath).href }] })
  await ctx.plugin(AgentPreset, {
    id: 'slim',
    name: 'Essence-PTC',
    plugins: [{
      name: new URL('../src/index.js', import.meta.url).href,
      config: {
        presetId: 'slim',
        mode: 'ptc',
        storageDir: join(root, 'state'),
        compressionRetries: 0,
        compressionRetryDelayMs: 1,
        catchupBackoffMs: 60000,
      },
    }],
  })
  await ctx.plugin(AgentPreset, {
    id: 'slim-standard',
    name: 'Essence-标准',
    plugins: [{
      name: new URL('../src/index.js', import.meta.url).href,
      config: {
        presetId: 'slim-standard',
        mode: 'standard',
        storageDir: join(root, 'state'),
        compressionRetries: 0,
        compressionRetryDelayMs: 1,
        catchupBackoffMs: 60000,
      },
    }],
  })
  ctx.llm.registerAdapter(['fake'], adapter)
  const store = new SlimStore(join(root, 'state'))

  const handles = []
  t.after(async () => {
    for (const handle of handles) await handle.dispose().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
  })
  return {
    ctx,
    adapter,
    store,
    async waitMemory(sessionId, turn) {
      await waitFor(() => {
        if (store.load(sessionId)?.memory?.coversThroughTurn !== turn) return false
        const derived = ctx.agents.get(sessionId)?.session.deriveMessages()
          .flatMap(message => message.content ?? [])
          .map(block => block.text ?? '')
          .join('\n')
        return new RegExp(`\\[Slim 补充记忆 · 更新至第 ${turn} 轮\\]`).test(derived ?? '')
      })
    },
    async dispose() {
      for (const handle of handles.splice(0)) await handle.dispose().catch(() => {})
      await ctx.fiber.dispose().catch(() => {})
    },
    async createAgent(sessionId) {
      const handle = await ctx.agents.create({
        sessionId,
        agentOptions: { provider: 'fake', model: 'fake-1' },
        // This is what the session controller's composition setup does: bind
        // the agent to the default PTC preset before announcing it.
        setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'standard') },
      })
      handles.push(handle)
      return handle.agent
    },
    send(agent, text) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    },
    mainCalls() {
      return adapter.calls.filter(call => call.purpose !== 'compaction' && call.purpose === undefined)
    },
    compressionCalls() {
      return adapter.calls.filter(call => call.purpose === 'compaction')
    },
  }
}

test('blank session created as Standard then switched to slim-standard through the real registry gets Slim for its first and later turns', async t => {
  const host = await createPresetHost(t)
  const { ctx, adapter } = host
  const agent = await host.createAgent('session-switch-slim')
  const nativeDerive = agent.session.deriveMessages

  const state = () => ({
    preset: ctx.agentPresets.composedPreset(agent.ctx),
    tools: ctx.tools.getAll(agent).map(tool => tool.name).sort(),
    ownDerive: Object.hasOwn(agent.session, 'deriveMessages'),
  })
  assert.deepEqual(state(), { preset: 'standard', tools: ['probe_marker'], ownDerive: false })

  // Repeated switching inside the blank window: attach, detach, attach again.
  for (let round = 0; round < 2; round += 1) {
    assert.equal(await ctx.agentPresets.select(agent, 'slim-standard'), 'slim-standard')
    assert.deepEqual(state(), { preset: 'slim-standard', tools: ['read_chat_turn', 'read_tool_call'], ownDerive: true })
    assert.notEqual(agent.session.deriveMessages, nativeDerive)
    assert.equal(await ctx.agentPresets.select(agent, 'standard'), 'standard')
    assert.deepEqual(state(), { preset: 'standard', tools: ['probe_marker'], ownDerive: false })
    assert.equal(agent.session.deriveMessages, nativeDerive, 'switching away must restore the native derivation, not leave a Slim wrapper')
  }
  assert.equal(await ctx.agentPresets.select(agent, 'slim-standard'), 'slim-standard')

  adapter.mainQueue.push(
    { calls: [
      { name: 'read_chat_turn', args: { turn: 1 }, id: 'slim-history-turn' },
      { name: 'read_tool_call', args: { turn: 1, call: '001' }, id: 'slim-history-call' },
    ] },
    { text: 'SLIM-REPLY-ONE' }, { text: 'SLIM-REPLY-TWO' }, { text: 'SLIM-REPLY-THREE' },
  )
  host.send(agent, 'SLIM-QUESTION-ONE')
  await agent.whenIdle()
  await waitFor(() => adapter.compressionCount === 1)
  await host.waitMemory('session-switch-slim', 1)
  host.send(agent, 'SLIM-QUESTION-TWO')
  await agent.whenIdle()
  await waitFor(() => adapter.compressionCount === 2)
  await host.waitMemory('session-switch-slim', 2)

  const main = host.mainCalls()
  assert.equal(main.length, 3, 'two Slim turns: first turn has tool step + final, second turn final only')
  const first = main[0]
  assert.deepEqual(first.tools.map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  assert.equal(first.tools.some(tool => tool.name === 'history_turn' || tool.name === 'history_tool'), false)
  assert.match(textOf(first.messages[0]), /Slim context policy/)
  assert.match(textOf(first.messages[0]), /read_chat_turn/)
  assert.deepEqual(first.messages.map(message => message.role), ['system', 'user'])
  assert.equal(textOf(first.messages[1]), 'SLIM-QUESTION-ONE')

  // Real AgentLoop dispatch executed both renamed tools against the live Slim
  // controller. The call detail reads the first call by its natural number
  // "001" instead of the padded storage identifier.
  const afterTools = main[1]
  const toolMessages = afterTools.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 2)
  const results = toolMessages.map(textOf)
  const turnResult = results.find(text => text.startsWith('第 1 轮\n'))
  const callResult = results.find(text => text.startsWith('第 1 轮 · 调用 [001]'))
  assert.ok(turnResult && callResult, 'the real adapter must receive both the turn overview and the call detail')
  // Both calls are issued in the same assistant step, so the first tool's
  // live snapshot may legitimately see only itself while the second starts.
  assert.match(turnResult, /^第 1 轮\n\d 次工具调用\n状态：进行中/)
  assert.match(turnResult, /\[001\] 读取第 1 轮对话（已开始，结果未记录）/)
  assert.match(turnResult, /当前轮尚未结束；如需查看已有调用详情：read_tool_call\(\{ turn: 1, call: "001" \}\)/)
  // While the step is still live, its result has not been saved yet. The
  // detail must say so rather than claiming success.
  assert.match(callResult, /^第 1 轮 · 调用 \[001\]\n工具：read_chat_turn\n状态：已开始，结果未记录/)
  assert.match(callResult, /调用类型：模型直接调用/)
  assert.match(callResult, /原始调用标识：slim-history-turn/)

  const second = main[2]
  const secondText = contentsOf(second)
  assert.match(secondText, /\[第 1 轮 · 工具调用 2 次\]\nSLIM-QUESTION-ONE/)
  assert.equal(textOf(second.messages.find(m => m.role === 'assistant')), 'SLIM-REPLY-ONE')
  assert.match(secondText, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(secondText, /PRESET-MEMORY-1/)
  assert.equal(second.messages.filter(message => message.source?.kind === 'slim-memory').length, 1)
  assert.equal(textOf(second.messages.at(-1)), 'SLIM-QUESTION-TWO')
  assert.equal(second.tools.some(tool => tool.name === 'probe_marker'), false)
  assert.equal(secondText.includes('read_chat_turn({ turn: 1, call: "001" })'), false)

  // The history tools work inside a real PTC program and can query the round
  // that ran after the live switch. Both the new names and their UI titles
  // are the ones actually exposed by the real Slim composition.
  const historyTurn = ctx.tools.get('read_chat_turn', agent)
  const historyTool = ctx.tools.get('read_tool_call', agent)
  assert.ok(historyTurn && historyTool)
  assert.equal(ctx.tools.get('history_turn', agent), undefined)
  assert.equal(ctx.tools.get('history_tool', agent), undefined)
  assert.equal(historyTurn.presentCall({ turn: 1 }).title, '读取第 1 轮对话')
  assert.equal(historyTool.presentCall({ turn: 1, call: '001' }).title, '读取第 1 轮第 1 次工具调用')
  assert.equal(historyTool.presentCall({ turn: 1, call: '1' }).title, '读取第 1 轮第 1 次工具调用')
  assert.equal(historyTool.presentCall({ turn: 1, call: '[001]' }).title, '读取第 1 轮第 1 次工具调用')
  assert.equal(historyTool.presentCall({ turn: 1, call: 'P1' }).title, '读取第 1 轮程序入口 P1')
  assert.equal(historyTool.presentCall({ turn: 1, call: 'run-call-1' }).title, '读取第 1 轮调用 run-call-1')
  const exec = { agent, signal: new AbortController().signal }
  const overview = await historyTurn.execute({ turn: 1 }, exec)
  assert.match(overview.text, /^第 1 轮\n/m)
  assert.match(overview.text, /SLIM-QUESTION-ONE/)
  assert.match(overview.text, /SLIM-REPLY-ONE/)
  assert.match(overview.text, /read_tool_call\(\{ turn: 1, call: "001" \}\)/)
  assert.equal(overview.text.includes('history_tool('), false)
  const callDetail = await historyTool.execute({ turn: 1, call: '001' }, exec)
  assert.match(callDetail.text, /^第 1 轮 · 调用 \[001\]\n工具：read_chat_turn/)
  assert.match(callDetail.text, /调用类型：模型直接调用/)
  assert.match(callDetail.text, /状态：成功/)
  const secondDetail = await historyTool.execute({ turn: 1, call: '2' }, exec)
  assert.match(secondDetail.text, /^第 1 轮 · 调用 \[002\]\n工具：read_tool_call/)
  assert.match(secondDetail.text, /状态：成功/)
  assert.equal(historyTurn.presentCall({ turn: 1 }).rawInput, '第 1 轮')

  const compressions = host.compressionCalls()
  assert.equal(compressions.length, 2)
  for (const call of compressions) {
    assert.equal(call.maxTokens, undefined, 'no plugin output cap for an adapter with no advertised limit')
    assert.match(textOf(call.messages[0]), /read_chat_turn/)
    assert.match(textOf(call.messages[0]), /read_tool_call/)
  }
  assert.match(textOf(compressions[1].messages[3]), /PRESET-MEMORY-1/)

  // DSH itself locks the preset after the first turn starts. The rejected
  // reverse selection must leave the live Slim controller untouched.
  await assert.rejects(ctx.agentPresets.select(agent, 'standard'), error => error?.code === 'agent-preset/locked')
  assert.deepEqual(state(), { preset: 'slim-standard', tools: ['read_chat_turn', 'read_tool_call'], ownDerive: true })
  host.send(agent, 'SLIM-QUESTION-THREE')
  await agent.whenIdle()
  await waitFor(() => adapter.compressionCount === 3)
  await host.waitMemory('session-switch-slim', 3)
  const third = host.mainCalls()[3]
  assert.match(contentsOf(third), /SLIM-QUESTION-TWO/)
  assert.match(contentsOf(third), /PRESET-MEMORY-2/)
  assert.match(textOf(third.messages[0]), /Slim context policy/)
})

test('switching away before the first turn really removes Slim from the next request, and another session is unaffected', async t => {
  const host = await createPresetHost(t)
  const { ctx, adapter } = host

  const backToPtc = await host.createAgent('session-switch-back')
  assert.equal(await ctx.agentPresets.select(backToPtc, 'slim-standard'), 'slim-standard')
  // Another plugin could wrap the session method after Slim attached and keep
  // a reference to Slim's wrapper. Once Slim is removed, that stale reference
  // must fall back to native derivation rather than still producing Slim context.
  const staleSlimWrapper = backToPtc.session.deriveMessages
  assert.equal(await ctx.agentPresets.select(backToPtc, 'standard'), 'standard')
  assert.equal(Object.hasOwn(backToPtc.session, 'deriveMessages'), false)
  assert.deepEqual(ctx.tools.getAll(backToPtc).map(tool => tool.name), ['probe_marker'])
  const staleContext = staleSlimWrapper()
  assert.deepEqual(staleContext, backToPtc.session.deriveMessages(), 'a stale wrapper reference after detach must use native derivation')
  assert.equal(staleContext.map(textOf).join('\n').includes('Slim context policy'), false)

  const staysPtc = await host.createAgent('session-switch-ptc-only')
  const becomesSlim = await host.createAgent('session-switch-one-slim')
  assert.equal(await ctx.agentPresets.select(becomesSlim, 'slim-standard'), 'slim-standard')
  assert.deepEqual(ctx.tools.getAll(staysPtc).map(tool => tool.name), ['probe_marker'])
  assert.equal(Object.hasOwn(staysPtc.session, 'deriveMessages'), false)
  assert.deepEqual(ctx.tools.getAll(becomesSlim).map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])

  adapter.mainQueue.push(
    { text: 'PTC-AFTER-REVERSE-REPLY' },
    { text: 'PTC-ONLY-REPLY' },
    { text: 'SLIM-OTHER-SESSION-REPLY' },
  )
  host.send(backToPtc, 'PTC-AFTER-REVERSE-QUESTION')
  await backToPtc.whenIdle()
  host.send(staysPtc, 'PTC-ONLY-QUESTION')
  await staysPtc.whenIdle()
  host.send(becomesSlim, 'SLIM-OTHER-QUESTION')
  await becomesSlim.whenIdle()
  await waitFor(() => adapter.compressionCount === 1)
  await host.waitMemory(becomesSlim.id, 1)

  const main = host.mainCalls()
  assert.equal(main.length, 3)
  const reverse = main.find(call => call.sessionId === backToPtc.id)
  const ptcOnly = main.find(call => call.sessionId === staysPtc.id)
  const slimOnly = main.find(call => call.sessionId === becomesSlim.id)
  for (const call of [reverse, ptcOnly]) {
    assert.deepEqual(call.tools.map(tool => tool.name), ['probe_marker'])
    assert.equal(textOf(call.messages[0]).includes('Slim context policy'), false)
    assert.equal(contentsOf(call).includes('Slim 补充记忆'), false)
    assert.deepEqual(call.messages.map(message => message.role), ['system', 'user'])
  }
  assert.equal(textOf(reverse.messages.at(-1)), 'PTC-AFTER-REVERSE-QUESTION')
  assert.equal(textOf(ptcOnly.messages.at(-1)), 'PTC-ONLY-QUESTION')

  assert.deepEqual(slimOnly.tools.map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  assert.match(textOf(slimOnly.messages[0]), /Slim context policy/)
  assert.equal(textOf(slimOnly.messages.at(-1)), 'SLIM-OTHER-QUESTION')
  assert.equal(adapter.compressionCount, 1, 'only the session that actually ran under Slim compresses')
  assert.equal(adapter.calls.filter(call => call.purpose === 'compaction')[0].sessionId, becomesSlim.id)
})

test('after a live switch to Slim, restart with real persistence restores the recorded preset, memory, context and tools', async t => {
  const root = tempDir(t, 'dsh-slim-preset-restart-')
  const sessionRoot = join(root, 'sessions')
  let host = await createPresetHost(t, { root, sessionRoot })
  let agent = await host.createAgent('session-switch-restart')
  assert.equal(await host.ctx.agentPresets.select(agent, 'slim-standard'), 'slim-standard')
  host.adapter.mainQueue.push({ text: 'RESTART-SLIM-REPLY-ONE' })
  host.send(agent, 'RESTART-SLIM-QUESTION-ONE')
  await agent.whenIdle()
  await waitFor(() => host.adapter.compressionCount === 1)
  await host.waitMemory('session-switch-restart', 1)
  await host.dispose()

  host = await createPresetHost(t, { root, sessionRoot })
  const { ctx, adapter } = host
  assert.deepEqual((await ctx.agentPresets.list()).map(row => row.id).sort(), ['ptc', 'slim', 'slim-standard', 'standard'])
  const resumed = await ctx.agents.resume({
    resumeSessionId: 'session-switch-restart',
    agentOptions: { provider: 'fake', model: 'fake-1' },
    // The real session controller mounts the recorded preset in setup.
    setup: async (agentCtx, newAgent) => {
      await ctx.agentPresets.mount(agentCtx, ctx.agentPresets.presetForSession(newAgent.session) ?? undefined)
    },
  })
  t.after(async () => { await resumed.dispose().catch(() => {}) })
  agent = resumed.agent
  assert.equal(ctx.agentPresets.presetForSession(agent.session), 'slim-standard')
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'slim-standard')
  assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  assert.equal(Object.hasOwn(agent.session, 'deriveMessages'), true)
  await sleep(40)
  assert.equal(adapter.compressionCount, 0, 'already covered memory is not recompressed on resume')
  adapter.mainQueue.push({ text: 'RESTART-SLIM-REPLY-TWO' })
  host.send(agent, 'RESTART-SLIM-QUESTION-TWO')
  await agent.whenIdle()
  await waitFor(() => adapter.compressionCount === 1)
  await host.waitMemory('session-switch-restart', 2)
  const request = host.mainCalls()[0]
  const requestText = contentsOf(request)
  assert.match(textOf(request.messages[0]), /Slim context policy/)
  assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  assert.match(requestText, /\[第 1 轮 · 工具调用 0 次\]\nRESTART-SLIM-QUESTION-ONE/)
  assert.equal(textOf(request.messages.find(m => m.role === 'assistant')), 'RESTART-SLIM-REPLY-ONE')
  assert.match(requestText, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(requestText, /PRESET-MEMORY-1/)
  assert.equal(textOf(request.messages.at(-1)), 'RESTART-SLIM-QUESTION-TWO')
  const compression = host.compressionCalls()[0]
  assert.equal(compression.maxTokens, undefined)
  assert.match(textOf(compression.messages[3]), /PRESET-MEMORY-1/)
})

test('a blank session whose Slim selection is appended during setup, before the agent is published, still attaches on creation', async t => {
  const host = await createPresetHost(t)
  const { ctx, adapter } = host
  // This mirrors the real reuseSetup path for an observed blank session: the
  // preset is mounted and selected inside setup, then the agent is announced.
  // The selection listener cannot find the agent yet; agent/created must attach.
  const handle = await ctx.agents.create({
    sessionId: 'session-switch-during-setup',
    agentOptions: { provider: 'fake', model: 'fake-1' },
    setup: async (agentCtx, agent) => {
      await ctx.agentPresets.mount(agentCtx, 'standard')
      assert.equal(ctx.agents.get(agent.id), undefined, 'the agent is not published while setup runs')
      await ctx.agentPresets.select(agent, 'slim-standard')
    },
  })
  t.after(async () => { await handle.dispose().catch(() => {}) })
  const agent = handle.agent
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'slim-standard')
  assert.equal(ctx.agentPresets.presetForSession(agent.session), 'slim-standard')
  assert.equal(Object.hasOwn(agent.session, 'deriveMessages'), true, 'Slim controller must attach from the real creation event')
  assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])

  adapter.mainQueue.push({ text: 'SETUP-SELECTED-SLIM-REPLY' })
  host.send(agent, 'SETUP-SELECTED-SLIM-QUESTION')
  await agent.whenIdle()
  await waitFor(() => adapter.compressionCount === 1)
  await host.waitMemory('session-switch-during-setup', 1)
  const request = host.mainCalls()[0]
  assert.match(textOf(request.messages[0]), /Slim context policy/)
  assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  assert.equal(textOf(request.messages.at(-1)), 'SETUP-SELECTED-SLIM-QUESTION')
  assert.match(textOf(host.compressionCalls()[0].messages[1]), /SETUP-SELECTED-SLIM-REPLY/)
})

test('slim-ptc (slim) and slim-standard coexist in one host without double attachment, duplicate labels, or cross-session interference', async t => {
  const root = tempDir(t, 'dsh-slim-dual-coexist-')
  const sessionRoot = join(root, 'sessions')
  let host = await createPresetHost(t, { root, sessionRoot })
  const { ctx, adapter } = host

  // 1. Blank session repeatedly switches across all 4 presets including direct slim <-> slim-standard switches.
  const switcher = await host.createAgent('session-dual-switch')
  const nativeDerive = switcher.session.deriveMessages
  for (const target of ['slim-standard', 'slim', 'slim-standard', 'ptc', 'slim', 'standard', 'slim-standard', 'slim']) {
    assert.equal(await ctx.agentPresets.select(switcher, target), target)
    assert.equal(ctx.agentPresets.composedPreset(switcher.ctx), target)
    const isSlim = target === 'slim' || target === 'slim-standard'
    assert.equal(Object.hasOwn(switcher.session, 'deriveMessages'), isSlim)
    if (!isSlim) assert.equal(switcher.session.deriveMessages, nativeDerive)
    else assert.deepEqual(ctx.tools.getAll(switcher).map(tool => tool.name).sort(), ['read_chat_turn', 'read_tool_call'])
  }

  // 2. Concurrent slim-ptc (slim), slim-standard, and native standard sessions in the same host.
  const slimStd = await host.createAgent('session-dual-std')
  const nativeStd = await host.createAgent('session-dual-native')
  assert.equal(await ctx.agentPresets.select(slimStd, 'slim-standard'), 'slim-standard')

  adapter.mainQueue.push(
    { text: 'PTC-R1' }, { text: 'STD-R1' }, { text: 'NATIVE-R1' },
    { text: 'PTC-R2' }, { text: 'STD-R2' },
  )
  host.send(switcher, 'PTC-Q1')
  await switcher.whenIdle()
  await host.waitMemory(switcher.id, 1)

  host.send(slimStd, 'STD-Q1')
  await slimStd.whenIdle()
  await host.waitMemory(slimStd.id, 1)

  host.send(nativeStd, 'NATIVE-Q1')
  await nativeStd.whenIdle()

  host.send(switcher, 'PTC-Q2')
  await switcher.whenIdle()
  await host.waitMemory(switcher.id, 2)

  host.send(slimStd, 'STD-Q2')
  await slimStd.whenIdle()
  await host.waitMemory(slimStd.id, 2)

  // Exactly 4 compressions total: 2 for slim (switcher) + 2 for slim-standard (slimStd) + 0 for nativeStd.
  const compressions = host.compressionCalls()
  assert.equal(compressions.length, 4)
  assert.equal(compressions.filter(c => c.sessionId === switcher.id).length, 2)
  assert.equal(compressions.filter(c => c.sessionId === slimStd.id).length, 2)
  assert.equal(compressions.filter(c => c.sessionId === nativeStd.id).length, 0)

  const ptcTurn2 = host.mainCalls().filter(c => c.sessionId === switcher.id)[1]
  const stdTurn2 = host.mainCalls().filter(c => c.sessionId === slimStd.id)[1]
  const nativeCall = host.mainCalls().find(c => c.sessionId === nativeStd.id)

  // No duplicate turn headers and mode-specific policy wording!
  const ptcText = contentsOf(ptcTurn2)
  const stdText = contentsOf(stdTurn2)
  assert.equal((ptcText.match(/\[第 1 轮/g) ?? []).length, 1, 'slim-ptc must wrap turn 1 exactly once')
  assert.equal((stdText.match(/\[第 1 轮/g) ?? []).length, 1, 'slim-standard must wrap turn 1 exactly once')
  assert.match(textOf(ptcTurn2.messages[0]), /run_code/, 'slim-ptc policy mentions run_code')
  assert.doesNotMatch(textOf(stdTurn2.messages[0]), /run_code/, 'slim-standard policy omits run_code')
  assert.equal(textOf(nativeCall.messages[0]).includes('Slim context policy'), false)
  assert.equal(contentsOf(nativeCall).includes('Slim 补充记忆'), false)

  // 3. Cold restart in the same dual-mode host restores BOTH legacy slim and slim-standard sessions cleanly.
  await host.dispose()
  host = await createPresetHost(t, { root, sessionRoot })
  const resumedPtc = await host.ctx.agents.resume({
    resumeSessionId: 'session-dual-switch',
    agentOptions: { provider: 'fake', model: 'fake-1' },
    setup: async (agentCtx, newAgent) => {
      await host.ctx.agentPresets.mount(agentCtx, host.ctx.agentPresets.presetForSession(newAgent.session) ?? undefined)
    },
  })
  const resumedStd = await host.ctx.agents.resume({
    resumeSessionId: 'session-dual-std',
    agentOptions: { provider: 'fake', model: 'fake-1' },
    setup: async (agentCtx, newAgent) => {
      await host.ctx.agentPresets.mount(agentCtx, host.ctx.agentPresets.presetForSession(newAgent.session) ?? undefined)
    },
  })
  t.after(async () => {
    await resumedPtc.dispose().catch(() => {})
    await resumedStd.dispose().catch(() => {})
  })
  assert.equal(host.ctx.agentPresets.composedPreset(resumedPtc.agent.ctx), 'slim')
  assert.equal(host.ctx.agentPresets.composedPreset(resumedStd.agent.ctx), 'slim-standard')
  host.adapter.mainQueue.push({ text: 'PTC-R3' }, { text: 'STD-R3' })
  host.send(resumedPtc.agent, 'PTC-Q3')
  await resumedPtc.agent.whenIdle()
  await host.waitMemory(resumedPtc.agent.id, 3)
  host.send(resumedStd.agent, 'STD-Q3')
  await resumedStd.agent.whenIdle()
  await host.waitMemory(resumedStd.agent.id, 3)
  assert.equal(host.compressionCalls().length, 2, '1 compression per resumed Slim session')
  const ptcTurn3 = host.mainCalls().find(c => c.sessionId === resumedPtc.agent.id)
  const stdTurn3 = host.mainCalls().find(c => c.sessionId === resumedStd.agent.id)
  assert.equal((contentsOf(ptcTurn3).match(/\[第 2 轮/g) ?? []).length, 1)
  assert.equal((contentsOf(stdTurn3).match(/\[第 2 轮/g) ?? []).length, 1)
})
