import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const ok = value => ({ ok: true, value })

// Mount the actual registered view with minimal hooks and a controlled clock.
// The browser smoke test uses the real React renderer and the same RPC routes.
function mountCompressionView(rpc) {
  let bundle, view, messages, tree
  let index = 0
  let dirty = true
  let effects = []
  const hooks = []
  const timers = new Map()
  let nextTimer = 0
  const calls = []
  const t = (key, values = {}) => (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])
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
      if (slot.deps && deps.length === slot.deps.length
        && deps.every((dep, i) => Object.is(dep, slot.deps[i]))) return
      slot.deps = deps
      effects.push(() => {
        slot.cleanup?.()
        slot.cleanup = effect()
      })
    },
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController,
    setTimeout(fn) {
      timers.set(++nextTimer, fn)
      return nextTimer
    },
    clearTimeout(timer) { timers.delete(timer) },
  })
  bundle.factory(name => { assert.equal(name, 'react'); return React }).apply({
    effect(fn) { return fn() },
    locale: {
      register(_namespace, dictionaries) { messages = dictionaries.zh },
      bind() { return t },
    },
    slots: {
      inject(_name, mount) { mount() },
      register(slot, component) { if (slot.id === 'compression') view = component },
    },
    connection: { rpc: { async call(channel, method, payload) {
      assert.equal(channel, '/dsh-slim')
      assert.equal(payload.sessionId, 'synthetic-session')
      calls.push(method)
      return rpc(method, payload)
    } } },
  })

  async function settle() {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (dirty) {
        index = 0
        dirty = false
        tree = view({
          sessionId: 'synthetic-session',
          useSession: select => select({ running: false }),
          useProjection: () => 'slim',
          t,
        })
        const pending = effects
        effects = []
        for (const effect of pending) effect()
      }
      await nextTick()
      if (!dirty) return
    }
    assert.fail('Compression view did not settle')
  }

  function nodes(value = tree) {
    if (Array.isArray(value)) return value.flatMap(child => nodes(child))
    return value?.tag ? [value, ...nodes(value.children)] : []
  }

  return {
    calls, nodes, settle,
    text: () => textOf(tree),
    async poll() {
      const [[timer, fire]] = timers
      timers.delete(timer)
      fire()
      await settle()
    },
    async click(label) {
      const button = nodes().find(node => node.props?.['aria-label'] === label)
      assert.ok(button, `${label}: ${textOf(tree)}`)
      button.props.onClick()
      await settle()
    },
  }
}

function textOf(value) {
  if (value?.tag === 'style') return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join(' ')
  return value?.children ? textOf(value.children) : ''
}

function record(turn, changes = {}) {
  return { turn, seq: turn * 10, status: 'success', reason: 'turn', attempts: 1, revision: turn, ...changes }
}

function dataset(records) {
  const revision = records.length
  return {
    compressionOverview: { revision, currentRevision: revision, active: false, total: revision },
    compressionRecords: { records, revision, total: revision },
    compressionCurrent: { revision, memory: { coversThroughTurn: revision, summary: `MEMORY-${revision}` } },
  }
}

test('a partial refresh failure retries the uncommitted list revision on opening and later updates', async () => {
  let data = dataset([record(1)])
  let failCurrent = true
  const view = mountCompressionView(method => {
    if (method === 'compressionCurrent' && failCurrent) {
      failCurrent = false
      throw new Error('Temporary current-memory read failure')
    }
    return ok(data[method])
  })
  await view.settle()
  assert.match(view.text(), /读取失败，正在自动重试/)
  await view.poll()
  assert.deepEqual(view.calls.slice(3), ['compressionOverview', 'compressionRecords', 'compressionCurrent'])
  assert.match(view.text(), /覆盖至第 1 轮.*MEMORY-1.*共 1 条/s)
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '展开第 1 轮压缩记录'))

  data = dataset([record(2), record(1)])
  failCurrent = true
  await view.poll()
  assert.doesNotMatch(view.text(), /MEMORY-1/, 'a known changed version must not remain readable during a failed refresh')
  await view.poll()
  assert.match(view.text(), /覆盖至第 2 轮.*MEMORY-2.*共 2 条/s)
  assert.equal(view.nodes().filter(node => /展开第 . 轮压缩记录/.test(node.props?.['aria-label'] ?? '')).length, 2)
  assert.doesNotMatch(view.text(), /读取失败/)
})

test('the record count matches the loaded list when history advances between requests', async () => {
  const data = dataset([record(2), record(1)])
  data.compressionOverview = { ...data.compressionOverview, revision: 1, total: 1 }
  const view = mountCompressionView(method => ok(data[method]))
  await view.settle()
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '展开第 2 轮压缩记录'), view.text())
  assert.match(view.text(), /共 2 条/)
  assert.doesNotMatch(view.text(), /共 1 条/)
})

test('a failed summary retries on reopening that row, not on polling or reopening a success', async () => {
  const data = dataset([record(1)])
  let reads = 0
  const view = mountCompressionView(method => {
    if (method !== 'compressionSummary') return ok(data[method])
    reads++
    if (reads === 1) return { ok: false, error: { message: 'Temporary summary error' } }
    return ok({ summary: 'RESTORED-FULL-SUMMARY' })
  })
  await view.settle()
  await view.click('展开第 1 轮压缩记录')
  assert.match(view.text(), /Temporary summary error/)
  await view.poll()
  await view.poll()
  assert.equal(reads, 1, 'an expanded failure must not auto-retry')

  await view.click('收起第 1 轮压缩记录')
  assert.equal(reads, 1)
  await view.click('展开第 1 轮压缩记录')
  assert.match(view.text(), /RESTORED-FULL-SUMMARY/)
  assert.doesNotMatch(view.text(), /Temporary summary error/)
  await view.click('收起第 1 轮压缩记录')
  await view.click('展开第 1 轮压缩记录')
  assert.equal(reads, 2, 'an unchanged, successful summary remains cached')
})

test('automatic and manual successes show the prior failure without current-error styling', async () => {
  const data = dataset([
    record(3, { reason: 'manual', attempts: 3, errorMessage: 'ERROR-BEFORE-MANUAL-SUCCESS' }),
    record(2, { attempts: 2, errorMessage: 'ERROR-BEFORE-AUTO-SUCCESS' }),
    record(1, { status: 'failed', errorMessage: 'CURRENT-FAILURE' }),
  ])
  const view = mountCompressionView(method => ok(method === 'compressionSummary'
    ? { summary: 'SUCCESSFUL-SUMMARY' }
    : data[method]))
  await view.settle()
  for (const [turn, message] of [[3, 'ERROR-BEFORE-MANUAL-SUCCESS'], [2, 'ERROR-BEFORE-AUTO-SUCCESS']]) {
    await view.click(`展开第 ${turn} 轮压缩记录`)
    assert.match(view.text(), new RegExp(`上次失败 ${message}`))
    assert.ok(view.nodes().some(node => node.props?.className === 'slim-cv-detail-value' && textOf(node) === message))
    assert.ok(!view.nodes().some(node => node.props?.className === 'slim-cv-error' && textOf(node) === message))
  }
  await view.click('展开第 1 轮压缩记录')
  assert.match(view.text(), /失败原因 CURRENT-FAILURE/)
  assert.ok(view.nodes().some(node => node.props?.className === 'slim-cv-error' && textOf(node) === 'CURRENT-FAILURE'))
})

test('same-seq regenerated summary cannot expose old display or copy text during a pending new read', async () => {
  let data = dataset([record(1, { historyDigest: 'evidence-before' })])
  let resolveNew, latest = false
  const view = mountCompressionView(method => {
    if (method !== 'compressionSummary') return ok(data[method])
    if (!latest) return ok({ summary: 'PREVIOUS-COPIED-SUMMARY' })
    return new Promise(resolve => { resolveNew = resolve })
  })
  await view.settle()
  await view.click('展开第 1 轮压缩记录')
  assert.match(view.text(), /PREVIOUS-COPIED-SUMMARY/)
  latest = true
  data = dataset([record(1, { historyDigest: 'different-evidence' })]) // same numeric row revision
  data.compressionOverview.revision = data.compressionRecords.revision = 2
  await view.poll()
  assert.doesNotMatch(view.text(), /PREVIOUS-COPIED-SUMMARY/)
  assert.ok(!view.nodes().some(n => n.props?.text === 'PREVIOUS-COPIED-SUMMARY'), 'no stale copy button')
  resolveNew(ok({ summary: 'REGENERATED-CLEAN-SUMMARY' }))
  await view.settle()
  assert.match(view.text(), /REGENERATED-CLEAN-SUMMARY/)
})
