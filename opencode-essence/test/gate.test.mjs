import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifySession,
  isSameDirectory,
  normalizeDirectory,
  parseEssenceCompactArg,
  parseEssenceSwitchArg,
  resolveGateState,
  switchEnabledFromStored,
} from '../src/gate.js'

// --- classification -----------------------------------------------------------

test('classifySession: parentID without fork is an ordinary subagent', () => {
  assert.equal(classifySession({ id: 's', parentID: 'p' }), 'subagent')
  assert.equal(classifySession({ id: 's', parentID: 'p', fork: null }), 'subagent')
})

test('classifySession: top-level and fork children are top', () => {
  assert.equal(classifySession({ id: 's' }), 'top')
  assert.equal(classifySession({ id: 's', agent: 'plan' }), 'top')
  assert.equal(classifySession({ id: 's', fork: { sessionID: 'p', boundary: { type: 'through' } } }), 'top')
  // fork wins even if a stray parentID is present
  assert.equal(classifySession({ id: 's', parentID: 'p', fork: { sessionID: 'p' } }), 'top')
})

test('classifySession: unusable info is null', () => {
  assert.equal(classifySession(null), null)
  assert.equal(classifySession(undefined), null)
  assert.equal(classifySession('nope'), null)
})

// --- stored switch --------------------------------------------------------------

test('switchEnabledFromStored defaults to on and honours explicit values', () => {
  assert.equal(switchEnabledFromStored(undefined), true)
  assert.equal(switchEnabledFromStored(null), true)
  assert.equal(switchEnabledFromStored({ enabled: false }), false)
  assert.equal(switchEnabledFromStored({ enabled: true }), true)
  assert.equal(switchEnabledFromStored(false), false)
  assert.equal(switchEnabledFromStored('junk'), true)
})

test('resolveGateState combines classification and switch', () => {
  assert.deepEqual(resolveGateState({ id: 's' }, undefined), { kind: 'top', enabled: true })
  assert.deepEqual(resolveGateState({ id: 's' }, { enabled: false }), { kind: 'top', enabled: false })
  assert.deepEqual(resolveGateState({ id: 's', parentID: 'p' }, undefined), { kind: 'subagent', enabled: false })
  assert.deepEqual(resolveGateState({ id: 's', fork: {} }, { enabled: false }), { kind: 'top', enabled: false })
  assert.equal(resolveGateState(null, undefined), null)
})

// --- /essence argument parsing ---------------------------------------------------

test('parseEssenceSwitchArg: empty is status, on/off toggle, case/space tolerant', () => {
  assert.deepEqual(parseEssenceSwitchArg(''), { action: 'status' })
  assert.deepEqual(parseEssenceSwitchArg('   '), { action: 'status' })
  assert.deepEqual(parseEssenceSwitchArg(null), { action: 'status' })
  assert.deepEqual(parseEssenceSwitchArg('on'), { action: 'on', enabled: true })
  assert.deepEqual(parseEssenceSwitchArg(' ON '), { action: 'on', enabled: true })
  assert.deepEqual(parseEssenceSwitchArg('off'), { action: 'off', enabled: false })
})

test('parseEssenceSwitchArg: anything else throws usage', () => {
  assert.throws(() => parseEssenceSwitchArg('bogus'), /用法.*\/essence on/)
  assert.throws(() => parseEssenceSwitchArg('on off'), /参数无效/)
  assert.throws(() => parseEssenceSwitchArg('toggle'), /参数无效/)
})

// --- /essence-compact argument parsing -------------------------------------------

test('parseEssenceCompactArg: empty/list/all and valid single/multi ranges', () => {
  assert.deepEqual(parseEssenceCompactArg('', 8), { action: 'list' })
  assert.deepEqual(parseEssenceCompactArg('   ', 0), { action: 'list' })
  assert.deepEqual(parseEssenceCompactArg('LIST', 8), { action: 'list' })
  assert.deepEqual(parseEssenceCompactArg('all', 8), { action: 'all' })
  assert.deepEqual(parseEssenceCompactArg('3', 8), { action: 'ranges', ranges: [{ startTurn: 3, endTurn: 3 }] })
  assert.deepEqual(parseEssenceCompactArg('2-5', 8), { action: 'ranges', ranges: [{ startTurn: 2, endTurn: 5 }] })
  assert.deepEqual(parseEssenceCompactArg('2–5', 8), { action: 'ranges', ranges: [{ startTurn: 2, endTurn: 5 }] })
  assert.deepEqual(parseEssenceCompactArg('1-3, 6-8', 8), {
    action: 'ranges',
    ranges: [{ startTurn: 1, endTurn: 3 }, { startTurn: 6, endTurn: 8 }],
  })
  assert.deepEqual(parseEssenceCompactArg('6-8，1-3', 8), {
    action: 'ranges',
    ranges: [{ startTurn: 1, endTurn: 3 }, { startTurn: 6, endTurn: 8 }],
  })
})

test('parseEssenceCompactArg: rejects reversed, out-of-range, duplicate, overlapping, empty and malformed inputs', () => {
  assert.throws(() => parseEssenceCompactArg('5-2', 8), /倒序.*当前共 8 轮.*用法/)
  assert.throws(() => parseEssenceCompactArg('0-2', 8), /从 1 开始.*当前共 8 轮/)
  assert.throws(() => parseEssenceCompactArg('2-9', 8), /越界.*当前共 8 轮/)
  assert.throws(() => parseEssenceCompactArg('1-2', 0), /没有可压缩轮次.*当前共 0 轮/)
  assert.throws(() => parseEssenceCompactArg('2-5, 2-5', 8), /重复区间.*当前共 8 轮/)
  assert.throws(() => parseEssenceCompactArg('1-4, 3-6', 8), /重叠.*当前共 8 轮/)
  assert.throws(() => parseEssenceCompactArg('1-3,', 8), /空区间.*当前共 8 轮/)
  assert.throws(() => parseEssenceCompactArg('abc', 8), /无法识别.*当前共 8 轮/)
})

// --- directory normalization & ownership ----------------------------------------

test('normalizeDirectory handles Windows slashes, case, trailing slashes, and drive roots', () => {
  const throwMissing = () => { throw new Error('ENOENT') }
  const win = { platform: 'win32', realpath: throwMissing }
  assert.equal(normalizeDirectory('I:\\', win), 'i:/')
  assert.equal(normalizeDirectory('i:/', win), 'i:/')
  assert.equal(normalizeDirectory('I:\\\\', win), 'i:/')
  assert.equal(normalizeDirectory('G:\\DSH 插件开发\\dsh-slim\\', win), 'g:/dsh 插件开发/dsh-slim')
  assert.equal(normalizeDirectory('g:/DSH 插件开发/dsh-slim', win), 'g:/dsh 插件开发/dsh-slim')
  assert.equal(normalizeDirectory('   ', win), null)
  assert.equal(normalizeDirectory(undefined, win), null)
})

test('isSameDirectory matches Windows 8.3 short paths against canonical long paths via realpath', () => {
  const map = new Map([
    ['f:\\DEV-CA~1\\temp\\proj', 'F:\\dev-cache\\temp\\proj'],
    ['F:/dev-cache/temp/proj/', 'F:\\dev-cache\\temp\\proj'],
  ])
  const win = {
    platform: 'win32',
    realpath: (p) => {
      if (map.has(p)) return map.get(p)
      throw new Error('ENOENT')
    },
  }
  assert.equal(isSameDirectory('f:\\DEV-CA~1\\temp\\proj', 'F:/dev-cache/temp/proj/', win), true)
  assert.equal(isSameDirectory('f:\\DEV-CA~1\\temp\\proj', 'F:/dev-cache/temp/other', win), false)
  assert.equal(isSameDirectory('I:\\', 'i:/', win), true)
  assert.equal(isSameDirectory('I:\\', null, win), false)
  assert.equal(isSameDirectory('I:\\', '', win), false)
})

test('normalizeDirectory preserves case and root slash on POSIX', () => {
  const posix = { platform: 'linux', realpath: (p) => p }
  assert.equal(normalizeDirectory('/tmp/Work/', posix), '/tmp/Work')
  assert.equal(normalizeDirectory('/', posix), '/')
  assert.equal(isSameDirectory('/tmp/Work', '/tmp/work', posix), false)
})
