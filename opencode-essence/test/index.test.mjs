// Integration tests for src/index.js against a mock OpenCode host:
// storage write failures must never commit in-memory state, slash
// commands must throw instead of reporting success, background paths
// must stay alive, and range compaction must refuse unclosed tail turns.
import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import {
  createDefaultArchive,
  createDefaultState,
  storedTurnRecord,
  turnRecordDigest,
} from '../src/turns.js'

register('./plugin-loader.mjs', import.meta.url)
const plugin = (await import('../src/index.js')).default

const DIR = '/proj'
const GENERATE_TEXT = '## Memory\n\n自动记忆摘要\n\n## Historical Summary\n\n历史摘要内容\n'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const U = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const A = (id, texts = []) => ({
  id,
  role: 'assistant',
  content: texts.map((text) => ({ type: 'text', text })),
})
const SU = (id, text) => ({ id, type: 'user', text })
const SA = (id, texts = []) => ({
  id,
  type: 'assistant',
  content: texts.map((text) => ({ type: 'text', text })),
})

function createMockHost() {
  const host = {
    storageMap: new Map(),
    sessions: new Map(),
    storedBySession: new Map(),
    hooks: new Map(),
    commands: new Map(),
    synthetics: [],
    generates: [],
    events: [],
    failSet: null,
    generateImpl: null,
  }
  host.getStored = (key) => {
    const value = host.storageMap.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }
  host.ctx = {
    options: {},
    location: { directory: DIR },
    storage: {
      async get(key) {
        return host.getStored(key)
      },
      async set(key, value) {
        if (host.failSet && host.failSet(key, value)) throw new Error('disk full (mock)')
        host.storageMap.set(key, structuredClone(value))
      },
    },
    session: {
      async get({ sessionID }) {
        return host.sessions.get(sessionID) ?? { id: sessionID }
      },
      async context({ sessionID }) {
        const infos = host.storedBySession.get(sessionID)
        return infos ? structuredClone(infos) : []
      },
      async generate(args) {
        host.generates.push(args)
        if (host.generateImpl) return host.generateImpl(args)
        return { text: GENERATE_TEXT }
      },
      async synthetic(args) {
        host.synthetics.push(args)
      },
      async hook(name, fn) {
        host.hooks.set(name, fn)
      },
    },
    command: {
      async transform(fn) {
        fn({ add: (cmd) => host.commands.set(cmd.name, cmd) })
      },
    },
    tool: {
      async transform(fn) {
        fn({ add: () => {} })
      },
    },
    event: {
      subscribe: async function* ({ signal }) {
        for (const event of host.events) {
          if (signal.aborted) return
          yield event
        }
        while (!signal.aborted) await sleep(10)
      },
    },
  }
  return host
}

async function setupWithMock(t, host, options = {}) {
  host.ctx.options = options
  const cleanup = await plugin.setup(host.ctx)
  t.after(() => cleanup())
}

const stateKeyOf = (sessionId) => `essence:v1:${sessionId}:state`
const archiveKeyOf = (sessionId) => `essence:v1:${sessionId}:archive`
const switchKeyOf = (sessionId) => `essence:v1:${sessionId}:switch`

// defs: [{ status: 'completed' | 'abnormal' | null }] per turn (1-based).
function seedSession(host, sessionId, defs) {
  const state = createDefaultState(sessionId)
  const archive = createDefaultArchive(sessionId)
  const infos = []
  defs.forEach((def, i) => {
    const turn = i + 1
    const stored = [SU(`u${turn}`, `q${turn}`), SA(`a${turn}-id`, [`a${turn}`])]
    if (def.status) {
      stored.push({ id: `idle${turn}`, type: 'idle', outcome: def.status === 'completed' ? 'succeeded' : 'failed' })
    }
    const record = storedTurnRecord(stored)
    state.turnByUserId[`u${turn}`] = turn
    if (def.status) state.turnStatus[turn] = def.status
    state.turnDigests[turn] = turnRecordDigest(record)
    archive.turns[turn] = record
    infos.push(...stored)
  })
  state.nextTurn = defs.length + 1
  host.storageMap.set(stateKeyOf(sessionId), structuredClone(state))
  host.storageMap.set(archiveKeyOf(sessionId), structuredClone(archive))
  host.storedBySession.set(sessionId, infos)
  host.sessions.set(sessionId, { id: sessionId })
  return { state, archive }
}

function providerMessagesFor(count) {
  const messages = []
  for (let turn = 1; turn <= count; turn += 1) {
    messages.push(U(`u${turn}`, `q${turn}`), A(`a${turn}-id`, [`a${turn}`]))
  }
  return messages
}

function runCommand(host, name, sessionID, text) {
  return host.commands.get(name).execute({ sessionID, prompt: { text } })
}

async function listReasons(host, sessionId) {
  try {
    await runCommand(host, 'essence-compact', sessionId, 'list')
  } catch (error) {
    return error.message
  }
  throw new Error('list command should have thrown with the listing')
}

test('/essence off with a failing switch write throws and never reports success', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)

  host.failSet = (key) => key.endsWith(':switch')
  await assert.rejects(runCommand(host, 'essence', 's1', 'off'), /Essence 开关保存失败，未生效/)
  assert.equal(host.synthetics.length, 0)
  assert.equal(host.getStored(switchKeyOf('s1')), undefined)

  host.failSet = null
  await runCommand(host, 'essence', 's1', 'off')
  assert.equal(host.synthetics.length, 1)
  assert.match(host.synthetics[0].text, /已关闭 Essence/)
  assert.equal(host.getStored(switchKeyOf('s1')).enabled, false)
})

test('full compaction save failure throws, keeps memory uncommitted, then succeeds when storage recovers', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: 'completed' }, { status: 'completed' }])

  host.failSet = (key, value) => key.endsWith(':state') && (value.summaries?.length ?? 0) > 0
  await assert.rejects(runCommand(host, 'essence-compact', 's1', 'all'), /Essence 全量压缩失败（disk full/)
  assert.equal(host.synthetics.length, 0)
  assert.deepEqual(host.getStored(stateKeyOf('s1')).summaries, [])

  host.failSet = null
  const listing = await listReasons(host, 's1')
  assert.match(listing, /摘要:无/)
  assert.doesNotMatch(listing, /摘要:有/)

  await runCommand(host, 'essence-compact', 's1', 'all')
  assert.equal(host.synthetics.length, 1)
  assert.match(host.synthetics[0].text, /已全量压缩至第 2 轮/)
  assert.equal(host.getStored(stateKeyOf('s1')).summaries.length, 1)
})

test('range compaction save failure throws and does not commit the segment', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }])

  host.failSet = (key, value) => key.endsWith(':state') && (value.summaries?.length ?? 0) > 0
  await assert.rejects(runCommand(host, 'essence-compact', 's1', '1-2'), /Essence 分段压缩失败（disk full/)
  assert.equal(host.synthetics.length, 0)
  assert.deepEqual(host.getStored(stateKeyOf('s1')).summaries, [])

  host.failSet = null
  const listing = await listReasons(host, 's1')
  assert.match(listing, /摘要:无/)
  assert.doesNotMatch(listing, /摘要:有/)

  await runCommand(host, 'essence-compact', 's1', '1-2')
  assert.match(host.synthetics[0].text, /已分段压缩第 1-2 轮/)
  assert.equal(host.getStored(stateKeyOf('s1')).summaries.length, 1)
})

test('range compaction refuses ranges covering an unclosed tail turn', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: 'completed' }, { status: 'completed' }, { status: null }])

  await assert.rejects(runCommand(host, 'essence-compact', 's1', '1-3'), /包含未结束的轮次.*最多可压缩至第 2 轮/)
  await assert.rejects(runCommand(host, 'essence-compact', 's1', '3'), /包含未结束的轮次.*最多可压缩至第 2 轮/)
  assert.equal(host.generates.length, 0)
  assert.deepEqual(host.getStored(stateKeyOf('s1')).summaries, [])

  const listing = await listReasons(host, 's1')
  assert.match(listing, /进行中，暂不可压缩/)
  assert.match(listing, /最多可压缩至第 2 轮/)

  await runCommand(host, 'essence-compact', 's1', '1-2')
  assert.match(host.synthetics[0].text, /已分段压缩第 1-2 轮/)
  assert.equal(host.generates.length, 1)
})

test('compaction refuses when no turn is closed yet', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: null }, { status: null }])

  await assert.rejects(runCommand(host, 'essence-compact', 's1', '1-1'), /当前没有已结束的可压缩轮次/)
  await assert.rejects(runCommand(host, 'essence-compact', 's1', 'all'), /Essence 全量压缩失败（no closed turns/)
  assert.equal(host.generates.length, 0)

  const listing = await listReasons(host, 's1')
  assert.match(listing, /当前尚无已结束的轮次，暂不可压缩/)
})

test('auto compression save failure rolls back, retries once, and leaves the persisted state unchanged', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: 'completed' }, { status: 'completed' }])

  let failState = false
  host.failSet = (key) => failState && key.endsWith(':state')
  host.generateImpl = () => {
    failState = true
    return { text: GENERATE_TEXT }
  }

  const event = {
    sessionID: 's1',
    messages: providerMessagesFor(2),
    system: [],
    agent: 'build',
  }
  await host.hooks.get('context')(event)

  // The context hook completed its normal path (policy pushed) instead of crashing.
  assert.equal(event.system.length, 1)
  assert.match(JSON.stringify(event.messages), /q1/)
  // Initial attempt plus the default single retry.
  assert.equal(host.generates.length, 2)
  const stored = host.getStored(stateKeyOf('s1'))
  assert.equal(stored.memory, null)
  assert.equal(stored.coversThroughTurn, 0)
  assert.equal(stored.exhaustedThrough, null)
})

test('context hook passes the request through untouched when the state write fails', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 's1', [{ status: 'completed' }])

  host.failSet = (key) => key.endsWith(':state')
  const messages = providerMessagesFor(2)
  const event = { sessionID: 's1', messages: structuredClone(messages), system: [], agent: 'build' }
  await host.hooks.get('context')(event)

  assert.equal(event.system.length, 0)
  assert.deepEqual(event.messages, messages)
  assert.equal(host.getStored(stateKeyOf('s1')).turnByUserId.u2, undefined)

  host.failSet = null
  // The host now really has turn 2 stored; without this the refine step
  // would (correctly) read its absence as a revert and roll back to 1.
  host.storedBySession.get('s1').push(
    SU('u2', 'q2'),
    SA('a2-id', ['a2']),
    { id: 'idle2', type: 'idle', outcome: 'succeeded' },
  )
  const recovered = { sessionID: 's1', messages: structuredClone(messages), system: [], agent: 'build' }
  await host.hooks.get('context')(recovered)
  assert.equal(recovered.system.length, 1)
  assert.equal(host.getStored(stateKeyOf('s1')).turnByUserId.u2, 2)
})

test('event loop survives a failed turn-close save and persists the next event', async (t) => {
  const host = createMockHost()
  seedSession(host, 's1', [{ status: null }])
  let remainingStateFailures = 1
  host.failSet = (key) => {
    if (!key.endsWith(':state')) return false
    if (remainingStateFailures > 0) {
      remainingStateFailures -= 1
      return true
    }
    return false
  }
  const closeEvent = {
    type: 'session.execution.succeeded',
    data: { sessionID: 's1' },
    location: { directory: DIR },
  }
  host.events = [closeEvent, structuredClone(closeEvent)]
  await setupWithMock(t, host)

  let persistedStatus
  for (let i = 0; i < 150; i += 1) {
    persistedStatus = host.getStored(stateKeyOf('s1'))?.turnStatus?.[1]
    if (persistedStatus === 'completed') break
    await sleep(20)
  }
  assert.equal(persistedStatus, 'completed')
})

test('fork write failure logs the abort and never claims fork inherited', async (t) => {
  const host = createMockHost()
  await setupWithMock(t, host)
  seedSession(host, 'p1', [{ status: 'completed' }])
  host.sessions.set('c1', { id: 'c1', fork: { sessionID: 'p1', boundary: null } })

  const runFork = async () => {
    const lines = []
    const original = console.error
    console.error = (...args) => lines.push(args.join(' '))
    try {
      await host.hooks.get('fork')({ sessionID: 'c1' })
    } finally {
      console.error = original
    }
    return lines.join('\n')
  }

  host.failSet = (key) => key.startsWith('essence:v1:c1:')
  const failedLog = await runFork()
  assert.match(failedLog, /failed to write child storage/)
  assert.doesNotMatch(failedLog, /fork inherited/)
  assert.equal(host.getStored(stateKeyOf('c1')), undefined)

  host.failSet = null
  const okLog = await runFork()
  assert.match(okLog, /fork inherited/)
  assert.ok(host.getStored(stateKeyOf('c1')))
})
