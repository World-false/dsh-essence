import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createHost, tempDir } from './helpers/host.mjs'
import { appendOnlySession, proofsFor } from './helpers/memory-fixture.mjs'
import { makeController, normalizeState } from '../src/controller.js'
import { normalizeConfig } from '../src/index.js'
import {
  currentCompressionReasoningEffort,
  enqueueTurnCompression,
  isCurrentUnitExhausted,
  maybeStartCatchup,
  normalizeModelOverride,
  normalizeReasoningEffortOverride,
  resolveCompressionRoute,
} from '../src/compression.js'
import { SlimSettingsStore } from '../src/settings.js'
import { SlimStore } from '../src/store.js'
import { CompressionHistoryRecorder, SlimHistoryService, SlimHistoryStore } from '../src/compression-history.js'
import * as statusPlugin from '../src/status.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, { timeout = 5000, interval = 10 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await sleep(interval)
  }
  throw new Error('waitFor timed out')
}

test('compressionProvider/compressionModel persist as a pair, reject half updates, and fall back on legacy files', (t) => {
  const dir = tempDir(t, 'dsh-slim-model-settings-')
  const filePath = join(dir, 'settings.json')
  const store = new SlimSettingsStore(filePath)
  assert.equal(store.get().compressionProvider, '')
  assert.equal(store.get().compressionModel, '')

  const notified = []
  const unsub = store.subscribe(snapshot => notified.push([snapshot.compressionProvider, snapshot.compressionModel]))
  const saved = store.update({ compressionProvider: '  fake  ', compressionModel: '  m-1 ' })
  assert.equal(saved.changed, true)
  assert.equal(saved.settings.compressionProvider, 'fake')
  assert.equal(saved.settings.compressionModel, 'm-1')
  assert.equal(new SlimSettingsStore(filePath).get().compressionModel, 'm-1')
  assert.deepEqual(notified, [['fake', 'm-1']])

  // Only one field of the pair is rejected, never half-applied.
  assert.throws(() => store.update({ compressionProvider: 'other' }), err => err.code === 'invalid-request')
  assert.throws(() => store.update({ compressionModel: 'other' }), err => err.code === 'invalid-request')
  assert.throws(() => store.update({ compressionProvider: 'other', compressionModel: '' }), err => err.code === 'invalid-request')
  assert.throws(() => store.update({ compressionProvider: '', compressionModel: 'm' }), err => err.code === 'invalid-request')
  assert.throws(() => store.update({ compressionProvider: 1, compressionModel: 'm' }), err => err.code === 'invalid-request')
  assert.equal(store.get().compressionProvider, 'fake')
  assert.equal(store.get().compressionModel, 'm-1')

  // Atomic reasoning adjustment rides along with the pair in one update.
  const adjusted = store.update({
    compressionProvider: 'fake',
    compressionModel: 'm-2',
    compressionReasoningEffort: 'high',
  })
  assert.equal(adjusted.changed, true)
  assert.equal(adjusted.settings.compressionModel, 'm-2')
  assert.equal(adjusted.settings.compressionReasoningEffort, 'high')

  // Clearing both fields returns to follow-current-session.
  const cleared = store.update({ compressionProvider: '', compressionModel: '' })
  assert.equal(cleared.changed, true)
  assert.equal(cleared.settings.compressionProvider, '')
  unsub()

  // Legacy file without the fields defaults to the empty pair.
  writeFileSync(filePath, JSON.stringify({ compressionReasoningEffort: 'low' }), 'utf8')
  const legacy = new SlimSettingsStore(filePath).get()
  assert.equal(legacy.compressionProvider, '')
  assert.equal(legacy.compressionModel, '')
  assert.equal(legacy.compressionReasoningEffort, 'low')

  // Half-residual persisted values fall back to the empty pair on load.
  writeFileSync(filePath, JSON.stringify({ compressionProvider: 'fake', compressionModel: '' }), 'utf8')
  const half = new SlimSettingsStore(filePath).get()
  assert.equal(half.compressionProvider, '')
  assert.equal(half.compressionModel, '')
  writeFileSync(filePath, JSON.stringify({ compressionProvider: 42, compressionModel: 'm' }), 'utf8')
  const typed = new SlimSettingsStore(filePath).get()
  assert.equal(typed.compressionProvider, '')
  assert.equal(typed.compressionModel, '')
})

test('resolveCompressionRoute priority: dialog override > settings > static config > session > latest reply', () => {
  const session = {}
  const viewWithSelection = {
    events: [{ type: 'model/selection', data: { provider: 'sess-p', model: 'sess-m' } }],
    transcript: { rounds: [{ events: [{ type: 'assistant/message', data: { message: { source: { provider: 'old-p', model: 'old-m' } } } }] }] },
  }
  const viewNoSelection = {
    events: [],
    transcript: { rounds: [{ events: [{ type: 'assistant/message', data: { message: { source: { provider: 'old-p', model: 'old-m' } } } }] }] },
  }
  const staticConfig = { summarizationProvider: 'static-p', summarizationModel: 'static-m' }
  const settings = { compressionProvider: 'set-p', compressionModel: 'set-m' }
  const ctxWithSettings = { get: name => (name === 'slimSettings' ? { get: () => settings } : undefined) }

  // Explicit follow overrides both the settings route and static config.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, {
      slimSettings: settings,
      modelOverride: { mode: 'follow' },
    }),
    { provider: 'sess-p', model: 'sess-m' },
  )
  // Follow with no selection falls back to the latest assistant reply, still skipping configured routes.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewNoSelection, {
      slimSettings: settings,
      modelOverride: { mode: 'follow' },
    }),
    { provider: 'old-p', model: 'old-m' },
  )
  // Explicit custom wins over everything.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, {
      slimSettings: settings,
      modelOverride: { mode: 'custom', provider: ' dlg-p ', model: 'dlg-m' },
    }),
    { provider: 'dlg-p', model: 'dlg-m' },
  )
  // No override: settings route beats static config and session.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, { slimSettings: settings }),
    { provider: 'set-p', model: 'set-m' },
  )
  // Settings read through ctx behaves the same.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, { ctx: ctxWithSettings }),
    { provider: 'set-p', model: 'set-m' },
  )
  // Empty settings pair falls through to static config.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, {
      slimSettings: { compressionProvider: '', compressionModel: '' },
    }),
    { provider: 'static-p', model: 'static-m' },
  )
  // Half-residual settings pair is ignored.
  assert.deepEqual(
    resolveCompressionRoute(session, staticConfig, viewWithSelection, {
      slimSettings: { compressionProvider: 'set-p', compressionModel: '' },
    }),
    { provider: 'static-p', model: 'static-m' },
  )
  // Neither configured: session selection, then latest reply.
  assert.deepEqual(resolveCompressionRoute(session, {}, viewWithSelection), { provider: 'sess-p', model: 'sess-m' })
  assert.deepEqual(resolveCompressionRoute(session, {}, viewNoSelection), { provider: 'old-p', model: 'old-m' })

  // Override validation is strict.
  assert.equal(normalizeModelOverride(undefined), undefined)
  assert.throws(() => normalizeModelOverride(null), err => err.code === 'invalid-request')
  assert.deepEqual(normalizeModelOverride({ mode: 'follow' }), { mode: 'follow' })
  assert.throws(
    () => normalizeModelOverride({ mode: 'follow', provider: 'p', model: 'm' }),
    err => err.code === 'invalid-request',
  )
  assert.throws(() => normalizeModelOverride({ mode: 'custom', provider: 'p' }), err => err.code === 'invalid-request')
  assert.throws(() => normalizeModelOverride({ mode: 'custom', provider: ' ', model: 'm' }), err => err.code === 'invalid-request')
  assert.throws(() => normalizeModelOverride({ mode: 'bogus' }), err => err.code === 'invalid-request')
  assert.throws(() => normalizeModelOverride('follow'), err => err.code === 'invalid-request')
  assert.throws(
    () => resolveCompressionRoute(session, {}, viewWithSelection, { modelOverride: { mode: 'custom', provider: 'p' } }),
    err => err.code === 'invalid-request',
  )
  assert.equal(normalizeReasoningEffortOverride('high'), 'high')
  assert.equal(normalizeReasoningEffortOverride(undefined), undefined)
  assert.throws(() => normalizeReasoningEffortOverride(null), err => err.code === 'invalid-request')
  assert.throws(() => normalizeReasoningEffortOverride('ultra'), err => err.code === 'invalid-request')
  assert.throws(() => normalizeReasoningEffortOverride(3), err => err.code === 'invalid-request')
})

test('status RPC listModels aggregates providers, tolerates single-model failures, and enforces owner', async (t) => {
  const dir = tempDir(t, 'dsh-slim-listmodels-')
  const { Context } = await import('./helpers/host.mjs').then(m => m.loadPackage('cordis'))
  const owner = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal

  async function makeRpcHandler(withLlm) {
    const ctx = new Context()
    let rpcHandler = null
    ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
    ctx.provide('connection', { rpc: { handle(ch, h) { if (ch === '/dsh-slim') rpcHandler = h } } })
    ctx.provide('webServer', {})
    if (withLlm) {
      ctx.provide('llm', {
        listProviders: async () => [{ id: 'p1', name: 'Provider One' }, { id: 'p2', name: 'Provider Two' }],
        listModels: async provider => {
          if (provider === 'p2') throw new Error('catalog exploded')
          return [
            { provider: 'p1', id: 'reasoning-m', name: 'Reasoning', description: 'desc' },
            { provider: 'p1', id: 'bad-m', name: 'Bad' },
            { provider: 'p1', id: 'plain-m', name: 'Plain' },
          ]
        },
        resolveModelInfo: async (provider, model) => {
          if (model === 'bad-m') throw new Error('info exploded')
          if (model === 'plain-m') return { provider, id: model, name: 'Plain' }
          return {
            provider, id: model, name: 'Reasoning',
            reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high' }], defaultEffort: 'high' },
          }
        },
      })
    }
    await ctx.plugin(statusPlugin)
    t.after(async () => { await ctx.fiber.dispose().catch(() => {}) })
    return rpcHandler
  }

  const handler = await makeRpcHandler(true)
  const forbidden = await handler('listModels', {}, signal, { principal: { kind: 'user' } })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.error.code, 'forbidden')

  const listed = await handler('listModels', {}, signal, owner)
  assert.equal(listed.ok, true)
  assert.equal(listed.value.groups.length, 1, 'the failing provider is skipped, not fatal')
  const [group] = listed.value.groups
  assert.equal(group.id, 'p1')
  assert.equal(group.name, 'Provider One')
  assert.deepEqual(group.models.map(m => m.id), ['reasoning-m', 'bad-m', 'plain-m'])
  assert.equal(group.models[0].description, 'desc')
  assert.deepEqual(group.models[0].reasoning.efforts.map(e => e.id), ['low', 'high'])
  assert.equal(group.models[0].reasoning.efforts[0].name, 'Low')
  assert.equal(group.models[0].reasoning.defaultEffort, 'high')
  assert.equal(group.models[1].reasoning, undefined, 'a model whose info lookup fails stays listed without reasoning metadata')
  assert.equal(group.models[1].reasoningUnknown, true, 'a failed info lookup is marked reasoningUnknown, distinct from a known non-reasoning model')
  assert.equal(group.models[2].reasoning, undefined)
  assert.equal(group.models[2].reasoningUnknown, undefined, 'a successfully resolved non-reasoning model carries no reasoningUnknown flag')
  assert.equal(group.models[0].reasoningUnknown, undefined)
  assert.ok(listed.value.failures.some(f => f.provider === 'p2'))
  assert.ok(listed.value.failures.some(f => f.provider === 'p1' && f.model === 'bad-m'))

  const bareHandler = await makeRpcHandler(false)
  const empty = await bareHandler('listModels', {}, signal, owner)
  assert.deepEqual(empty, { ok: true, value: { groups: [], failures: [] } })
})

test('buildModelCatalog marks sync-throwing and unavailable info lookups as reasoningUnknown without losing the group', async () => {
  const syncThrowing = {
    listProviders: async () => [{ id: 'p1', name: 'Provider One' }],
    listModels: async () => [
      { provider: 'p1', id: 'sync-bad-m', name: 'Sync Bad' },
      { provider: 'p1', id: 'plain-m', name: 'Plain' },
      { provider: 'p1', id: 'reasoning-m', name: 'Reasoning' },
    ],
    // Deliberately not async: a synchronous throw must not abort the .map().
    resolveModelInfo(provider, model) {
      if (model === 'sync-bad-m') throw new Error('sync info exploded')
      if (model === 'plain-m') return Promise.resolve({ provider, id: model, name: 'Plain' })
      return Promise.resolve({
        provider, id: model, name: 'Reasoning',
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      })
    },
  }
  const catalog = await statusPlugin.buildModelCatalog(syncThrowing, new AbortController().signal)
  assert.equal(catalog.groups.length, 1)
  const models = catalog.groups[0].models
  assert.deepEqual(models.map(m => m.id), ['sync-bad-m', 'plain-m', 'reasoning-m'])
  assert.equal(models[0].reasoning, undefined)
  assert.equal(models[0].reasoningUnknown, true, 'synchronous resolveModelInfo throw is contained and marked unknown')
  assert.equal(models[1].reasoning, undefined)
  assert.equal(models[1].reasoningUnknown, undefined, 'resolved plain model is known non-reasoning, not unknown')
  assert.deepEqual(models[2].reasoning.efforts.map(e => e.id), ['low', 'high'])
  assert.equal(models[2].reasoningUnknown, undefined)
  assert.ok(catalog.failures.some(f => f.provider === 'p1' && f.model === 'sync-bad-m'))

  const withoutInfo = await statusPlugin.buildModelCatalog({
    listProviders: async () => [{ id: 'p1', name: 'Provider One' }],
    listModels: async () => [{ provider: 'p1', id: 'only-m', name: 'Only' }],
  }, new AbortController().signal)
  assert.equal(withoutInfo.groups[0].models[0].reasoningUnknown, true, 'missing resolveModelInfo marks every model reasoningUnknown')
  assert.equal(withoutInfo.groups[0].models[0].reasoning, undefined)
})

test('status RPC compactGenerate strictly validates model and reasoning overrides', async (t) => {
  const dir = tempDir(t, 'dsh-slim-compact-validate-')
  const { Context } = await import('./helpers/host.mjs').then(m => m.loadPackage('cordis'))
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', { rpc: { handle(ch, h) { if (ch === '/dsh-slim') rpcHandler = h } } })
  ctx.provide('webServer', {})
  t.after(async () => { await ctx.fiber.dispose().catch(() => {}) })
  await ctx.plugin(statusPlugin)
  const generated = []
  ctx.get('slimCompactBridge').register('validate-session', {
    generate: options => { generated.push(options); return { previewId: 'pv-1', status: 'running', groups: [] } },
  })
  const owner = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal
  const call = payload => rpcHandler('compactGenerate', { sessionId: 'validate-session', ...payload }, signal, owner)

  const halfCustom = await call({ groups: [], modelOverride: { mode: 'custom', provider: 'p' } })
  assert.equal(halfCustom.ok, false)
  assert.equal(halfCustom.error.code, 'invalid-request')
  const badMode = await call({ groups: [], modelOverride: { mode: 'pinned' } })
  assert.equal(badMode.ok, false)
  const badEffort = await call({ groups: [], reasoningEffortOverride: 'ultra' })
  assert.equal(badEffort.ok, false)
  const nullOverride = await call({ groups: [], modelOverride: null })
  assert.equal(nullOverride.ok, false)
  assert.equal(nullOverride.error.code, 'invalid-request')
  const nullEffort = await call({ groups: [], reasoningEffortOverride: null })
  assert.equal(nullEffort.ok, false)
  const followWithModel = await call({ groups: [], modelOverride: { mode: 'follow', provider: 'p', model: 'm' } })
  assert.equal(followWithModel.ok, false)
  assert.equal(followWithModel.error.code, 'invalid-request')
  assert.equal(generated.length, 0)

  const follow = await call({
    groups: [{ itemIds: ['turn-1'] }],
    modelOverride: { mode: 'follow' },
    reasoningEffortOverride: 'max',
  })
  assert.equal(follow.ok, true)
  assert.deepEqual(generated.at(-1).modelOverride, { mode: 'follow' })
  assert.equal(generated.at(-1).reasoningEffortOverride, 'max')

  const custom = await call({
    groups: [],
    modelOverride: { mode: 'custom', provider: ' p1 ', model: ' m1 ' },
  })
  assert.equal(custom.ok, true)
  assert.deepEqual(generated.at(-1).modelOverride, { mode: 'custom', provider: 'p1', model: 'm1' })
  assert.equal(generated.at(-1).reasoningEffortOverride, undefined)
})

// Minimal append-only controller fixture mirroring test/reliability.test.mjs.
function routeFixture(settingsStore, { efforts = null } = {}) {
  const events = []
  const calls = []
  const session = appendOnlySession(events, 'model-route-fixture')
  let persisted = null
  const store = { save: async (_, state) => { persisted = structuredClone(state) } }
  function appendTurn(turn) {
    const add = (type, data) => events.push({ type, data, seq: events.length })
    add('turn/start', { turn })
    add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `question ${turn}` }] })
    add('assistant/message', {
      turn, step: 1,
      message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: 'answer' }] },
    })
    add('turn/end', { turn, reason: { kind: 'completed' } })
    return events.length - 1
  }
  function restart(outcome) {
    const config = normalizeConfig({
      compressionRetryDelayMs: 0, compressionRetries: 10, summaryMaxTokens: 4096, compressionMaxOutputTokens: 16384,
    })
    const ctl = makeController({
      session, config, logger: {},
      store,
      state: normalizeState(persisted, session.id, events, null, proofsFor(events)),
    })
    ctl.ctx = {
      get: name => (name === 'slimSettings' ? settingsStore : undefined),
      llm: {
        resolveModelInfo: async () => ({
          context: { contextWindow: 1000000 }, defaultMaxTokens: 4096,
          ...(efforts ? { reasoning: { efforts } } : {}),
        }),
        async *stream(request) {
          calls.push(request)
          const kind = outcome(request)
          if (kind === 'stop' && request.tools?.some(tool => tool.name === 'finish_memory')) {
            const args = JSON.stringify({ content: '## Memory\nsaved' })
            yield { type: 'tool-call-delta', index: 0, id: `w-${calls.length}`, name: 'write', argumentsDelta: args }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `w-${calls.length}`, name: 'write', arguments: args } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'text-delta', index: 0, text: kind === 'stop' ? '## Memory\nsaved' : 'PARTIAL' }
          yield { type: 'finish', reason: { kind, failure: { code: 'NETWORK', message: 'boom' } } }
        },
      },
    }
    return ctl
  }
  return { appendTurn, calls, restart }
}

test('switching the settings compression model lifts exhausted-route pause and retries on the new route', async (t) => {
  const dir = tempDir(t, 'dsh-slim-model-route-lift-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'old-model' })
  const { appendTurn, calls, restart } = routeFixture(settingsStore)
  appendTurn(1)

  const exhausted = restart(() => 'max-tokens')
  await maybeStartCatchup(exhausted)
  assert.ok(calls.length >= 2, 'bounded recovery attempts ran before exhaustion')
  assert.ok(calls.every(call => call.model === 'old-model'), 'auto compression starts on the settings route')
  assert.equal(exhausted.state.compression.retry.exhausted, true)
  assert.equal(isCurrentUnitExhausted(exhausted), true)

  // Same route: fresh turns do not re-queue the exhausted unit.
  const paused = restart(() => 'stop')
  assert.equal(enqueueTurnCompression(paused, 1, 3), null)
  assert.equal(isCurrentUnitExhausted(paused), true)

  // Settings-page model switch: pause lifts immediately, backlog retries on the new route.
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'new-model' })
  const switched = restart(() => 'stop')
  assert.equal(isCurrentUnitExhausted(switched), false)
  await maybeStartCatchup(switched, { ignoreThrottle: true })
  assert.equal(calls.at(-1).model, 'new-model')
  assert.equal(switched.state.memory?.coversThroughTurn, 1)
  assert.equal(switched.state.compression.retry, null)
})

test('startCompactionPreview honors dialog overrides end-to-end and CLI /compact uses settings defaults', async (t) => {
  const dir = tempDir(t, 'dsh-slim-model-preview-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  const host = await createHost({ slim: false })
  t.after(() => host.dispose())

  const origResolveModel = host.adapter.resolveModel.bind(host.adapter)
  host.adapter.resolveModel = async (provider, model) => ({
    ...(await origResolveModel(provider, model)),
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off' }, { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' }, { id: 'max', name: 'Max' },
      ],
    },
  })
  host.ctx.provide('slimSettings', settingsStore)
  host.ctx.provide('slimHistory', new SlimHistoryService(dir))
  const compactControllers = new Map()
  host.ctx.provide('slimCompactBridge', {
    register(sessionId, handlers) {
      compactControllers.set(sessionId, handlers)
      return () => { if (compactControllers.get(sessionId) === handlers) compactControllers.delete(sessionId) }
    },
    get(sessionId) { return compactControllers.get(sessionId) ?? null },
  })
  const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
  await host.ctx.plugin(slimModule, { mode: 'standard', storageDir: dir, compressionRetries: 0, compressionDelayTurns: 0 })

  const compCalls = []
  let previewGate = null
  let releasePreviewGate = null
  host.adapter.compressionHandler = async options => {
    compCalls.push(options)
    if (previewGate && !options.tools) await previewGate
    if (Array.isArray(options.tools) && options.tools.some(tool => tool.name === 'finish_memory')) {
      return { kind: 'text', text: `## Memory\nAUTO-${compCalls.length}` }
    }
    return { kind: 'text', text: `## Historical Summary\nACTIVE-${compCalls.length}` }
  }

  settingsStore.update({
    compressionProvider: 'fake', compressionModel: 'settings-model', compressionReasoningEffort: 'low',
  })
  const handle = await host.ctx.agents.create({
    sessionId: 'model-preview-session',
    agentOptions: { provider: 'fake', model: 'session-model' },
  })
  t.after(async () => { await handle.dispose().catch(() => {}) })
  const agent = handle.agent
  host.adapter.pending.push({ kind: 'text', text: 'Answer 1' })
  host.followup(agent, 'Question 1')
  await agent.whenIdle()
  await waitFor(() => compCalls.some(call => call.model === 'settings-model'))
  assert.equal(compCalls.find(call => call.purpose === 'compaction').reasoningEffort, 'low')

  // A second turn gives the preview two independent groups.
  host.adapter.pending.push({ kind: 'text', text: 'Answer 2' })
  host.followup(agent, 'Question 2')
  await agent.whenIdle()
  await waitFor(() => compCalls.filter(call => call.model === 'settings-model').length >= 2)

  const bridge = compactControllers.get('model-preview-session')
  assert.ok(bridge)
  const inspected = bridge.inspect()
  assert.ok(inspected.items.length >= 2, 'two ruler items are needed for the two-group preview')
  const twoGroups = [
    { itemIds: [inspected.items[0].id] },
    { itemIds: [inspected.items[1].id] },
  ]
  const toolLessCallsSince = mark => compCalls.slice(mark).filter(call => !call.tools)

  // Dialog override across two groups: follow the session model at max effort.
  // A settings change after group 1 is sent must not switch group 2's route.
  let mark = compCalls.length
  previewGate = new Promise(resolve => { releasePreviewGate = resolve })
  const started = bridge.generate({
    groups: twoGroups,
    modelOverride: { mode: 'follow' },
    reasoningEffortOverride: 'max',
  })
  await waitFor(() => toolLessCallsSince(mark).length >= 1)
  settingsStore.update({
    compressionProvider: 'fake', compressionModel: 'changed-model', compressionReasoningEffort: 'off',
  })
  releasePreviewGate()
  previewGate = null
  await waitFor(() => bridge.progress(started.previewId).status === 'ready')
  const preview = bridge.progress(started.previewId)
  const followCalls = toolLessCallsSince(mark)
  assert.equal(followCalls.length, 2, 'both groups generated exactly one preview call')
  assert.ok(followCalls.every(call => call.model === 'session-model'),
    'explicit follow must override the settings fixed model for every group')
  assert.ok(followCalls.every(call => call.reasoningEffort === 'max'),
    'captured override is immune to mid-generation settings changes')
  assert.equal(preview.groups.length, 2)
  assert.ok(preview.groups.every(group => group.generator?.model === 'session-model' && group.reasoningEffort === 'max'))
  await bridge.discard(started.previewId)

  // Without dialog overrides, both groups use the route fixed at job start;
  // a mid-generation settings change must not reroute group 2.
  settingsStore.update({ compressionReasoningEffort: 'high' })
  mark = compCalls.length
  previewGate = new Promise(resolve => { releasePreviewGate = resolve })
  const defaulted = bridge.generate({ groups: twoGroups })
  await waitFor(() => toolLessCallsSince(mark).length >= 1)
  settingsStore.update({
    compressionProvider: 'fake', compressionModel: 'later-model', compressionReasoningEffort: 'low',
  })
  releasePreviewGate()
  previewGate = null
  await waitFor(() => bridge.progress(defaulted.previewId).status === 'ready')
  const defaultCalls = toolLessCallsSince(mark)
  assert.equal(defaultCalls.length, 2)
  assert.ok(defaultCalls.every(call => call.model === 'changed-model' && call.reasoningEffort === 'high'),
    'default route is fixed at job start for all groups')
  await bridge.discard(defaulted.previewId)

  // CLI/SDK /compact has no dialog: it uses the latest settings-page defaults.
  mark = compCalls.length
  const outcome = await host.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
  assert.equal(outcome.result.kind, 'success')
  const cliCalls = toolLessCallsSince(mark)
  assert.equal(cliCalls.length, 1)
  assert.equal(cliCalls[0].model, 'later-model')
  assert.equal(cliCalls[0].reasoningEffort, 'low')
})

test('settings route change in a live session lifts the paused notice and resumes without restart or manual throttle bypass', async (t) => {
  const dir = tempDir(t, 'dsh-slim-model-subscription-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  const host = await createHost({ slim: false })
  t.after(() => host.dispose())
  host.ctx.provide('slimSettings', settingsStore)
  const history = new SlimHistoryService(dir)
  host.ctx.provide('slimHistory', history)
  const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
  await host.ctx.plugin(slimModule, {
    mode: 'standard', storageDir: dir, compressionRetries: 10, compressionRetryDelayMs: 1,
    catchupBackoffMs: 60000, summaryMaxTokens: 4096, compressionMaxOutputTokens: 16384,
  })

  let failCompactions = true
  const compCalls = []
  host.adapter.compressionHandler = async options => {
    compCalls.push(options)
    if (failCompactions) return { kind: 'max-tokens', text: 'PARTIAL' }
    return { kind: 'text', text: '## Memory\nRECOVERED' }
  }
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'old-model' })
  const sessionId = 'model-subscription-session'
  const handle = await host.ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'fake', model: 'session-model' },
  })
  t.after(async () => { await handle.dispose().catch(() => {}) })
  host.adapter.pending.push({ kind: 'text', text: 'Answer 1' })
  host.followup(handle.agent, 'Question 1')
  await handle.agent.whenIdle()

  const store = new SlimStore(dir)
  await waitFor(() => store.load(sessionId)?.compression?.retry?.exhausted === true)
  assert.ok(compCalls.length >= 2 && compCalls.every(call => call.model === 'old-model'))
  const pausedNotice = history.failureNotice(sessionId)
  assert.ok(pausedNotice?.paused, `expected a paused notice before the switch, got ${JSON.stringify(pausedNotice)}`)

  // No restart, no new turn, no manual catch-up: the settings subscription in
  // src/index.js alone must clear the backoff and resume on the new route.
  failCompactions = false
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'new-model' })
  await waitFor(() => store.load(sessionId)?.memory?.coversThroughTurn === 1)
  assert.ok(compCalls.some(call => call.model === 'new-model'), 'recovery ran on the new settings route')
  assert.equal(history.failureNotice(sessionId), null, 'paused notice is gone after the route switch')
})

test('mid-run settings change: failed old-config run re-queues immediately on the new config without polluting new backoff/pause', async (t) => {
  const dir = tempDir(t, 'dsh-slim-midrun-rerun-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'old-model', compressionReasoningEffort: 'high' })
  const events = []
  const calls = []
  const session = appendOnlySession(events, 'midrun-rerun-session')
  let persisted = null
  const store = { save: async (_, state) => { persisted = structuredClone(state) } }
  const add = (type, data) => events.push({ type, data, seq: events.length })
  add('turn/start', { turn: 1 })
  add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'question 1' }] })
  add('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: 'answer' }] },
  })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  let releaseFirst
  const firstGate = new Promise(r => { releaseFirst = r })
  let firstSeen
  const firstStarted = new Promise(r => { firstSeen = r })
  const config = normalizeConfig({
    compressionRetryDelayMs: 0, compressionRetries: 0, catchupBackoffMs: 60000,
    summaryMaxTokens: 4096, compressionMaxOutputTokens: 16384,
  })
  const ctl = makeController({
    session, config, logger: {},
    store,
    state: normalizeState(persisted, session.id, events, null, proofsFor(events)),
  })
  ctl.ctx = {
    get: name => (name === 'slimSettings' ? settingsStore : undefined),
    llm: {
      resolveModelInfo: async () => ({
        context: { contextWindow: 1000000 }, defaultMaxTokens: 4096,
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
      }),
      async *stream(request) {
        calls.push(request)
        if (calls.length === 1) {
          firstSeen()
          await firstGate
          yield { type: 'text-delta', index: 0, text: 'PARTIAL' }
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'boom' } } }
          return
        }
        if (request.tools?.some(tool => tool.name === 'finish_memory')) {
          const args = JSON.stringify({ content: '## Memory\nsaved-on-new-config' })
          yield { type: 'tool-call-delta', index: 0, id: `w-${calls.length}`, name: 'write', argumentsDelta: args }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `w-${calls.length}`, name: 'write', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '## Memory\nsaved-on-new-config' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }

  const running = maybeStartCatchup(ctl, { ignoreThrottle: true })
  assert.ok(running, 'first run must start')
  await firstStarted
  assert.equal(calls[0].model, 'old-model')
  assert.equal(calls[0].reasoningEffort, 'high')

  // User switches model + effort while the old run is still in flight.
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'new-model', compressionReasoningEffort: 'low' })
  // The settings subscription path (src/index.js) would call maybeStartCatchup
  // here; emulate it so configChangedDuringRun is recorded.
  maybeStartCatchup(ctl, { ignoreThrottle: true })
  releaseFirst()

  // Old run fails; worker must immediately re-queue on the new config
  // despite catchupBackoffMs=60000 (old failure must not throttle the new one).
  await waitFor(() => ctl.state.memory?.coversThroughTurn === 1, { timeout: 8000 })
  assert.ok(calls.length >= 2, 'new-config rerun must have fired without waiting for backoff or a new turn')
  assert.equal(calls.at(-1).model, 'new-model')
  assert.equal(calls.at(-1).reasoningEffort, 'low')
  assert.equal(isCurrentUnitExhausted(ctl), false, 'old-config failure must not pause the new config')
  assert.equal(ctl.state.compression.retry, null)
  await running.catch(() => {})
})

test('effort-only change lifts exhausted pause (retry effort mismatch), same effort keeps it paused', async (t) => {
  const dir = tempDir(t, 'dsh-slim-effort-pause-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionProvider: 'fake', compressionModel: 'same-model', compressionReasoningEffort: 'high' })
  const events = []
  const session = appendOnlySession(events, 'effort-pause-session')
  const add = (type, data) => events.push({ type, data, seq: events.length })
  add('turn/start', { turn: 1 })
  add('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'question 1' }] })
  add('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake-1' }, content: [{ type: 'text', text: 'answer' }] },
  })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const targetSeq = events.length - 1
  const digests = proofsFor(events)
  const retry = {
    targetTurn: 1, targetSeq,
    historyDigest: digests.get(targetSeq),
    plan: { level: 6, maxTokens: null, chunkBudget: null, omitHistory: false },
    exhausted: true,
    provider: 'fake', model: 'same-model',
    reasoningEffort: 'high', reasoningEffortKnown: true,
  }
  const store = { save: async () => {} }
  const mk = () => {
    const config = normalizeConfig({ compressionRetryDelayMs: 0, summaryMaxTokens: 4096 })
    const ctl = makeController({
      session, config, logger: {},
      store,
      state: normalizeState({ schema: 1, sessionId: session.id, compression: { last: null, retry: structuredClone(retry) } }, session.id, events, null, digests),
    })
    ctl.ctx = { get: name => (name === 'slimSettings' ? settingsStore : undefined), llm: {} }
    return ctl
  }
  assert.equal(mk().state.compression.retry.exhausted, true)
  assert.equal(isCurrentUnitExhausted(mk()), true, 'same route+effort stays paused')
  settingsStore.update({ compressionReasoningEffort: 'low' })
  assert.equal(isCurrentUnitExhausted(mk()), false, 'effort-only change lifts the pause')
  settingsStore.update({ compressionReasoningEffort: 'default' })
  assert.equal(isCurrentUnitExhausted(mk()), false, 'lowering back to default also lifts (known non-null stored effort)')
})

test('exhausted pause identity uses the requested effort: model-downgraded and non-reasoning configs keep the pause and banner until the setting changes', async (t) => {
  async function scenario({ settingEffort, efforts, sentEffort, changedEffort, label }) {
    const dir = tempDir(t, `dsh-slim-effort-pause-identity-${label}-`)
    const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
    settingsStore.update({
      compressionProvider: 'fake', compressionModel: 'same-model', compressionReasoningEffort: settingEffort,
    })
    const { appendTurn, calls, restart } = routeFixture(settingsStore, { efforts })
    appendTurn(1)

    const exhaustedCtl = restart(() => 'max-tokens')
    await maybeStartCatchup(exhaustedCtl)
    const retry = exhaustedCtl.state.compression.retry
    assert.equal(retry.exhausted, true, `${label}: bounded retries exhaust`)
    assert.ok(calls.length >= 2, `${label}: recovery attempts ran`)
    assert.ok(calls.every(call => call.reasoningEffort === sentEffort),
      `${label}: sent effort is the model-matched value (${String(sentEffort)})`)
    // The stored pause identity must be the requested setting effort, the
    // same口径 the compare side recomputes live — not the matched value.
    assert.equal(retry.reasoningEffort, settingEffort,
      `${label}: retry stores the requested effort, not the matched sent effort`)

    const restarted = restart(() => 'stop')
    assert.equal(isCurrentUnitExhausted(restarted), true, `${label}: unchanged config stays paused after restart`)
    assert.equal(enqueueTurnCompression(restarted, 1, 3), null, `${label}: paused unit is not re-queued`)

    // Paused banner: the live snapshot's effort comes from the same helper
    // src/index.js feeds into failureNotice.
    const sessionId = restarted.session.id
    const seq = retry.targetSeq
    const transcript = restarted.view().transcript
    const recorder = new CompressionHistoryRecorder(
      new SlimHistoryStore(dir), sessionId, { warn() {} },
      () => null, () => restarted.digests(), () => null, () => [],
      () => transcript, () => restarted.state.compression?.retry,
    )
    recorder.beginAttempt(1, seq, 'turn', { inputChars: 100 }, 1000)
    recorder.failAttempt(1, seq, Object.assign(new Error('quota exceeded'), { code: 'RATE_LIMIT' }), true, {}, 1100)
    await recorder.chain
    const svc = new SlimHistoryService(dir)
    svc.registerLive(sessionId, {
      snapshot: () => ({
        history: recorder.history,
        memory: null,
        compaction: null,
        compactions: [],
        retry: restarted.state.compression?.retry,
        transcript,
        route: { provider: 'fake', model: 'same-model' },
        currentReasoningEffort: currentCompressionReasoningEffort(
          restarted, restarted.view(), settingsStore.get().compressionReasoningEffort,
        ),
      }),
    })
    const notice = svc.failureNotice(sessionId)
    assert.ok(notice?.paused, `${label}: paused banner stays visible under the unchanged config, got ${JSON.stringify(notice)}`)
    recorder.dispose()

    // Changing the effort lifts both the pause and the banner.
    settingsStore.update({ compressionReasoningEffort: changedEffort })
    assert.equal(isCurrentUnitExhausted(restart(() => 'stop')), false, `${label}: effort change lifts the pause`)
    assert.equal(svc.failureNotice(sessionId), null, `${label}: effort change lifts the paused banner`)
  }

  await scenario({
    label: 'downgraded',
    settingEffort: 'xhigh',
    efforts: [{ id: 'low' }, { id: 'high' }],
    sentEffort: 'high',
    changedEffort: 'low',
  })
  await scenario({
    label: 'non-reasoning',
    settingEffort: 'high',
    efforts: null,
    sentEffort: undefined,
    changedEffort: 'default',
  })
})

test('effort-only switch after exhaustion restarts with full retries and a fresh plan', async (t) => {
  const dir = tempDir(t, 'dsh-slim-effort-switch-fresh-retry-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({
    compressionProvider: 'fake', compressionModel: 'effort-model', compressionReasoningEffort: 'high',
  })
  const { appendTurn, calls, restart } = routeFixture(settingsStore, {
    efforts: [{ id: 'low' }, { id: 'high' }],
  })
  appendTurn(1)

  const exhaustedCtl = restart(() => 'max-tokens')
  await maybeStartCatchup(exhaustedCtl)
  const degraded = exhaustedCtl.state.compression.retry
  assert.equal(degraded.exhausted, true)
  assert.ok(degraded.plan.level > 1, 'exhaustion leaves a degraded recovery plan behind')
  const phaseOneCalls = calls.length
  assert.ok(phaseOneCalls >= 2)

  // Same model, effort only: the inherited exhausted retry must be dropped
  // inside compressOnce (matchesRetry with the effort), restoring the full
  // attempt budget and the initial plan instead of attempts = 1.
  settingsStore.update({ compressionReasoningEffort: 'low' })
  let phaseTwo = 0
  const ctl = restart(() => (++phaseTwo <= 2 ? 'max-tokens' : 'stop'))
  assert.equal(isCurrentUnitExhausted(ctl), false, 'effort-only switch lifts the pause')
  await maybeStartCatchup(ctl, { ignoreThrottle: true })

  assert.equal(ctl.state.memory?.coversThroughTurn, 1, 'fresh retries run until success instead of stopping after one attempt')
  assert.equal(ctl.state.compression.retry, null)
  const retryCalls = calls.slice(phaseOneCalls)
  assert.ok(retryCalls.length >= 3, `expected at least 2 failed attempts plus the successful one, got ${retryCalls.length}`)
  assert.ok(retryCalls.every(call => call.reasoningEffort === 'low'), 'new config effort is sent')
  assert.equal(retryCalls[0].maxTokens, 4096, 'first new-config attempt uses the fresh initial plan, not the degraded one')
})
