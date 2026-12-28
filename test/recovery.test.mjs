import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { createHost, loadPackage, tempDir } from './helpers/host.mjs'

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
function mainCalls(host) {
  return host.adapter.calls.filter(call => call.purpose !== 'compaction')
}

async function enableWaitStatus(host) {
  let query
  host.ctx.provide('webServer', {})
  host.ctx.provide('connection', { rpc: { handle(channel, handler) {
    assert.equal(channel, '/dsh-slim')
    query = handler
  } } })
  await host.ctx.plugin(await import('dsh-essence'))
  await waitFor(() => !!query)
  return async (sessionId, turn, kind = 'owner') => {
    const result = await query('waiting', { sessionId, turn }, null, { principal: { kind } })
    assert.equal(result.ok, true)
    return result.value
  }
}
function echoTools(echoImpl) {
  return [{
    name: 'echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: echoImpl ?? (async args => `echo:${args.text}`),
  }]
}

test('compression failure preserves old memory and Q&A; the next normal round retries each uncovered round on its own', async t => {
  const dir = tempDir(t, 'dsh-slim-fail-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    if (compressionCalls.length === 1) return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated compression network failure' } }
    return { kind: 'text', text: `## 记忆\nMEMORY-${compressionCalls.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-fail-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '第一轮回答保留。' })
  host.followup(handle.agent, '第一轮问题保留。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  await sleep(40)
  assert.equal(compressionCalls.length, 1)

  // Session remains usable and the first turn is still verbatim Q&A, with no stale/empty memory section.
  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await handle.agent.whenIdle()
  const main = mainCalls(host)
  assert.equal(main.length, 2)
  const afterFailure = contentsOf(main[1])
  assert.equal(afterFailure.includes('[Slim 补充记忆'), false)
  assert.match(afterFailure, /\[第 1 轮 · 工具调用 0 次\]\n第一轮问题保留。/)
  assert.equal(textOf(main[1].messages.find(m => m.role === 'assistant')), '第一轮回答保留。')
  assert.equal(afterFailure.includes('第一轮回答保留。\n第一轮回答保留。'), false)

  await host.waitMemory('session-fail-1', memory => memory?.coversThroughTurn === 2)
  const retryInput = textOf(compressionCalls[1].messages[1])
  assert.ok(!retryInput.includes('<previous-memory>'))
  assert.match(textOf(compressionCalls[1].messages[3]), /empty file, 0 lines/)
  assert.match(retryInput, /## Turn 1/)
  assert.match(retryInput, /第一轮回答保留。/)
  assert.equal(retryInput.includes('## Turn 2'), false, 'the failed round is retried alone, never merged with the later round')
  assert.equal(retryInput.includes('第二轮回答。'), false)
  assert.equal(compressionCalls.length, 3, 'round 2 is a separate task after the round-1 catch-up commits')
  const secondRoundInput = textOf(compressionCalls[2].messages[1])
  assert.match(textOf(compressionCalls[2].messages[3]), /## 记忆[\s\S]*MEMORY-2/)
  assert.match(secondRoundInput, /## Turn 2/)
  assert.match(secondRoundInput, /第二轮回答。/)
  assert.equal(secondRoundInput.includes('## Turn 1'), false)

  host.adapter.pending.push({ kind: 'text', text: '第三轮回答。' })
  host.followup(handle.agent, '第三轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 4)
  const thirdRequest = contentsOf(mainCalls(host)[2])
  assert.match(thirdRequest, /\[Slim 补充记忆 · 更新至第 2 轮\]/)
  assert.match(thirdRequest, /MEMORY-3/)
  assert.match(thirdRequest, /\[第 1 轮 · 工具调用 0 次\]\n第一轮问题保留。/)
  assert.match(thirdRequest, /\[第 2 轮 · 工具调用 0 次\]\n第二轮问题。/)
})

test('/compact in Slim creates a fixed historical summary without mutating surface nodes; a second call is a no-op', async t => {
  const dir = tempDir(t, 'dsh-slim-command-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    if (compressionCalls.length === 1) return { kind: 'error', failure: { code: 'NETWORK', message: 'first compressed attempt failed' } }
    return { kind: 'text', text: `## 历史摘要\nCOMMAND-SUMMARY-${compressionCalls.length}` }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-command-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '手动压缩前的回答。' })
  host.followup(handle.agent, '手动压缩前的问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  await sleep(40)

  const before = { generation: handle.agent.session.surface.contentGeneration, events: handle.agent.session.snapshotEvents().length }
  const commands = host.ctx.commands.list(handle.agent).map(item => item.name)
  assert.ok(commands.includes('compact'))
  const first = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(first.result.kind, 'success')
  assert.match(first.result.text, /已完成主动压缩，历史摘要已覆盖至第 1 轮/)
  assert.equal(compressionCalls.length, 2)

  const afterCompress = handle.agent.session.surface.contentGeneration
  assert.equal(afterCompress, before.generation, 'Slim /compact must not replace/shadow surface nodes')
  const second = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(second.result.kind, 'success')
  assert.match(second.result.text, /已覆盖至第 1 轮，没有新的已完成轮次/)
  assert.equal(compressionCalls.length, 2)

  host.adapter.pending.push({ kind: 'text', text: '手动压缩后的回答。' })
  host.followup(handle.agent, '手动压缩后的问题。')
  await handle.agent.whenIdle()
  const nextRequest = contentsOf(mainCalls(host)[1])
  assert.match(nextRequest, /COMMAND-SUMMARY-2/)
  assert.match(nextRequest, /\[Slim 历史摘要 · 已替代第 1 轮原始问答\]/)
  assert.doesNotMatch(nextRequest, /手动压缩前的问题。/)
  assert.match(nextRequest, /手动压缩后的问题。/)
})

test('the next message is accepted while compression runs, but its first request sees the committed previous memory', async t => {
  const dir = tempDir(t, 'dsh-slim-race-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  let releaseGate
  const waiting = await enableWaitStatus(host)
  const gate = new Promise(resolveGate => { releaseGate = resolveGate })
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    if (compressionCalls.length === 1) await gate
    return { kind: 'text', text: compressionCalls.length === 1 ? '## 记忆\nMEMORY-FIRST' : '## 记忆\nMEMORY-SECOND' }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-race-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '第一轮回答。' })
  host.followup(handle.agent, '第一轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  assert.equal(compressionCalls.length, 1)

  host.adapter.pending.push({ kind: 'text', text: '第二轮回答。' })
  host.followup(handle.agent, '第二轮问题。')
  await waitFor(() => waiting('session-race-1', 2))
  assert.equal(await waiting('session-race-1', 1), false)
  assert.equal(await waiting('another-session', 2), false)
  assert.equal(await waiting('session-race-1', 2, 'guest'), false)
  assert.equal(mainCalls(host).length, 1, 'the adapter must not receive a stale turn-two request')
  assert.equal(compressionCalls.length, 1)
  releaseGate()
  await handle.agent.whenIdle()
  assert.equal(await waiting('session-race-1', 2), false)
  assert.equal(mainCalls(host).length, 2)
  const secondTurnRequest = contentsOf(mainCalls(host).at(-1))
  assert.match(secondTurnRequest, /\[第 1 轮 · 工具调用 0 次\]\n第一轮问题。/)
  assert.equal(textOf(mainCalls(host).at(-1).messages.find(m => m.role === 'assistant')), '第一轮回答。')
  assert.match(secondTurnRequest, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(secondTurnRequest, /MEMORY-FIRST/)
  assert.doesNotMatch(secondTurnRequest, /正在压缩上一轮记忆/)
  assert.match(secondTurnRequest, /第二轮问题。/)

  await waitFor(() => compressionCalls.length === 2)
  await host.waitMemory('session-race-1', 2)
  assert.equal(compressionCalls.length, 2, 'queued turn-two update should not cause an extra third call')
  assert.match(textOf(compressionCalls[1].messages[3]), /## 记忆[\s\S]*MEMORY-FIRST/)
  assert.match(textOf(compressionCalls[1].messages[1]), /第二轮回答。/)

  host.adapter.pending.push({ kind: 'text', text: '第三轮回答。' })
  host.followup(handle.agent, '第三轮问题。')
  await handle.agent.whenIdle()
  const thirdTurnRequest = contentsOf(mainCalls(host).at(-1))
  assert.match(thirdTurnRequest, /\[Slim 补充记忆 · 更新至第 2 轮\]/)
  assert.match(thirdTurnRequest, /MEMORY-SECOND/)
  assert.equal(thirdTurnRequest.includes('MEMORY-FIRST'), false)
  assert.match(thirdTurnRequest, /\[第 2 轮 · 工具调用 0 次\]\n第二轮问题。/)
})

test('a timed out wait uses prior memory, leaves compression running and does not wait at each tool step', async t => {
  const dir = tempDir(t, 'dsh-slim-wait-timeout-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionWaitMs: 200 }, extraTools: echoTools() })
  t.after(() => host.dispose())
  const waiting = await enableWaitStatus(host)
  const sessionId = 'session-timeout'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => handle.dispose())
  const gate = Promise.withResolvers()
  let calls = 0
  host.adapter.compressionHandler = async () => {
    if (++calls === 2) await gate.promise
    return { kind: 'text', text: '## 记忆\nGOOD-' + calls }
  }
  const send = async turn => {
    host.adapter.pending.push({ kind: 'text', text: 'ANSWER-' + turn })
    host.followup(handle.agent, 'QUESTION-' + turn)
    await handle.agent.whenIdle()
  }
  await send(1)
  await host.waitMemory(sessionId, 1)
  await send(2)
  host.adapter.pending.push({ kind: 'tool-call', calls: [{ id: 'echo-3', name: 'echo', args: { text: 'hi' } }] })
  const third = send(3)
  await waitFor(() => waiting(sessionId, 3))
  await third
  assert.equal(await waiting(sessionId, 3), false)
  assert.equal(mainCalls(host).length, 4)
  assert.match(contentsOf(mainCalls(host)[2]), /GOOD-1/)
  assert.match(contentsOf(mainCalls(host)[2]), /从第 2 轮起有尚未纳入/)
  assert.match(contentsOf(mainCalls(host)[2]), /ANSWER-2/)
  assert.equal(calls, 2)
  gate.resolve()
  await host.waitMemory(sessionId, 3)
  assert.equal(calls, 3)
})

test('cancelling a waiting prompt clears the notice without cancelling earlier compression', async t => {
  const host = await createHost({ slimConfig: { storageDir: tempDir(t, 'dsh-slim-wait-stop-') } })
  t.after(() => host.dispose())
  const waiting = await enableWaitStatus(host)
  const sessionId = 'session-wait-stop'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => handle.dispose())
  const gate = Promise.withResolvers()
  let compressionSignal
  host.adapter.compressionHandler = async options => {
    compressionSignal = options.signal
    await gate.promise
    return { kind: 'text', text: '## Memory\nCOMPLETE' }
  }
  host.followup(handle.agent, 'first')
  await handle.agent.whenIdle()
  host.followup(handle.agent, 'cancel me')
  await waitFor(() => waiting(sessionId, 2))
  handle.agent.cancel({ kind: 'user' })
  await handle.agent.whenIdle()
  assert.equal(await waiting(sessionId, 2), false)
  assert.equal(mainCalls(host).length, 1)
  assert.equal(compressionSignal.aborted, false)
  gate.resolve()
  await host.waitMemory(sessionId, 1)
})

test('Cordis mounts the compression tab and notices, and the dock shows only the current Slim wait', async t => {
  let bundle, view, effect, visible, check, signal, registeredView, failureNotice
  const mockReact = {
    useEffect(fn) { effect = fn },
    useState() { return [visible, value => { visible = value }] },
    useRef(value) { return { current: value } },
    createElement(tag, props, ...children) { return { tag, props, children } },
  }
  const nodeText = node => {
    if (!node || node.tag === 'style') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(nodeText).join('')
    return node.children ? nodeText(node.children) : ''
  }
  runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController, setTimeout(fn) { check = fn }, clearTimeout() { check = null },
  })
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(bundle.id, manifest.name, 'DSH loads the client module by package name')
  const client = bundle.factory(name => { assert.equal(name, 'react'); return mockReact })
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let zhDict = {}
  const services = {
    locale: {
      register(namespace, dictionaries) {
        assert.equal(namespace, 'slim')
        assert.ok(dictionaries.zh && dictionaries.en)
        zhDict = dictionaries.zh
        return () => {}
      },
      bind() { return key => zhDict[key] ?? key },
    },
    slots: {
      inject(name, mount) {
        assert.ok(
          name === 'conversation.composer.dock'
          || name === 'conversation.view'
          || name === 'settings.section'
          || name === 'settings.section.icon'
          || name === 'conversation.input.overlay',
        )
        mount()
      },
      register(options, component) {
        if (options.name === 'conversation.composer.dock' && options.id === 'slim-wait') view = component
        else if (options.name === 'conversation.composer.dock' && options.id === 'slim-failure-notice') failureNotice = component
        else if (options.name === 'conversation.view') registeredView = { options, component }
      },
    },
    connection: { rpc: { async call(channel, method, payload, abort) {
      assert.equal(channel, '/dsh-slim')
      assert.equal(method, 'waiting')
      assert.equal(payload.sessionId, 'active')
      assert.equal(payload.turn, 2)
      signal = abort
      return { ok: true, value: true }
    } } },
  }
  // Services from sibling plugins require explicit injection. Root services
  // and directly calling client.apply() would bypass Cordis's access checks.
  const provider = ctx.plugin({
    name: 'test-dsh-client-services',
    apply(scope) {
      for (const [name, value] of Object.entries(services)) scope.provide(name, value)
    },
  })
  await provider.await()
  await ctx.plugin(client).await()
  assert.equal(typeof failureNotice, 'function')
  for (const name of ['connection', 'locale', 'ui-conversation', 'ui-settings']) {
    assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-' + name), name)
  }
  assert.equal(registeredView.options.id, 'compression')
  assert.equal(registeredView.options.locale, 'slim')
  assert.equal(typeof registeredView.options.label(), 'string')
  const render = (sessionId, preset = 'slim-standard', prompt = '') => view({
    sessionId, useSession: select => select({ running: true }),
    useProjection: key => key === 'agentPreset' ? preset : [{ turn: 2, prompt }],
  })
  assert.equal(render('active'), null)
  const cleanup = effect()
  await check()
  const notice = render('active')
  assert.equal(notice.props.role, 'status')
  assert.equal(notice.props.className, 'slim-wait-bar')
  assert.equal(nodeText(notice), '正在压缩上一轮记忆，完成后自动继续')
  assert.equal(nodeText(render('active', 'slim')), '正在压缩上一轮记忆，完成后自动继续')
  assert.equal(render('other'), null)
  assert.equal(render('active', 'standard'), null)
  assert.equal(render('active', 'slim-standard', 'question'), null)
  cleanup()
  assert.equal(signal.aborted, true)
  assert.equal(check, null)
})

test('a failed unanswered turn stays pending and is compressed together with the following completed turn', async t => {
  const dir = tempDir(t, 'dsh-slim-interrupted-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    return { kind: 'text', text: '## 记忆\nMEMORY-AFTER-RECOVERY' }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-interrupted-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'error', failure: { code: 'NETWORK', message: 'simulated model outage' } })
  host.followup(handle.agent, '第一问：中断的问题。')
  await handle.agent.whenIdle()
  await sleep(80)
  assert.equal(compressionCalls.length, 0, 'a failed turn waits for the next normal completion')
  const ends = handle.agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
  assert.equal(ends.length, 1)
  assert.equal(ends[0].data.reason.kind, 'error')

  host.adapter.pending.push({ kind: 'text', text: '恢复后的回答。' })
  host.followup(handle.agent, '第二问：继续。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  await host.waitMemory('session-interrupted-1', memory => memory?.coversThroughTurn === 2)
  const secondTurnRequest = contentsOf(mainCalls(host)[1])
  assert.match(secondTurnRequest, /第一问：中断的问题。/)
  assert.equal(secondTurnRequest.includes('[第 1 轮 · 工具调用 0 次]'), false, 'pending turns stay verbatim instead of being slimmed')
  assert.match(secondTurnRequest, /\[Slim 第 1 轮状态\]\n本轮未正常完成（模型或工具执行出错（NETWORK））。没有保存到最终助手回复；不要假设用户的要求已经完成。/)
  assert.match(secondTurnRequest, /read_chat_turn\(\{turn:1\}\)/)
  assert.equal(secondTurnRequest.includes('[Slim 补充记忆'), false, 'the failed turn is not covered before its group completes')
  assert.equal(secondTurnRequest.includes('[第 1 轮 · 助手最终回复'), false)
  const secondTurnMessages = mainCalls(host)[1].messages
  assert.equal(secondTurnMessages.some(message => message.role === 'assistant'), false)
  assert.equal(secondTurnMessages.at(-1).source.kind, 'user')

  // One compression request carries the whole unit, with per-turn status and
  // no duplication between reference dialogue and new records.
  const prompt = textOf(compressionCalls[0].messages[1])
  assert.match(prompt, /\[New records · Turns 1–2 · Batch 1\/1\]/)
  assert.match(prompt, /## Turn 1\nStatus: error \(NETWORK\)/)
  assert.match(prompt, /第一问：中断的问题。/)
  assert.match(prompt, /No final reply recorded\. Do not assume completion\./)
  assert.match(prompt, /## Turn 2\nStatus: completed/)
  assert.match(prompt, /恢复后的回答。/)
  assert.equal(prompt.split('第一问：中断的问题。').length - 1, 1)
  assert.equal(prompt.split('恢复后的回答。').length - 1, 1)
  const history = prompt.split('<conversation-history>\n')[1].split('\n</conversation-history>')[0]
  assert.equal(history.includes('第一问：中断的问题。'), false)

  // The next normal turn sees the committed group memory and slimmed Q&A.
  host.adapter.pending.push({ kind: 'text', text: '第三问的回答。' })
  host.followup(handle.agent, '第三问。')
  await handle.agent.whenIdle()
  const thirdRequest = contentsOf(mainCalls(host)[2])
  assert.match(thirdRequest, /\[Slim 补充记忆 · 更新至第 2 轮\]/)
  assert.match(thirdRequest, /\[第 1 轮 · 工具调用 0 次\]\n第一问：中断的问题。/)
  assert.match(thirdRequest, /\[Slim 第 1 轮状态\]/)
  assert.match(thirdRequest, /恢复后的回答。/)
})

test('a very long live round spills old tool-result bulk to pointers, then read_tool_call retrieves the exact saved bytes', async t => {
  const dir = tempDir(t, 'dsh-slim-pressure-')
  const hugeHead = 'HUGE_START_MARKER_'
  const hugeTail = '_HUGE_END_MARKER'
  const huge = `${hugeHead}${'x'.repeat(6000)}${hugeTail}`
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      thresholdRatio: 0.65, safetyTokens: 100, coldStartToolsReserveTokens: 0,
      summaryMaxTokens: 512, compressionInputChars: 50000,
    },
    modelContext: { contextWindow: 1800, defaultMaxTokens: 200 },
    extraTools: echoTools(async args => args.text === 'BIG' ? huge : `echo:${args.text}`),
  })
  t.after(async () => { await host.dispose() })
  let compressions = 0
  host.adapter.compressionHandler = async () => { compressions += 1; return { kind: 'text', text: `## 记忆\nPRESSURE-MEMORY-${compressions}` } }
  const handle = await host.ctx.agents.create({ sessionId: 'session-pressure-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'echo', args: { text: 'BIG' }, id: 'huge-call' }] },
    { kind: 'text', text: '大结果已经处理完毕。' },
  )
  host.followup(handle.agent, '请处理一个超大的工具输出。')
  await handle.agent.whenIdle()
  await host.waitMemory('session-pressure-1', memory => memory?.coversThroughTurn === 1)
  const firstBatches = compressions
  assert.ok(firstBatches > 0)

  const calls = mainCalls(host)
  assert.equal(calls.length, 2)
  const protectedMessages = calls[1].messages
  const toolMessage = protectedMessages.at(-1)
  assert.equal(toolMessage.role, 'tool')
  const placeholder = textOf(toolMessage)
  assert.match(placeholder, /^\[Slim 上下文保护\]/)
  assert.match(placeholder, /read_tool_call\(\{turn:1, call:"001"\}\)/)
  assert.equal(protectedMessages.some(message => textOf(message).includes(hugeHead)), false, 'the huge raw result must have left the request during the live turn')
  // Tool pairing and call id survive the replacement.
  const assistantBefore = protectedMessages.find(message => message.role === 'assistant')
  assert.equal(assistantBefore.content.find(block => block.type === 'tool-call').id, toolMessage.toolCallId)

  const rawResult = handle.agent.session.snapshotEvents().find(event => event.type === 'tool/result')
  assert.equal(textOf(rawResult.data.message), huge)

  // The next round asks for the exact original by the pointer printed above.
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_tool_call', args: { turn: 1, call: '001' }, id: 'retrieve-huge' }] },
    { kind: 'text', text: '已逐字取回大结果。' },
  )
  host.followup(handle.agent, '请把刚才被移出上下文的大结果逐字取回。')
  await handle.agent.whenIdle()
  await host.waitMemory('session-pressure-1', memory => memory?.coversThroughTurn === 2)
  assert.ok(compressions > firstBatches)
  const afterRetrieval = mainCalls(host).at(-1)
  const retrievalResult = afterRetrieval.messages.at(-1)
  assert.equal(retrievalResult.role, 'tool')
  assert.ok(textOf(retrievalResult).includes(textOf(rawResult.data.message)), 'read_tool_call must include the exact raw saved bytes, not a paraphrase')
  assert.match(textOf(retrievalResult), /^第 1 轮 · 调用 \[001\]/)
})

test('provider context overflow archives old verbatim Q&A locally and retries without losing raw history or read_chat_turn access', async t => {
  const dir = tempDir(t, 'dsh-slim-overflow-')
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      thresholdRatio: 0.95, safetyTokens: 20, reserveOutputTokens: 100, coldStartToolsReserveTokens: 0, maxOverflowRetries: 2,
      summaryMaxTokens: 512, compressionInputChars: 50000,
    },
    modelContext: { contextWindow: 6000, defaultMaxTokens: 100 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  const compressionCalls = []
  host.adapter.compressionHandler = async (options) => {
    compressionCalls.push(options)
    return { kind: 'text', text: '## 记忆\nOVERFLOW-MEMORY' }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-overflow-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  const earlyQuestion = `EARLY-QUESTION-XYZ ${'第一轮问题背景与要求。'.repeat(60)}`
  const earlyAnswer = `EARLY-ANSWER-TEXT-XYZ ${'第一轮完整最终回复内容。'.repeat(60)}`
  host.adapter.pending.push({ kind: 'text', text: earlyAnswer })
  host.followup(handle.agent, earlyQuestion)
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 1)
  await host.waitMemory('session-overflow-1', memory => memory?.coversThroughTurn === 1)
  const beforeGeneration = handle.agent.session.surface.contentGeneration

  host.adapter.pending.push(
    { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'simulated provider context overflow' } },
    { kind: 'text', text: '溢出恢复后的最终回答。' },
  )
  host.followup(handle.agent, 'CURRENT-QUESTION 第二问。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 2)
  await host.waitMemory('session-overflow-1', memory => memory?.coversThroughTurn === 2)
  const calls = mainCalls(host)
  assert.equal(calls.length, 3, 'one first attempt failed, one local reduction happened, one retry succeeded')
  const retryRequest = calls[2]
  const retryContents = contentsOf(retryRequest)
  assert.match(retryContents, /\[Slim 历史归档\]/)
  assert.match(retryContents, /read_chat_turn\(\{turn:轮次号\}\)/)
  assert.equal(retryContents.includes(earlyQuestion), false, 'archived Q&A is omitted from the ordinary Q&A area')
  assert.match(retryContents, /OVERFLOW-MEMORY/)
  assert.equal(textOf(retryRequest.messages.at(-1)), 'CURRENT-QUESTION 第二问。')
  // The actual session surface and raw log were not edited by the emergency lens.
  assert.equal(handle.agent.session.surface.contentGeneration, beforeGeneration)
  assert.ok(handle.agent.session.snapshotEvents().some(event => event.type === 'user/message' && textOf(event.data).includes('EARLY-QUESTION-XYZ')))
  assert.ok(handle.agent.session.snapshotEvents().some(event => event.type === 'assistant/message' && textOf(event.data.message).includes('EARLY-ANSWER-TEXT-XYZ')))

  // Archived history remains queryable by the ordinary history tool after overflow.
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1 }, id: 'archived-history-call' }] },
    { kind: 'text', text: '归档的第一轮仍然可以查到。' },
  )
  host.followup(handle.agent, '回查归档的第一轮。')
  await handle.agent.whenIdle()
  await waitFor(() => compressionCalls.length === 3)
  const historyResult = mainCalls(host).at(-1).messages.at(-1)
  assert.equal(historyResult.role, 'tool')
  assert.match(textOf(historyResult), /用户：\nEARLY-QUESTION-XYZ/)
  assert.match(textOf(historyResult), /助手最终回复：\nEARLY-ANSWER-TEXT-XYZ/)
})

test('cancelling /compact aborts active compaction, preserves existing memory and Q&A, and later turns continue normally', async t => {
  const dir = tempDir(t, 'dsh-slim-command-cancel-')
  const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools() })
  t.after(async () => { await host.dispose() })
  let activeStarted
  const activeGate = new Promise(resolve => { activeStarted = resolve })
  host.adapter.compressionHandler = async (options) => {
    const isActive = options.messages[1]?.source?.kind === 'slim-active-compaction'
    if (isActive) {
      activeStarted()
      await new Promise((_, reject) => {
        if (options.signal.aborted) reject(options.signal.reason)
        else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    }
    return { kind: 'text', text: '## 记忆\nMEMORY-KEPT-AFTER-CANCEL' }
  }
  const handle = await host.ctx.agents.create({ sessionId: 'session-command-cancel-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })
  host.adapter.pending.push({ kind: 'text', text: '取消前的回答。' })
  host.followup(handle.agent, '取消前的问题。')
  await handle.agent.whenIdle()
  await host.waitMemory('session-command-cancel-1', 1)

  const controller = new AbortController()
  const commandPromise = host.ctx.commands.execute(handle.agent, '/compact', [], controller.signal)
  await activeGate
  controller.abort()
  await assert.rejects(commandPromise, error => error?.name === 'AbortError')
  await sleep(30)

  host.adapter.pending.push({ kind: 'text', text: '取消后的回答。' })
  host.followup(handle.agent, '取消后的问题。')
  await handle.agent.whenIdle()
  const requestAfterCancel = contentsOf(mainCalls(host)[1])
  assert.match(requestAfterCancel, /\[第 1 轮 · 工具调用 0 次\]\n取消前的问题。/)
  assert.equal(textOf(mainCalls(host)[1].messages.find(m => m.role === 'assistant')), '取消前的回答。')
  assert.match(requestAfterCancel, /MEMORY-KEPT-AFTER-CANCEL/)
  assert.doesNotMatch(requestAfterCancel, /\[Slim 历史摘要/)

  await host.waitMemory('session-command-cancel-1', 2)
  host.adapter.pending.push({ kind: 'text', text: '取消恢复后的回答。' })
  host.followup(handle.agent, '取消恢复后的问题。')
  await handle.agent.whenIdle()
  const nextRequest = contentsOf(mainCalls(host)[2])
  assert.match(nextRequest, /MEMORY-KEPT-AFTER-CANCEL/)
  assert.match(nextRequest, /\[Slim 补充记忆 · 更新至第 2 轮\]/)
  assert.match(nextRequest, /\[第 1 轮 · 工具调用 0 次\]\n取消前的问题。/)
  assert.match(nextRequest, /\[第 2 轮 · 工具调用 0 次\]\n取消后的问题。/)
})

test('pre-step protection refuses a futile irreversible archive when a huge current user input alone exceeds the budget', async t => {
  const dir = tempDir(t, 'dsh-slim-futile-guard-')
  const host = await createHost({
    slimConfig: {
      storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000,
      thresholdRatio: 0.5, reserveOutputTokens: 500, safetyTokens: 50, coldStartToolsReserveTokens: 0,
      summaryMaxTokens: 512, compressionInputChars: 50000,
    },
    modelContext: { contextWindow: 20000, defaultMaxTokens: 500 },
    extraTools: echoTools(),
  })
  t.after(async () => { await host.dispose() })
  let compressions = 0
  host.adapter.compressionHandler = async () => { compressions += 1; return { kind: 'text', text: `## 记忆\nGUARD-MEMORY-${compressions}` } }
  const handle = await host.ctx.agents.create({ sessionId: 'session-futile-guard-1', agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(async () => { await handle.dispose() })

  host.adapter.pending.push({ kind: 'text', text: '第一轮最终回复。' })
  host.followup(handle.agent, '第一轮问题。')
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 1)
  await host.waitMemory('session-futile-guard-1', memory => memory?.coversThroughTurn === 1)

  const enormousNonCuttableInput = '超长当前输入'.repeat(2200) // 13200 CJK characters, alone beyond the 9500-token max prompt budget
  host.adapter.pending.push({ kind: 'text', text: '收到。' })
  host.followup(handle.agent, enormousNonCuttableInput)
  await handle.agent.whenIdle()
  await waitFor(() => compressions === 2)
  const secondRequest = contentsOf(mainCalls(host)[1])
  assert.match(secondRequest, /\[第 1 轮 · 工具调用 0 次\]\n第一轮问题。/)
  assert.equal(textOf(mainCalls(host)[1].messages.find(m => m.role === 'assistant')), '第一轮最终回复。')
  assert.match(secondRequest, /GUARD-MEMORY-1/)
  assert.equal(secondRequest.includes('[Slim 历史归档]'), false, 'pointless archive must not be persisted when non-cuttable input alone exceeds budget')
  assert.equal(secondRequest.includes('Slim 上下文保护'), false, 'there are no current-turn tool results to cut in this test')
})
