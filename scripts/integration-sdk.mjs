// Real isolated DSH SDK dual-mode integration test:
// Installs dsh-slim ONCE into an isolated sdk-preset profile (without altering
// native presets or the default preset) and verifies in ONE running real DSH
// SDK host:
//   1. Preset registry lists native ptc & standard plus slim (Essence-PTC) & slim-standard (Essence-标准).
//   2. slim (Essence-PTC) vs native ptc: exact PTC toolset (['run_code']), PTC history
//      lookup inside run_code, time-context hidden, 1 compression/turn.
//   3. slim-standard (Essence-标准) vs native standard: exact standard toolset + direct
//      read_chat_turn/read_tool_call (no run_code), direct tool calls & history lookup,
//      time-context hidden in both Slim modes, 10-layer order, /compact, 1 compression/turn.
//   4. Coexistence in the SAME host: concurrent slim + slim-standard + ptc + standard
//      sessions with zero duplicate labels/controllers/compressions, plus repeated
//      blank-session switching across all four presets.
//   5. Cold restart in a fresh SDK process resuming both legacy slim and slim-standard sessions.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = process.env.DSH_NODE_EXECUTABLE || 'I:\\DeepSeek Harness Desktop\\DeepSeek Harness.exe'
const INSTALL_PACKAGE = process.env.DSH_INSTALL_DIR || 'I:\\DeepSeek Harness Desktop\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh'
const DSH_BIN = join(INSTALL_PACKAGE, 'lib', 'bin.js')
if (!existsSync(ELECTRON)) {
  throw new Error(`DSH executable not found: ${ELECTRON}\nSet DSH_NODE_EXECUTABLE to a valid Node/Electron executable path.`)
}
if (!existsSync(join(INSTALL_PACKAGE, 'package.json')) || !existsSync(DSH_BIN)) {
  throw new Error(`DSH install not found: ${INSTALL_PACKAGE} (expected package.json and lib/bin.js)\nSet DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package directory (an install inside app.asar must be run via Electron-as-Node).`)
}
const FAKE_NAME = 'dsh-slim-test-fake'

const fakeIndex = [
  "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'",
  "import { createServer } from 'node:http'",
  "import { dirname } from 'node:path'",
  "import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'",
  "import { defineTool } from '@deepseek-ai/dsh-tools'",
  '',
  "export const name = 'dsh-slim-test-fake'",
  "export const inject = ['llm', 'tools', 'agents', 'agentPresets', 'commands']",
  '',
  'function chunksFor(text) {',
  '  return [',
  "    { type: 'block-start', index: 0, blockType: 'text' },",
  "    { type: 'text-delta', index: 0, text },",
  "    { type: 'block-end', index: 0, block: { type: 'text', text } },",
  "    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },",
  "    { type: 'finish', reason: { kind: 'stop' } },",
  '  ]',
  '}',
  'function toolChunks(id, name, args) {',
  '  const json = JSON.stringify(args)',
  '  return [',
  "    { type: 'block-start', index: 0, blockType: 'tool-call' },",
  "    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json },",
  "    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } },",
  "    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },",
  "    { type: 'finish', reason: { kind: 'tool-calls' } },",
  '  ]',
  '}',
  'class ScriptedAdapter extends LlmAdapter {',
  '  constructor(config) {',
  '    super()',
  '    this.config = config',
  '    this.queues = new Map()',
  '    this.compressionBySession = new Map()',
  '  }',
  '  enqueue(sessionId, steps) {',
  '    const list = this.queues.get(sessionId) ?? []',
  '    list.push(...steps)',
  '    this.queues.set(sessionId, list)',
  '  }',
  '  async *stream(options) {',
  '    appendFileSync(this.config.capture, JSON.stringify({',
  '      purpose: options.purpose ?? null, provider: options.provider, model: options.model, sessionId: options.sessionId,',
  '      messages: options.messages, tools: options.tools ?? [], toolHistory: options.toolHistory ?? null, maxTokens: options.maxTokens ?? null,',
  '    }) + "\\n")',
  "    if (options.purpose === 'compaction') {",
  "      const sid = options.sessionId || 'unknown'",
  "      const isActive = options.messages?.[1]?.source?.kind === 'slim-active-compaction'",
  '      const count = (this.compressionBySession.get(sid) ?? 0) + 1',
  '      this.compressionBySession.set(sid, count)',
  '      if (isActive) {',
  "        yield* chunksFor('## Historical Summary\\nSDK-ACTIVE-' + sid + '-' + count)",
  '        return',
  '      }',
  "      yield* toolChunks('sdk-mem-write-' + sid + '-' + count, 'write', { content: '## Memory\\nSDK-MEMORY-' + sid + '-' + count })",
  '      return',
  '    }',
  '    if (options.purpose !== undefined) {',
  "      yield* chunksFor('auxiliary')",
  '      return',
  '    }',
  '    const list = this.queues.get(options.sessionId) ?? []',
  '    const step = list.shift() ?? { text: "DEFAULT-REPLY" }',
  '    if (step.tool) {',
  '      yield* toolChunks(step.tool.id, step.tool.name, step.tool.args)',
  '      return',
  '    }',
  '    yield* chunksFor(step.text)',
  '  }',
  '}',
  'export function apply(ctx, config) {',
  '  mkdirSync(dirname(config.capture), { recursive: true })',
  '  if (!config.appendCapture) writeFileSync(config.capture, "")',
  '  const adapter = new ScriptedAdapter(config)',
  '  ctx.llm.registerAdapter([config.provider], adapter)',
  '  ctx.tools.register(defineTool({',
  "    name: 'probe_echo',",
  "    description: 'Echo supplied text.',",
  "    parameters: { text: { type: 'string', required: true } },",
  "    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },",
  '    async execute(args) { return `echo:${args.text}` },',
  '  }))',
  '  const handles = new Map()',
  '  const readBody = req => new Promise((res, rej) => {',
  "    let s = ''; req.on('data', c => { s += c }); req.on('end', () => { try { res(s ? JSON.parse(s) : {}) } catch (e) { rej(e) } }); req.on('error', rej)",
  '  })',
  '  const server = createServer(async (req, res) => {',
  '    try {',
  '      const body = await readBody(req)',
  "      let out = { ok: true }",
  "      if (req.url === '/presets') {",
  '        const list = await ctx.agentPresets.list()',
  '        out = { ok: true, presets: list.map(p => ({ id: p.id, name: p.name, order: p.order })) }',
  "      } else if (req.url === '/create') {",
  '        const { sessionId, preset } = body',
  '        const handle = await ctx.agents.create({',
  '          sessionId,',
  "          agentOptions: { provider: config.provider, model: 'probe-model' },",
  '          setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) },',
  '        })',
  '        handles.set(sessionId, handle)',
  '        out = {',
  '          ok: true,',
  '          composed: ctx.agentPresets.composedPreset(handle.agent.ctx),',
  '          tools: ctx.tools.getAll(handle.agent).map(t => t.name).sort(),',
  "          ownDerive: Object.hasOwn(handle.agent.session, 'deriveMessages'),",
  '        }',
  "      } else if (req.url === '/select') {",
  '        const { sessionId, preset } = body',
  '        const handle = handles.get(sessionId)',
  '        const selected = await ctx.agentPresets.select(handle.agent, preset)',
  '        out = {',
  '          ok: true,',
  '          selected,',
  '          composed: ctx.agentPresets.composedPreset(handle.agent.ctx),',
  '          tools: ctx.tools.getAll(handle.agent).map(t => t.name).sort(),',
  "          ownDerive: Object.hasOwn(handle.agent.session, 'deriveMessages'),",
  '        }',
  "      } else if (req.url === '/turn') {",
  '        const { sessionId, prompt, steps } = body',
  '        const handle = handles.get(sessionId)',
  '        adapter.enqueue(sessionId, steps)',
  "        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))",
  '        await handle.agent.whenIdle()',
  '        out = { ok: true }',
  "      } else if (req.url === '/compact') {",
  '        const { sessionId } = body',
  '        const handle = handles.get(sessionId)',
  "        const result = await ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)",
  '        out = { ok: true, result }',
  "      } else if (req.url === '/resume') {",
  '        const { sessionId } = body',
  '        const handle = await ctx.agents.resume({',
  '          resumeSessionId: sessionId,',
  "          agentOptions: { provider: config.provider, model: 'probe-model' },",
  '          setup: async (agentCtx, agent) => {',
  '            await ctx.agentPresets.mount(agentCtx, ctx.agentPresets.presetForSession(agent.session) ?? undefined)',
  '          },',
  '        })',
  '        handles.set(sessionId, handle)',
  '        out = {',
  '          ok: true,',
  '          recorded: ctx.agentPresets.presetForSession(handle.agent.session),',
  '          composed: ctx.agentPresets.composedPreset(handle.agent.ctx),',
  '          tools: ctx.tools.getAll(handle.agent).map(t => t.name).sort(),',
  "          ownDerive: Object.hasOwn(handle.agent.session, 'deriveMessages'),",
  '        }',
  "      } else if (req.url === '/dispose-all') {",
  '        for (const h of handles.values()) await h.dispose().catch(() => {})',
  '        handles.clear()',
  '        out = { ok: true }',
  '      }',
  "      res.writeHead(200, { 'content-type': 'application/json' })",
  '      res.end(JSON.stringify(out))',
  '    } catch (error) {',
  "      res.writeHead(500, { 'content-type': 'application/json' })",
  '      res.end(JSON.stringify({ ok: false, error: String(error?.stack || error) }))',
  '    }',
  '  })',
  "  server.listen(0, '127.0.0.1', () => {",
  '    const { port } = server.address()',
  '    writeFileSync(config.portFile, String(port))',
  '  })',
  '  ctx.on("dispose", async () => {',
  '    for (const h of handles.values()) await h.dispose().catch(() => {})',
  '    handles.clear()',
  '    server.close()',
  '  })',
  '}',
].join('\n')

function cleanEnv(root) {
  const env = { ...process.env }
  for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL']) {
    delete env[key]
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  env.DSH_HOME = join(root, 'dsh-home')
  env.DSH_AGENTS_HOME = join(root, 'agents-home')
  env.USERPROFILE = join(root, 'user')
  env.HOME = join(root, 'user')
  env.DSH_TELEMETRY_DISABLED = '1'
  env.DSH_PERMISSION_MODE = 'danger-full-access'
  return env
}

function setupDualProfile(root) {
  const env = cleanEnv(root)
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'AGENTS.md'), '# Project Rules\nFollow strict Slim 10-layer ordering.\n')
  mkdirSync(join(root, 'user'), { recursive: true })
  const init = spawnSync(ELECTRON, [DSH_BIN, '--profile', 'sdk-preset', '--help'], { cwd: work, env, encoding: 'utf8', timeout: 60000 })
  if (init.status !== 0) throw new Error(`isolated sdk-preset profile init failed (${init.status}): ${init.stderr}\n${init.stdout}`)
  const profile = 'slim-it-dual'
  const source = join(env.DSH_HOME, 'profiles', 'sdk-preset')
  const destination = join(env.DSH_HOME, 'profiles', profile)
  cpSync(source, destination, { recursive: true })
  const modules = join(destination, 'node_modules')
  mkdirSync(modules, { recursive: true })
  const files = JSON.parse(readFileSync(join(PROJECT, 'package.json'), 'utf8')).files
  for (const entry of ['package.json', ...files]) {
    cpSync(join(PROJECT, entry), join(modules, 'dsh-essence', entry), { recursive: true })
  }
  const fake = join(root, 'fake-bundle')
  mkdirSync(fake, { recursive: true })
  const capture = join(root, 'captured.jsonl')
  const portFile = join(root, 'control.port')
  writeFileSync(join(fake, 'package.json'), JSON.stringify({
    name: FAKE_NAME,
    version: '0.0.0',
    private: true,
    type: 'module',
    main: './index.js',
    exports: { '.': './index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    peerDependencies: { '@deepseek-ai/dsh-llm': '*', '@deepseek-ai/dsh-tools': '*' },
  }, null, 2))
  // Notice: we do NOT touch agent-preset-registry default! Both slim and slim-standard
  // are contributed purely by dsh-slim/cordis.patch.yml alongside native ptc & standard.
  writeFileSync(join(fake, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: slim-test-fake',
    `      name: ${FAKE_NAME}`,
    '      config:',
    `        capture: ${JSON.stringify(capture.replaceAll('\\', '/'))}`,
    `        portFile: ${JSON.stringify(portFile.replaceAll('\\', '/'))}`,
    '        provider: probe-fake',
    '        appendCapture: true',
    '- id: agent-default-model',
    '  config:',
    '    provider: probe-fake',
    '    model: probe-model',
    '',
  ].join('\n'))
  const sdkResolve = createRequire(join(INSTALL_PACKAGE, 'package.json'))
  writeFileSync(join(fake, 'index.js'), fakeIndex.replace(/from '(@deepseek-ai\/dsh-[\w-]+)'/g,
    (_, name) => 'from ' + JSON.stringify(pathToFileURL(sdkResolve.resolve(name)).href)))
  cpSync(fake, join(modules, FAKE_NAME), { recursive: true })
  const pkgPath = join(destination, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  pkg.dsh.profile.bundles = [...(pkg.dsh.profile.bundles || []), 'dsh-essence', FAKE_NAME]
  pkg.dependencies = pkg.dependencies || {}
  pkg.dependencies['dsh-essence'] = `link:${PROJECT}`
  pkg.dependencies[FAKE_NAME] = `link:${fake}`
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  return { env, work, profile, capture, portFile }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function startSdkHost(profileInfo) {
  if (existsSync(profileInfo.portFile)) rmSync(profileInfo.portFile, { force: true })
  const child = spawn(ELECTRON, [DSH_BIN, '--profile', profileInfo.profile], {
    cwd: profileInfo.work,
    env: profileInfo.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-20000) })
  let buffer = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && msg.method === undefined) {
        const slot = pending.get(msg.id)
        if (!slot) continue
        pending.delete(msg.id)
        if (msg.error) slot.reject(new Error(`${msg.error.code}: ${msg.error.message}`))
        else slot.resolve(msg.result)
      }
    }
  })
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++
    pending.set(id, { resolve: res, reject: rej })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  await rpc('initialize', { cwd: profileInfo.work, provider: 'probe-fake', model: 'probe-model' })
  const started = Date.now()
  while (!existsSync(profileInfo.portFile)) {
    if (Date.now() - started > 15000) throw new Error(`control port file never appeared; stderr:\n${stderr}`)
    await sleep(30)
  }
  const port = Number(readFileSync(profileInfo.portFile, 'utf8').trim())
  const api = async (path, body) => {
    const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = await resp.json()
    if (!resp.ok || !data.ok) throw new Error(`${path} failed: ${data.error || resp.status}`)
    return data
  }
  const readCapture = () => {
    try { return readFileSync(profileInfo.capture, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) }
    catch { return [] }
  }
  const waitCapture = async (pred, label) => {
    const t0 = Date.now()
    while (Date.now() - t0 < 15000) {
      if (pred(readCapture())) return
      await sleep(30)
    }
    throw new Error(`timed out waiting for capture: ${label}`)
  }
  const stop = async () => {
    await api('/dispose-all', {}).catch(() => {})
    await rpc('shutdown', undefined).catch(() => {})
    await sleep(200)
    if (child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r))
      if (!child.killed) child.kill()
      await Promise.race([exited, sleep(2000)])
    }
  }
  return { api, readCapture, waitCapture, stop, getStderr: () => stderr }
}

function messageText(message) {
  return (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('')
}

const keep = process.argv.includes('--keep')
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-slim-sdk-dual-')))

try {
  const profileInfo = setupDualProfile(root)
  const host1 = await startSdkHost(profileInfo)
  try {
    // 1. Verify all 4 presets are registered cleanly in the real SDK host.
    const { presets } = await host1.api('/presets')
    const byId = new Map(presets.map(p => [p.id, p]))
    assert.ok(byId.has('ptc'), 'native ptc preset must remain available')
    assert.ok(byId.has('standard'), 'native standard preset must remain available')
    assert.equal(byId.get('slim')?.name, 'Essence-PTC', 'legacy slim preset must display as Essence-PTC')
    assert.equal(byId.get('slim-standard')?.name, 'Essence-标准', 'standard slim preset must display as Essence-标准')

    // 2. Blank-session repeated switching across all 4 presets in ONE real host.
    const swId = 'dual-switch-session'
    const swInit = await host1.api('/create', { sessionId: swId, preset: 'standard' })
    assert.equal(swInit.composed, 'standard')
    assert.equal(swInit.ownDerive, false)
    for (const target of ['slim-standard', 'slim', 'slim-standard', 'ptc', 'slim', 'standard', 'slim-standard', 'standard']) {
      const res = await host1.api('/select', { sessionId: swId, preset: target })
      assert.equal(res.selected, target)
      assert.equal(res.composed, target)
      assert.equal(res.ownDerive, target === 'slim' || target === 'slim-standard')
    }

    // 3. Create all 4 sessions CONCURRENTLY in the SAME real SDK host.
    const ptcId = 'dual-native-ptc'
    const stdId = 'dual-native-std'
    const slimPtcId = 'dual-slim-ptc'
    const slimStdId = 'dual-slim-std'
    await host1.api('/create', { sessionId: ptcId, preset: 'ptc' })
    await host1.api('/create', { sessionId: stdId, preset: 'standard' })
    await host1.api('/create', { sessionId: slimPtcId, preset: 'slim' })
    await host1.api('/create', { sessionId: slimStdId, preset: 'slim-standard' })

    // Run native ptc & native standard turns.
    await host1.api('/turn', {
      sessionId: ptcId,
      prompt: 'native ptc turn 1',
      steps: [
        { tool: { id: 'nptc-1', name: 'run_code', args: { code: "inspect(await tools.probe_echo({ text: 'native-ptc' }))", description: 'echo' } } },
        { text: 'NATIVE-PTC-FINAL' },
      ],
    })
    await host1.api('/turn', {
      sessionId: stdId,
      prompt: 'native std turn 1',
      steps: [
        { tool: { id: 'nstd-1', name: 'probe_echo', args: { text: 'native-std' } } },
        { text: 'NATIVE-STD-FINAL' },
      ],
    })

    // Run slim (Essence-PTC) turns 1 & 2 (with PTC history lookup).
    await host1.api('/turn', {
      sessionId: slimPtcId,
      prompt: 'slim ptc turn 1',
      steps: [
        { tool: { id: 'sptc-1', name: 'run_code', args: { code: "inspect(await tools.probe_echo({ text: 'hello-slim-ptc' }))", description: 'echo in ptc' } } },
        { text: 'SLIM-PTC-FINAL-1' },
      ],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimPtcId).length === 1, 'slim-ptc turn 1 compaction')

    // Run slim-standard (Essence-标准) turns 1 & 2 (direct tool + direct history lookup) while Essence-PTC is also live!
    await host1.api('/turn', {
      sessionId: slimStdId,
      prompt: 'slim std turn 1',
      steps: [
        { tool: { id: 'sstd-1', name: 'probe_echo', args: { text: 'hello-slim-std' } } },
        { text: 'SLIM-STD-FINAL-1' },
      ],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimStdId).length === 1, 'slim-std turn 1 compaction')

    await host1.api('/turn', {
      sessionId: slimPtcId,
      prompt: 'slim ptc turn 2 lookup',
      steps: [
        { tool: { id: 'sptc-2', name: 'run_code', args: { code: "inspect(await tools.read_tool_call({ turn: 1, call: '001', mode: 'result' }))", description: 'lookup ptc result' } } },
        { text: 'SLIM-PTC-FINAL-2' },
      ],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimPtcId).length === 2, 'slim-ptc turn 2 compaction')

    await host1.api('/turn', {
      sessionId: slimStdId,
      prompt: 'slim std turn 2 lookup',
      steps: [
        { tool: { id: 'sstd-2', name: 'read_chat_turn', args: { turn: 1 } } },
        { tool: { id: 'sstd-3', name: 'read_tool_call', args: { turn: 1, call: '001', mode: 'result' } } },
        { text: 'SLIM-STD-FINAL-2' },
      ],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimStdId).length === 2, 'slim-std turn 2 compaction')

    // Run active /compact on BOTH slim-ptc and slim-standard and verify turn 3 works cleanly.
    await host1.api('/compact', { sessionId: slimPtcId })
    await host1.api('/turn', {
      sessionId: slimPtcId,
      prompt: 'slim ptc turn 3 after compact',
      steps: [{ text: 'SLIM-PTC-FINAL-3' }],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimPtcId).length === 4, 'slim-ptc compact + turn 3 compaction')

    await host1.api('/compact', { sessionId: slimStdId })
    await host1.api('/turn', {
      sessionId: slimStdId,
      prompt: 'slim std turn 3 after compact',
      steps: [{ text: 'SLIM-STD-FINAL-3' }],
    })
    await host1.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === slimStdId).length === 4, 'slim-std compact + turn 3 compaction')
    await sleep(150)
  } finally {
    await host1.stop()
  }

  // 4. Cold restart in a SECOND real SDK process: resume BOTH legacy slim and slim-standard sessions!
  const host2 = await startSdkHost(profileInfo)
  try {
    const resPtc = await host2.api('/resume', { sessionId: 'dual-slim-ptc' })
    const resStd = await host2.api('/resume', { sessionId: 'dual-slim-std' })
    assert.equal(resPtc.recorded, 'slim')
    assert.equal(resPtc.composed, 'slim')
    assert.equal(resStd.recorded, 'slim-standard')
    assert.equal(resStd.composed, 'slim-standard')

    await host2.api('/turn', { sessionId: 'dual-slim-ptc', prompt: 'slim ptc resumed turn 4', steps: [{ text: 'SLIM-PTC-RESUMED-4' }] })
    await host2.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === 'dual-slim-ptc').length === 5, 'slim-ptc resumed turn 4 compaction')

    await host2.api('/turn', { sessionId: 'dual-slim-std', prompt: 'slim std resumed turn 4', steps: [{ text: 'SLIM-STD-RESUMED-4' }] })
    await host2.waitCapture(r => r.filter(x => x.purpose === 'compaction' && x.sessionId === 'dual-slim-std').length === 5, 'slim-std resumed turn 4 compaction')
    await sleep(150)
  } finally {
    await host2.stop()
  }

  // 5. Assertions on the captured real model requests from the single dual-mode host + cold restart.
  const all = readFileSync(profileInfo.capture, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const bySession = sid => ({
    main: all.filter(r => r.purpose === null && r.sessionId === sid),
    comp: all.filter(r => r.purpose === 'compaction' && r.sessionId === sid),
  })

  const nPtc = bySession('dual-native-ptc')
  const nStd = bySession('dual-native-std')
  const sPtc = bySession('dual-slim-ptc')
  const sStd = bySession('dual-slim-std')

  // Native presets untouched (0 Slim compressions, no Slim policy, no Slim labels).
  assert.equal(nPtc.comp.length, 0)
  assert.equal(nStd.comp.length, 0)
  assert.deepEqual(nPtc.main[0].tools.map(t => t.name), ['run_code'])
  assert.equal(messageText(nPtc.main[0].messages[0]).includes('Slim context policy'), false)
  assert.equal(messageText(nStd.main[0].messages[0]).includes('Slim context policy'), false)
  assert.ok(nStd.main[0].messages.some(m => m.source?.kind === 'time-context'), 'native standard retains time-context')

  const describeMessages = (messages) => messages.map((m, idx) => {
    const kind = m.source?.kind ?? (m.role === 'system' ? 'system' : m.role)
    const firstLine = messageText(m).split(/\r?\n/).find(l => l.trim())?.slice(0, 60) ?? ''
    return { idx, role: m.role, kind, firstLine }
  })
  const assertTenLayerOrder = (messages, label, { expectHistory = false, expectCompaction = false, expectMemory = false } = {}) => {
    assert.equal(messages[0].role, 'system', `${label}: layer 1 must be system`)
    assert.equal(messages.some(m => m.source?.kind === 'time-context'), false, `${label}: must not contain time-context`)
    const idxOf = pred => messages.findIndex(pred)
    const rules = idxOf(m => m.source?.kind === 'agent-instructions')
    const catalog = idxOf(m => m.source?.kind === 'skill-catalog')
    const compact = idxOf(m => m.source?.kind === 'slim-compaction')
    const histUser = idxOf(m => m.source?.kind === 'user' && /^\[第 \d+ 轮/.test(messageText(m)))
    const histAsst = idxOf(m => m.role === 'assistant')
    const mem = idxOf(m => m.source?.kind === 'slim-memory')
    const rt = idxOf(m => m.source?.kind === 'runtime-context')
    const curUser = messages.findLastIndex(m => m.source?.kind === 'user')
    assert.ok(rules > 0, `${label}: agent-instructions missing`)
    assert.ok(catalog > rules, `${label}: skill-catalog must follow agent-instructions`)
    assert.ok(rt > catalog && rt < curUser, `${label}: runtime-context must follow skill-catalog and precede current user prompt`)
    assert.equal(messages.filter(m => m.source?.kind === 'runtime-context').length, 1, `${label}: exactly 1 runtime-context on turn start`)
    const seq = [0, rules, catalog, rt]
    if (expectCompaction) { assert.ok(compact > rt, `${label}: compaction missing`); seq.push(compact) }
    if (expectHistory) {
      assert.ok(histUser > rt && histAsst > histUser, `${label}: historical Q&A missing`)
      seq.push(histUser, histAsst)
    }
    if (expectMemory) { assert.ok(mem > rt, `${label}: working memory missing`); seq.push(mem) }
    seq.push(curUser)
    assert.deepEqual(seq, seq.toSorted((a, b) => a - b), `${label}: layer order violated: ${JSON.stringify(describeMessages(messages))}`)
  }

  // slim (Essence-PTC) vs native ptc: exact ['run_code'], hides time-context, 10-layer order, PTC policy, 1 compression/turn, /compact, zero duplicate labels.
  assert.equal(sPtc.comp.length, 5, 'slim-ptc: 4 normal turns + 1 /compact => exactly 5 compaction calls')
  for (const call of sPtc.main) {
    assert.deepEqual(call.tools.map(t => t.name), ['run_code'], 'slim-ptc exposes only run_code like native ptc')
    assert.equal(call.messages.some(m => m.source?.kind === 'time-context'), false, 'slim-ptc intentionally hides time-context')
  }
  assert.match(messageText(sPtc.main[0].messages[0]), /Slim context policy/)
  assert.match(messageText(sPtc.main[0].messages[0]), /run_code/)
  assertTenLayerOrder(sPtc.main[0].messages, 'slim-ptc turn 1')
  assertTenLayerOrder(sPtc.main[2].messages, 'slim-ptc turn 2 (history + memory)', { expectHistory: true, expectMemory: true })
  const sPtcTurn2Text = sPtc.main[2].messages.map(messageText).join('\n')
  assert.equal((sPtcTurn2Text.match(/\[第 1 轮/g) ?? []).length, 1, 'slim-ptc must wrap turn 1 once, never twice')
  assert.match(sPtcTurn2Text, /SDK-MEMORY-dual-slim-ptc-1/)
  // PTC inner history lookup returned the exact saved result.
  assert.match(messageText(sPtc.main[3].messages.at(-1)), /hello-slim-ptc/)
  // Turn 3 after /compact, and resumed Turn 4 (compaction summary + Turn 3 Q&A + new memory + runtime + Turn 4 user).
  assertTenLayerOrder(sPtc.main[4].messages, 'slim-ptc turn 3 (after /compact)', { expectCompaction: true })
  assertTenLayerOrder(sPtc.main.at(-1).messages, 'slim-ptc turn 4 (resumed after /compact + history + memory)', { expectCompaction: true, expectHistory: true, expectMemory: true })
  const sPtcResumedText = sPtc.main.at(-1).messages.map(messageText).join('\n')
  assert.match(sPtcResumedText, /SDK-ACTIVE-dual-slim-ptc-3/)
  assert.equal((sPtcResumedText.match(/\[第 3 轮/g) ?? []).length, 1)
  assert.match(sPtcResumedText, /SDK-MEMORY-dual-slim-ptc-4/)

  // slim-standard (Essence-标准) vs native standard: exact standard tools + history tools, no run_code, hides time-context, 10-layer order, 1 compression/turn, /compact.
  const nativeStdTools = nStd.main[0].tools.map(t => t.name).sort()
  const expectedSlimStdTools = [...new Set([...nativeStdTools, 'read_chat_turn', 'read_tool_call'])].sort()
  assert.equal(sStd.comp.length, 5, 'slim-standard: 4 normal turns + 1 /compact => exactly 5 compaction calls')
  for (const call of sStd.main) {
    assert.deepEqual(call.tools.map(t => t.name).sort(), expectedSlimStdTools, 'slim-standard matches native standard tools + history tools')
    assert.ok(!call.tools.some(t => t.name === 'run_code'))
    assert.equal(call.messages.some(m => m.source?.kind === 'time-context'), false, 'slim-standard intentionally hides time-context')
  }
  assert.match(messageText(sStd.main[0].messages[0]), /Slim context policy/)
  assert.doesNotMatch(messageText(sStd.main[0].messages[0]), /run_code/)
  assertTenLayerOrder(sStd.main[0].messages, 'slim-standard turn 1')
  assertTenLayerOrder(sStd.main[2].messages, 'slim-standard turn 2 (history + memory)', { expectHistory: true, expectMemory: true })
  const sStdTurn2Text = sStd.main[2].messages.map(messageText).join('\n')
  assert.equal((sStdTurn2Text.match(/\[第 1 轮/g) ?? []).length, 1, 'slim-standard must wrap turn 1 once, never twice')
  assert.match(sStdTurn2Text, /SDK-MEMORY-dual-slim-std-1/)
  assert.match(messageText(sStd.main[3].messages.at(-1)), /\[001\] 调用 probe_echo/)
  assert.match(messageText(sStd.main[4].messages.at(-1)), /hello-slim-std/)
  // Turn 3 after /compact, and resumed Turn 4 (compaction summary + Turn 3 Q&A + new memory + runtime + Turn 4 user).
  assertTenLayerOrder(sStd.main[5].messages, 'slim-standard turn 3 (after /compact)', { expectCompaction: true })
  assertTenLayerOrder(sStd.main.at(-1).messages, 'slim-standard turn 4 (resumed after /compact + history + memory)', { expectCompaction: true, expectHistory: true, expectMemory: true })
  const sStdTurn3Text = sStd.main[5].messages.map(messageText).join('\n')
  assert.match(sStdTurn3Text, /SDK-ACTIVE-dual-slim-std-3/)
  // Compression requests never receive time-context.
  for (const call of [...sPtc.comp, ...sStd.comp]) {
    assert.ok(call.messages.every(m => m.source?.kind !== 'time-context'))
  }

  console.log(JSON.stringify({
    ok: true,
    presets: ['ptc', 'standard', 'slim (Essence-PTC)', 'slim-standard (Essence-标准)'],
    slimPtc: {
      mainCalls: sPtc.main.length,
      compressions: sPtc.comp.length,
      toolCount: sPtc.main[0].tools.length,
      turn1Order: describeMessages(sPtc.main[0].messages),
      turn2Order: describeMessages(sPtc.main[2].messages),
      turn3AfterCompactOrder: describeMessages(sPtc.main[4].messages),
      turn4ResumedOrder: describeMessages(sPtc.main.at(-1).messages),
    },
    slimStandard: {
      mainCalls: sStd.main.length,
      compressions: sStd.comp.length,
      toolCount: sStd.main[0].tools.length,
      turn1Order: describeMessages(sStd.main[0].messages),
      turn2Order: describeMessages(sStd.main[2].messages),
      turn3AfterCompactOrder: describeMessages(sStd.main[5].messages),
      turn4ResumedOrder: describeMessages(sStd.main.at(-1).messages),
    },
    nativePtc: { mainCalls: nPtc.main.length, compressions: nPtc.comp.length, toolCount: nPtc.main[0].tools.length },
    nativeStandard: { mainCalls: nStd.main.length, compressions: nStd.comp.length, toolCount: nStd.main[0].tools.length },
    coldRestartVerified: true,
  }, null, 2))
} finally {
  if (!keep) {
    await sleep(300)
    for (let i = 0; i < 10; i += 1) {
      try { rmSync(root, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }
}
