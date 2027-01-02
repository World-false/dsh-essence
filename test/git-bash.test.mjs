import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  buildGitBashEnv,
  createGitBashDetector,
  createGitBashManager,
  detectGitBash,
  detectGitBashAsync,
  isExcludedWslBashPath,
  parseExitStatus,
  readShellLimits,
  renderBashResult,
  resolveWorkdir,
} from '../src/git-bash.js'
import { DEFAULT_SLIM_SETTINGS, SlimSettingsStore } from '../src/settings.js'
import * as statusPlugin from '../src/status.js'
import { loadPackage, tempDir } from './helpers/host.mjs'

function makeFileSet(paths) {
  const set = new Set(paths.map(p => p.replace(/\//g, '\\').toLowerCase()))
  return target => set.has(String(target).replace(/\//g, '\\').toLowerCase())
}

test('SlimSettingsStore defaults useGitBashInFullAccess to false, persists, migrates legacy files, and notifies subscribers', (t) => {
  const dir = tempDir(t, 'dsh-slim-gitbash-settings-')
  const filePath = join(dir, 'settings.json')

  // Legacy settings file without useGitBashInFullAccess
  writeFileSync(filePath, JSON.stringify({ compressionDelayTurns: 2, compressionMode: 'text' }), 'utf8')
  const store = new SlimSettingsStore(filePath)
  assert.equal(DEFAULT_SLIM_SETTINGS.useGitBashInFullAccess, false)
  assert.equal(store.get().useGitBashInFullAccess, false)
  assert.equal(store.get().compressionDelayTurns, 2)

  // Invalid values are ignored
  for (const invalid of ['true', 1, null, {}, undefined]) {
    assert.equal(store.update({ useGitBashInFullAccess: invalid }).changed, false)
    assert.equal(store.get().useGitBashInFullAccess, false)
  }

  const events = []
  const unsub = store.subscribe(snap => events.push(snap.useGitBashInFullAccess))
  assert.equal(store.update({ useGitBashInFullAccess: true }).changed, true)
  assert.deepEqual(events, [true])
  assert.equal(new SlimSettingsStore(filePath).get().useGitBashInFullAccess, true)

  // No-op update does not notify
  assert.equal(store.update({ useGitBashInFullAccess: true }).changed, false)
  assert.deepEqual(events, [true])

  // Unsubscribe stops notifications
  unsub()
  assert.equal(store.update({ useGitBashInFullAccess: false }).changed, true)
  assert.deepEqual(events, [true])

  // Corrupt value on disk falls back to false
  writeFileSync(filePath, JSON.stringify({ useGitBashInFullAccess: 'yes' }), 'utf8')
  assert.equal(new SlimSettingsStore(filePath).get().useGitBashInFullAccess, false)
})

test('detectGitBash excludes WSL launchers, prefers bin\\bash.exe, derives from PATH git.exe, and falls back safely', () => {
  assert.equal(isExcludedWslBashPath('C:\\Windows\\System32\\bash.exe'), true)
  assert.equal(isExcludedWslBashPath('c:/windows/syswow64/bash.exe'), true)
  assert.equal(isExcludedWslBashPath('C:\\Windows\\Sysnative\\bash.exe'), true)
  assert.equal(isExcludedWslBashPath('C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'), true)
  assert.equal(isExcludedWslBashPath('D:\\Program Files\\Git\\bin\\bash.exe'), false)

  // Non-Windows always returns unavailable
  assert.deepEqual(detectGitBash({ platform: 'linux' }), {
    available: false, path: null, kind: null, rootDir: null, reason: 'non-windows',
  })

  // Only WSL bash present -> rejected
  assert.deepEqual(detectGitBash({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    isFile: makeFileSet(['C:\\Windows\\System32\\bash.exe']),
    skipRegistry: true,
  }), { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' })

  // Symlink pointing to System32\bash.exe -> rejected via realpath
  assert.deepEqual(detectGitBash({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', PATH: '' },
    isFile: makeFileSet(['C:\\Program Files\\Git\\bin\\bash.exe']),
    realpath: () => 'C:\\Windows\\System32\\bash.exe',
    skipRegistry: true,
  }), { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' })

  // Random bash.exe on PATH without Git markers -> rejected
  assert.deepEqual(detectGitBash({
    platform: 'win32',
    env: { PATH: 'C:\\Tools\\cygwin\\bin' },
    isFile: makeFileSet(['C:\\Tools\\cygwin\\bin\\bash.exe']),
    skipRegistry: true,
  }), { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' })

  // Prefers bin\bash.exe over usr\bin\bash.exe
  const preferred = detectGitBash({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', PATH: '' },
    isFile: makeFileSet([
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe',
    ]),
    skipRegistry: true,
  })
  assert.equal(preferred.available, true)
  assert.equal(preferred.path, 'C:\\Program Files\\Git\\bin\\bash.exe')
  assert.equal(preferred.kind, 'bin')

  // Derives Git root from git.exe in PATH
  const fromGit = detectGitBash({
    platform: 'win32',
    env: { PATH: 'D:\\Custom\\Git\\cmd' },
    isFile: makeFileSet([
      'D:\\Custom\\Git\\cmd\\git.exe',
      'D:\\Custom\\Git\\bin\\bash.exe',
    ]),
    skipRegistry: true,
  })
  assert.equal(fromGit.available, true)
  assert.equal(fromGit.path, 'D:\\Custom\\Git\\bin\\bash.exe')
  assert.equal(fromGit.rootDir, 'D:\\Custom\\Git')

  // Registry fallback finds usr\bin\bash.exe when bin\bash.exe is missing
  const fromReg = detectGitBash({
    platform: 'win32',
    env: { PATH: '' },
    isFile: makeFileSet(['E:\\PortableGit\\usr\\bin\\bash.exe']),
    queryRegistry: key => key === 'HKCU\\SOFTWARE\\GitForWindows' ? 'E:\\PortableGit' : null,
  })
  assert.equal(fromReg.available, true)
  assert.equal(fromReg.path, 'E:\\PortableGit\\usr\\bin\\bash.exe')
  assert.equal(fromReg.kind, 'usr-bin')
  assert.equal(fromReg.rootDir, 'E:\\PortableGit')
})

test('buildGitBashEnv injects defaults, respects overrides, omits secrets, prepends PATH for usr\\bin fallback, and layers dshEnv last', () => {
  const defaultEnv = buildGitBashEnv({
    baseEnv: { SECRET_API_KEY: 'must-not-copy', PATH: 'C:\\Windows\\System32' },
    dshEnv: { DSH_SESSION_ID: 's1', TERM: 'override-term' },
    bashInfo: { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git' },
  })
  assert.equal(defaultEnv.NO_COLOR, '1')
  assert.equal(defaultEnv.TERM, 'override-term')
  assert.equal(defaultEnv.PAGER, 'cat')
  assert.equal(defaultEnv.GIT_PAGER, 'cat')
  assert.equal(defaultEnv.LANG, 'C.UTF-8')
  assert.equal(defaultEnv.MSYS_NO_PATHCONV, '1')
  assert.equal(defaultEnv.MSYS2_ARG_CONV_EXCL, '*')
  assert.equal(defaultEnv.PYTHONUTF8, '1')
  assert.equal(defaultEnv.PYTHONIOENCODING, 'utf-8:surrogateescape')
  assert.equal(defaultEnv.DSH_SESSION_ID, 's1')
  assert.equal('SECRET_API_KEY' in defaultEnv, false)
  assert.equal('PATH' in defaultEnv, false)

  // Explicit user values (case-insensitive) are respected and not overwritten
  const respected = buildGitBashEnv({
    baseEnv: { msys_no_pathconv: '0', PYTHONUTF8: '0', lang: 'zh_CN.UTF-8' },
    bashInfo: { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git' },
  })
  assert.equal('LANG' in respected, false)
  assert.equal('MSYS_NO_PATHCONV' in respected, false)
  assert.equal('PYTHONUTF8' in respected, false)
  assert.equal(respected.MSYS2_ARG_CONV_EXCL, '*')

  // Explicit LC_ALL (case-insensitive) prevents injecting default LANG
  const respectedLcAll = buildGitBashEnv({
    baseEnv: { lc_all: 'C' },
    bashInfo: { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git' },
  })
  assert.equal('LANG' in respectedLcAll, false)

  // usr\bin fallback prepends usr\bin and sibling mingw64\bin (when present) ahead of System32
  const fallbackEnv = buildGitBashEnv({
    baseEnv: { Path: 'C:\\Windows\\System32;D:\\Git\\usr\\bin' },
    bashInfo: { available: true, path: 'D:\\Git\\usr\\bin\\bash.exe', kind: 'usr-bin', rootDir: 'D:\\Git' },
    isDir: p => p.toLowerCase() === 'd:\\git\\mingw64\\bin',
  })
  assert.equal(fallbackEnv.Path, 'D:\\Git\\usr\\bin;D:\\Git\\mingw64\\bin;C:\\Windows\\System32')
})

test('readShellLimits syncs from volatile config and falls back safely', () => {
  const defaults = readShellLimits(undefined)
  assert.equal(defaults.timeoutMs, 120_000)
  assert.equal(defaults.maxTimeoutMs, 600_000)
  assert.equal(defaults.maxOutputBytes, 64_000)

  const synced = readShellLimits({
    config: {
      timeoutMs: { get: () => 45_000 },
      maxTimeoutMs: { get: () => 90_000 },
      maxOutputBytes: { get: () => 32_000 },
      maxSpillBytes: { get: () => 10_000_000 },
      graceMs: { get: () => 1_500 },
      cwd: { get: () => 'G:\\workspace' },
    },
  })
  assert.deepEqual(synced, {
    timeoutMs: 45_000,
    maxTimeoutMs: 90_000,
    maxOutputBytes: 32_000,
    maxSpillBytes: 10_000_000,
    graceMs: 1_500,
    cwd: 'G:\\workspace',
  })
})

test('createGitBashManager state machine switches exclusively, cleans up disposers, and enforces execution guard', async () => {
  let enabled = false
  let mode = 'workspace-write'
  let available = true
  let subprocessPresent = true
  let spawnCalls = 0
  const events = []
  let activeDisposerCalls = 0

  const agent = {
    id: 'agent-1',
    session: { id: 'sess-1' },
    ctx: {
      tools: {
        restrict(filter) {
          events.push({ op: 'restrict', filter })
          return () => {
            activeDisposerCalls += 1
            events.push({ op: 'restore' })
          }
        },
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'subprocess') return subprocessPresent ? { spawn() { spawnCalls += 1; throw new Error('should not spawn') } } : undefined
      return undefined
    },
  }

  const mgr = createGitBashManager(ctx, {
    platform: 'win32',
    detect: () => available
      ? { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }
      : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' },
    isEnabled: () => enabled,
    resolveSandboxMode: () => mode,
  })

  // Unscoped view lists bash for include validation; scoped view starts empty
  assert.deepEqual(mgr.registry.getAll().map(t => t.name), ['bash'])
  assert.deepEqual(mgr.registry.getAll(agent), [])

  // Setting off + workspace-write -> pwsh
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(mgr.registry.get('bash', agent), undefined)

  // Setting on + workspace-write -> still pwsh
  enabled = true
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(mgr.registry.get('bash', agent), undefined)

  // Setting on + read-only -> still pwsh
  mode = 'read-only'
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(mgr.registry.get('bash', agent), undefined)

  // Setting on + danger-full-access + Git Bash missing -> still pwsh (separate manager since detection is cached)
  const missingMgr = createGitBashManager(ctx, {
    platform: 'win32',
    detect: () => ({ available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }),
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
  })
  assert.equal(missingMgr.syncAgent(agent), false)
  assert.equal(missingMgr.registry.get('bash', agent), undefined)

  // All conditions met -> restricts pwsh FIRST, then exposes bash
  mode = 'danger-full-access'
  available = true
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(mgr.registry.get('bash', agent)?.name, 'bash')
  assert.deepEqual(mgr.registry.getAll(agent).map(t => t.name), ['bash'])
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { op: 'restrict', filter: { deny: ['pwsh'] } })

  // Repeated sync while active does not stack disposers
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(events.length, 1)

  // Safety guard rejects execution if mode changes mid-call
  const bashTool = mgr.registry.get('bash', agent)
  assert.ok(!('sandbox_permissions' in bashTool.parameters.properties))
  mode = 'workspace-write'
  await assert.rejects(
    () => bashTool.execute({ command: 'echo hi', description: 'hi' }, { agent, signal: new AbortController().signal, callId: 'c1', rootCallId: 'c1' }),
    /danger-full-access/,
  )
  assert.equal(spawnCalls, 0)

  // Sync back to workspace-write restores pwsh and hides bash
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(mgr.registry.get('bash', agent), undefined)
  assert.equal(activeDisposerCalls, 1)

  // Switching back on, then missing subprocess, then releasing agent cleans up
  mode = 'danger-full-access'
  subprocessPresent = false
  assert.equal(mgr.syncAgent(agent), false)
  subprocessPresent = true
  assert.equal(mgr.syncAgent(agent), true)
  mgr.releaseAgent(agent)
  mgr.releaseAgent(agent)
  assert.equal(activeDisposerCalls, 2)
  assert.equal(mgr.registry.get('bash', agent), undefined)
})

test('renderBashResult, parseExitStatus, and terminal card presentation match native contract', async () => {
  const rendered = renderBashResult({
    exitCode: 2,
    signal: null,
    timedOut: false,
    timeoutMs: 1000,
    stdout: { text: 'hello\n', truncated: false },
    stderr: { text: 'boom\n', truncated: true, spillPath: 'C:\\tmp\\err.log' },
  })
  assert.equal(rendered, 'hello\n[stderr]\nboom\n\n[output truncated; full output: C:\\tmp\\err.log]\n[exit code: 2]')
  assert.deepEqual(parseExitStatus(rendered), {
    body: 'hello\n[stderr]\nboom\n\n[output truncated; full output: C:\\tmp\\err.log]',
    exitCode: 2,
  })
  assert.deepEqual(parseExitStatus('ok'), { body: 'ok', exitCode: 0 })
  assert.deepEqual(parseExitStatus('out\n[killed by signal: SIGTERM]'), { body: 'out', signal: 'SIGTERM' })
  // Aborted commands render exitCode null; it must round-trip as null, never exit 0.
  const abortedRendered = renderBashResult({
    exitCode: null,
    signal: null,
    timedOut: false,
    timeoutMs: 1000,
    stdout: { text: 'partial\n', truncated: false },
    stderr: { text: '', truncated: false },
  })
  assert.equal(abortedRendered, 'partial\n[exit code: null]')
  assert.deepEqual(parseExitStatus(abortedRendered), { body: 'partial', exitCode: null })
  assert.deepEqual(parseExitStatus('[exit code: null]'), { body: '', exitCode: null })
  assert.deepEqual(parseExitStatus('partial\n[exit code: null]\n'), { body: 'partial', exitCode: null })
  assert.deepEqual(parseExitStatus('out\n[exit code: -9]'), { body: 'out', exitCode: -9 })
  assert.equal(renderBashResult({
    exitCode: undefined,
    signal: null,
    timedOut: false,
    timeoutMs: 1000,
    stdout: { text: 'partial', truncated: false },
    stderr: { text: '', truncated: false },
  }), 'partial\n[exit code: null]')

  const mgr = createGitBashManager({ get: () => undefined }, { platform: 'win32', jobs: {} })
  const tool = mgr.registry.get('bash')
  assert.deepEqual(tool.presentCall({ command: 'ls', description: 'List files', workdir: 'G:\\a' }), {
    card: 'terminal', title: 'ls', description: 'List files', cwd: 'G:\\a',
  })
  assert.equal(tool.presentCall({ command: 'sleep 10', run_in_background: true }).card, 'generic')
  assert.deepEqual(tool.presentResult({ command: 'ls' }, { content: [{ type: 'text', text: 'a\n[exit code: 3]' }], isError: false }), {
    card: 'terminal', output: 'a', exitCode: 3,
  })
  assert.deepEqual(tool.presentResult({ command: 'ls' }, { content: [{ type: 'text', text: 'a\n[exit code: null]' }], isError: false }), {
    card: 'terminal', output: 'a', exitCode: null,
  })
  assert.equal(tool.presentResult({ command: 'sleep 10', run_in_background: true }, { content: [{ type: 'text', text: 'started background job bash-1' }], isError: false }).card, 'generic')
})

test('status RPC getShellInfo is owner-only and client hides toggle on non-Windows while showing status on Windows', async (t) => {
  const dir = tempDir(t, 'dsh-slim-shellinfo-rpc-')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: { handle(channel, handler) { if (channel === '/dsh-slim') rpcHandler = handler } },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin)

  const denied = await rpcHandler('getShellInfo', {}, new AbortController().signal, { principal: { kind: 'guest' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'forbidden')

  const ownerRes = await rpcHandler('getShellInfo', {}, new AbortController().signal, { principal: { kind: 'owner' } })
  assert.equal(ownerRes.ok, true)
  assert.equal(ownerRes.value.platform, process.platform)
  assert.equal(ownerRes.value.isWindows, process.platform === 'win32')
  assert.equal(typeof ownerRes.value.gitBash.available, 'boolean')
  await ctx.fiber.dispose()

  // Client UI test for both non-Windows (hidden) and Windows (visible + detected/missing + toggle save)
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  async function mountSettings(shellInfo, onGetShellInfo) {
    let bundle, messages
    const registered = new Map()
    const currentSettings = { ...DEFAULT_SLIM_SETTINGS }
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
        if (slot.deps && deps && deps.length === slot.deps.length && deps.every((d, i) => Object.is(d, slot.deps[i]))) return
        slot.deps = deps
        effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() })
      },
    }
    const tFn = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
    runInNewContext(source, {
      window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
      AbortController,
      setTimeout,
      clearTimeout,
      navigator: { clipboard: { async writeText() {} } },
    })
    bundle.factory(() => React).apply({
      effect(fn) { return fn() },
      locale: { register(_ns, dicts) { messages = dicts.zh }, bind() { return tFn } },
      slots: { inject(_name, mount) { mount() }, register(slot, component) { registered.set(`${slot.name}:${slot.id}`, { slot, component }) } },
      connection: {
        rpc: {
          async call(_ch, method, payload) {
            if (method === 'getSettings') return { ok: true, value: { ...currentSettings } }
            if (method === 'getShellInfo') return onGetShellInfo ? onGetShellInfo(payload) : { ok: true, value: shellInfo }
            if (method === 'updateSettings') { Object.assign(currentSettings, payload); return { ok: true, value: { ...currentSettings } } }
            return { ok: true, value: null }
          },
        },
      },
    })
    const Comp = registered.get('settings.section:dsh-slim').component
    const settle = async () => {
      let tree
      for (let i = 0; i < 12; i++) {
        if (dirty) {
          index = 0; dirty = false; tree = Comp()
          const pending = effects; effects = []
          for (const e of pending) e()
        }
        await nextTick()
        if (!dirty) return tree
      }
      assert.fail('did not settle')
    }
    const tree = await settle()
    const nodes = (v) => Array.isArray(v) ? v.flatMap(nodes) : (typeof v?.tag === 'function' ? nodes(v.tag({ ...v.props, children: v.children })) : (v?.tag ? [v, ...nodes(v.children)] : []))
    const text = (v) => v?.tag === 'style' ? '' : (typeof v === 'string' || typeof v === 'number' ? String(v) : (Array.isArray(v) ? v.map(text).join(' ') : (v?.children ? text(v.children) : '')))
    return { tree, settle, nodes, text, currentSettings }
  }

  // Non-Windows hides the Git Bash setting
  const posix = await mountSettings({ platform: 'darwin', isWindows: false, gitBash: { available: false, path: null, kind: null, reason: 'non-windows' } })
  assert.doesNotMatch(posix.text(posix.tree), /完全权限下改用 Git Bash/)
  assert.equal(posix.nodes(posix.tree).filter(n => n.props?.role === 'switch').length, 3)

  // Windows with Git Bash detected shows path, default off switch, and saves on toggle
  const winOk = await mountSettings({ platform: 'win32', isWindows: true, gitBash: { available: true, path: 'D:\\Program Files\\Git\\bin\\bash.exe', kind: 'bin', reason: 'detected' } })
  assert.match(winOk.text(winOk.tree), /完全权限下改用 Git Bash/)
  assert.match(winOk.text(winOk.tree), /D:\\Program Files\\Git\\bin\\bash\.exe/)
  assert.match(winOk.text(winOk.tree), /前缀缓存重新计算/)
  const gitBashSwitch = winOk.nodes(winOk.tree).find(n => n.props?.role === 'switch' && n.props?.['aria-label'] === '完全权限下改用 Git Bash')
  assert.equal(gitBashSwitch.props['aria-checked'], 'false')
  await gitBashSwitch.props.onClick()
  const afterToggle = await winOk.settle()
  assert.equal(winOk.currentSettings.useGitBashInFullAccess, true)
  assert.equal(winOk.nodes(afterToggle).find(n => n.props?.['aria-label'] === '完全权限下改用 Git Bash').props['aria-checked'], 'true')

  // Windows without Git Bash shows missing notice and re-detect button sends refresh: true
  const shellPayloads = []
  let shellDetectedOnRefresh = false
  const winMissing = await mountSettings(null, (payload) => {
    shellPayloads.push(payload)
    if (payload?.refresh === true) shellDetectedOnRefresh = true
    return {
      ok: true,
      value: {
        platform: 'win32',
        isWindows: true,
        gitBash: shellDetectedOnRefresh
          ? { available: true, path: 'E:\\Git\\bin\\bash.exe', kind: 'bin', reason: 'detected' }
          : { available: false, path: null, kind: null, reason: 'not-found' },
      },
    }
  })
  assert.match(winMissing.text(winMissing.tree), /未检测到可用的 Git Bash/)
  const refreshBtn = winMissing.nodes(winMissing.tree).find(n => n.tag === 'button' && winMissing.text(n).includes('重新检测'))
  assert.ok(refreshBtn, 'missing Git Bash UI should render a re-detect button')
  await refreshBtn.props.onClick()
  const afterRefresh = await winMissing.settle()
  assert.equal(shellPayloads.at(-1)?.refresh, true)
  assert.match(winMissing.text(afterRefresh), /E:\\Git\\bin\\bash\.exe/)
})

test('detectGitBash and detectGitBashAsync stop registry lookup early on valid bin\\bash.exe and getShellInfo caches async results with short negative TTL and refresh', async (t) => {
  // 1. Sync detectGitBash stops querying REGISTRY_KEYS after first valid bin\bash.exe hit
  const syncKeys = []
  const syncHit = detectGitBash({
    platform: 'win32',
    env: { PATH: '' },
    isFile: makeFileSet(['D:\\FirstGit\\bin\\bash.exe']),
    queryRegistry: (key) => {
      syncKeys.push(key)
      if (key === 'HKLM\\SOFTWARE\\GitForWindows') return 'D:\\FirstGit'
      return 'D:\\SecondGit'
    },
  })
  assert.equal(syncHit.available, true)
  assert.equal(syncHit.path, 'D:\\FirstGit\\bin\\bash.exe')
  assert.deepEqual(syncKeys, ['HKLM\\SOFTWARE\\GitForWindows'])

  // 2. Async detectGitBashAsync stops querying REGISTRY_KEYS after first valid bin\bash.exe hit and uses execFile (not execFileSync)
  const asyncKeys = []
  let execFileCalls = 0
  let execFileSyncCalls = 0
  const asyncHit = await detectGitBashAsync({
    platform: 'win32',
    env: { PATH: '' },
    isFile: makeFileSet(['D:\\AsyncGit\\bin\\bash.exe']),
    execFileSync() {
      execFileSyncCalls += 1
      throw new Error('sync registry query must not be called')
    },
    execFile(_cmd, args, _opts, cb) {
      execFileCalls += 1
      asyncKeys.push(args[1])
      setImmediate(() => {
        cb(null, '    InstallPath    REG_SZ    D:\\AsyncGit\r\n', '')
      })
    },
  })
  assert.equal(asyncHit.available, true)
  assert.equal(asyncHit.path, 'D:\\AsyncGit\\bin\\bash.exe')
  assert.equal(execFileSyncCalls, 0)
  assert.equal(execFileCalls, 1)
  assert.deepEqual(asyncKeys, ['HKLM\\SOFTWARE\\GitForWindows'])

  // 3. Cached detector: repeated calls hit cache; negative result expires after short TTL; refresh bypasses cache
  let nowMs = 1_000
  let probeCount = 0
  let installed = false
  const detector = createGitBashDetector({
    platform: 'win32',
    now: () => nowMs,
    positiveTtlMs: 600_000,
    negativeTtlMs: 20_000,
    detect: async () => {
      probeCount += 1
      return installed
        ? { available: true, path: 'E:\\NewGit\\bin\\bash.exe', kind: 'bin', rootDir: 'E:\\NewGit', reason: 'detected' }
        : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
    },
  })

  const dir = tempDir(t, 'dsh-slim-shellinfo-cache-')
  const { Context } = await loadPackage('cordis')
  const ctx = new Context()
  let rpcHandler = null
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('connection', {
    rpc: { handle(channel, handler) { if (channel === '/dsh-slim') rpcHandler = handler } },
  })
  ctx.provide('webServer', {})
  await ctx.plugin(statusPlugin, { shellDetector: detector })
  const ownerPeer = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal

  const first = await rpcHandler('getShellInfo', {}, signal, ownerPeer)
  const second = await rpcHandler('getShellInfo', {}, signal, ownerPeer)
  assert.equal(first.value.gitBash.available, false)
  assert.equal(second.value.gitBash.available, false)
  assert.equal(probeCount, 1, 'repeated getShellInfo calls should hit cache')

  // Explicit refresh bypasses negative cache immediately and picks up newly installed Git Bash
  installed = true
  const refreshed = await rpcHandler('getShellInfo', { refresh: true }, signal, ownerPeer)
  assert.equal(refreshed.value.gitBash.available, true)
  assert.equal(refreshed.value.gitBash.path, 'E:\\NewGit\\bin\\bash.exe')
  assert.equal(probeCount, 2)

  // Positive result stays cached beyond negative TTL
  nowMs += 30_000
  const cachedPositive = await rpcHandler('getShellInfo', {}, signal, ownerPeer)
  assert.equal(cachedPositive.value.gitBash.available, true)
  assert.equal(probeCount, 2)

  // Negative TTL expiration triggers re-probe automatically
  let negNow = 5_000
  let negProbes = 0
  let negInstalled = false
  const negDetector = createGitBashDetector({
    platform: 'win32',
    now: () => negNow,
    negativeTtlMs: 20_000,
    detect: async () => {
      negProbes += 1
      return negInstalled
        ? { available: true, path: 'F:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'F:\\Git', reason: 'detected' }
        : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
    },
  })
  assert.equal((await negDetector.detectInfo()).available, false)
  assert.equal(negProbes, 1)
  negInstalled = true
  negNow += 10_000
  assert.equal((await negDetector.detectInfo()).available, false)
  assert.equal(negProbes, 1, 'still inside negative TTL')
  negNow += 11_000
  const afterExpiry = await negDetector.detectInfo()
  assert.equal(afterExpiry.available, true)
  assert.equal(afterExpiry.path, 'F:\\Git\\bin\\bash.exe')
  assert.equal(negProbes, 2, 're-probed after negative TTL expired')

  await ctx.fiber.dispose()
})

test('resolveWorkdir converts Git Bash drive paths on Windows and createGitBashManager caches positive/negative detection with TTL', () => {
  assert.equal(resolveWorkdir('/c', 'G:\\base', undefined, 'win32'), 'C:\\')
  assert.equal(resolveWorkdir('/c/', 'G:\\base', undefined, 'win32'), 'C:\\')
  assert.equal(resolveWorkdir('/g/DSH 插件开发/dsh-slim', 'G:\\base', undefined, 'win32'), 'G:\\DSH 插件开发\\dsh-slim')
  assert.equal(resolveWorkdir('/d/foo/bar/', 'G:\\base', undefined, 'win32'), 'D:\\foo\\bar\\')
  assert.equal(resolveWorkdir('C:\\native\\dir', 'G:\\base', undefined, 'win32'), 'C:\\native\\dir')
  assert.equal(resolveWorkdir('\\\\server\\share\\dir', 'G:\\base', undefined, 'win32'), '\\\\server\\share\\dir')
  assert.equal(resolveWorkdir('//server/share/dir', 'G:\\base', undefined, 'win32'), '//server/share/dir')
  assert.equal(resolveWorkdir('/tmp', 'G:\\base', undefined, 'win32', { TMP: 'F:\\tmp-dir', TEMP: 'E:\\temp-dir' }), 'F:\\tmp-dir')
  assert.equal(resolveWorkdir('/tmp/', 'G:\\base', undefined, 'win32', { TMP: 'F:\\tmp-dir' }), 'F:\\tmp-dir')
  assert.equal(resolveWorkdir('/tmp/sub/dir', 'G:\\base', undefined, 'win32', { TEMP: 'E:\\temp-dir' }), join('E:\\temp-dir', 'sub\\dir'))
  assert.throws(() => resolveWorkdir('/usr/bin', 'G:\\base', undefined, 'win32'), /unsupported POSIX workdir/i)
  assert.throws(() => resolveWorkdir('/etc', 'G:\\base', undefined, 'win32'), /unsupported POSIX workdir/i)
  assert.throws(() => resolveWorkdir('/tmp2', 'G:\\base', undefined, 'win32', { TMP: 'F:\\tmp-dir' }), /unsupported POSIX workdir/i)
  assert.equal(resolveWorkdir('/g/foo', '/base', undefined, 'linux'), '/g/foo')
  assert.equal(resolveWorkdir('sub', 'G:\\base', undefined, 'win32'), 'G:\\base\\sub')
  assert.equal(resolveWorkdir(undefined, 'G:\\base', undefined, 'win32'), 'G:\\base')

  let detectCalls = 0
  let available = false
  let nowMs = 1_000_000
  const agent = {
    id: 'agent-retry',
    session: { id: 'sess-retry' },
    ctx: { tools: { restrict: () => () => {} } },
  }
  const mgr = createGitBashManager({ get: name => name === 'subprocess' ? {} : undefined }, {
    platform: 'win32',
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
    now: () => nowMs,
    detect: () => {
      detectCalls += 1
      return available
        ? { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }
        : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
    },
  })

  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(detectCalls, 1)
  // Still missing -> negative result is cached for its TTL, no re-probe storms
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(detectCalls, 1)
  // After the negative TTL expires the next sync re-probes
  nowMs += 20_001
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(detectCalls, 2)
  // User installs Git -> an explicit refresh bypasses the fresh negative TTL
  available = true
  assert.equal(mgr.getBashInfo({ refresh: true }).available, true)
  assert.equal(detectCalls, 3)
  // The refreshed positive result is cached
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(detectCalls, 3)
  // Positive result is cached well beyond the negative TTL
  nowMs += 60_000
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(detectCalls, 3)
  // After the positive TTL expires the next sync re-probes
  nowMs += 540_001
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(detectCalls, 4)
  // Explicit refresh and invalidation both force a re-probe
  assert.equal(mgr.getBashInfo({ refresh: true }).available, true)
  assert.equal(detectCalls, 5)
  mgr.invalidateBashInfo()
  assert.equal(mgr.getBashInfo().available, true)
  assert.equal(detectCalls, 6)
  mgr.releaseAgent(agent)
})

test('createGitBashManager invalidates cached Git Bash info when spawning fails with ENOENT', async () => {
  let detectCalls = 0
  const agent = {
    id: 'agent-enoent',
    session: { id: 'sess-enoent' },
    ctx: { tools: { restrict: () => () => {} } },
  }
  const enoent = Object.assign(new Error('spawn D:\\Git\\bin\\bash.exe ENOENT'), { code: 'ENOENT' })
  const ctx = {
    get(name) {
      if (name === 'subprocess') return { spawn() { throw enoent } }
      return undefined
    },
  }
  const mgr = createGitBashManager(ctx, {
    platform: 'win32',
    jobs: undefined,
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
    detect: () => {
      detectCalls += 1
      return { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }
    },
  })
  const tool = mgr.registry.get('bash')
  await assert.rejects(
    () => tool.execute(
      { command: 'echo hi', description: 'Probe exit' },
      { agent, signal: new AbortController().signal, callId: 'c-enoent', rootCallId: 'c-enoent' },
    ),
    /ENOENT/,
  )
  assert.equal(detectCalls, 1, 'first execute used the freshly probed result')
  // The ENOENT spawn failure invalidated the cache, so the next probe re-detects.
  assert.equal(mgr.getBashInfo().available, true)
  assert.equal(detectCalls, 2)
  mgr.dispose()
})

test('Git Bash job cancel kills winpid tree before abort/terminate, skips settled or invalid pid, preserves BASH_ENV, and cleans up temp files', async (t) => {
  const prevEnv = process.env.BASH_ENV
  process.env.BASH_ENV = 'C:\\user\\custom-bash-env.sh'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.BASH_ENV
    else process.env.BASH_ENV = prevEnv
  })

  const makeAgent = (id) => ({
    id,
    session: { id: `sess-${id}` },
    ctx: { tools: { restrict: () => () => {} } },
  })
  const makeFakeJobs = () => {
    const entries = new Map()
    let seq = 0
    return {
      entries,
      start(opts) {
        const id = `bash-${++seq}`
        const run = opts.run()
        entries.set(id, { opts, run })
        return id
      },
      kill(id, _owner, reason) { entries.get(id)?.run.cancel(reason) },
      async wait(id) {
        const entry = entries.get(id)
        const result = await entry.run.done
        return { id, status: result.status, detail: result.detail }
      },
      read() { return { chunks: [], lossy: false, job: { output: { spillPaths: [] } } } },
      remove(id) { entries.delete(id) },
      detach() {},
    }
  }

  // Case 1: cancel kills winpid tree strictly BEFORE abortCtl.abort() and liveHandle.terminate(),
  // only once, preserves external BASH_ENV, and removes pidFile.
  {
    const trace = []
    let capturedEnv = null
    let capturedPidFile = null
    let capturedInitScript = null
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              capturedEnv = spec.env
              capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
              capturedInitScript = spec.env.BASH_ENV
              writeFileSync(capturedPidFile, 'winpid=4242\nmsysPid=100\nmsysPgid=100\n', 'utf8')
              spec.signal.addEventListener('abort', () => trace.push('abort'), { once: true })
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() { trace.push('terminate') },
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      killPidTree(info) { trace.push(`killTree:${info.winpid}`) },
    })
    const agent = makeAgent('j1')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'node server.js', description: 'Run node', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'c1', rootCallId: 'c1' },
    )
    assert.equal(res.kind, 'background')
    assert.equal(capturedEnv.__DSH_SLIM_PREV_BASH_ENV, 'C:\\user\\custom-bash-env.sh')
    assert.equal(existsSync(capturedInitScript), true)
    assert.equal(existsSync(capturedPidFile), true)
    const initContent = readFileSync(capturedInitScript, 'utf8')
    assert.match(initContent, /cat \/proc\/\$\$\/winpid/)
    assert.match(initContent, /cat \/proc\/\$\$\/pgid/)
    assert.match(initContent, /unset __DSH_SLIM_BASH_PID_FILE/)
    assert.match(initContent, /unset __DSH_SLIM_PREV_BASH_ENV/)

    jobs.kill(res.jobId, agent.id, 'user stop')
    jobs.kill(res.jobId, agent.id, 'duplicate stop')
    assert.deepEqual(trace, ['killTree:4242', 'abort', 'terminate', 'terminate'])

    resolveDone({ exitCode: null, signal: 'SIGTERM' })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
    assert.equal(final.detail, 'signal: SIGTERM')
    assert.equal(existsSync(capturedPidFile), false)

    mgr.dispose()
    assert.equal(existsSync(capturedInitScript), false)
  }

  // Case 2: already-settled process cleans up pidFile and never calls killPidTree on late cancel.
  {
    const killCalls = []
    let capturedPidFile = null
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
              writeFileSync(capturedPidFile, 'winpid=5151\nmsysPid=200\nmsysPgid=200\n', 'utf8')
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      killPidTree(winpid) { killCalls.push(winpid) },
    })
    const agent = makeAgent('j2')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'echo ok', description: 'Quick cmd', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'c2', rootCallId: 'c2' },
    )
    resolveDone({ exitCode: 0, signal: null })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'completed')
    assert.equal(existsSync(capturedPidFile), false)

    jobs.kill(res.jobId, agent.id, 'too late')
    assert.deepEqual(killCalls, [])
    mgr.dispose()
  }

  // Case 3: non-numeric pidFile is ignored safely and still cleaned up.
  {
    const killCalls = []
    let capturedPidFile = null
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
              writeFileSync(capturedPidFile, 'not-a-pid', 'utf8')
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      killPidTree(winpid) { killCalls.push(winpid) },
    })
    const agent = makeAgent('j3')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 5', description: 'Bad pid', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'c3', rootCallId: 'c3' },
    )
    jobs.kill(res.jobId, agent.id, 'stop')
    assert.deepEqual(killCalls, [])
    resolveDone({ exitCode: null, signal: 'SIGTERM' })
    await jobs.wait(res.jobId)
    assert.equal(existsSync(capturedPidFile), false)
    mgr.dispose()
  }
})

test('runForegroundDirect kills winpid tree before abort on both timeout and exec.signal abort and cleans up pidFile', async () => {
  const makeAgent = (id) => ({
    id,
    session: { id: `sess-${id}` },
    ctx: { tools: { restrict: () => () => {} } },
  })

  // Timeout ordering
  {
    const trace = []
    let capturedPidFile = null
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
              writeFileSync(capturedPidFile, 'winpid=6161\nmsysPid=300\nmsysPgid=300\n', 'utf8')
              return {
                done: new Promise((resolve) => {
                  spec.signal.addEventListener('abort', () => {
                    trace.push('abort')
                    resolve({ exitCode: null, signal: 'SIGTERM' })
                  }, { once: true })
                }),
                waitForExit: async () => {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs: undefined,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      killPidTree(info) { trace.push(`killTree:${info.winpid}`) },
    })
    const agent = makeAgent('fg-timeout')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const out = await tool.execute(
      { command: 'node server.js', description: 'Timeout test', timeoutMs: 25 },
      { agent, signal: new AbortController().signal, callId: 'c4', rootCallId: 'c4' },
    )
    assert.equal(out.timedOut, true)
    assert.deepEqual(trace, ['killTree:6161', 'abort'])
    assert.equal(existsSync(capturedPidFile), false)
    mgr.dispose()
  }

  // External exec.signal abort ordering
  {
    const trace = []
    let capturedPidFile = null
    const execCtl = new AbortController()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
              writeFileSync(capturedPidFile, 'winpid=7272\nmsysPid=400\nmsysPgid=400\n', 'utf8')
              setTimeout(() => execCtl.abort(), 15)
              return {
                done: new Promise((resolve) => {
                  spec.signal.addEventListener('abort', () => {
                    trace.push('abort')
                    resolve({ exitCode: null, signal: 'SIGTERM' })
                  }, { once: true })
                }),
                waitForExit: async () => {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs: undefined,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      killPidTree(info) { trace.push(`killTree:${info.winpid}`) },
    })
    const agent = makeAgent('fg-abort')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    await assert.rejects(
      () => tool.execute(
        { command: 'node server.js', description: 'Abort test', timeoutMs: 5000 },
        { agent, signal: execCtl.signal, callId: 'c5', rootCallId: 'c5' },
      ),
      { code: 'TOOL_ABORTED' },
    )
    assert.deepEqual(trace, ['killTree:7272', 'abort'])
    assert.equal(existsSync(capturedPidFile), false)
    mgr.dispose()
  }
})

test('bash execute validates resolved workdir before spawning (missing path and non-directory)', async (t) => {
  const dir = tempDir(t, 'dsh-slim-gitbash-workdir-')
  const filePath = join(dir, 'not-a-dir.txt')
  writeFileSync(filePath, 'hello', 'utf8')
  const missingPath = join(dir, 'does-not-exist')
  const missingMsysPath = missingPath.replace(/^([a-zA-Z]):/, (_m, d) => `/${d.toLowerCase()}`).replace(/\\/g, '/')

  let spawnCalls = 0
  const agent = {
    id: 'agent-wd',
    session: { id: 'sess-wd' },
    ctx: { tools: { restrict: () => () => {} } },
  }
  const ctx = {
    get(name) {
      if (name === 'subprocess') {
        return {
          spawn() {
            spawnCalls += 1
            throw new Error('should not spawn on invalid workdir')
          },
        }
      }
      return undefined
    },
  }
  const mgr = createGitBashManager(ctx, {
    platform: 'win32',
    jobs: undefined,
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
    detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
  })
  t.after(() => mgr.dispose())

  mgr.syncAgent(agent)
  const tool = mgr.registry.get('bash', agent)

  await assert.rejects(
    () => tool.execute(
      { command: 'echo hi', description: 'Missing workdir', workdir: missingPath },
      { agent, signal: new AbortController().signal, callId: 'w1', rootCallId: 'w1' },
    ),
    (err) => err instanceof Error && err.message.includes('working directory does not exist') && err.message.includes(missingPath),
  )

  await assert.rejects(
    () => tool.execute(
      { command: 'echo hi', description: 'Missing MSYS workdir', workdir: missingMsysPath },
      { agent, signal: new AbortController().signal, callId: 'w2', rootCallId: 'w2' },
    ),
    (err) => err instanceof Error && err.message.includes('working directory does not exist') && err.message.includes(missingPath),
  )

  await assert.rejects(
    () => tool.execute(
      { command: 'echo hi', description: 'File as workdir', workdir: filePath },
      { agent, signal: new AbortController().signal, callId: 'w3', rootCallId: 'w3' },
    ),
    (err) => err instanceof Error && err.message.includes('working directory is not a directory') && err.message.includes(filePath),
  )

  assert.equal(spawnCalls, 0)
})

test('default async kill sequence runs taskkill and MSYS kill.exe when pgid matches, skips abort if settled in flight, and avoids duplicate cancel reason', async () => {
  const makeAgent = (id) => ({
    id,
    session: { id: `sess-${id}` },
    ctx: { tools: { restrict: () => () => {} } },
  })
  const makeFakeJobs = () => {
    const entries = new Map()
    let seq = 0
    return {
      start(opts) {
        const id = `bash-${++seq}`
        const run = opts.run()
        entries.set(id, { opts, run })
        return id
      },
      kill(id, _owner, reason) { entries.get(id)?.run.cancel(reason) },
      async wait(id) {
        const entry = entries.get(id)
        const result = await entry.run.done
        return { id, status: result.status, detail: result.detail }
      },
      read() { return { chunks: [], lossy: false, job: { output: { spillPaths: [] } } } },
      remove(id) { entries.delete(id) },
      detach() {},
    }
  }

  // Case A: msysPid === msysPgid invokes taskkill.exe then <rootDir>\usr\bin\kill.exe asynchronously;
  // abort/terminate run only AFTER async kill finishes.
  {
    const calls = []
    const events = []
    const callbacks = []
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              writeFileSync(spec.env.__DSH_SLIM_BASH_PID_FILE, 'winpid=4296\nmsysPid=1289\nmsysPgid=1289\n', 'utf8')
              spec.signal.addEventListener('abort', () => events.push('abort'), { once: true })
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() { events.push('terminate') },
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      isFile: p => p.toLowerCase() === 'd:\\git\\usr\\bin\\kill.exe',
      execFile(file, args, opts, cb) {
        calls.push({ file, args, opts })
        callbacks.push(cb)
      },
    })
    const agent = makeAgent('async-group')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 50; echo tail-done', description: 'Run sleep', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'a1', rootCallId: 'a1' },
    )
    jobs.kill(res.jobId, agent.id, 'stopped by user')
    // Duplicate cancel while async kill is pending does not trigger second kill or early abort
    jobs.kill(res.jobId, agent.id, 'duplicate')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].file, 'taskkill.exe')
    assert.deepEqual(calls[0].args, ['/PID', '4296', '/T', '/F'])
    assert.equal(calls[0].opts.windowsHide, true)
    assert.deepEqual(events, [])

    callbacks.shift()()
    await nextTick()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].file, 'D:\\Git\\usr\\bin\\kill.exe')
    assert.deepEqual(calls[1].args, ['-9', '--', '-1289'])
    assert.equal(calls[1].opts.windowsHide, true)
    assert.deepEqual(events, [])

    callbacks.shift()()
    await nextTick()
    assert.deepEqual(events, ['abort', 'terminate'])

    // Also verifies detail does NOT duplicate cancel reason when signal is null
    resolveDone({ exitCode: null, signal: null })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
    assert.equal(final.detail, 'killed before exit')
    mgr.dispose()
  }

  // Case B: msysPid !== msysPgid skips kill.exe; and if process settles while taskkill is in flight,
  // abort/terminate are skipped to prevent EPIPE.
  {
    const calls = []
    const events = []
    let taskkillCb = null
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              writeFileSync(spec.env.__DSH_SLIM_BASH_PID_FILE, 'winpid=4296\nmsysPid=1289\nmsysPgid=999\n', 'utf8')
              spec.signal.addEventListener('abort', () => events.push('abort'), { once: true })
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() { events.push('terminate') },
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      isFile: () => true,
      execFile(file, args, _opts, cb) {
        calls.push({ file, args })
        taskkillCb = cb
      },
    })
    const agent = makeAgent('async-settled')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 50', description: 'Run sleep', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'a2', rootCallId: 'a2' },
    )
    jobs.kill(res.jobId, agent.id, 'user reason')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].file, 'taskkill.exe')

    // Process exits before taskkill finishes
    resolveDone({ exitCode: 1, signal: null })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
    assert.equal(final.detail, 'killed before exit')

    taskkillCb()
    await nextTick()
    assert.equal(calls.length, 1)
    assert.deepEqual(events, [])
    mgr.dispose()
  }
})

test('PID file key=value format never shifts msysPid into winpid when winpid is empty, and disableFor keeps bash and disposer on restore failure', async () => {
  const makeFakeJobs = () => {
    const entries = new Map()
    let seq = 0
    return {
      start(opts) {
        const id = `bash-${++seq}`
        const run = opts.run()
        entries.set(id, { opts, run })
        return id
      },
      kill(id, _owner, reason) { entries.get(id)?.run.cancel(reason) },
      async wait(id) {
        const entry = entries.get(id)
        const result = await entry.run.done
        return { id, status: result.status, detail: result.detail }
      },
      read() { return { chunks: [], lossy: false, job: { output: { spillPaths: [] } } } },
      remove(id) { entries.delete(id) },
      detach() {},
    }
  }

  // Empty winpid + matching msysPid/msysPgid: calls MSYS kill.exe ONLY, never taskkill.exe.
  {
    const calls = []
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              writeFileSync(spec.env.__DSH_SLIM_BASH_PID_FILE, 'winpid=\nmsysPid=1289\nmsysPgid=1289\n', 'utf8')
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      isFile: p => p.toLowerCase() === 'd:\\git\\usr\\bin\\kill.exe',
      execFile(file, args, _opts, cb) {
        calls.push({ file, args })
        cb()
      },
    })
    const agent = { id: 'kv-group', session: { id: 'sess-kv-group' }, ctx: { tools: { restrict: () => () => {} } } }
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 10', description: 'Empty winpid group', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'kv1', rootCallId: 'kv1' },
    )
    jobs.kill(res.jobId, agent.id, 'stop')
    await nextTick()
    assert.deepEqual(calls, [{ file: 'D:\\Git\\usr\\bin\\kill.exe', args: ['-9', '--', '-1289'] }])
    resolveDone({ exitCode: null, signal: 'SIGTERM' })
    await jobs.wait(res.jobId)
    mgr.dispose()
  }

  // Empty winpid + mismatched msysPid/msysPgid (or legacy shifted format): calls neither taskkill nor kill.exe.
  for (const content of ['winpid=\nmsysPid=1289\nmsysPgid=999\n', ' 1289 1289\n', '1289 1289\n']) {
    const calls = []
    let resolveDone = null
    const jobs = makeFakeJobs()
    const ctx = {
      get(name) {
        if (name === 'subprocess') {
          return {
            spawn(spec) {
              writeFileSync(spec.env.__DSH_SLIM_BASH_PID_FILE, content, 'utf8')
              return {
                done: new Promise((resolve) => { resolveDone = resolve }),
                waitForExit: async () => {},
                terminate() {},
                collected: {},
              }
            },
          }
        }
        return undefined
      },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
      isFile: () => true,
      execFile(file, args, _opts, cb) { calls.push({ file, args }); cb() },
    })
    const agent = { id: 'kv-skip', session: { id: 'sess-kv-skip' }, ctx: { tools: { restrict: () => () => {} } } }
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 10', description: 'Skip invalid winpid', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'kv2', rootCallId: 'kv2' },
    )
    jobs.kill(res.jobId, agent.id, 'stop')
    await nextTick()
    assert.deepEqual(calls, [], `must not invoke taskkill or kill.exe for content ${JSON.stringify(content)}`)
    resolveDone({ exitCode: null, signal: 'SIGTERM' })
    await jobs.wait(res.jobId)
    mgr.dispose()
  }

  // disableFor: if disposeDeny throws, bash stays visible, disposer is retained, no duplicate restrict,
  // and a subsequent syncAgent/releaseAgent retries and cleans up successfully.
  {
    let mode = 'danger-full-access'
    let shouldFailRestore = true
    let restrictCalls = 0
    let restoreAttempts = 0
    let restoreSucceeded = false
    const warnings = []
    const agent = {
      id: 'restore-fail',
      session: { id: 'sess-restore-fail' },
      ctx: {
        tools: {
          restrict() {
            restrictCalls += 1
            return () => {
              restoreAttempts += 1
              if (shouldFailRestore) throw new Error('restore boom')
              restoreSucceeded = true
            }
          },
        },
      },
    }
    const ctx = {
      logger: { warn(msg) { warnings.push(msg) } },
      get(name) { return name === 'subprocess' ? {} : undefined },
    }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      isEnabled: () => true,
      resolveSandboxMode: () => mode,
      detect: () => ({ available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }),
    })
    assert.equal(mgr.syncAgent(agent), true)
    assert.equal(restrictCalls, 1)
    assert.equal(mgr.isActiveFor(agent), true)

    mode = 'workspace-write'
    assert.equal(mgr.syncAgent(agent), false)
    assert.equal(restoreAttempts, 1)
    assert.equal(restoreSucceeded, false)
    assert.equal(mgr.isActiveFor(agent), true, 'bash must stay exposed when pwsh restore fails')
    assert.ok(mgr.registry.get('bash', agent), 'registry must still expose bash until pwsh is restored')
    assert.ok(warnings.some(w => /restore boom/.test(w)))

    // Re-enabling while disposer is retained must NOT call restrict a second time
    mode = 'danger-full-access'
    assert.equal(mgr.syncAgent(agent), true)
    assert.equal(restrictCalls, 1)

    // Subsequent disable retries restore and hides bash once it succeeds
    mode = 'workspace-write'
    shouldFailRestore = false
    assert.equal(mgr.syncAgent(agent), false)
    assert.equal(restoreAttempts, 2)
    assert.equal(restoreSucceeded, true)
    assert.equal(mgr.isActiveFor(agent), false)
    assert.equal(mgr.registry.get('bash', agent), undefined)

    // Further release is a no-op since disposer was already deleted after success
    mgr.releaseAgent(agent)
    assert.equal(restoreAttempts, 2)
    mgr.dispose()
  }
})

test('directed #12: getShellInfo refresh notifies onShellRefresh listeners, isolates errors, and unsubscribes cleanly', async (t) => {
  const dir = tempDir(t, 'dsh-slim-shell-refresh-')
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
  await ctx.plugin(statusPlugin, {
    shellDetector: createGitBashDetector({
      platform: 'win32',
      env: {},
      execFile: () => { throw new Error('missing') },
      isFile: () => false,
    }),
  })
  const settings = ctx.get('slimSettings')
  let called = 0
  let unsubCalled = 0
  const unsub1 = settings.onShellRefresh(() => { throw new Error('boom') })
  const unsub2 = settings.onShellRefresh(() => { called += 1 })
  const unsub3 = settings.onShellRefresh(() => { unsubCalled += 1 })
  unsub3()

  const ownerPeer = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal
  const normal = await rpcHandler('getShellInfo', {}, signal, ownerPeer)
  assert.equal(normal.ok, true)
  assert.equal(called, 0, 'non-refresh getShellInfo must not invalidate runtime cache')

  const refreshed = await rpcHandler('getShellInfo', { refresh: true }, signal, ownerPeer)
  assert.equal(refreshed.ok, true)
  assert.equal(called, 1, 'refresh: true must notify active listeners even if another listener throws')
  assert.equal(unsubCalled, 0, 'unsubscribed listener must not be called')

  unsub1()
  unsub2()
  await rpcHandler('getShellInfo', { refresh: true }, signal, ownerPeer)
  assert.equal(called, 1, 'listener must stop firing after unsubscribe')

  await ctx.fiber.dispose()
})

test('directed #12: runtime plugin subscribes to slimSettings.onShellRefresh and unsubscribes on dispose', async (t) => {
  if (process.platform !== 'win32') return
  const { apply: applyRuntime } = await import('../src/index.js')
  const { Context } = await loadPackage('cordis')
  const dir = tempDir(t, 'dsh-slim-shell-refresh-runtime-')
  const ctx = new Context()
  const listeners = new Set()
  const settingsStub = {
    subscribe: () => () => {},
    onShellRefresh: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    get: () => ({ useGitBashInFullAccess: false }),
    captureSession: () => 0,
  }
  ctx.provide('dshHomePath', (...parts) => join(dir, ...parts))
  ctx.provide('llm', { stream: async function * () {}, resolveModelInfo: async () => undefined })
  ctx.provide('tools', { register: () => () => {}, include: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {} })
  ctx.provide('slimSettings', settingsStub)

  const fiber = ctx.plugin(applyRuntime, { storageDir: dir })
  await fiber
  assert.equal(listeners.size, 1, 'runtime must subscribe to onShellRefresh')
  // Invoking the registered invalidator must not throw.
  for (const fn of listeners) fn()

  await fiber.dispose()
  assert.equal(listeners.size, 0, 'disposing runtime must remove its onShellRefresh listener')
})

test('background job: external signal is killed (not completed), spawn-throw after cancel is killed, lingering child keeps guard live until waitForExit', async () => {
  const makeAgent = (id) => ({ id, session: { id: `sess-${id}` }, ctx: { tools: { restrict: () => () => {} } } })
  const makeFakeJobs = () => {
    const entries = new Map()
    let seq = 0
    return {
      entries,
      start(opts) {
        const id = `bash-${++seq}`
        const run = opts.run()
        entries.set(id, { opts, run })
        return id
      },
      kill(id, _owner, reason) { entries.get(id)?.run.cancel(reason) },
      async wait(id) {
        const entry = entries.get(id)
        const result = await entry.run.done
        return { id, status: result.status, detail: result.detail }
      },
      read() { return { chunks: [], lossy: false, job: { output: { spillPaths: [] } } } },
      remove(id) { entries.delete(id) },
      detach() {},
    }
  }
  const setup = (spawn) => {
    const jobs = makeFakeJobs()
    const killCalls = []
    const ctx = { get(name) { return name === 'subprocess' ? { spawn } : undefined } }
    const mgr = createGitBashManager(ctx, {
      platform: 'win32',
      jobs,
      isEnabled: () => true,
      resolveSandboxMode: () => 'danger-full-access',
      detect: () => ({ available: true, path: 'D:\Git\bin\bash.exe', kind: 'bin', rootDir: 'D:\Git', reason: 'detected' }),
      killPidTree(info) { killCalls.push(info.winpid) },
    })
    return { jobs, killCalls, mgr }
  }
  const startBg = async (mgr, jobs, agent) => {
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    return tool.execute(
      { command: 'sleep 5', description: 'bg probe', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'bg1', rootCallId: 'bg1' },
    )
  }

  // External SIGKILL with no cancel: must be killed, not completed.
  {
    let resolveDone
    const { jobs, mgr } = setup(spec => {
      writeFileSync(spec.env.__DSH_SLIM_BASH_PID_FILE, 'winpid=8101\nmsysPid=500\nmsysPgid=500\n', 'utf8')
      return {
        done: new Promise(r => { resolveDone = r }),
        waitForExit: async () => {},
        terminate() {},
        collected: {},
      }
    })
    const res = await startBg(mgr, jobs, makeAgent('bg-sigkill'))
    resolveDone({ exitCode: null, signal: 'SIGKILL' })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
    assert.equal(final.detail, 'signal: SIGKILL')
    mgr.dispose()
  }

  // Cancel before spawn completes, then spawn throws: killed, not failed.
  // The fake registry assigns bash-1 before run() executes spawn into it,
  // so the in-spawn cancel can target that id directly.
  {
    let capturedPidFile = null
    const { jobs, killCalls, mgr } = setup(spec => {
      capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
      writeFileSync(capturedPidFile, 'winpid=8102\nmsysPid=501\nmsysPgid=501\n', 'utf8')
      // Cancel fires synchronously inside spawn, before the throw propagates.
      // Registry entry is stored only after run() returns, so defer the
      // cancel by one microtask to land while spawn is still unwinding:
      // the async spawn rejection then flows through the .catch() guard.
      queueMicrotask(() => jobs.kill('bash-1', 'bg-throw', 'stop it'))
      throw Object.assign(new Error('spawn aborted mid-launch'), { name: 'AbortError' })
    })
    const agent = makeAgent('bg-throw')
    mgr.syncAgent(agent)
    const tool = mgr.registry.get('bash', agent)
    const res = await tool.execute(
      { command: 'sleep 5', description: 'bg throw probe', run_in_background: true },
      { agent, signal: new AbortController().signal, callId: 'bg2', rootCallId: 'bg2' },
    )
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed', `expected killed, got ${final.status}: ${final.detail}`)
    // The pid tree kill happens through the guard's terminate path; with
    // the spawn already unwinding it may legitimately be a no-op killCalls
    // is not asserted here beyond the killed status contract.
    assert.equal(existsSync(capturedPidFile), false)
    mgr.dispose()
  }

  // Main process exits but child lingers in waitForExit: guard stays unsettled
  // (pid file present, cancel still kills the tree) until waitForExit resolves.
  {
    let resolveDone
    let resolveExit
    let capturedPidFile = null
    const { jobs, killCalls, mgr } = setup(spec => {
      capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
      writeFileSync(capturedPidFile, 'winpid=8103\nmsysPid=502\nmsysPgid=502\n', 'utf8')
      return {
        done: new Promise(r => { resolveDone = r }),
        waitForExit: () => new Promise(r => { resolveExit = r }),
        terminate() {},
        collected: {},
      }
    })
    const res = await startBg(mgr, jobs, makeAgent('bg-linger'))
    resolveDone({ exitCode: 0, signal: null })
    await nextTick()
    await nextTick()
    assert.equal(existsSync(capturedPidFile), true, 'pid file must survive while waitForExit is pending')
    jobs.kill(res.jobId, 'bg-linger', 'stop lingering child')
    assert.deepEqual(killCalls, [8103], 'cancel during linger must still kill the pid tree')
    resolveExit()
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
    assert.equal(existsSync(capturedPidFile), false)
    mgr.dispose()
  }
})

test('foreground direct: main exits, child lingers in a waitForExit that ignores spec.signal, timeout still kills the pid tree and unblocks', async () => {
  const trace = []
  let capturedPidFile = null
  let capturedSignal = null
  const ctx = {
    get(name) {
      if (name !== 'subprocess') return undefined
      return {
        spawn(spec) {
          capturedPidFile = spec.env.__DSH_SLIM_BASH_PID_FILE
          capturedSignal = spec.signal
          writeFileSync(capturedPidFile, 'winpid=8201\nmsysPid=600\nmsysPgid=600\n', 'utf8')
          return {
            done: Promise.resolve({ exitCode: 0, signal: null }),
            // Deliberately never settles and never reacts to spec.signal:
            // the plugin's own race against killCtl.signal must unblock.
            waitForExit: () => new Promise(() => {}),
            collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } },
          }
        },
      }
    },
  }
  const mgr = createGitBashManager(ctx, {
    platform: 'win32',
    jobs: undefined,
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
    detect: () => ({ available: true, path: 'D:\Git\bin\bash.exe', kind: 'bin', rootDir: 'D:\Git', reason: 'detected' }),
    killPidTree(info) { trace.push(`killTree:${info.winpid}`) },
  })
  const agent = { id: 'fg-linger', session: { id: 'sess-fg-linger' }, ctx: { tools: { restrict: () => () => {} } } }
  mgr.syncAgent(agent)
  const tool = mgr.registry.get('bash', agent)
  const pending = tool.execute(
    { command: '(sleep 30) & exit 0', description: 'linger child', timeoutMs: 40 },
    { agent, signal: new AbortController().signal, callId: 'fg1', rootCallId: 'fg1' },
  )
  // Let done resolve and waitForExit begin; the timeout timer must still be armed.
  await nextTick()
  await nextTick()
  assert.equal(existsSync(capturedPidFile), true, 'pid file must survive while waitForExit is pending')
  const out = await pending
  assert.equal(out.timedOut, true, 'linger past timeout must report timedOut')
  assert.equal(capturedSignal?.aborted, true, 'timeout must abort killCtl even though waitForExit ignores spec.signal')
  assert.deepEqual(trace, ['killTree:8201'], 'timeout during linger must kill the pid tree')
  assert.equal(existsSync(capturedPidFile), false)
  mgr.dispose()
})
