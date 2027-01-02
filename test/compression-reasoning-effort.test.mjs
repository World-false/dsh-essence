import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createHost, tempDir, toolCallChunks } from './helpers/host.mjs'
import {
  COMPRESSION_REASONING_EFFORTS,
  DEFAULT_SLIM_SETTINGS,
  isValidCompressionReasoningEffort,
  SlimSettingsStore,
} from '../src/settings.js'
import {
  matchReasoningEffort,
  resolveCompressionReasoningEffort,
  resolveSessionModelSelection,
} from '../src/compression.js'
import { SlimHistoryService, SlimHistoryStore } from '../src/compression-history.js'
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

async function runTurn(host, agent, text) {
  host.followup(agent, text)
  await agent.whenIdle()
}

const DEEPSEEK_INFO = {
  reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] },
}
const NO_MAX_INFO = {
  reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] },
}
const NO_OFF_INFO = {
  reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
}
const OFF_ONLY_INFO = {
  reasoning: { efforts: [{ id: 'off' }] },
}

test('SlimSettingsStore validates, persists, and notifies compressionReasoningEffort changes', (t) => {
  const dir = tempDir(t, 'dsh-slim-effort-settings-')
  const filePath = join(dir, 'settings.json')
  const store = new SlimSettingsStore(filePath)
  assert.equal(DEFAULT_SLIM_SETTINGS.compressionReasoningEffort, 'default')
  assert.equal(store.get().compressionReasoningEffort, 'default')

  const notified = []
  const unsub = store.subscribe(snapshot => notified.push(snapshot.compressionReasoningEffort))

  for (const level of COMPRESSION_REASONING_EFFORTS) {
    assert.equal(isValidCompressionReasoningEffort(level), true)
    const res = store.update({ compressionReasoningEffort: level })
    if (level === 'default') {
      assert.equal(res.changed, false)
    } else {
      assert.equal(res.changed, true)
      assert.equal(res.settings.compressionReasoningEffort, level)
      assert.equal(new SlimSettingsStore(filePath).get().compressionReasoningEffort, level)
    }
  }
  assert.deepEqual(notified, COMPRESSION_REASONING_EFFORTS.filter(v => v !== 'default'))

  for (const invalid of ['', 'high ', 'auto', 'ultra', 1, null, true, undefined, {}]) {
    assert.equal(isValidCompressionReasoningEffort(invalid), false)
    assert.equal(store.update({ compressionReasoningEffort: invalid }).changed, false)
    assert.equal(store.get().compressionReasoningEffort, 'max')
  }

  // Disk corruption / unknown value falls back to 'default'
  writeFileSync(filePath, JSON.stringify({ compressionReasoningEffort: 'bogus' }), 'utf8')
  assert.equal(new SlimSettingsStore(filePath).get().compressionReasoningEffort, 'default')
  unsub()
})

test('resolveSessionModelSelection keeps newer reasoningEffort on same model and never inherits stale effort across model switch', () => {
  // Same provider+model, only reasoningEffort changed -> pending must NOT be cleared by older request/header
  const sameModelSwitch = {
    events: [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } } } },
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' } },
    ],
  }
  assert.deepEqual(
    resolveSessionModelSelection({}, {}, sameModelSwitch),
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
  )

  // Older request/header matching provider+model+effort clears pending
  const matched = {
    events: [
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' } },
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' } } } },
    ],
  }
  assert.deepEqual(
    resolveSessionModelSelection({}, {}, matched),
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
  )

  // Switching to a new model WITHOUT explicit reasoningEffort must NOT inherit previous model's reasoningEffort
  const newModelNoEffort = {
    events: [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'old-model', reasoningEffort: 'max' } } } },
      { type: 'model/selection', data: { provider: 'openai', model: 'new-model' } },
    ],
  }
  assert.deepEqual(
    resolveSessionModelSelection({}, {}, newModelNoEffort),
    { provider: 'openai', model: 'new-model', reasoningEffort: undefined },
  )
  assert.equal(
    resolveCompressionReasoningEffort({ setting: 'follow', info: DEEPSEEK_INFO, session: {}, view: newModelNoEffort }),
    undefined,
  )

  // Switching same model back to omitted reasoningEffort must also NOT keep stale effort
  const sameModelCleared = {
    events: [
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } } } },
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat' } },
    ],
  }
  assert.equal(
    resolveCompressionReasoningEffort({ setting: 'follow', info: DEEPSEEK_INFO, session: {}, view: sameModelCleared }),
    undefined,
  )

  // No events -> fall back to session.requestHeader()?.config
  const sessionFallback = {
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'max' } }),
  }
  assert.equal(
    resolveCompressionReasoningEffort({ setting: 'follow', info: DEEPSEEK_INFO, session: sessionFallback, view: { events: [] } }),
    'max',
  )

  // model/selection omitting reasoningEffort followed by request/header with same provider+model and concrete effort
  // must clear pending so 'follow' does NOT get stuck on stale undefined.
  const omittedThenHeader = {
    events: [
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat' } },
      { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } } } },
    ],
  }
  assert.deepEqual(
    resolveSessionModelSelection({}, {}, omittedThenHeader),
    { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  )
  assert.equal(
    resolveCompressionReasoningEffort({ setting: 'follow', info: DEEPSEEK_INFO, session: {}, view: omittedThenHeader }),
    'high',
  )

  // No selection anywhere -> undefined ('default')
  assert.equal(
    resolveCompressionReasoningEffort({ setting: 'follow', info: DEEPSEEK_INFO, session: {}, view: { events: [] } }),
    undefined,
  )
})

test('matchReasoningEffort and resolveCompressionReasoningEffort handle exact, nearest-lower, off, and missing capabilities', () => {
  // default / invalid setting -> omit
  assert.equal(resolveCompressionReasoningEffort({ setting: 'default', info: DEEPSEEK_INFO, session: {}, view: { events: [] } }), undefined)
  assert.equal(resolveCompressionReasoningEffort({ setting: 'invalid', info: DEEPSEEK_INFO, session: {}, view: { events: [] } }), undefined)

  // exact match
  assert.equal(matchReasoningEffort('off', DEEPSEEK_INFO), 'off')
  assert.equal(matchReasoningEffort('low', DEEPSEEK_INFO), 'low')
  assert.equal(matchReasoningEffort('high', DEEPSEEK_INFO), 'high')
  assert.equal(matchReasoningEffort('max', DEEPSEEK_INFO), 'max')

  // equidistant -> lower level; never downgrade non-off to off
  assert.equal(matchReasoningEffort('medium', DEEPSEEK_INFO), 'low')
  assert.equal(matchReasoningEffort('minimal', DEEPSEEK_INFO), 'low')
  assert.equal(matchReasoningEffort('xhigh', DEEPSEEK_INFO), 'high')
  assert.equal(matchReasoningEffort('max', NO_MAX_INFO), 'high')

  // off unsupported -> lowest supported level in REASONING_EFFORT_LEVELS
  assert.equal(matchReasoningEffort('off', NO_OFF_INFO), 'low')
  assert.equal(matchReasoningEffort('off', { reasoning: { efforts: [{ id: 'minimal' }, { id: 'medium' }, { id: 'high' }] } }), 'minimal')
  assert.equal(matchReasoningEffort('off', { reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } }), 'high')
  assert.equal(matchReasoningEffort('off', { reasoning: { efforts: [{ id: 'unknown' }] } }), undefined)

  // off-only model -> non-off omitted, off kept
  assert.equal(matchReasoningEffort('minimal', OFF_ONLY_INFO), undefined)
  assert.equal(matchReasoningEffort('high', OFF_ONLY_INFO), undefined)
  assert.equal(matchReasoningEffort('off', OFF_ONLY_INFO), 'off')

  // missing info / missing reasoning / empty efforts -> omit
  assert.equal(matchReasoningEffort('high', undefined), undefined)
  assert.equal(matchReasoningEffort('high', null), undefined)
  assert.equal(matchReasoningEffort('high', {}), undefined)
  assert.equal(matchReasoningEffort('high', { reasoning: {} }), undefined)
  assert.equal(matchReasoningEffort('high', { reasoning: { efforts: [] } }), undefined)
})

test('all 4 compression pipelines pass or omit reasoningEffort, apply changes immediately, and persist history records', async (t) => {
  const dir = tempDir(t, 'dsh-slim-effort-pipelines-')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  let compSeq = 0
  const host = await createHost({
    slim: false,
  })
  t.after(() => host.dispose())

  // Make the fake adapter advertise DeepSeek-style efforts (off / low / high / max)
  // so real dsh-llm validation runs on every stream call.
  const origResolveModel = host.adapter.resolveModel.bind(host.adapter)
  host.adapter.resolveModel = async (provider, model) => ({
    ...(await origResolveModel(provider, model)),
    reasoning: {
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' },
      ],
    },
  })
  host.ctx.provide('slimSettings', settingsStore)
  const slimHistory = new SlimHistoryService(dir)
  host.ctx.provide('slimHistory', slimHistory)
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
  host.adapter.compressionHandler = async (options) => {
    compCalls.push(options)
    compSeq += 1
    if (Array.isArray(options.tools) && options.tools.some(tool => tool.name === 'finish_memory')) {
      // Multi-round tool loop on turn 2 to verify consistent reasoningEffort inside one attempt
      if (compCalls.filter(c => c.reasoningEffort === 'low').length === 1 && settingsStore.get().compressionReasoningEffort === 'medium') {
        return {
          kind: 'chunks',
          chunks: toolCallChunks([
            { id: `eff-bad-${compSeq}`, name: 'edit', args: { old_string: 'NO_SUCH_TEXT', new_string: 'X' } },
          ]),
        }
      }
      return {
        kind: 'chunks',
        chunks: toolCallChunks([
          { id: `eff-w-${compSeq}`, name: 'write', args: { content: `## Memory\nEFF-TOOLS-${compSeq}` } },
          { id: `eff-f-${compSeq}`, name: 'finish_memory', args: {} },
        ]),
      }
    }
    return { kind: 'text', text: `## Memory\nEFF-TEXT-${compSeq}` }
  }

  const sessionId = 'effort-all-4'
  const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'fake-ds' } })
  t.after(async () => { await handle.dispose().catch(() => {}) })
  const agent = handle.agent

  const historyStore = new SlimHistoryStore(dir)
  const waitRecord = async (predicate) => {
    let matched
    await waitFor(() => {
      matched = historyStore.load(sessionId).records.find(predicate)
      return Boolean(matched)
    })
    return matched
  }

  // 1a. Default ('default') -> auto tools mode omits reasoningEffort
  host.adapter.pending.push({ kind: 'text', text: 'Answer 1' })
  await runTurn(host, agent, 'Question 1')
  const turn1 = await waitRecord(r => r.kind === 'auto' && r.turn === 1 && r.status === 'success')
  assert.equal(compCalls.length, 1)
  assert.equal('reasoningEffort' in compCalls[0], false)
  assert.equal(turn1.reasoningEffort, null)

  // 1b. Switch to 'medium' live -> matched to 'low' across both rounds of one auto tools attempt
  settingsStore.update({ compressionReasoningEffort: 'medium' })
  host.adapter.pending.push({ kind: 'text', text: 'Answer 2' })
  await runTurn(host, agent, 'Question 2')
  const turn2 = await waitRecord(r => r.kind === 'auto' && r.turn === 2 && r.status === 'success')
  assert.equal(compCalls.length, 3)
  assert.equal(compCalls[1].reasoningEffort, 'low')
  assert.equal(compCalls[2].reasoningEffort, 'low')
  assert.equal(turn2.reasoningEffort, 'low')

  // 2. Switch to text mode + 'xhigh' live -> matched to 'high'
  settingsStore.update({ compressionMode: 'text', compressionReasoningEffort: 'xhigh' })
  host.adapter.pending.push({ kind: 'text', text: 'Answer 3' })
  await runTurn(host, agent, 'Question 3')
  const turn3 = await waitRecord(r => r.kind === 'auto' && r.turn === 3 && r.status === 'success')
  assert.equal(compCalls.length, 4)
  assert.equal(compCalls[3].reasoningEffort, 'high')
  assert.equal(turn3.reasoningEffort, 'high')

  // 3. Interactive /compact preview group -> switch to 'max' live
  settingsStore.update({ compressionReasoningEffort: 'max' })
  const bridge = compactControllers.get(sessionId)
  assert.ok(bridge)
  const inspected = bridge.inspect()
  assert.ok(inspected.items.length >= 1)
  const started = bridge.generate({ groups: [{ itemIds: [inspected.items[0].id] }] })
  await waitFor(() => bridge.progress(started.previewId).status === 'ready')
  const preview = bridge.progress(started.previewId)
  assert.equal(compCalls.length, 5)
  assert.equal(compCalls[4].reasoningEffort, 'max')
  await bridge.commit({ previewId: started.previewId, selectedGroupIds: [preview.groups[0].id] })
  const activePartial = await waitRecord(r => r.kind === 'active' && r.mode === 'partial' && r.status === 'success')
  assert.equal(activePartial.reasoningEffort, 'max')

  // 4. Direct /compact full compaction -> switch to 'follow' after model/selection sets 'high'
  settingsStore.update({ compressionReasoningEffort: 'follow' })
  agent.session.append('model/selection', { provider: 'fake', model: 'fake-ds', reasoningEffort: 'high' })
  const outcome = await host.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
  assert.equal(outcome.result.kind, 'success')
  assert.equal(compCalls.length, 6)
  assert.equal(compCalls[5].reasoningEffort, 'high')
  const activeFull = await waitRecord(r => r.kind === 'active' && r.mode === 'full' && r.status === 'success')
  assert.equal(activeFull.reasoningEffort, 'high')
})

test('status RPC persists compressionReasoningEffort updates', async (t) => {
  const dir = tempDir(t, 'dsh-slim-effort-rpc-')
  const { Context } = await import('./helpers/host.mjs').then(m => m.loadPackage('cordis'))
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', { rpc: { handle(ch, h) { if (ch === '/dsh-slim') rpcHandler = h } } })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)
  const owner = { principal: { kind: 'owner' } }
  const updated = await rpcHandler('updateSettings', { compressionReasoningEffort: 'low' }, new AbortController().signal, owner)
  assert.equal(updated.ok, true)
  assert.equal(updated.value.compressionReasoningEffort, 'low')
  const reread = await rpcHandler('getSettings', {}, new AbortController().signal, owner)
  assert.equal(reread.value.compressionReasoningEffort, 'low')
  await ctx.fiber.dispose()
})

test('client settings UI and compression record detail render reasoningEffort cleanly in zh and en', async () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const registered = new Map()
  let bundle, messages, dictsByLocale
  let currentSettings = { ...DEFAULT_SLIM_SETTINGS }
  const sampleRecords = [
    {
      kind: 'auto', recordId: null, turn: 2, seq: 20, status: 'success', reason: 'turn',
      attempts: 1, durationMs: 1200, inputChars: 500, outputChars: 100, chunkCount: 1,
      reasoningEffort: 'low', generator: { provider: 'prov-x', model: 'model-y' }, updatedAt: 1000, finishedAt: 2200, revision: 2,
    },
    {
      // Legacy record without reasoningEffort field
      kind: 'auto', recordId: null, turn: 1, seq: 10, status: 'success', reason: 'turn',
      attempts: 1, durationMs: 800, inputChars: 400, outputChars: 80, chunkCount: 1,
      updatedAt: 500, finishedAt: 1300, revision: 1,
    },
  ]

  function createReactHarness() {
    let index = 0
    let dirty = true
    let effects = []
    const hooks = []
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(tag, props, ...children) { return { tag, props, children } },
      useRef(initial) { return hooks[index++] ??= { current: initial } },
      useState(initial) {
        const slot = hooks[index++] ??= { value: typeof initial === 'function' ? initial() : initial }
        return [slot.value, update => {
          const next = typeof update === 'function' ? update(slot.value) : update
          if (Object.is(slot.value, next)) return
          slot.value = next
          dirty = true
        }]
      },
      useEffect(effect, deps) {
        const slot = hooks[index++] ??= {}
        if (slot.deps && deps && deps.length === slot.deps.length
          && deps.every((dep, i) => Object.is(dep, slot.deps[i]))) return
        slot.deps = deps
        effects.push(() => {
          slot.cleanup?.()
          slot.cleanup = effect()
        })
      },
    }
    return {
      React,
      async settle(render) {
        let tree
        for (let attempt = 0; attempt < 12; attempt++) {
          if (dirty) {
            index = 0
            dirty = false
            tree = render()
            const pending = effects
            effects = []
            for (const effect of pending) effect()
          }
          await nextTick()
          if (!dirty) return tree
        }
        assert.fail('Component did not settle')
      },
    }
  }

  function nodes(value) {
    if (Array.isArray(value)) return value.flatMap(child => nodes(child))
    if (typeof value?.tag === 'function') return nodes(value.tag({ ...value.props, children: value.children }))
    return value?.tag ? [value, ...nodes(value.children)] : []
  }
  function textContent(value) {
    if (value?.tag === 'style') return ''
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    if (Array.isArray(value)) return value.map(textContent).join(' ')
    if (typeof value?.tag === 'function') return textContent(value.tag({ ...value.props, children: value.children }))
    return value?.children ? textContent(value.children) : ''
  }

  for (const locale of ['zh', 'en']) {
    registered.clear()
    const harness = createReactHarness()
    const t = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
    runInNewContext(source, {
      window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
      AbortController,
      setTimeout: () => 1,
      clearTimeout: () => {},
      navigator: { clipboard: { async writeText() {} } },
    })
    bundle.factory(() => harness.React).apply({
      effect(fn) { return fn() },
      locale: {
        register(_ns, dicts) {
          dictsByLocale = dicts
          messages = dicts[locale]
        },
        bind() { return t },
      },
      slots: {
        inject(_name, mount) { mount() },
        register(slot, component) { registered.set(`${slot.name}:${slot.id}`, { slot, component }) },
      },
      connection: {
        rpc: {
          async call(_channel, method, payload) {
            if (method === 'getSettings') return { ok: true, value: { ...currentSettings } }
            if (method === 'updateSettings') {
              currentSettings = { ...currentSettings, ...payload }
              return { ok: true, value: { ...currentSettings } }
            }
            if (method === 'compressionOverview') return { ok: true, value: { revision: 'r2', total: 2, currentRevision: 0, active: false, live: true } }
            if (method === 'compressionCurrent') return { ok: true, value: { memory: null, compaction: null, compactions: [], revision: 0, live: true } }
            if (method === 'compressionRecords') return { ok: true, value: { records: sampleRecords, total: 2, revision: 'r2', live: true } }
            if (method === 'compressionSummary') return { ok: true, value: { summary: '## Memory\nOK' } }
            return { ok: true, value: null }
          },
        },
      },
    })

    assert.equal(dictsByLocale.zh['settings.compressionTitle'], '压缩策略')
    assert.equal(dictsByLocale.en['settings.compressionTitle'], 'Compression')
    assert.match(dictsByLocale.zh['settings.reasoningDesc'], /最低档位/)
    assert.match(dictsByLocale.en['settings.reasoningDesc'], /lowest supported level/i)
    assert.doesNotMatch(Object.values(dictsByLocale[locale]).join('\n'), /\bslim\b/i)

    // Settings section check
    const SettingsComp = registered.get('settings.section:dsh-slim').component
    let settingsTree = await harness.settle(() => SettingsComp())
    assert.match(textContent(settingsTree), locale === 'zh' ? /压缩策略/ : /Compression/)
    const effortSelect = nodes(settingsTree).find(n => n.tag === 'select' && n.props?.['aria-label'] === t('settings.reasoningLabel'))
    assert.ok(effortSelect, 'reasoning effort select must exist')
    assert.equal(effortSelect.props.className, 'slim-mode-select')
    assert.deepEqual(
      effortSelect.children.flat().map(opt => opt.props.value),
      COMPRESSION_REASONING_EFFORTS,
    )
    if (locale === 'zh') {
      await effortSelect.props.onChange({ target: { value: 'high' } })
      settingsTree = await harness.settle(() => SettingsComp())
      assert.equal(currentSettings.compressionReasoningEffort, 'high')
    }

    // Compression record detail check (new record shows reasoningEffort, legacy record omits it)
    const viewHarness = createReactHarness()
    bundle.factory(() => viewHarness.React).apply({
      effect(fn) { return fn() },
      locale: { register() {}, bind() { return t } },
      slots: {
        inject(_name, mount) { mount() },
        register(slot, component) { if (slot.id === 'compression') registered.set('view', { slot, component }) },
      },
      connection: {
        rpc: {
          async call(_channel, method) {
            if (method === 'compressionOverview') return { ok: true, value: { revision: 'r2', total: 2, currentRevision: 0, active: false, live: true } }
            if (method === 'compressionCurrent') return { ok: true, value: { memory: null, compaction: null, compactions: [], revision: 0, live: true } }
            if (method === 'compressionRecords') return { ok: true, value: { records: sampleRecords, total: 2, revision: 'r2', live: true } }
            if (method === 'compressionSummary') return { ok: true, value: { summary: '## Memory\nOK' } }
            return { ok: true, value: null }
          },
        },
      },
    })
    const ViewComp = registered.get('view').component
    const renderView = () => ViewComp({
      sessionId: 'ui-effort-session',
      useSession: select => select({ running: false }),
      useProjection: () => 'slim-standard',
      t,
    })
    let viewTree = await viewHarness.settle(renderView)
    const expandNew = nodes(viewTree).find(n => n.props?.['aria-label'] === t('record.toggleExpand', { turn: 2 }))
    assert.ok(expandNew)
    expandNew.props.onClick()
    viewTree = await viewHarness.settle(renderView)
    assert.match(textContent(viewTree), new RegExp(`${t('record.reasoningEffortLabel')}\\s+low`))
    assert.match(textContent(viewTree), new RegExp(`${t('record.generatorLabel')}\\s+prov-x / model-y`))

    const expandOld = nodes(viewTree).find(n => n.props?.['aria-label'] === t('record.toggleExpand', { turn: 1 }))
    assert.ok(expandOld)
    expandOld.props.onClick()
    viewTree = await viewHarness.settle(renderView)
    // Label should appear exactly once (only for turn 2, not legacy turn 1)
    const occurrences = textContent(viewTree).split(t('record.reasoningEffortLabel')).length - 1
    assert.equal(occurrences, 1)
    const generatorOccurrences = textContent(viewTree).split(t('record.generatorLabel')).length - 1
    assert.equal(generatorOccurrences, 1)
  }

  // Backward-compatible history normalization for legacy record without reasoningEffort
  const historyDir = tempDir({}, 'dsh-slim-legacy-history-')
  const store = new SlimHistoryStore(historyDir)
  const legacyPath = store.indexPath('legacy-s')
  const { mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  mkdirSync(dirname(legacyPath), { recursive: true })
  writeFileSync(legacyPath, JSON.stringify({
    schema: 1,
    sessionId: 'legacy-s',
    revision: 1,
    records: [{
      kind: 'auto', recordId: null, turn: 1, seq: 10, status: 'success', reason: 'turn',
      attempts: 1, durationMs: 800, inputChars: 400, outputChars: 80, chunkCount: 1,
      updatedAt: 500, finishedAt: 1300, revision: 1,
    }],
  }), 'utf8')
  const loaded = store.load('legacy-s')
  assert.equal(loaded.records.length, 1)
  assert.equal(loaded.records[0].reasoningEffort, null)
})
