// Real isolated DSH integration smoke: sdk-preset profile + real Slim preset
// declaration + recording fake model adapter. This does not touch the user's
// profile or installation. Run with the DSH Electron executable as Node.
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
const FAKE_NAME = 'dsh-slim-test-fake'

const fakeIndex = [
  "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'",
  "import { dirname } from 'node:path'",
  "import { LlmAdapter } from '@deepseek-ai/dsh-llm'",
  "import { defineTool } from '@deepseek-ai/dsh-tools'",
  '',
  "export const name = 'dsh-slim-test-fake'",
  "export const inject = ['llm', 'tools']",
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
  '    this.main = 0',
  '    this.compression = 0',
  '  }',
  '  async *stream(options) {',
  '    appendFileSync(this.config.capture, JSON.stringify({',
  '      purpose: options.purpose ?? null, provider: options.provider, model: options.model, sessionId: options.sessionId,',
  '      messages: options.messages, tools: options.tools ?? [], toolHistory: options.toolHistory ?? null, maxTokens: options.maxTokens ?? null,',
  '    }) + "\\n")',
  "    if (options.purpose === 'compaction') {",
  '      this.compression += 1',
  '      if (this.compression === 1) await new Promise(resolve => setTimeout(resolve, 800))',
  "      yield* chunksFor('## 记忆\\nSDK-MEMORY-' + this.compression)",
  '      return',
  '    }',
  '    if (options.purpose !== undefined) {',
  "      yield* chunksFor('auxiliary')",
  '      return',
  '    }',
  '    this.main += 1',
  '    if (this.config.mode === "standard") {',
  '      if (this.main === 1) {',
  "        yield* toolChunks('std-call-1', 'probe_echo', { text: 'hello-sdk-standard' })",
  '        return',
  '      }',
  "      yield* chunksFor('SDK-STANDARD-FINAL')",
  '      return',
  '    }',
  '    if (this.main === 1) {',
  "      yield* toolChunks('slim-call-1', 'probe_echo', { text: 'hello-sdk-slim' })",
  '      return',
  '    }',
  '    if (this.main === 2) {',
  "      yield* chunksFor('SDK-SLIM-FIRST-FINAL')",
  '      return',
  '    }',
  '    if (this.main === 3) {',
  "      yield* toolChunks('slim-history-turn', 'read_chat_turn', { turn: 1 })",
  '      return',
  '    }',
  '    if (this.main === 4) {',
  "      yield* toolChunks('slim-history-tool', 'read_tool_call', { turn: 1, call: '001' })",
  '      return',
  '    }',
  '    if (this.main === 5) {',
  "      yield* toolChunks('slim-history-catalog', 'read_chat_turn', { turn: 1, mode: 'tools' })",
  '      return',
  '    }',
  '    if (this.main === 6) {',
  "      yield* toolChunks('slim-history-result', 'read_tool_call', { turn: 1, call: '001', mode: 'result' })",
  '      return',
  '    }',
  '    if (this.main === 7) {',
  "      yield* toolChunks('slim-history-list', 'read_chat_turn', { mode: 'list' })",
  '      return',
  '    }',
  "    yield* chunksFor('SDK-SLIM-SECOND-FINAL: history checked.')",
  '  }',
  '}',
  'export function apply(ctx, config) {',
  '  mkdirSync(dirname(config.capture), { recursive: true })',
  '  writeFileSync(config.capture, "")',
  "  ctx.llm.registerAdapter([config.provider], new ScriptedAdapter(config))",
  '  ctx.tools.register(defineTool({',
  "    name: 'probe_echo',",
  "    description: 'Echo supplied text.',",
  "    parameters: { text: { type: 'string', required: true } },",
  "    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },",
  '    async execute(args) { return `echo:${args.text}` },',
  '  }))',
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

function setupProfile(root, mode) {
  const env = cleanEnv(root)
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })
  mkdirSync(join(root, 'user'), { recursive: true })
  const init = spawnSync(ELECTRON, [DSH_BIN, '--profile', 'sdk-preset', '--help'], { cwd: work, env, encoding: 'utf8', timeout: 60000 })
  if (init.status !== 0) throw new Error(`isolated sdk-preset profile init failed (${init.status}): ${init.stderr}\n${init.stdout}`)
  const profile = `slim-it-${mode}`
  const source = join(env.DSH_HOME, 'profiles', 'sdk-preset')
  const destination = join(env.DSH_HOME, 'profiles', profile)
  cpSync(source, destination, { recursive: true })
  const modules = join(destination, 'node_modules')
  mkdirSync(modules, { recursive: true })
  const files = JSON.parse(readFileSync(join(PROJECT, 'package.json'), 'utf8')).files
  for (const entry of ['package.json', ...files]) {
    cpSync(join(PROJECT, entry), join(modules, 'dsh-slim', entry), { recursive: true })
  }
  const fake = join(root, 'fake-bundle')
  mkdirSync(fake, { recursive: true })
  const capture = join(root, 'captured.jsonl')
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
  writeFileSync(join(fake, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: slim-test-fake',
    `      name: ${FAKE_NAME}`,
    '      config:',
    `        capture: ${JSON.stringify(capture.replaceAll('\\', '/'))}`,
    '        provider: probe-fake',
    `        mode: ${mode}`,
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
  pkg.dsh.profile.bundles = [...(pkg.dsh.profile.bundles || []), 'dsh-slim', FAKE_NAME]
  pkg.dependencies = pkg.dependencies || {}
  pkg.dependencies['dsh-slim'] = `link:${PROJECT}`
  pkg.dependencies[FAKE_NAME] = `link:${fake}`
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  const patchPath = join(destination, 'cordis.patch.yml')
  const patch = [
    '- id: agent-preset-registry',
    '  config:',
    `    default: ${mode === 'slim-standard' ? 'slim-standard' : 'standard'}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, patch)
  if (!existsSync(patchPath)) throw new Error(`profile patch was not written: ${patchPath}`)
  if (!existsSync(join(destination, 'cordis.yml'))) {
    // The --help bootstrap may create only package.json/pnpm-workspace.yaml;
    // DSH accepts a profile without a local cordis.yml (it composes bundles +
    // cordis.patch.yml). A missing cordis.yml is therefore fine.
  }
  return { env, work, profile, capture }
}

function runSdk(profileInfo) {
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
  const statusListeners = []
  const notifications = []
  const rawLines = []
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { rawLines.push(line); continue }
      if (message.id !== undefined && message.method === undefined) {
        const slot = pending.get(message.id)
        if (!slot) continue
        pending.delete(message.id)
        if (message.error) slot.reject(new Error(`${message.error.code}: ${message.error.message}`))
        else slot.resolve(message.result)
      } else if (message.method === 'session.status') {
        for (const listener of statusListeners) listener(message.params)
      } else if (message.method !== undefined) {
        notifications.push(message)
      }
    }
  })
  child.on('exit', (code, signal) => {
    for (const slot of pending.values()) slot.reject(new Error(`dsh exited before response: code=${code} signal=${signal}`))
    pending.clear()
  })
  const request = (method, params) => {
    const id = nextId++
    return new Promise((resolveRequest, rejectRequest) => {
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }
  const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))
  const timeout = (ms, label) => new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms))
  const waitIdle = async (sessionId, afterPrompt) => {
    let running = false
    let done
    const idle = new Promise(resolveIdle => { done = resolveIdle })
    const listener = (payload) => {
      if (payload.sessionId !== sessionId) return
      if (payload.status === 'running') running = true
      else if (payload.status === 'idle' && running) done()
    }
    statusListeners.push(listener)
    await afterPrompt()
    await Promise.race([idle, timeout(30000, 'session idle')])
    statusListeners.splice(statusListeners.indexOf(listener), 1)
  }
  const readCapture = () => {
    try {
      return readFileSync(profileInfo.capture, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  }
  const waitForCapture = async (purpose, count) => {
    const started = Date.now()
    while (Date.now() - started < 10000) {
      const records = readCapture()
      if (records.filter(record => record.purpose === purpose).length >= count) return
      await sleep(30)
    }
    throw new Error(`capture did not reach ${count} ${purpose} calls`)
  }
  const sessionId = `sdk-slim-it-${Date.now()}-${Math.random().toString(16).slice(2)}`
  return { child, request, sleep, timeout, waitIdle, readCapture, waitForCapture, sessionId, getStderr: () => stderr, notifications, rawLines }
}

async function runMode(root, mode) {
  const profileInfo = setupProfile(root, mode)
  const sdk = runSdk(profileInfo)
  let failure
  try {
    await Promise.race([
      sdk.request('initialize', { cwd: profileInfo.work, provider: 'probe-fake', model: 'probe-model' }),
      sdk.timeout(30000, 'initialize'),
    ])
    await sdk.waitIdle(sdk.sessionId, async () => {
      await sdk.request('session/prompt', {
        sessionId: sdk.sessionId,
        contentBlocks: [{ type: 'text', text: '请完成第一轮：先调用工具，然后给出最终答复。' }],
      })
    })
    if (mode === 'slim-standard') {
      await sdk.waitForCapture('compaction', 1)
      // Submit immediately, while the first compression is still in flight.
      await sdk.waitIdle(sdk.sessionId, async () => {
        await sdk.request('session/prompt', {
          sessionId: sdk.sessionId,
          contentBlocks: [{ type: 'text', text: '请找回第一轮内部调用的准确记录。' }],
        })
      })
      await sdk.waitForCapture('compaction', 2)
      await sdk.sleep(150)
    }
    await sdk.request('shutdown', undefined).catch(() => {})
    await sdk.sleep(300)
    return { records: sdk.readCapture(), stderr: sdk.getStderr() }
  } catch (error) {
    failure = error
    return { error, records: sdk.readCapture(), stderr: sdk.getStderr() }
  } finally {
    if (failure) console.error(`[integration ${mode} failure]`, failure, '\nrecent stderr:\n', sdk.getStderr(), '\nraw stdout lines:\n', sdk.rawLines.slice(-30).join('\n'), '\nnotifications:\n', JSON.stringify(sdk.notifications.slice(-14), null, 2))
    if (sdk.child.exitCode === null) {
      const exited = new Promise(resolveExit => sdk.child.once('exit', resolveExit))
      if (!sdk.child.killed) sdk.child.kill()
      await Promise.race([exited, sdk.sleep(2000)])
    }
  }
}

const keep = process.argv.includes('--keep')
// Windows tmpdir() may spell the temp directory with an 8.3 short name. DSH's
// linked-plugin resolution compares real paths, so canonicalize before linking.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-slim-sdk-')))
try {
  const slim = await runMode(root, 'slim-standard')
  if (slim.error) throw slim.error
  const standard = await runMode(root, 'standard')
  if (standard.error) throw standard.error
  assertSlimCapture(slim.records, standard.records)
  assertStandardCapture(standard.records)
  console.log(JSON.stringify({
    ok: true,
    root: keep ? root : undefined,
    slimStandard: {
      mainCalls: slim.records.filter(record => record.purpose === null).length,
      compressionCalls: slim.records.filter(record => record.purpose === 'compaction').length,
      preset: 'slim-standard',
      toolCount: slim.records.find(record => record.purpose === null)?.tools.length ?? 0,
    },
    standard: {
      mainCalls: standard.records.filter(record => record.purpose === null).length,
      compressionCalls: standard.records.filter(record => record.purpose === 'compaction').length,
      preset: 'standard',
      toolCount: standard.records.find(record => record.purpose === null)?.tools.length ?? 0,
    },
  }, null, 2))
} finally {
  if (!keep) {
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
    let cleanupError
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        cleanupError = undefined
        break
      } catch (error) {
        cleanupError = error
        await new Promise(resolveWait => setTimeout(resolveWait, 300))
      }
    }
    if (cleanupError) {
      if (existsSync(root)) console.error('temporary SDK test directory could not be removed:', root, String(cleanupError))
    }
  }
}

function messageText(message) {
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}

function assertSlimCapture(records, standardRecords) {
  const main = records.filter(record => record.purpose === null)
  const compressions = records.filter(record => record.purpose === 'compaction')
  const standardTools = standardRecords.find(record => record.purpose === null).tools.map(tool => tool.name).sort()
  assert.equal(main.length, 8, 'two Slim Standard turns with direct echo + five direct history reads produce eight main model requests')
  assert.equal(compressions.length, 2, 'each normal Slim Standard turn triggers exactly one compression update')
  const expectedSlimTools = [...new Set([...standardTools, 'read_chat_turn', 'read_tool_call'])].sort()
  for (const call of main) {
    const names = call.tools.map(tool => tool.name).sort()
    assert.deepEqual(names, expectedSlimTools, 'slim-standard exposes the exact standard toolset plus Slim history tools')
    assert.ok(!names.includes('run_code'), 'slim-standard must not expose PTC run_code')
  }
  const first = main[0].messages
  assert.match(messageText(first[0]), /Slim context policy/)
  assert.doesNotMatch(messageText(first[0]), /inside `run_code`/)
  assert.ok(first.some(message => message.source?.kind === 'time-context'), 'slim-standard retains native time-context in main requests')
  const input = first.findLastIndex(message => message.source?.kind === 'user')
  const runtime = first.findIndex(message => message.source?.kind === 'runtime-context')
  assert.ok(input > 0 && runtime > input, 'the first native runtime snapshot is appended after the prompt')
  assert.deepEqual(main[1].messages.slice(0, first.length), first)

  // The live process remains native inside turn one, including the direct tool call and result.
  assert.ok(main[1].messages.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'tool-call' && block.name === 'probe_echo')))
  assert.ok(main[1].messages.some(message => message.role === 'tool' && messageText(message).includes('echo:hello-sdk-slim')))

  // The next Slim turn has verbatim Q&A, the latest memory, retained runtime
  // and time context, and the current prompt, without completed turn's tool process.
  const second = main[2]
  const secondText = second.messages.map(messageText).join('\n')
  assert.match(secondText, /\[第 1 轮 · 工具调用 1 次\]\n请完成第一轮：先调用工具，然后给出最终答复。/)
  assert.equal(messageText(second.messages.find(m => m.role === 'assistant')), 'SDK-SLIM-FIRST-FINAL')
  assert.match(secondText, /\[Slim 补充记忆 · 更新至第 1 轮\]/)
  assert.match(secondText, /SDK-MEMORY-1/)
  assert.ok(second.messages.some(message => message.source?.kind === 'slim-memory'))
  const currentUser = second.messages.findLast(message => message.source?.kind === 'user')
  assert.equal(messageText(currentUser), '请找回第一轮内部调用的准确记录。')
  assert.ok(second.messages.some(message => message.id === first[runtime].id))
  assert.equal(second.messages.some(message => message.role === 'tool'), false, 'completed-turn tool process is absent from the ordinary second-turn request')
  assert.equal(secondText.includes('echo:hello-sdk-slim'), false, 'completed-turn tool result body is absent from verbatim history')

  // The two ordinary history tools worked directly in standard mode.
  const overview = messageText(main[3].messages.at(-1))
  assert.match(overview, /^第 1 轮\n1 次工具调用\n状态：正常完成/m)
  assert.match(overview, /\[001\] 调用 probe_echo：\{"text":"hello-sdk-slim"\}/)
  assert.match(overview, /助手最终回复：\nSDK-SLIM-FIRST-FINAL/)
  const detail = messageText(main[4].messages.at(-1))
  assert.match(detail, /第 1 轮 · 调用 \[001\]\n工具：probe_echo\n状态：成功/)
  assert.match(detail, /"text": "hello-sdk-slim"/)
  assert.match(detail, /echo:hello-sdk-slim/)
  assert.match(detail, /原始调用标识：slim-call-1/)

  const catalog = messageText(main[5].messages.at(-1))
  assert.match(catalog, /工具调用目录/)
  assert.match(catalog, /\[001\] 调用 probe_echo.*成功/)
  assert.doesNotMatch(catalog, /请完成第一轮|SDK-SLIM-FIRST-FINAL|echo:hello-sdk-slim/)
  const savedResult = messageText(main[6].messages.at(-1))
  assert.match(savedResult, /第 1 轮 · 调用 \[001\]\n工具：probe_echo\n状态：成功/)
  assert.match(savedResult, /echo:hello-sdk-slim/)
  assert.doesNotMatch(savedResult, /调用参数|原始调用标识/)
  const list = messageText(main[7].messages.at(-1))
  assert.match(list, /当前会话共 2 轮/)
  assert.match(list, /第 1 轮｜请完成第一轮：先调用工具，然后给出最终答复。｜1 次工具调用｜正常完成/)
  assert.match(list, /第 2 轮｜请找回第一轮内部调用的准确记录。｜\d+ 次工具调用｜进行中/)
  assert.doesNotMatch(list, /SDK-SLIM-FIRST-FINAL|echo:hello-sdk-slim/)

  // Both real compression requests know that the final reply is already sent, see the previous memory, and exclude time-context.
  for (const call of compressions) {
    assert.equal(call.messages[0].role, 'system')
    assert.equal(call.maxTokens, null, 'respect adapter defaults instead of imposing a 4096 token ceiling')
    assert.match(messageText(call.messages[0]), /delivered reply needs no repeat answer/)
    assert.match(messageText(call.messages[0]), /Suggestions are not user decisions/)
    assert.ok(call.messages.every(message => message.source?.kind !== 'time-context'), 'time-context stays out of compression requests')
  }
  const firstInput = messageText(compressions[0].messages[1])
  assert.match(firstInput, /\[001\] · probe_echo/)
  assert.match(firstInput, /### Final assistant reply \(delivered, do not answer again\)\nSDK-SLIM-FIRST-FINAL/)
  assert.match(firstInput, /SDK-SLIM-FIRST-FINAL/)
  assert.match(firstInput, /echo:hello-sdk-slim/)
  const secondInput = messageText(compressions[1].messages[1])
  const reference = secondInput.split('<conversation-history>')[1].split('</conversation-history>')[0]
  assert.match(reference, /\[Turn 1 · User\]\n请完成第一轮[\s\S]*\[Turn 1 · Final assistant reply \(1 tool call\(s\)\)\]\nSDK-SLIM-FIRST-FINAL/)
  assert.doesNotMatch(reference, /请找回第一轮|echo:hello-sdk-slim|Slim context policy|SDK-MEMORY/)
  assert.match(secondInput, /<previous-memory>\n## 记忆\nSDK-MEMORY-1\n<\/previous-memory>/)
  assert.match(secondInput, /## Turn 2/)
  assert.match(secondInput, /read_tool_call|read_chat_turn/)
  assert.match(secondInput, /hello-sdk-slim/)
}

function assertStandardCapture(records) {
  const main = records.filter(record => record.purpose === null)
  assert.equal(main.length, 2)
  assert.equal(records.filter(record => record.purpose === 'compaction').length, 0)
  const toolNames = main[0].tools.map(tool => tool.name)
  assert.ok(!toolNames.includes('run_code'), 'standard preset does not expose PTC run_code')
  assert.ok(toolNames.includes('probe_echo') && toolNames.includes('read') && toolNames.includes('workflow'))
  assert.equal(messageText(main[0].messages[0]).includes('Slim context policy'), false)
  assert.ok(main[0].messages.some(message => message.source?.kind === 'time-context'), 'standard preset gets native time')
  const all = main.map(call => call.messages.map(messageText).join('\n')).join('\n')
  assert.equal(all.includes('[Slim 补充记忆'), false)
  assert.equal(all.includes('[第 1 轮 · '), false)
  assert.ok(main[1].messages.some(message => message.role === 'tool' && messageText(message).includes('echo:hello-sdk-standard')))
}
