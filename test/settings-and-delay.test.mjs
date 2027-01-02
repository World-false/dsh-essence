import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createHost, loadPackage, tempDir, textChunks, toolCallChunks } from './helpers/host.mjs'
import { DEFAULT_SLIM_SETTINGS, MAX_COMPRESSION_DELAY_TURNS, SlimSettingsStore, isValidDelay, normalizeSlimSettings } from '../src/settings.js'
import { normalizeConfig } from '../src/index.js'
import { SlimHistoryService } from '../src/compression-history.js'
import { SlimStore } from '../src/store.js'
import * as statusPlugin from '../src/status.js'
import { buildSlimMessages } from '../src/context.js'
import { captureEffective } from '../src/effective.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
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

async function runTurn(host, agent, text) {
  host.followup(agent, text)
  await agent.whenIdle()
}

test('SlimSettingsStore persists settings atomically, normalizes invalid fields, and freezes session defaults', (t) => {
  const dir = tempDir(t, 'dsh-slim-settings-store-')
  const filePath = join(dir, 'settings.json')
  const store = new SlimSettingsStore(filePath)
  assert.deepEqual(store.get(), DEFAULT_SLIM_SETTINGS)

  const blank = {}
  assert.equal(store.captureSession(blank), 0)
  const first = store.update({ enableSlimPtc: false, compressionDelayTurns: 1, unknown: 123 })
  assert.equal(first.changed, true)
  assert.deepEqual(first.settings, {
    enableSlimPtc: false,
    enableSlimStandard: true,
    hiddenPresetIds: ['slim'],
    compressionDelayTurns: 1,
    compressionMode: 'tools',
    compressionProvider: '',
    compressionModel: '',
    compressionReasoningEffort: 'default',
    useGitBashInFullAccess: false,
    includeCompactionInUsage: true,
  })
  assert.equal(store.captureSession(blank), 0)

  const noop = store.update({ enableSlimPtc: false, compressionDelayTurns: 'invalid' })
  assert.equal(noop.changed, false)
  assert.equal(store.captureSession(blank), 0)
  for (const invalid of [-1, 1.5, true, null, Infinity, Number.MAX_SAFE_INTEGER + 1, MAX_COMPRESSION_DELAY_TURNS + 1, 9999999]) {
    assert.equal(store.update({ compressionDelayTurns: invalid }).changed, false)
  }
  assert.equal(store.captureSession({}), 1)

  const reloaded = new SlimSettingsStore(filePath)
  assert.deepEqual(reloaded.get(), {
    enableSlimPtc: false,
    enableSlimStandard: true,
    hiddenPresetIds: ['slim'],
    compressionDelayTurns: 1,
    compressionMode: 'tools',
    compressionProvider: '',
    compressionModel: '',
    compressionReasoningEffort: 'default',
    useGitBashInFullAccess: false,
    includeCompactionInUsage: true,
  })

  // Bidirectional sync, dedupe/trim, and preserving unloaded plugin IDs
  const withHidden = store.update({ hiddenPresetIds: [' unloaded-plugin ', 'standard', 'standard', '', 42, 'slim'] })
  assert.equal(withHidden.changed, true)
  assert.deepEqual(withHidden.settings.hiddenPresetIds, ['unloaded-plugin', 'standard', 'slim'])
  assert.equal(withHidden.settings.enableSlimPtc, false)
  assert.equal(withHidden.settings.enableSlimStandard, true)
  assert.equal(store.update({ hiddenPresetIds: 'not-an-array' }).changed, false)

  // Updating legacy booleans preserves unloaded-plugin and standard
  const reopenPtc = store.update({ enableSlimPtc: true, enableSlimStandard: false })
  assert.equal(reopenPtc.changed, true)
  assert.deepEqual(reopenPtc.settings.hiddenPresetIds, ['unloaded-plugin', 'standard', 'slim-standard'])
  assert.equal(reopenPtc.settings.enableSlimPtc, true)
  assert.equal(reopenPtc.settings.enableSlimStandard, false)

  // Returned array is a defensive copy
  const snap = store.get()
  snap.hiddenPresetIds.push('mutated')
  assert.deepEqual(store.get().hiddenPresetIds, ['unloaded-plugin', 'standard', 'slim-standard'])

  // Combined patch applies hiddenPresetIds first, then explicit boolean overrides
  const combined = store.update({ hiddenPresetIds: ['slim', 'ptc'], enableSlimPtc: true })
  assert.equal(combined.changed, true)
  assert.deepEqual(combined.settings.hiddenPresetIds, ['ptc'])
  assert.equal(combined.settings.enableSlimPtc, true)

  // Legacy-only file migrates into hiddenPresetIds
  writeFileSync(filePath, JSON.stringify({ enableSlimPtc: false, enableSlimStandard: false, compressionDelayTurns: 2 }), 'utf8')
  const migrated = new SlimSettingsStore(filePath).get()
  assert.deepEqual(migrated.hiddenPresetIds, ['slim', 'slim-standard'])
  assert.equal(migrated.enableSlimPtc, false)
  assert.equal(migrated.enableSlimStandard, false)
  assert.equal(migrated.compressionDelayTurns, 2)

  // When a valid hiddenPresetIds array exists on disk, it is authoritative over conflicting legacy booleans
  writeFileSync(filePath, JSON.stringify({ hiddenPresetIds: [], enableSlimPtc: false, enableSlimStandard: false }), 'utf8')
  const authoritativeEmpty = new SlimSettingsStore(filePath).get()
  assert.deepEqual(authoritativeEmpty.hiddenPresetIds, [])
  assert.equal(authoritativeEmpty.enableSlimPtc, true)
  assert.equal(authoritativeEmpty.enableSlimStandard, true)

  assert.equal(store.update({ compressionMode: 'text' }).changed, true)
  assert.equal(store.get().compressionMode, 'text')
  assert.equal(new SlimSettingsStore(filePath).get().compressionMode, 'text')
  for (const invalid of ['tools ', '', 'json', 1, null, true, undefined]) {
    assert.equal(store.update({ compressionMode: invalid }).changed, false)
    assert.equal(store.get().compressionMode, 'text')
  }
  store.update({ compressionMode: 'tools' })
  assert.equal(store.get().compressionMode, 'tools')

  writeFileSync(filePath, JSON.stringify({ compressionMode: 'bogus' }), 'utf8')
  assert.equal(new SlimSettingsStore(filePath).get().compressionMode, 'tools')
  store.update({ compressionMode: 'tools' })
})

test('compression delay turns are capped at MAX_COMPRESSION_DELAY_TURNS everywhere', (t) => {
  assert.equal(MAX_COMPRESSION_DELAY_TURNS, 100)
  assert.equal(isValidDelay(0), true)
  assert.equal(isValidDelay(100), true)
  assert.equal(isValidDelay(101), false)
  assert.equal(isValidDelay(9999999), false)
  assert.equal(normalizeSlimSettings({ compressionDelayTurns: 100 }).compressionDelayTurns, 100)
  assert.equal(normalizeSlimSettings({ compressionDelayTurns: 101 }).compressionDelayTurns, 100)
  assert.equal(normalizeSlimSettings({ compressionDelayTurns: 9999999 }).compressionDelayTurns, 100)
  assert.equal(normalizeSlimSettings({ compressionDelayTurns: -1 }).compressionDelayTurns, 0)
  assert.equal(normalizeSlimSettings({ compressionDelayTurns: 1.5 }).compressionDelayTurns, 0)
  assert.equal(normalizeConfig({ compressionDelayTurns: 100 }).compressionDelayTurns, 100)
  assert.equal(normalizeConfig({ compressionDelayTurns: 9999999 }).compressionDelayTurns, 0)

  const dir = tempDir(t, 'dsh-slim-delay-cap-')
  const store = new SlimSettingsStore(join(dir, 'settings.json'))
  assert.equal(store.update({ compressionDelayTurns: 100 }).changed, true)
  assert.equal(store.get().compressionDelayTurns, 100)
  assert.equal(store.update({ compressionDelayTurns: 101 }).changed, false)
  assert.equal(store.get().compressionDelayTurns, 100)
})

test('SlimSettingsStore backs up corrupt settings files and writes atomically without leaving temp files', (t) => {
  const dir = tempDir(t, 'dsh-slim-settings-corrupt-')
  const filePath = join(dir, 'settings.json')
  const brokenPayload = '{ "compressionMode": "tools", invalid json'
  writeFileSync(filePath, brokenPayload, 'utf8')

  const warnings = []
  const logger = { warn(msg) { warnings.push(msg) } }
  const store = new SlimSettingsStore(filePath, logger)
  assert.deepEqual(store.get(), DEFAULT_SLIM_SETTINGS)
  assert.ok(warnings.some(w => /could not read settings/.test(w)), 'should warn on corrupt settings file')

  const backups = readdirSync(dir).filter(name => name.startsWith('settings.json.corrupt-'))
  assert.equal(backups.length, 1, 'corrupt settings file must be backed up with timestamp suffix')
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), brokenPayload)

  // Subsequent save writes clean settings without removing the backup or leaving .tmp files
  const saved = store.update({ compressionDelayTurns: 3 })
  assert.equal(saved.changed, true)
  assert.equal(new SlimSettingsStore(filePath).get().compressionDelayTurns, 3)
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), brokenPayload)
  assert.equal(readdirSync(dir).some(name => name.endsWith('.tmp')), false, 'no temp files should remain after save')
})

test('SlimSettingsStore fallback copy overwrites a single .corrupt file when rename fails repeatedly', { skip: process.platform !== 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process')
  const dir = tempDir(t, 'dsh-slim-settings-lock-')
  const filePath = join(dir, 'settings.json')
  const brokenPayload = '{ "broken": true'
  writeFileSync(filePath, brokenPayload, 'utf8')

  // Hold a FileShare.Read lock so readFileSync and copyFileSync succeed while renameSync fails.
  const locker = spawn('pwsh', [
    '-NoProfile',
    '-Command',
    `$fs = [System.IO.File]::Open('${filePath.replaceAll("'", "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('LOCKED'); [Console]::In.ReadLine() | Out-Null; $fs.Close()`,
  ], { stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => { try { locker.kill() } catch {} })
  await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('lock helper timed out')), 5000)
    locker.stdout.on('data', (chunk) => {
      out += chunk.toString()
      if (out.includes('LOCKED')) {
        clearTimeout(timer)
        resolve()
      }
    })
    locker.once('error', reject)
  })

  const warnings = []
  const logger = { warn(msg) { warnings.push(msg) } }
  new SlimSettingsStore(filePath, logger)
  new SlimSettingsStore(filePath, logger)

  locker.stdin.end('\n')
  await new Promise(resolve => locker.once('close', resolve))

  const files = readdirSync(dir)
  assert.equal(files.filter(name => name.startsWith('settings.json.corrupt-')).length, 0, 'fallback copy must not create timestamped backups')
  assert.equal(files.filter(name => name === 'settings.json.corrupt').length, 1, 'fallback copy must reuse fixed settings.json.corrupt')
  assert.equal(readFileSync(join(dir, 'settings.json.corrupt'), 'utf8'), brokenPayload)
  assert.ok(warnings.some(w => /copied unreadable settings file/.test(w)))
})

test('status RPC serves getSettings/updateSettings to owner only and persists changes', async (t) => {
  const dir = tempDir(t, 'dsh-slim-settings-rpc-')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: {
      handle(channel, handler) {
        if (channel === '/dsh-slim') rpcHandler = handler
      },
    },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)
  assert.ok(rpcHandler)

  const denied = await rpcHandler('getSettings', {}, new AbortController().signal, { principal: { kind: 'guest' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'forbidden')

  const ownerPeer = { principal: { kind: 'owner' } }
  const initial = await rpcHandler('getSettings', {}, new AbortController().signal, ownerPeer)
  assert.equal(initial.ok, true)
  // getSettings additionally reports the (here absent) static-config
  // fallback route; the persisted settings themselves stay unchanged.
  assert.deepEqual(initial.value, {
    ...DEFAULT_SLIM_SETTINGS,
    staticCompressionRoute: null,
    hasStaticCompressionRoute: false,
  })

  const updated = await rpcHandler('updateSettings', { enableSlimStandard: false, compressionDelayTurns: 1 }, new AbortController().signal, ownerPeer)
  assert.equal(updated.ok, true)
  // updateSettings carries the same static-fallback fields as getSettings,
  // so the client's normalize-on-save cannot strip them.
  assert.deepEqual(updated.value, {
    enableSlimPtc: true,
    enableSlimStandard: false,
    hiddenPresetIds: ['slim-standard'],
    compressionDelayTurns: 1,
    compressionMode: 'tools',
    compressionProvider: '',
    compressionModel: '',
    compressionReasoningEffort: 'default',
    useGitBashInFullAccess: false,
    includeCompactionInUsage: true,
    staticCompressionRoute: null,
    hasStaticCompressionRoute: false,
  })

  const reread = await rpcHandler('getSettings', {}, new AbortController().signal, ownerPeer)
  assert.deepEqual(reread.value, updated.value)

  // listPresets is owner-only and safely returns empty list without agentPresets
  const deniedList = await rpcHandler('listPresets', {}, new AbortController().signal, { principal: { kind: 'guest' } })
  assert.equal(deniedList.ok, false)
  assert.equal(deniedList.error.code, 'forbidden')
  const emptyList = await rpcHandler('listPresets', {}, new AbortController().signal, ownerPeer)
  assert.deepEqual(emptyList, { ok: true, value: { presets: [] } })
  await ctx.fiber.dispose()
})

test('listPresets returns unfiltered presets to owner, filters hidden built-in/custom/Essence presets, and cleans up on unload', async (t) => {
  const dir = tempDir(t, 'dsh-slim-list-presets-rpc-')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: {
      handle(channel, handler) {
        if (channel === '/dsh-slim') rpcHandler = handler
      },
    },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)

  const samplePresets = [
    { id: 'slim', name: 'Essence-PTC', description: 'PTC wrapper', order: 10, isDefault: false },
    { id: 'slim-standard', name: 'Essence-标准', description: 'Standard wrapper', order: 11, isDefault: false },
    { id: 'standard', order: 1, isDefault: true },
    { id: 'ptc', order: 2, isDefault: false },
    { id: 'third-party', name: 'Custom Helper', description: 'External preset', order: 20, isDefault: false, broken: 'missing plugin' },
  ]
  const rawListFn = async function () {
    return { presets: samplePresets.map(item => ({ ...item })) }
  }
  const presetsService = { remoteExportList: rawListFn }
  const presetPlugin = await ctx.plugin({
    name: 'mock-presets',
    apply(inner) { inner.provide('agentPresets', presetsService) },
  })
  await nextTick()

  const ownerPeer = { principal: { kind: 'owner' } }
  const guestPeer = { principal: { kind: 'guest' } }
  assert.equal((await rpcHandler('listPresets', {}, new AbortController().signal, guestPeer)).error.code, 'forbidden')

  await rpcHandler('updateSettings', { hiddenPresetIds: ['slim', 'standard', 'ptc', 'third-party'] }, new AbortController().signal, ownerPeer)
  const filtered = await presetsService.remoteExportList()
  assert.deepEqual(filtered.presets.map(p => p.id), ['slim-standard'])

  const unfiltered = await rpcHandler('listPresets', {}, new AbortController().signal, ownerPeer)
  assert.equal(unfiltered.ok, true)
  assert.deepEqual(unfiltered.value.presets.map(p => p.id), ['slim', 'slim-standard', 'standard', 'ptc', 'third-party'])
  assert.equal(unfiltered.value.presets.find(p => p.id === 'standard').isDefault, true)
  assert.equal(unfiltered.value.presets.find(p => p.id === 'third-party').broken, 'missing plugin')

  // Unloading agentPresets restores original remoteExportList and clears saved reader reference
  await presetPlugin.dispose()
  assert.equal(presetsService.remoteExportList, rawListFn)
  const afterDispose = await rpcHandler('listPresets', {}, new AbortController().signal, ownerPeer)
  assert.deepEqual(afterDispose, { ok: true, value: { presets: [] } })

  await ctx.fiber.dispose()
})

test('disabling a Slim preset hides it from remoteExportList while existing sessions keep running and survive restart', async (t) => {
  const root = tempDir(t, 'dsh-slim-preset-toggle-')
  const sessionRoot = join(root, 'sessions')
  const storageDir = join(root, 'storages', 'dsh-slim', 'sessions')
  mkdirSync(root, { recursive: true })

  async function bootHost() {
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
    const persistence = await loadPackage('dsh-session-persistence-jsonl')
    const { Loader } = await loadPackage('cordis-plugin-loader')
    const AgentPresetRegistry = (await loadPackage('dsh-agent-preset-registry')).default
    const AgentPreset = (await loadPackage('dsh-agent-preset')).default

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
          this.compressionCount += 1
          if (options.tools?.some(t => t.name === 'finish_memory')) {
            yield* toolCallChunks([{ id: 'toggle-w-' + this.compressionCount, name: 'write', args: { content: `## Memory\nTOGGLE-MEMORY-${this.compressionCount}` } }])
          } else {
            yield* textChunks(`## 历史摘要\nTOGGLE-SUMMARY-${this.compressionCount}`)
          }
          return
        }
        if (options.purpose !== undefined) {
          yield* textChunks('aux')
          return
        }
        const spec = this.mainQueue.shift() ?? { text: 'OK-REPLY' }
        if (spec.calls) yield* toolCallChunks(spec.calls)
        else yield* textChunks(spec.text)
      }
    }

    const adapter = new ScriptedAdapter()
    const ctx = new Context()
    ctx.provide('dshHomePath', (...parts) => join(root, ...parts))
    await ctx.plugin(timerMod.default ?? timerMod)
    await ctx.plugin(llmMod.default)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: 'Test agent.' })
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(persistence, { root: sessionRoot, compression: 'none' })
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(Loader, { baseUrl: `${pathToFileURL(root).href}/` })
    await ctx.plugin(AgentPresetRegistry, { default: 'standard', selectedDefault: 'standard' })
    await ctx.plugin(statusPlugin)
    await ctx.plugin(AgentPreset, { id: 'standard', name: 'Standard', plugins: [] })
    const slimRuntimeUrl = pathToFileURL(join(process.cwd(), 'src/index.js')).href
    await ctx.plugin(AgentPreset, {
      id: 'slim',
      name: 'Essence-PTC',
      plugins: [{ name: slimRuntimeUrl, config: { presetId: 'slim', mode: 'ptc', storageDir } }],
    })
    await ctx.plugin(AgentPreset, {
      id: 'slim-standard',
      name: 'Essence-标准',
      plugins: [{ name: slimRuntimeUrl, config: { presetId: 'slim-standard', mode: 'standard', storageDir } }],
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    return { ctx, adapter, createUserMessage }
  }

  let host = await bootHost()
  try {
    const initialIds = (await host.ctx.agentPresets.remoteExportList()).presets.map(item => item.id)
    assert.ok(initialIds.includes('slim'))
    assert.ok(initialIds.includes('slim-standard'))

    const sessionId = 'existing-standard-slim'
    const handle = await host.ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'mock', model: 'm1' },
      setup: async (agentCtx, agent) => {
        await host.ctx.agentPresets.mount(agentCtx, 'standard')
        host.ctx.get('slimSettings').update({ compressionDelayTurns: 5 })
        await host.ctx.agentPresets.select(agent, 'slim-standard')
      },
    })
    const agent = handle.agent; const session = handle.agent.session
    host.adapter.mainQueue.push({ text: 'TURN-1-OK' })
    agent.followup(host.createUserMessage({ content: [{ type: 'text', text: 'Turn 1 question' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const sidecarStore = new SlimStore(storageDir)
    await waitFor(() => sidecarStore.load(sessionId)?.memory?.coversThroughTurn === 1
      && !host.ctx.get('slimHistory').overview(sessionId).active)

    // Hide slim-standard and built-in standard & ptc from new-session list
    host.ctx.get('slimSettings').update({ hiddenPresetIds: ['slim-standard', 'standard', 'ptc'] })
    const afterHide = (await host.ctx.agentPresets.remoteExportList()).presets.map(item => item.id)
    assert.ok(afterHide.includes('slim'))
    assert.ok(!afterHide.includes('slim-standard'))
    assert.ok(!afterHide.includes('standard'))

    // Hidden native preset can still be explicitly mounted and selected
    const hiddenNative = await host.ctx.agents.create({
      sessionId: 'hidden-native-mount',
      agentOptions: { provider: 'mock', model: 'm1' },
      setup: async (agentCtx, nativeAgent) => {
        await host.ctx.agentPresets.mount(agentCtx, 'standard')
        await host.ctx.agentPresets.select(nativeAgent, 'standard')
      },
    })
    assert.equal(host.ctx.agentPresets.presetForSession(hiddenNative.agent.session), 'standard')
    await hiddenNative.dispose()

    // Existing slim-standard session still runs normally, uses memory & history lookup
    host.adapter.mainQueue.push(
      { calls: [{ id: 'c1', name: 'read_chat_turn', args: { mode: 'list' } }] },
      { text: 'TURN-2-OK' },
    )
    agent.followup(host.createUserMessage({ content: [{ type: 'text', text: 'Turn 2 question' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await waitFor(() => sidecarStore.load(sessionId)?.memory?.coversThroughTurn === 2
      && !host.ctx.get('slimHistory').overview(sessionId).active)

    const turn2Calls = host.adapter.calls.filter(c => c.purpose === undefined)
    assert.match(contentsOf(turn2Calls[1]), /TOGGLE-MEMORY-1/)
    const historyOverview = host.ctx.get('slimHistory').overview(session.id)
    assert.equal(historyOverview.total, 2)

    // Cold restart with slim-standard still disabled: old session reopens & continues cleanly
    await handle.dispose()
    await host.ctx.fiber.dispose()
    host = await bootHost()
    const restartedList = (await host.ctx.agentPresets.remoteExportList()).presets.map(item => item.id)
    assert.ok(!restartedList.includes('slim-standard'), 'hidden setting persists across restart')
    assert.ok(restartedList.includes('slim'))

    const reopenedHandle = await host.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'm1' },
      setup: async (agentCtx, reopened) => {
        const presetId = host.ctx.agentPresets.presetForSession(reopened.session)
        assert.equal(presetId, 'slim-standard')
        await host.ctx.agentPresets.mount(agentCtx, presetId)
      },
    })
    host.adapter.mainQueue.push({ text: 'TURN-3-AFTER-RESTART' })
    reopenedHandle.agent.followup(host.createUserMessage({ content: [{ type: 'text', text: 'Turn 3 question' }], source: { kind: 'user' } }))
    await reopenedHandle.agent.whenIdle()
    await waitFor(() => sidecarStore.load(sessionId)?.memory?.coversThroughTurn === 3
      && !host.ctx.get('slimHistory').overview(sessionId).active)
    const turn3Req = host.adapter.calls.find(c => c.purpose === undefined)
    assert.match(contentsOf(turn3Req), /TOGGLE-MEMORY-2/)
    assert.equal(contentsOf(turn3Req).match(/\[第 1 轮/g)?.length ?? 0, 1, 'no duplicate turn labels / double attachment')
    await reopenedHandle.dispose()
  } finally {
    await host.ctx.fiber.dispose()
  }
})

test('compressionDelayTurns keeps latest closed effective turn full, skips waiting/compression, then compresses it after next effective turn', async (t) => {
  const storageDir = tempDir(t, 'dsh-slim-delay-one-')
  let compCount = 0
  const host = await createHost({
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 1 },
    extraTools: [{
      name: 'lookup_fact',
      description: 'Lookup a fact',
      parameters: { key: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `FACT-VALUE:${args.key}` },
    }],
    handler: (options) => {
      if (options.purpose === 'compaction') {
        compCount += 1
        return { kind: 'text', text: `## Memory\nDELAY-MEMORY-${compCount}` }
      }
      return { kind: 'text', text: 'fallback' }
    },
  })
  try {
    const handle = await host.ctx.agents.create({ sessionId: 'delay-one-turn', agentOptions: { provider: 'fake', model: 'm1' } })
    t.after(async () => { await handle.dispose().catch(() => {}) })
    const agent = handle.agent; const session = handle.agent.session

    // Turn 1 with a tool call
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'tc1', name: 'lookup_fact', args: { key: 'alpha' } }] },
      { kind: 'text', text: 'Turn 1 answer: alpha.' },
    )
    await runTurn(host, agent, 'Check alpha')
    await sleep(60)

    // Turn 1 is deferred: zero compression calls
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0,
      'Turn 1 must not trigger auto-compression when delayed')

    // Turn 2 starts: Turn 1's full native tool call + result must be present verbatim
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'tc2', name: 'lookup_fact', args: { key: 'beta' } }] },
      { kind: 'text', text: 'Turn 2 answer: beta.' },
    )
    await runTurn(host, agent, 'Check beta')
    await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 1)

    const mainCalls = host.adapter.calls.filter(c => c.purpose === undefined)
    const turn2Step1 = mainCalls[2]
    assert.ok(turn2Step1.messages.some(m => m.role === 'tool' && textOf(m).includes('FACT-VALUE:alpha')),
      'Turn 2 must see Turn 1 full tool result verbatim')
    assert.doesNotMatch(contentsOf(turn2Step1), /尚未纳入这份记忆/, 'deferred round must not trigger pending warning')

    // After Turn 2 finishes, ONLY Turn 1 should be compressed (not Turn 2!)
    await sleep(60)
    const compCallsAfterT2 = host.adapter.calls.filter(c => c.purpose === 'compaction')
    assert.equal(compCallsAfterT2.length, 1, 'only Turn 1 should be compressed after Turn 2 ends')
    assert.match(contentsOf(compCallsAfterT2[0]), /FACT-VALUE:alpha/)
    assert.doesNotMatch(contentsOf(compCallsAfterT2[0]), /FACT-VALUE:beta/)

    // Turn 3 starts: Turn 1 is slimmed + covered by memory, Turn 2 stays full verbatim!
    host.adapter.pending.push({ kind: 'text', text: 'Turn 3 answer.' })
    await runTurn(host, agent, 'Continue to gamma')
    await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 2)

    const turn3Main = host.adapter.calls.filter(c => c.purpose === undefined).at(-1)
    assert.ok(!turn3Main.messages.some(m => m.role === 'tool' && textOf(m).includes('FACT-VALUE:alpha')),
      'Turn 1 tool result should now be slimmed')
    assert.ok(turn3Main.messages.some(m => m.role === 'tool' && textOf(m).includes('FACT-VALUE:beta')),
      'Turn 2 tool result must stay full verbatim during Turn 3')
    assert.match(contentsOf(turn3Main), /\[第 1 轮 · 工具调用 1 次\]/)
    assert.match(contentsOf(turn3Main), /\[Slim 补充记忆 · 更新至第 1 轮\]/)
    assert.doesNotMatch(contentsOf(turn3Main), /尚未纳入这份记忆/)
  } finally {
    await host.dispose()
  }
})

test('compressionDelayTurns ignores empty cancelled turns, preserves 10-layer order without time-context, and stays delayed after default changes', async (t) => {
  const dir = tempDir(t, 'dsh-slim-delay-edge-')
  const storageDir = join(dir, 'sessions')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionDelayTurns: 1 })

  let compCount = 0
  const host = await createHost({
    slim: false,
    extraTools: [{
      name: 'lookup_fact',
      description: 'Lookup a fact',
      parameters: { key: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `EDGE-FACT:${args.key}` },
    }],
    handler: (options) => {
      if (options.purpose === 'compaction') {
        compCount += 1
        return { kind: 'text', text: `## Memory\nEDGE-MEM-${compCount}` }
      }
      return { kind: 'text', text: 'fallback' }
    },
  })
  try {
    host.ctx.provide('slimSettings', settingsStore)
    const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
    await host.ctx.plugin(slimModule, { mode: 'standard', storageDir })

    const handle = await host.ctx.agents.create({ sessionId: 'delay-edge', agentOptions: { provider: 'fake', model: 'm1' } })
    t.after(async () => { await handle.dispose().catch(() => {}) })
    const agent = handle.agent; const session = handle.agent.session

    // Turn 1 with tool call
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'e1', name: 'lookup_fact', args: { key: 'one' } }] },
      { kind: 'text', text: 'Turn 1 done' },
    )
    await runTurn(host, agent, 'First')
    await sleep(50)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0)

    // Append an empty cancelled turn (turn/start + turn/end with no messages/work)
    session.append('turn/start', { turn: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'cancelled' } })
    await sleep(50)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0,
      'empty cancelled turn must not evict deferred Turn 1')

    // Verify buildSlimMessages strips time-context and keeps Turn 1 full
    const view = captureEffective(session, 'run_code')
    const withFakeTime = {
      ...view,
      entries: [
        { seq: -1, turn: undefined, message: { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'NOW: 2026-12-18' }] } },
        ...view.entries,
      ],
    }
    const built = buildSlimMessages({ view: withFakeTime, state: { compaction: null, memory: null, compressionDelayTurns: 1 }, sessionId: session.id, mode: 'standard' })
    assert.ok(!built.some(m => m.source?.kind === 'time-context'), 'time-context must remain stripped')
    assert.ok(built.some(m => m.role === 'tool' && textOf(m).includes('EDGE-FACT:one')), 'Turn 1 remains full')

    settingsStore.update({ compressionDelayTurns: 0 })
    await sleep(50)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0)
    const fresh = await host.ctx.agents.create({ sessionId: 'delay-new', agentOptions: { provider: 'fake', model: 'm1' } })
    await runTurn(host, fresh.agent, 'New session')
    await waitFor(() => new SlimStore(storageDir).load('delay-new')?.memory?.coversThroughTurn === 1)
    assert.equal(new SlimStore(storageDir).load(session.id).compressionDelayTurns, 1)
    await fresh.dispose()
  } finally {
    await host.dispose()
  }
})

test('manual /compact with compressionDelayTurns consolidates all closed rounds including the deferred round without duplication', async (t) => {
  const storageDir = tempDir(t, 'dsh-slim-delay-compact-')
  let compCount = 0
  const host = await createHost({
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 1 },
    extraTools: [{
      name: 'lookup_fact',
      description: 'Lookup a fact',
      parameters: { key: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `COMPACT-FACT:${args.key}` },
    }],
    handler: (options) => {
      if (options.purpose === 'compaction') {
        compCount += 1
        return { kind: 'text', text: compCount === 1 ? '## Memory\nAUTO-T1' : '## Historical Summary\nCOMPACT-THROUGH-T2' }
      }
      return { kind: 'text', text: 'fallback' }
    },
  })
  try {
    const handle = await host.ctx.agents.create({ sessionId: 'delay-compact', agentOptions: { provider: 'fake', model: 'm1' } })
    t.after(async () => { await handle.dispose().catch(() => {}) })
    const agent = handle.agent; const session = handle.agent.session

    // Turn 1 (deferred)
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'f1', name: 'lookup_fact', args: { key: 'k1' } }] },
      { kind: 'text', text: 'Answer K1' },
    )
    await runTurn(host, agent, 'Ask K1')
    await sleep(40)

    // Turn 2 -> compresses Turn 1, leaves Turn 2 deferred
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'f2', name: 'lookup_fact', args: { key: 'k2' } }] },
      { kind: 'text', text: 'Answer K2' },
    )
    await runTurn(host, agent, 'Ask K2')
    await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 1)

    // Run /compact: must consolidate Turn 1 (memory + dialogue) AND deferred Turn 2 (uncovered full work records, no duplication)
    const outcome = await host.ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
    assert.equal(outcome.result.kind, 'success')
    assert.match(outcome.result.text, /第 2 轮/)

    const compactionCalls = host.adapter.calls.filter(c => c.purpose === 'compaction')
    assert.equal(compactionCalls.length, 2)
    const activePrompt = contentsOf(compactionCalls[1])
    assert.match(activePrompt, /COMPACT-FACT:k2/, 'deferred Turn 2 full tool result must be included in /compact')
    assert.equal((activePrompt.match(/Ask K2/g) ?? []).length, 1, 'deferred Turn 2 Q&A must not be duplicated')

    // Turn 3 after /compact: sees fixed historical summary covering 1–2, neither Turn 1 nor Turn 2 full tools
    host.adapter.pending.push({ kind: 'text', text: 'Answer K3' })
    await runTurn(host, agent, 'Ask K3')
    await sleep(50)
    const turn3Req = host.adapter.calls.filter(c => c.purpose === undefined).at(-1)
    assert.match(contentsOf(turn3Req), /\[Slim 历史摘要 · 已替代第 1–2 轮原始问答\]/)
    assert.ok(!turn3Req.messages.some(m => m.role === 'tool' && textOf(m).includes('COMPACT-FACT:k2')))
    // And Turn 3 itself is now deferred (no auto-compression triggered after Turn 3!)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 2)
  } finally {
    await host.dispose()
  }
})

test('client settings section, micro-interaction classes, WaitNotice shimmer, and CopyButton checkmark state work cleanly', async () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const registered = new Map()
  let bundle, messages
  let currentSettings = { ...DEFAULT_SLIM_SETTINGS }
  let failSave = false
  const rpcCalls = []

  function createReactHarness() {
    let index = 0
    let dirty = true
    let effects = []
    const hooks = []
    const timers = new Map()
    let nextTimer = 0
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
      React, timers,
      setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer },
      clearTimeout(id) { timers.delete(id) },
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

  const harness = createReactHarness()
  const t = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController,
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
    navigator: { clipboard: { async writeText() {} } },
  })
  bundle.factory(() => harness.React).apply({
    effect(fn) { return fn() },
    locale: {
      register(_ns, dicts) {
        messages = dicts.zh
        for (const [locale, standard] of [['zh', 'Essence-标准'], ['en', 'Essence-Standard']]) {
          const strings = dicts[locale]
          assert.equal(strings['settings.nav'], 'Essence')
          assert.equal(strings['settings.presetPtcLabel'], 'Essence-PTC')
          assert.equal(strings['settings.presetStandardLabel'], standard)
          assert.doesNotMatch(Object.values(strings).join('\n'), /\bslim\b/i)
        }
      },
      bind() { return t },
    },
    slots: {
      inject(_name, mount) { mount() },
      register(slot, component) { registered.set(`${slot.name}:${slot.id}`, { slot, component }) },
    },
    connection: {
      rpc: {
        async call(channel, method, payload) {
          assert.equal(channel, '/dsh-slim')
          rpcCalls.push({ method, payload })
          if (method === 'getSettings') return { ok: true, value: { ...currentSettings } }
          if (method === 'updateSettings') {
            if (failSave) return { ok: false, error: { message: '磁盘写入失败' } }
            currentSettings = { ...currentSettings, ...payload }
            return { ok: true, value: { ...currentSettings } }
          }
          return { ok: true, value: null }
        },
      },
    },
  })

  assert.ok(registered.has('settings.section:dsh-slim'), 'settings.section must be registered')
  assert.ok(registered.has('settings.section.icon:dsh-slim'), 'settings.section.icon must be registered')
  assert.equal(registered.get('settings.section:dsh-slim').slot.label(), 'Essence')

  function nodes(value) {
    if (Array.isArray(value)) return value.flatMap(child => nodes(child))
    if (typeof value?.tag === 'function') return nodes(value.tag({ ...value.props, children: value.children }))
    return value?.tag ? [value, ...nodes(value.children)] : []
  }
  function textContent(value) {
    if (value?.tag === 'style') return ''
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    if (Array.isArray(value)) return value.map(textContent).join(' ')
    return value?.children ? textContent(value.children) : ''
  }

  const SettingsComp = registered.get('settings.section:dsh-slim').component
  let tree = await harness.settle(() => SettingsComp())
  const switches = () => nodes(tree).filter(n => n.props?.role === 'switch')
  assert.equal(switches().length, 3)
  assert.equal(switches()[0].props['aria-checked'], 'true')
  assert.equal(switches()[1].props['aria-checked'], 'true')
  assert.equal(switches()[2].props['aria-checked'], 'true', 'includeCompactionInUsage defaults on')
  const input = () => nodes(tree).find(n => n.tag === 'input')
  assert.equal(input().props.value, '0')
  assert.match(textContent(tree), /Essence 设置/)
  assert.match(textContent(tree), /Essence-PTC/)
  assert.match(textContent(tree), /Essence-标准/)
  assert.match(textContent(tree), /旧会话不受影响/)
  assert.match(textContent(tree), /另选默认预设/)
  assert.match(textContent(tree), /新建会话或重启软件/)

  async function enterDelay(value) {
    input().props.onChange({ target: { value } })
    tree = await harness.settle(() => SettingsComp())
    await input().props.onBlur()
    tree = await harness.settle(() => SettingsComp())
  }
  await enterDelay('12')
  assert.equal(currentSettings.compressionDelayTurns, 12)
  await enterDelay('-1')
  assert.equal(input().props.value, '12')
  assert.match(textContent(tree), /0 到 100/)
  // Above-cap values are rejected with the valid range shown.
  assert.equal(input().props.max, 100)
  await enterDelay('101')
  assert.equal(currentSettings.compressionDelayTurns, 12)
  assert.equal(input().props.value, '12')
  assert.match(textContent(tree), /0 到 100/)
  await enterDelay('9999999')
  assert.equal(currentSettings.compressionDelayTurns, 12)
  assert.match(textContent(tree), /0 到 100/)
  await enterDelay('100')
  assert.equal(currentSettings.compressionDelayTurns, 100)
  assert.equal(nodes(tree).find(n => n.props?.['aria-label'] === '增加一轮').props.disabled, true, '+ button must be disabled at 100')
  assert.equal(nodes(tree).find(n => n.props?.['aria-label'] === '减少一轮').props.disabled, false)
  await enterDelay('0')
  assert.equal(currentSettings.compressionDelayTurns, 0)
  assert.equal(nodes(tree).find(n => n.props?.['aria-label'] === '减少一轮').props.disabled, true, '- button must be disabled at 0')
  assert.equal(nodes(tree).find(n => n.props?.['aria-label'] === '增加一轮').props.disabled, false)
  await enterDelay('12')
  assert.equal(currentSettings.compressionDelayTurns, 12)
  for (const [label, expected] of [['增加一轮', 13], ['减少一轮', 12]]) {
    await nodes(tree).find(n => n.props?.['aria-label'] === label).props.onClick()
    tree = await harness.settle(() => SettingsComp())
    assert.equal(currentSettings.compressionDelayTurns, expected)
  }

  // Save failure reverts switch and displays alert
  failSave = true
  await switches()[0].props.onClick()
  tree = await harness.settle(() => SettingsComp())
  assert.equal(switches()[0].props['aria-checked'], 'true', 'failed save must revert toggle')
  assert.match(textContent(tree), /磁盘写入失败/)

  // Verify reduced-motion specificity, dark-theme switch contrast tokens, and micro-interaction CSS rules
  assert.match(source, /slim-switch-thumb/)
  assert.match(source, /\.slim-switch\[aria-checked="true"\] \.slim-switch-thumb[^}]*--dsw-alias-label-primary-foreground/)
  assert.match(source, /slim-wait-bar/)
  assert.match(source, /slim-wait-shimmer/)
  assert.match(source, /slim-cv-copy-btn\[data-copy-state="copied"\]/)
  assert.match(source, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.slim-cv-status\[data-status="compressing"\]::after,\s*\.slim-cv-status\[data-status="waiting"\]::after,\s*\.slim-cv-status\[data-status="retrying"\]::after[^}]*animation: none;/)
})

test('client settings panel renders dynamic preset groups, localizes built-ins, warns on hidden default, guards last visible, and falls back without locking', async () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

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
        for (let attempt = 0; attempt < 16; attempt++) {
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
    return value?.children ? textContent(value.children) : ''
  }

  async function mountSettings({ lang = 'zh', initialSettings, presetListResponse, failSave = false }) {
    const harness = createReactHarness()
    const registered = new Map()
    let bundle, messages
    let state = { ...DEFAULT_SLIM_SETTINGS, ...initialSettings, hiddenPresetIds: [...(initialSettings?.hiddenPresetIds ?? [])] }
    const savedPayloads = []
    const t = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
    runInNewContext(source, {
      window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
      AbortController,
      setTimeout,
      clearTimeout,
    })
    bundle.factory(() => harness.React).apply({
      effect(fn) { return fn() },
      locale: {
        register(_ns, dicts) {
          messages = dicts[lang]
          assert.doesNotMatch(Object.values(dicts.zh).join('\n'), /\bslim\b/i)
          assert.doesNotMatch(Object.values(dicts.en).join('\n'), /\bslim\b/i)
          assert.equal(/[\u4e00-\u9fff]/.test(Object.values(dicts.en).join('\n')), false)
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
            if (method === 'getSettings') return { ok: true, value: { ...state, hiddenPresetIds: [...state.hiddenPresetIds] } }
            if (method === 'listPresets') {
              if (typeof presetListResponse === 'function') return presetListResponse()
              return presetListResponse
            }
            if (method === 'updateSettings') {
              savedPayloads.push(payload)
              if (failSave) return { ok: false, error: { message: 'SAVE-FAIL' } }
              const nextHidden = Array.isArray(payload.hiddenPresetIds) ? [...payload.hiddenPresetIds] : state.hiddenPresetIds
              state = {
                ...state,
                ...payload,
                hiddenPresetIds: nextHidden,
                enableSlimPtc: !nextHidden.includes('slim'),
                enableSlimStandard: !nextHidden.includes('slim-standard'),
              }
              return { ok: true, value: { ...state, hiddenPresetIds: [...state.hiddenPresetIds] } }
            }
            return { ok: true, value: null }
          },
        },
      },
    })
    const SettingsComp = registered.get('settings.section:dsh-slim').component
    const tree = await harness.settle(() => SettingsComp())
    return { harness, SettingsComp, tree, savedPayloads, getState: () => state }
  }

  const fullPresets = {
    ok: true,
    value: {
      presets: [
        { id: 'slim', name: 'Essence-PTC', order: 10, isDefault: false },
        { id: 'slim-standard', name: 'Essence-标准', order: 11, isDefault: false },
        { id: 'standard', order: 1, isDefault: true },
        { id: 'chat', order: 2, isDefault: false },
        { id: 'ptc', order: 3, isDefault: false },
        { id: 'minimal', order: 4, isDefault: false },
        { id: 'cordis', order: 5, isDefault: false },
        { id: 'ext-helper', name: 'External Helper', description: 'Third-party preset', order: 30, isDefault: false, broken: 'failed to load' },
      ],
    },
  }

  // 1. ZH mode renders all 3 groups, localized built-ins, default badge, broken badge, and preserves unloaded IDs
  const zh = await mountSettings({
    lang: 'zh',
    initialSettings: { hiddenPresetIds: ['unloaded-id'] },
    presetListResponse: fullPresets,
  })
  let tree = zh.tree
  const zhText = textContent(tree)
  for (const label of ['Essence 预设', '系统内置预设', '其他插件预设', 'Essence-PTC', 'Essence-标准', '标准模式', '聊天模式', 'PTC 模式', '极简模式', '创造模式', 'External Helper', 'Third-party preset', '当前默认', '异常']) {
    assert.ok(zhText.includes(label), `missing ZH text: ${label}`)
  }
  const brokenBadge = nodes(tree).find(n => n.props?.['data-tone'] === 'broken')
  assert.equal(brokenBadge?.props?.title, 'failed to load')

  // Hide current default preset ('standard') -> warning appears and unloaded-id is preserved
  const standardSwitch = () => nodes(tree).find(n => n.props?.role === 'switch' && n.props['aria-label'] === '标准模式')
  await standardSwitch().props.onClick()
  tree = await zh.harness.settle(() => zh.SettingsComp())
  assert.deepEqual(JSON.parse(JSON.stringify(zh.savedPayloads.at(-1))), { hiddenPresetIds: ['unloaded-id', 'standard'] })
  assert.match(textContent(tree), /未手动选择预设的新会话仍会使用当前默认预设「标准模式」/)
  assert.match(textContent(tree), /设置 → Agent 预设/)

  // Save failure on a dynamic preset rolls back switch and surfaces error
  const failZh = await mountSettings({
    lang: 'zh',
    initialSettings: { hiddenPresetIds: [] },
    presetListResponse: fullPresets,
    failSave: true,
  })
  let failTree = failZh.tree
  const chatSwitch = () => nodes(failTree).find(n => n.props?.role === 'switch' && n.props['aria-label'] === '聊天模式')
  await chatSwitch().props.onClick()
  failTree = await failZh.harness.settle(() => failZh.SettingsComp())
  assert.equal(chatSwitch().props['aria-checked'], 'true')
  assert.match(textContent(failTree), /SAVE-FAIL/)

  // 2. EN mode renders English built-ins and zero Chinese characters
  const en = await mountSettings({
    lang: 'en',
    initialSettings: { hiddenPresetIds: ['standard'] },
    presetListResponse: fullPresets,
  })
  const enText = textContent(en.tree)
  for (const label of ['Essence presets', 'Built-in presets', 'Other plugin presets', 'Essence-PTC', 'Essence-Standard', 'Standard mode', 'Chat mode', 'PTC mode', 'Minimal mode', 'Creator mode', 'Default', 'Broken']) {
    assert.ok(enText.includes(label), `missing EN text: ${label}`)
  }
  assert.equal(/[\u4e00-\u9fff]/.test(enText), false, `unexpected Chinese in EN settings view: ${enText}`)
  assert.match(enText, /Settings → Agent Presets/)
  const enDelayInput = () => nodes(en.tree).find(n => n.tag === 'input' && n.props?.['aria-label'] === 'Automatic compression delay (turns)')
  assert.equal(enDelayInput().props.max, 100)
  assert.match(enText, /Valid range: 0–100 turns/)
  enDelayInput().props.onChange({ target: { value: '101' } })
  en.tree = await en.harness.settle(() => en.SettingsComp())
  await enDelayInput().props.onBlur()
  en.tree = await en.harness.settle(() => en.SettingsComp())
  assert.match(textContent(en.tree), /Enter an integer between 0 and 100/)
  assert.equal(en.getState().compressionDelayTurns, 0)

  // 3. Last visible preset switch is disabled with explicit hint
  const onlyOneLeft = await mountSettings({
    lang: 'zh',
    initialSettings: { hiddenPresetIds: ['slim', 'slim-standard', 'standard', 'chat', 'ptc', 'minimal', 'ext-helper'] },
    presetListResponse: fullPresets,
  })
  const cordisSwitch = nodes(onlyOneLeft.tree).find(n => n.props?.role === 'switch' && n.props['aria-label'] === '创造模式')
  assert.equal(cordisSwitch.props['aria-checked'], 'true')
  assert.equal(cordisSwitch.props.disabled, true)
  assert.match(textContent(onlyOneLeft.tree), /至少保留一个显示中的预设/)

  // 4. listPresets failure / null falls back to 2 Essence presets WITHOUT locking panel
  for (const badResp of [
    () => { throw new Error('boom') },
    { ok: false, error: { message: 'list failed' } },
    { ok: true, value: null },
    { ok: true, value: { presets: [] } },
  ]) {
    const fb = await mountSettings({ lang: 'zh', presetListResponse: badResp })
    const fbSwitches = nodes(fb.tree).filter(n => n.props?.role === 'switch')
    assert.equal(fbSwitches.length, 3)
    assert.equal(fbSwitches.every(sw => sw.props.disabled === false), true, 'listPresets failure must not lock controls')
    assert.equal(nodes(fb.tree).some(n => n.tag === 'button' && textContent(n) === '重试'), false)
  }
})

test('compressionDelayTurns preserves deferred round across cold restart and recalculates on retraction without blocking wait', async (t) => {
  const dir = tempDir(t, 'dsh-slim-delay-restart-')
  const sessionRoot = join(dir, 'sessions-jsonl')
  const storageDir = join(dir, 'slim-storage')
  const sessionId = 'delay-restart-session'

  let host = await createHost({
    sessionRoot,
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 1 },
    handler: (options) => {
      if (options.purpose === 'compaction') return { kind: 'text', text: '## Memory\nRESTART-DELAY-MEM' }
      return { kind: 'text', text: 'reply' }
    },
  })
  try {
    const h1 = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'm1' } })
    host.adapter.pending.push({ kind: 'text', text: 'Answer 1' })
    await runTurn(host, h1.agent, 'Question 1')
    await sleep(50)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0)
    await h1.dispose()
    await host.dispose()

    // Cold restart with 1 closed round and delay ON -> must NOT trigger catch-up compression on attach
    host = await createHost({
      sessionRoot,
      slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 0 },
      handler: (options) => {
        if (options.purpose === 'compaction') return { kind: 'text', text: '## Memory\nRESTART-DELAY-MEM-2' }
        return { kind: 'text', text: 'reply' }
      },
    })
    const h2 = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'fake', model: 'm1' } })
    await sleep(60)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 0,
      'cold restart must not catch up a deferred round')

    // Turn 2 completes -> Turn 1 compresses, Turn 2 stays deferred
    host.adapter.pending.push({ kind: 'text', text: 'Answer 2' })
    await runTurn(host, h2.agent, 'Question 2')
    await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 1)

    // Retract Turn 2 via native surfaceOp.replace -> Turn 1 is already covered, zero recompression
    const s2 = h2.agent.session
    const round2 = captureEffective(s2, 'run_code').transcript.closedRounds.find(r => r.turn === 2)
    const turn2Nodes = [...s2.surface.nodes].filter(seq => seq > round2.startSeq && seq < round2.endSeq)
    assert.ok(turn2Nodes.length > 0)
    s2.append('user/message', host.createUserMessage({ source: { kind: 'plugin-retract' }, content: [] }), {
      surfaceOp: { op: 'replace', startSeq: turn2Nodes[0], endSeq: turn2Nodes.at(-1) },
      sourceEventSeqs: turn2Nodes,
    })
    await sleep(60)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 1,
      'retracting deferred Turn 2 must not re-compress already covered Turn 1')
    await h2.dispose()
  } finally {
    await host.dispose()
  }
})

test('changing default to zero during compression preserves Turn 2 tools in Turn 3 (both standard and ptc)', async (t) => {
  for (const mode of ['standard', 'ptc']) {
    const dir = tempDir(t, `dsh-slim-toggle-off-live-${mode}-`)
    const storageDir = join(dir, 'sessions')
    const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
    settingsStore.update({ compressionDelayTurns: 1 })

    let markComp1Started
    const comp1Started = new Promise(resolve => { markComp1Started = resolve })
    let gateComp1
    const comp1Gate = new Promise(resolve => { gateComp1 = resolve })
    let compCount = 0

    const host = await createHost({
      slim: false,
      extraTools: [{
        name: 'lookup_fact',
        description: 'Lookup a fact',
        parameters: { key: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args) { return `LIVE-FACT:${args.key}` },
      }],
    })
    host.adapter.compressionHandler = () => {
      compCount += 1
      if (compCount === 1) {
        markComp1Started()
        return { kind: 'text', text: '## Memory\nMEM-COVERING-T1', wait: comp1Gate }
      }
      return { kind: 'text', text: '## Memory\nMEM-COVERING-T1-AND-T2' }
    }
    try {
      host.ctx.provide('slimSettings', settingsStore)
      const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
      await host.ctx.plugin(slimModule, { mode, storageDir, compressionWaitMs: 5000 })

      const handle = await host.ctx.agents.create({ sessionId: `toggle-off-send-${mode}`, agentOptions: { provider: 'fake', model: 'm1' } })
      const agent = handle.agent

      // Turn 1 with tool call (deferred)
      host.adapter.pending.push(
        { kind: 'tool-call', calls: [{ id: 't1', name: 'lookup_fact', args: { key: 'alpha' } }] },
        { kind: 'text', text: 'Answer 1' },
      )
      await runTurn(host, agent, 'Ask 1')

      // Turn 2 with tool call -> starts background compression for Turn 1 (held by comp1Gate)
      host.adapter.pending.push(
        { kind: 'tool-call', calls: [{ id: 't2', name: 'lookup_fact', args: { key: 'beta' } }] },
        { kind: 'text', text: 'Answer 2' },
      )
      await runTurn(host, agent, 'Ask 2')
      await comp1Started

      // Toggle delay OFF while Turn 1 is STILL compressing, then immediately send Turn 3
      settingsStore.update({ compressionDelayTurns: 0 })
      host.adapter.pending.push({ kind: 'text', text: 'Answer 3' })
      host.followup(agent, 'Ask 3')
      await sleep(30)

      // Turn 2 is only due once Turn 3 ends
      gateComp1()
      await agent.whenIdle()

      const turn3 = host.adapter.calls.filter(c => c.purpose === undefined).at(-1)
      assert.match(contentsOf(turn3), /MEM-COVERING-T1/)
      assert.doesNotMatch(contentsOf(turn3), /MEM-COVERING-T1-AND-T2/)
      assert.ok(turn3.messages.some(m => m.role === 'tool' && textOf(m).includes('LIVE-FACT:beta')))
      await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 2)

      await handle.dispose()
    } finally {
      await host.dispose()
    }
  }
})

test('changing default leaves idle session delayed while its existing worker completes', async (t) => {
  const dir = tempDir(t, 'dsh-slim-toggle-off-idle-')
  const storageDir = join(dir, 'sessions')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionDelayTurns: 1 })

  let markComp1Started
  const comp1Started = new Promise(resolve => { markComp1Started = resolve })
  let gateComp1
  const comp1Gate = new Promise(resolve => { gateComp1 = resolve })
  let compCount = 0

  const host = await createHost({ slim: false })
  host.adapter.compressionHandler = () => {
    compCount += 1
    if (compCount === 1) {
      markComp1Started()
      return { kind: 'text', text: '## Memory\nIDLE-MEM-T1', wait: comp1Gate }
    }
    return { kind: 'text', text: '## Memory\nIDLE-MEM-T2' }
  }
  try {
    host.ctx.provide('slimSettings', settingsStore)
    host.ctx.provide('slimHistory', new SlimHistoryService(storageDir))
    const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
    await host.ctx.plugin(slimModule, { mode: 'standard', storageDir })

    const handle = await host.ctx.agents.create({ sessionId: 'toggle-off-idle', agentOptions: { provider: 'fake', model: 'm1' } })
    const agent = handle.agent

    host.adapter.pending.push({ kind: 'text', text: 'Ans 1' })
    await runTurn(host, agent, 'Q1')
    host.adapter.pending.push({ kind: 'text', text: 'Ans 2' })
    await runTurn(host, agent, 'Q2')
    await comp1Started

    // Toggle OFF without sending Turn 3
    settingsStore.update({ compressionDelayTurns: 0 })
    gateComp1()
    const historyService = host.ctx.get('slimHistory')
    await waitFor(() => historyService.current('toggle-off-idle').memory?.coversThroughTurn === 1
      && !historyService.overview('toggle-off-idle').active)
    assert.equal(compCount, 1)
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})

test('delay ON queues Turn 2 when Turn 3 finishes while Turn 1 is still compressing, keeping Turn 3 deferred', async (t) => {
  const dir = tempDir(t, 'dsh-slim-delay-overlap-')
  const storageDir = join(dir, 'sessions')
  let markComp1Started
  const comp1Started = new Promise(resolve => { markComp1Started = resolve })
  let gateComp1
  const comp1Gate = new Promise(resolve => { gateComp1 = resolve })
  let compCount = 0

  const host = await createHost({
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 1, compressionWaitMs: 0 },
  })
  host.adapter.compressionHandler = () => {
    compCount += 1
    if (compCount === 1) {
      markComp1Started()
      return { kind: 'text', text: '## Memory\nOVERLAP-T1', wait: comp1Gate }
    }
    return { kind: 'text', text: '## Memory\nOVERLAP-T2' }
  }
  try {
    const handle = await host.ctx.agents.create({ sessionId: 'delay-overlap', agentOptions: { provider: 'fake', model: 'm1' } })
    const agent = handle.agent

    host.adapter.pending.push({ kind: 'text', text: 'A1' })
    await runTurn(host, agent, 'Q1')
    host.adapter.pending.push({ kind: 'text', text: 'A2' })
    await runTurn(host, agent, 'Q2')
    await comp1Started

    // Turn 3 finishes while Turn 1 is still running (compressionWaitMs=0 so Turn 3 doesn't block)
    host.adapter.pending.push({ kind: 'text', text: 'A3' })
    await runTurn(host, agent, 'Q3')

    // Now release Turn 1 -> Turn 2 must automatically compress next, while Turn 3 stays deferred
    gateComp1()
    await waitFor(() => host.adapter.calls.filter(c => c.purpose === 'compaction').length === 2)
    await sleep(60)
    assert.equal(host.adapter.calls.filter(c => c.purpose === 'compaction').length, 2, 'Turn 3 must remain deferred')
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})

test('increasing default never cancels an immediate compression in flight', async (t) => {
  const dir = tempDir(t, 'dsh-slim-toggle-on-live-')
  const storageDir = join(dir, 'sessions')
  const settingsStore = new SlimSettingsStore(join(dir, 'settings.json'))
  settingsStore.update({ compressionDelayTurns: 0 })

  let markComp1Started
  const comp1Started = new Promise(resolve => { markComp1Started = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let abortedObserved = false

  const host = await createHost({
    slim: false,
    extraTools: [{
      name: 'lookup_fact',
      description: 'Lookup a fact',
      parameters: { key: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return `REV-FACT:${args.key}` },
    }],
  })
  host.adapter.compressionHandler = (options) => {
    markComp1Started()
    options.signal?.addEventListener('abort', () => { abortedObserved = true }, { once: true })
    return { kind: 'text', text: '## Memory\nCOMMITTED', wait: gate }
  }
  try {
    host.ctx.provide('slimSettings', settingsStore)
    host.ctx.provide('slimHistory', new SlimHistoryService(storageDir))
    const slimModule = await import(new URL('../src/index.js', import.meta.url).href)
    await host.ctx.plugin(slimModule, { mode: 'standard', storageDir })

    const handle = await host.ctx.agents.create({ sessionId: 'toggle-on-live', agentOptions: { provider: 'fake', model: 'm1' } })
    const agent = handle.agent

    // Turn 1 finishes with delay OFF -> starts compressing Turn 1
    host.adapter.pending.push(
      { kind: 'tool-call', calls: [{ id: 'r1', name: 'lookup_fact', args: { key: 'gamma' } }] },
      { kind: 'text', text: 'Rev Answer 1' },
    )
    await runTurn(host, agent, 'Rev Ask 1')
    await comp1Started

    const historyService = host.ctx.get('slimHistory')
    assert.equal(historyService.overview('toggle-on-live').active, true, 'should be active while compressing')

    // Toggle delay ON while Turn 1 is still compressing
    settingsStore.update({ compressionDelayTurns: 1 })

    release()
    await waitFor(() => historyService.current('toggle-on-live').memory?.coversThroughTurn === 1)
    assert.equal(abortedObserved, false)
    assert.equal(new SlimStore(storageDir).load('toggle-on-live').compressionDelayTurns, 0)
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})

test('two-turn delay slides over full tool records and compresses only the oldest due turn', async t => {
  const storageDir = tempDir(t, 'dsh-slim-delay-two-')
  const host = await createHost({
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 2 },
    extraTools: [{
      name: 'lookup_fact', description: 'Lookup', parameters: { key: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
      async execute(args) { return 'TRACE-' + args.key },
    }],
    handler: () => ({ kind: 'text', text: '## Memory\\nSaved' }),
  })
  try {
    const sessionId = 'delay-two'
    const handle = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'm1' } })
    const store = new SlimStore(storageDir)
    for (let turn = 1; turn <= 5; turn++) {
      const before = host.adapter.calls.length
      host.adapter.pending.push(
        { kind: 'tool-call', calls: [{ id: 't' + turn, name: 'lookup_fact', args: { key: String(turn) } }] },
        { kind: 'text', text: 'Done ' + turn },
      )
      await runTurn(host, handle.agent, 'Question ' + turn)
      const first = host.adapter.calls.slice(before).find(c => c.purpose === undefined)
      const tools = first.messages.filter(m => m.role === 'tool').map(textOf)
      assert.deepEqual(tools, [turn - 2, turn - 1].filter(n => n > 0).map(n => 'TRACE-' + n))
      if (turn > 2) await waitFor(() => store.load(sessionId)?.memory?.coversThroughTurn === turn - 2)
      const calls = host.adapter.calls.filter(c => c.purpose === 'compaction')
      assert.equal(calls.length, Math.max(0, turn - 2))
      if (turn > 2) assert.match(contentsOf(calls.at(-1)), new RegExp('TRACE-' + (turn - 2)))
    }
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})

test('updateSettings rejects hiding all presets (direct, sequential/concurrent last-2, legacy toggles) and remoteExportList falls back when all hidden on disk', async (t) => {
  const dir = tempDir(t, 'dsh-slim-preset-guard-')
  const settingsPath = join(dir, 'storages', 'dsh-slim', 'settings.json')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: {
      handle(channel, handler) {
        if (channel === '/dsh-slim') rpcHandler = handler
      },
    },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)

  let rawPresets = [
    { id: 'slim', name: 'Essence-PTC', isDefault: false },
    { id: 'slim-standard', name: 'Essence-标准', isDefault: true },
    { id: 'standard', name: 'Standard', isDefault: false },
  ]
  const presetsService = {
    async remoteExportList() {
      return { presets: rawPresets.map(item => ({ ...item })) }
    },
  }
  await ctx.plugin({
    name: 'mock-presets',
    apply(inner) { inner.provide('agentPresets', presetsService) },
  })
  await nextTick()

  const ownerPeer = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal

  // 1. Direct updateSettings hiding all presets is rejected without mutating disk or memory.
  const hideAll = await rpcHandler('updateSettings', {
    hiddenPresetIds: ['slim', 'slim-standard', 'standard'],
  }, signal, ownerPeer)
  assert.equal(hideAll.ok, false)
  assert.equal(hideAll.error.code, 'invalid-request')
  assert.match(hideAll.error.message, /至少需要保留一个可见预设/)
  assert.deepEqual((await rpcHandler('getSettings', {}, signal, ownerPeer)).value.hiddenPresetIds, [])

  // 2. With 2 visible presets remaining, concurrent hide of the last 2 rejects the second one.
  const hideStandard = await rpcHandler('updateSettings', { hiddenPresetIds: ['standard'] }, signal, ownerPeer)
  assert.equal(hideStandard.ok, true)
  const [resA, resB] = await Promise.all([
    rpcHandler('updateSettings', { enableSlimPtc: false }, signal, ownerPeer),
    rpcHandler('updateSettings', { enableSlimStandard: false }, signal, ownerPeer),
  ])
  const results = [resA, resB]
  assert.equal(results.filter(r => r.ok).length, 1, 'exactly one concurrent hide should succeed')
  const rejected = results.find(r => !r.ok)
  assert.equal(rejected.error.code, 'invalid-request')
  const afterConcurrent = (await rpcHandler('getSettings', {}, signal, ownerPeer)).value
  const visibleAfterConcurrent = rawPresets.filter(p => !afterConcurrent.hiddenPresetIds.includes(p.id))
  assert.equal(visibleAfterConcurrent.length, 1)

  // Sequential attempt to hide the sole remaining preset via boolean toggle is also rejected.
  const togglePayload = afterConcurrent.enableSlimPtc ? { enableSlimPtc: false } : { enableSlimStandard: false }
  const seqReject = await rpcHandler('updateSettings', togglePayload, signal, ownerPeer)
  assert.equal(seqReject.ok, false)
  assert.equal(seqReject.error.code, 'invalid-request')
  assert.deepEqual((await rpcHandler('getSettings', {}, signal, ownerPeer)).value.hiddenPresetIds, afterConcurrent.hiddenPresetIds)

  // 3. Disabling both enableSlimPtc and enableSlimStandard when only those 2 remain is rejected.
  rawPresets = [
    { id: 'slim', name: 'Essence-PTC', isDefault: false },
    { id: 'slim-standard', name: 'Essence-标准', isDefault: true },
  ]
  const bothOff = await rpcHandler('updateSettings', {
    hiddenPresetIds: [],
    enableSlimPtc: false,
    enableSlimStandard: false,
  }, signal, ownerPeer)
  assert.equal(bothOff.ok, false)
  assert.equal(bothOff.error.code, 'invalid-request')

  // 4. Manually corrupted settings.json hiding every preset: remoteExportList still falls back to at least 1 preset.
  mkdirSync(join(dir, 'storages', 'dsh-slim'), { recursive: true })
  writeFileSync(settingsPath, JSON.stringify({
    hiddenPresetIds: ['slim', 'slim-standard', 'standard'],
    enableSlimPtc: false,
    enableSlimStandard: false,
    compressionDelayTurns: 0,
    compressionMode: 'tools',
    compressionReasoningEffort: 'default',
    useGitBashInFullAccess: false,
  }), 'utf8')
  ctx.slimSettings.reload()
  const fallbackExport = await presetsService.remoteExportList()
  assert.equal(fallbackExport.presets.length, 1)
  assert.equal(fallbackExport.presets[0].id, 'slim-standard', 'fallback prefers default preset')

  // Non-preset updates remain unblocked even if settings on disk currently hide all presets.
  const delayOnly = await rpcHandler('updateSettings', { compressionDelayTurns: 2 }, signal, ownerPeer)
  assert.equal(delayOnly.ok, true)
  assert.equal(delayOnly.value.compressionDelayTurns, 2)

  await ctx.fiber.dispose()
})

test('updateSettings keeps non-preset and preset updates working when agentPresets is unavailable', async (t) => {
  const dir = tempDir(t, 'dsh-slim-preset-guard-noreg-')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: {
      handle(channel, handler) {
        if (channel === '/dsh-slim') rpcHandler = handler
      },
    },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)

  const ownerPeer = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal
  const updated = await rpcHandler('updateSettings', { compressionDelayTurns: 3 }, signal, ownerPeer)
  assert.equal(updated.ok, true)
  assert.equal(updated.value.compressionDelayTurns, 3)

  await ctx.fiber.dispose()
})

test('directed #28: legacy session state with compressionDelayTurns > 100 is capped to 100 on attach instead of resetting to 0', async (t) => {
  const dir = tempDir(t, 'dsh-slim-legacy-delay-cap-')
  const sessionRoot = join(dir, 'sessions-jsonl')
  const storageDir = join(dir, 'slim-storage')
  const sessionId = 'legacy-delay-over-100'
  const store = new SlimStore(storageDir)
  await store.save(sessionId, {
    schema: 1,
    sessionId,
    compaction: null,
    compactions: [],
    memory: null,
    archive: [],
    spill: [],
    compressionDelayTurns: 150,
    compression: { last: null, retry: null },
  })
  const host = await createHost({
    sessionRoot,
    slimConfig: { mode: 'standard', storageDir, compressionDelayTurns: 0 },
    handler: () => ({ kind: 'text', text: 'reply' }),
  })
  try {
    const h = await host.ctx.agents.create({ sessionId, agentOptions: { provider: 'fake', model: 'm1' } })
    await sleep(60)
    assert.equal(new SlimStore(storageDir).load(sessionId).compressionDelayTurns, 100)
    await h.dispose()
  } finally {
    await host.dispose()
  }
})

test('status RPC getSettings reports effective static fallback route only for a complete pair', async (t) => {
  const dir = tempDir(t, 'dsh-slim-static-route-rpc-')
  const { Context } = await loadPackage('cordis')
  const ownerPeer = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal

  async function handlerFor(config) {
    const ctx = new Context()
    let rpcHandler = null
    ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
    ctx.provide('connection', { rpc: { handle(ch, h) { if (ch === '/dsh-slim') rpcHandler = h } } })
    ctx.provide('webServer', {})
    await ctx.plugin(statusPlugin, config)
    t.after(async () => { await ctx.fiber.dispose().catch(() => {}) })
    return rpcHandler
  }

  const complete = await handlerFor({ summarizationProvider: ' static-p ', summarizationModel: 'static-m' })
  const withStatic = await complete('getSettings', {}, signal, ownerPeer)
  assert.equal(withStatic.ok, true)
  assert.deepEqual(withStatic.value.staticCompressionRoute, { provider: 'static-p', model: 'static-m' })
  assert.equal(withStatic.value.hasStaticCompressionRoute, true)

  // updateSettings must report the same static fallback: the client runs
  // the save response through normalizeClientSettings, which resets absent
  // fields to null/false and would erase the settings-page note until reload.
  const saved = await complete('updateSettings', { compressionDelayTurns: 1 }, signal, ownerPeer)
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.value.staticCompressionRoute, { provider: 'static-p', model: 'static-m' })
  assert.equal(saved.value.hasStaticCompressionRoute, true)
  assert.equal(saved.value.compressionProvider, '', 'persisted settings stay blank; the static route is report-only')

  const half = await handlerFor({ summarizationProvider: 'static-p', summarizationModel: '' })
  const halfRes = await half('getSettings', {}, signal, ownerPeer)
  assert.equal(halfRes.value.staticCompressionRoute, null)
  assert.equal(halfRes.value.hasStaticCompressionRoute, false)

  const none = await handlerFor({})
  const noneRes = await none('getSettings', {}, signal, ownerPeer)
  assert.equal(noneRes.value.staticCompressionRoute, null)
  assert.equal(noneRes.value.hasStaticCompressionRoute, false)
  const savedNone = await none('updateSettings', { compressionDelayTurns: 2 }, signal, ownerPeer)
  assert.equal(savedNone.ok, true)
  assert.equal(savedNone.value.staticCompressionRoute, null)
  assert.equal(savedNone.value.hasStaticCompressionRoute, false)
})
