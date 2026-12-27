import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  buildGitBashEnv,
  createGitBashManager,
  detectGitBash,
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
  assert.equal(defaultEnv.MSYS_NO_PATHCONV, '1')
  assert.equal(defaultEnv.MSYS2_ARG_CONV_EXCL, '*')
  assert.equal(defaultEnv.PYTHONUTF8, '1')
  assert.equal(defaultEnv.PYTHONIOENCODING, 'utf-8:surrogateescape')
  assert.equal(defaultEnv.DSH_SESSION_ID, 's1')
  assert.equal('SECRET_API_KEY' in defaultEnv, false)
  assert.equal('PATH' in defaultEnv, false)

  // Explicit user values (case-insensitive) are respected and not overwritten
  const respected = buildGitBashEnv({
    baseEnv: { msys_no_pathconv: '0', PYTHONUTF8: '0' },
    bashInfo: { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git' },
  })
  assert.equal('MSYS_NO_PATHCONV' in respected, false)
  assert.equal('PYTHONUTF8' in respected, false)
  assert.equal(respected.MSYS2_ARG_CONV_EXCL, '*')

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

  const mgr = createGitBashManager({ get: () => undefined }, { platform: 'win32', jobs: {} })
  const tool = mgr.registry.get('bash')
  assert.deepEqual(tool.presentCall({ command: 'ls', description: 'List files', workdir: 'G:\\a' }), {
    card: 'terminal', title: 'ls', description: 'List files', cwd: 'G:\\a',
  })
  assert.equal(tool.presentCall({ command: 'sleep 10', run_in_background: true }).card, 'generic')
  assert.deepEqual(tool.presentResult({ command: 'ls' }, { content: [{ type: 'text', text: 'a\n[exit code: 3]' }], isError: false }), {
    card: 'terminal', output: 'a', exitCode: 3,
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
  async function mountSettings(shellInfo) {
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
            if (method === 'getShellInfo') return { ok: true, value: shellInfo }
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
  assert.equal(posix.nodes(posix.tree).filter(n => n.props?.role === 'switch').length, 2)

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

  // Windows without Git Bash shows missing notice
  const winMissing = await mountSettings({ platform: 'win32', isWindows: true, gitBash: { available: false, path: null, kind: null, reason: 'not-found' } })
  assert.match(winMissing.text(winMissing.tree), /未检测到可用的 Git Bash/)
})

test('resolveWorkdir converts Git Bash drive paths on Windows and createGitBashManager retries negative detection', () => {
  assert.equal(resolveWorkdir('/c', 'G:\\base', undefined, 'win32'), 'C:\\')
  assert.equal(resolveWorkdir('/c/', 'G:\\base', undefined, 'win32'), 'C:\\')
  assert.equal(resolveWorkdir('/g/DSH 插件开发/dsh-slim', 'G:\\base', undefined, 'win32'), 'G:\\DSH 插件开发\\dsh-slim')
  assert.equal(resolveWorkdir('/d/foo/bar/', 'G:\\base', undefined, 'win32'), 'D:\\foo\\bar\\')
  assert.equal(resolveWorkdir('C:\\native\\dir', 'G:\\base', undefined, 'win32'), 'C:\\native\\dir')
  assert.equal(resolveWorkdir('\\\\server\\share\\dir', 'G:\\base', undefined, 'win32'), '\\\\server\\share\\dir')
  assert.equal(resolveWorkdir('//server/share/dir', 'G:\\base', undefined, 'win32'), '//server/share/dir')
  assert.equal(resolveWorkdir('/usr/bin', 'G:\\base', undefined, 'win32'), '/usr/bin')
  assert.equal(resolveWorkdir('/g/foo', '/base', undefined, 'linux'), '/g/foo')
  assert.equal(resolveWorkdir('sub', 'G:\\base', undefined, 'win32'), 'G:\\base\\sub')
  assert.equal(resolveWorkdir(undefined, 'G:\\base', undefined, 'win32'), 'G:\\base')

  let detectCalls = 0
  let available = false
  const agent = {
    id: 'agent-retry',
    session: { id: 'sess-retry' },
    ctx: { tools: { restrict: () => () => {} } },
  }
  const mgr = createGitBashManager({ get: name => name === 'subprocess' ? {} : undefined }, {
    platform: 'win32',
    isEnabled: () => true,
    resolveSandboxMode: () => 'danger-full-access',
    detect: () => {
      detectCalls += 1
      return available
        ? { available: true, path: 'D:\\Git\\bin\\bash.exe', kind: 'bin', rootDir: 'D:\\Git', reason: 'detected' }
        : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
    },
  })

  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(detectCalls, 1)
  // Still missing -> re-probes rather than sticking on cached negative result
  assert.equal(mgr.syncAgent(agent), false)
  assert.equal(detectCalls, 2)
  // User installs Git -> next sync detects it and caches positive result
  available = true
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(detectCalls, 3)
  assert.equal(mgr.syncAgent(agent), true)
  assert.equal(detectCalls, 3)
  mgr.releaseAgent(agent)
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
              writeFileSync(capturedPidFile, '4242\n', 'utf8')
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
      killPidTree(winpid) { trace.push(`killTree:${winpid}`) },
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
    assert.match(initContent, /unset __DSH_SLIM_BASH_PID_FILE/)
    assert.match(initContent, /unset __DSH_SLIM_PREV_BASH_ENV/)

    jobs.kill(res.jobId, agent.id, 'user stop')
    jobs.kill(res.jobId, agent.id, 'duplicate stop')
    assert.deepEqual(trace, ['killTree:4242', 'abort', 'terminate', 'terminate'])

    resolveDone({ exitCode: null, signal: 'SIGTERM' })
    const final = await jobs.wait(res.jobId)
    assert.equal(final.status, 'killed')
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
              writeFileSync(capturedPidFile, '5151\n', 'utf8')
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
              writeFileSync(capturedPidFile, '6161', 'utf8')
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
      killPidTree(winpid) { trace.push(`killTree:${winpid}`) },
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
              writeFileSync(capturedPidFile, '7272', 'utf8')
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
      killPidTree(winpid) { trace.push(`killTree:${winpid}`) },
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
