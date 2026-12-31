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
          useProjection: () => 'slim-standard',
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
  assert.match(view.text(), /更新至第 1 轮.*MEMORY-1.*共 1 条/s)
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '展开第 1 轮压缩记录'))

  data = dataset([record(2), record(1)])
  failCurrent = true
  await view.poll()
  assert.doesNotMatch(view.text(), /MEMORY-1/, 'a known changed version must not remain readable during a failed refresh')
  await view.poll()
  assert.match(view.text(), /更新至第 2 轮.*MEMORY-2.*共 2 条/s)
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

test('failed record expansion shows failure reason, preservation impact, and current memory coverage', async () => {
  const data = dataset([
    record(2, { status: 'failed', errorCode: 'CONTEXT_WINDOW_EXCEEDED', errorMessage: '压缩输入超出模型窗口', outputChars: null, memoryChars: null, coversThroughTurn: null, coversThroughSeq: null }),
    record(1, { status: 'success' }),
  ])
  data.compressionCurrent = {
    memory: { summary: '## 记忆\nTURN-1', coversThroughTurn: 1, coversThroughSeq: 4, updatedAt: 1000, chars: 12, generator: null },
    revision: 1, live: true,
  }
  const view = mountCompressionView(async method => ok(data[method]))
  await view.settle()
  await view.click('展开第 2 轮压缩记录')
  assert.match(view.text(), /失败原因 压缩输入超出模型窗口/)
  assert.match(view.text(), /当前有效记忆仍覆盖至第 1 轮/)
  assert.match(view.text(), /原始对话记录已完整保留/)
})

test('compression view distinguishes historical summary and auto-memory and isolates same-turn active vs auto records', async () => {
  const autoRow = {
    kind: 'auto', turn: 2, seq: 12, status: 'success', reason: 'turn',
    attempts: 1, inputChars: 120, outputChars: 30, chunkCount: 1,
    historyDigest: 'effective-v1:same-turn', revision: 1,
    updatedAt: 1000, finishedAt: 1200, durationMs: 200,
  }
  const activeRow = {
    kind: 'active', turn: 2, seq: 12, status: 'success', reason: 'active',
    attempts: 1, inputChars: 240, outputChars: 50, chunkCount: 1,
    historyDigest: 'effective-v1:same-turn', revision: 2,
    updatedAt: 2000, finishedAt: 2300, durationMs: 300,
  }
  const summaryCalls = []
  const ui = mountCompressionView(async (method, payload) => {
    if (method === 'compressionOverview') return ok({ revision: 'r1', currentRevision: 'c1', active: false, total: 2 })
    if (method === 'compressionCurrent') {
      return ok({
        compaction: { summary: '## 历史摘要\nFIXED-COMPACTION-SUMMARY', coversThroughTurn: 2, updatedAt: 2300, chars: 32 },
        memory: { summary: '## 记忆\nLIVE-AUTO-MEMORY', coversThroughTurn: 3, updatedAt: 3300, chars: 24 },
        revision: 'c1',
      })
    }
    if (method === 'compressionRecords') return ok({ records: [activeRow, autoRow], revision: 'r1' })
    if (method === 'compressionSummary') {
      summaryCalls.push(payload)
      return ok({ summary: payload.kind === 'active' ? '## 历史摘要\nRECORD-ACTIVE-BODY' : '## 记忆\nRECORD-AUTO-BODY' })
    }
    assert.fail(`unexpected RPC ${method}`)
  })

  await ui.settle()
  const initialText = ui.text()
  assert.match(initialText, /历史摘要（主动压缩）/)
  assert.match(initialText, /FIXED-COMPACTION-SUMMARY/)
  assert.match(initialText, /自动压缩记忆/)
  assert.match(initialText, /LIVE-AUTO-MEMORY/)
  const badges = ui.nodes().filter(n => typeof n.tag === 'function' && (n.props?.kind === 'active' || n.props?.kind === 'auto'))
  const badgeTexts = badges.map(n => {
    const out = n.tag(n.props)
    return Array.isArray(out?.children) ? out.children.join('') : ''
  })
  assert.ok(badgeTexts.includes('主动摘要'))
  assert.ok(badgeTexts.includes('自动记忆'))

  await ui.click('展开第 2 轮主动压缩记录')
  assert.match(ui.text(), /RECORD-ACTIVE-BODY/)
  assert.equal(summaryCalls.at(-1).kind, 'active')

  await ui.click('展开第 2 轮压缩记录')
  assert.match(ui.text(), /RECORD-AUTO-BODY/)
  assert.equal(summaryCalls.at(-1).kind, undefined)
})

test('multi-turn automatic records, current memory, and expanded titles show their covered range', async () => {
  const group = record(4, { startTurn: 2, endTurn: 4, summary: 'GROUP-MEMORY' })
  const single = record(1, { summary: 'SINGLE-MEMORY' })
  const data = dataset([group, single])
  data.compressionCurrent = {
    revision: 2,
    memory: { coversThroughTurn: 4, startTurn: 2, endTurn: 4, summary: 'GROUP-MEMORY' },
  }
  const view = mountCompressionView((method) => {
    if (method === 'compressionSummary') return ok({ summary: 'GROUP-MEMORY' })
    return ok(data[method])
  })
  await view.settle()
  assert.match(view.text(), /更新至第 4 轮/)
  assert.match(view.text(), /本次合并第 2～4 轮/)
  assert.match(view.text(), /第 2～4 轮/)
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '展开第 2～4 轮压缩记录'))
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '展开第 1 轮压缩记录'),
    'single-turn records keep the existing title and aria label')
  await view.click('展开第 2～4 轮压缩记录')
  assert.match(view.text(), /第 2～4 轮合并压缩后的完整记忆/)
  assert.match(view.text(), /GROUP-MEMORY/)
  assert.ok(view.nodes().some(node => node.props?.['aria-label'] === '收起第 2～4 轮压缩记录'))
})

test('conversation dock FailureNotice shows once on final auto-compression failure and never repeats after dismissal', async () => {
  let bundle, noticeView, messages, tree
  let index = 0
  let dirty = true
  let effects = []
  const hooks = []
  const timers = new Map()
  let nextTimer = 0
  const dismissed = []
  const noticePayload = {
    id: '20:effective-v1:abc:CONTEXT_WINDOW_EXCEEDED',
    turn: 2,
    seq: 20,
    errorCode: 'CONTEXT_WINDOW_EXCEEDED',
    errorMessage: 'prompt exceeds compressor window',
    coveredThroughTurn: 1,
    updatedAt: 5000,
  }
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
      if (slot.deps && deps.length === slot.deps.length && deps.every((d, i) => Object.is(d, slot.deps[i]))) return
      slot.deps = deps
      effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() })
    },
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
    AbortController,
    setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer },
    clearTimeout(timer) { timers.delete(timer) },
  })
  bundle.factory(() => React).apply({
    effect(fn) { return fn() },
    locale: {
      register(_ns, dictionaries) { messages = dictionaries.zh },
      bind() { return t },
    },
    slots: {
      inject(_name, mount) { mount() },
      register(slot, component) { if (slot.id === 'slim-failure-notice') noticeView = component },
    },
    connection: {
      rpc: {
        async call(_channel, method, payload) {
          if (method === 'compressionNotice') {
            return ok({ notice: dismissed.includes(noticePayload.id) ? null : noticePayload })
          }
          if (method === 'dismissCompressionNotice') {
            dismissed.push(payload.id)
            return ok(true)
          }
          assert.fail(`unexpected RPC ${method}`)
        },
      },
    },
  })

  async function settle() {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (dirty) {
        index = 0
        dirty = false
        tree = noticeView({
          sessionId: 'synthetic-session',
          useSession: select => select({ running: false }),
          useProjection: () => 'slim-standard',
        })
        const pending = effects
        effects = []
        for (const effect of pending) effect()
      }
      await nextTick()
      if (!dirty) return
    }
  }
  const nodes = (value = tree) => Array.isArray(value) ? value.flatMap(nodes) : value?.tag ? [value, ...nodes(value.children)] : []

  await settle()
  assert.match(textOf(tree), /第 2 轮自动压缩失败/)
  assert.match(textOf(tree), /上下文过长，可尝试 \/compact/)
  assert.match(textOf(tree), /原文已保留/)
  assert.match(textOf(tree), /覆盖至第 1 轮/)

  const dismissBtn = nodes().find(node => node.props?.['aria-label'] === '知道了')
  assert.ok(dismissBtn)
  dismissBtn.props.onClick()
  await settle()
  assert.equal(tree, null)
  assert.deepEqual(dismissed, [noticePayload.id])

  // Subsequent poll must NOT re-show the same failure
  const [[timer, fire]] = timers
  timers.delete(timer)
  fire()
  await settle()
  assert.equal(tree, null)

  // A later multi-turn failure uses the same range label as the compression page.
  Object.assign(noticePayload, {
    id: '40:effective-v1:def:NETWORK',
    turn: 4,
    seq: 40,
    startTurn: 2,
    endTurn: 4,
  })
  const [[nextTimer2, fireNext]] = timers
  timers.delete(nextTimer2)
  fireNext()
  await settle()
  assert.match(textOf(tree), /第 2～4 轮自动压缩失败/)
  assert.match(textOf(tree), /覆盖至第 1 轮/)
})

test('expanded record details show token counts when present and hide them when null', async () => {
  const data = dataset([
    record(2, { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800 }),
    record(1, { inputTokens: null, outputTokens: null, cacheReadTokens: null }),
  ])
  const view = mountCompressionView(method => ok(method === 'compressionSummary' ? { summary: 'BODY' } : data[method]))
  await view.settle()

  const detailEntries = () => view.nodes()
    .filter(node => node.props && typeof node.props.label === 'string' && typeof node.props.value === 'string')
    .map(node => `${node.props.label} ${node.props.value}`)
    .join(' | ')

  await view.click('展开第 2 轮压缩记录')
  const expanded2 = detailEntries()
  assert.match(expanded2, /输入 token 1,200/)
  assert.match(expanded2, /输出 token 340/)
  assert.match(expanded2, /缓存读取 token 800/)

  await view.click('收起第 2 轮压缩记录')
  await view.click('展开第 1 轮压缩记录')
  const expanded1 = detailEntries()
  assert.doesNotMatch(expanded1, /输入 token/)
  assert.doesNotMatch(expanded1, /输出 token/)
  assert.doesNotMatch(expanded1, /缓存读取 token/)
})

test('compression view loads compressionContext only on tab switch, supports filtering, refresh, and cold session hint', async () => {
  let data = dataset([record(1)])
  let contextData = {
    live: true,
    mode: 'standard',
    presetLabel: 'Essence-标准',
    compressionDelayTurns: 1,
    header: { systemCount: 1, rulesCount: 1, catalogsCount: 1, runtimeCount: 1, totalChars: 500, estimatedTokens: 200 },
    counts: { activeCompaction: 1, autoMemory: 1, slimRound: 1, archiveNotice: 0, deferredRound: 1 },
    totals: { modifiedChars: 300, modifiedEstimatedTokens: 120, deferredChars: 900, deferredEstimatedTokens: 350, historyChars: 1200, historyEstimatedTokens: 470 },
    revision: 'ctx-rev-1',
    items: [
      { kind: 'active-compaction', segmentId: 'seg-1', mode: 'partial', generation: 1, startTurn: 1, endTurn: 1, endSeq: 10, chars: 80, estimatedTokens: 30, text: '[Slim 历史摘要 · 已替代第 1 轮原始问答]\nACTIVE-TEXT' },
      { kind: 'slim-round', turn: 2, endSeq: 20, endReason: 'completed', incomplete: false, toolCallCount: 2, messageCount: 2, chars: 120, estimatedTokens: 50, preview: 'Q2 preview line', text: '[第 2 轮 · 工具调用 2 次]\nQ2 full' },
      { kind: 'auto-memory', coversThroughTurn: 2, coversThroughSeq: 20, chars: 100, estimatedTokens: 40, text: '[Slim 补充记忆 · 更新至第 2 轮]\nMEM-TEXT' },
      { kind: 'deferred-round', turn: 3, endSeq: 30, reason: 'delay-protect', endReason: 'completed', incomplete: false, messageCount: 4, toolCallCount: 3, toolMessageCount: 3, totalChars: 900, estimatedTokens: 350, preview: 'DEFERRED-Q3-PREVIEW' },
    ],
  }
  let contextCalls = 0
  const view = mountCompressionView(method => {
    if (method === 'compressionContext') {
      contextCalls += 1
      return ok(contextData)
    }
    return ok(data[method])
  })

  await view.settle()
  assert.equal(contextCalls, 0, 'default tab must NOT request compressionContext')
  assert.deepEqual(view.calls, ['compressionOverview', 'compressionRecords', 'compressionCurrent'])

  // Switch to "发送上下文" tab -> fetches on demand
  const contextTab = view.nodes().find(node => node.props?.role === 'tab' && textOf(node) === '发送上下文')
  assert.ok(contextTab)
  contextTab.props.onClick()
  await view.settle()
  assert.equal(contextCalls, 1)

  // Default filter = "仅插件修改/注入" (active summary + auto memory expanded, slim collapsed, deferred hidden)
  const modifiedText = view.text()
  assert.match(modifiedText, /Essence-标准/)
  assert.match(modifiedText, /延迟保留 1 轮/)
  assert.match(modifiedText, /ACTIVE-TEXT/)
  assert.match(modifiedText, /MEM-TEXT/)
  assert.match(modifiedText, /Q2 preview line/)
  assert.doesNotMatch(modifiedText, /Q2 full/)
  assert.doesNotMatch(modifiedText, /DEFERRED-Q3-PREVIEW/)

  // Switch filter to "全部时间线（含延迟保留轮）"
  const allBtn = view.nodes().find(node => node.props?.className === 'slim-ctx-filter-btn' && /全部时间线/.test(textOf(node)))
  assert.ok(allBtn)
  allBtn.props.onClick()
  await view.settle()
  assert.match(view.text(), /DEFERRED-Q3-PREVIEW/)
  assert.match(view.text(), /延迟保护/)

  // Manual refresh triggers a new compressionContext fetch
  await view.click('刷新发送上下文')
  assert.equal(contextCalls, 2)

  // Overview revision update while on context tab triggers automatic sync
  data = dataset([record(2), record(1)])
  await view.poll()
  assert.equal(contextCalls, 3)

  // Cold session view shows clear non-live hint
  contextData = {
    live: false,
    mode: null,
    presetLabel: null,
    compressionDelayTurns: null,
    header: null,
    counts: { activeCompaction: 1, autoMemory: 0, slimRound: 0, archiveNotice: 0, deferredRound: 0 },
    totals: { modifiedChars: 50, modifiedEstimatedTokens: 20, deferredChars: 0, deferredEstimatedTokens: 0, historyChars: 50, historyEstimatedTokens: 20 },
    items: [],
    revision: 'cold-rev',
  }
  await view.click('刷新发送上下文')
  const emptyTitles = view.nodes().filter(node => node.props && typeof node.props.title === 'string').map(node => node.props.title)
  assert.ok(emptyTitles.includes('会话未在运行，无法读取实时发送顺序'), `titles=${emptyTitles}`)
  assert.match(view.text(), /已保存并校验/)
})

test('compression context tab shows retained plugin/system baseline when present and hides it when empty', async () => {
  let retained = { count: 2, chars: 4200, estimatedTokens: 1050 }
  const dataset = () => ({
    compressionOverview: { revision: 'rev-ret', summary: { total: 0 }, memory: null, current: null },
    compressionRecords: { records: [], hasMore: false, nextCursor: null },
    compressionCurrent: { current: null },
  })
  const view = mountCompressionView(async (method) => {
    if (method === 'compressionContext') {
      return ok({
        live: true,
        mode: 'ptc',
        presetLabel: 'Essence-标准',
        compressionDelayTurns: 0,
        header: { rulesCount: 1, catalogsCount: 1, runtimeCount: 1, totalChars: 100 },
        counts: { activeCompaction: 0, autoMemory: 0, slimRound: 1, archiveNotice: 0, deferredRound: 0 },
        totals: {
          modifiedChars: 100, modifiedEstimatedTokens: 25,
          deferredChars: 0, deferredEstimatedTokens: 0,
          retainedChars: retained.chars, retainedEstimatedTokens: retained.estimatedTokens,
          historyChars: 100, historyEstimatedTokens: 25,
        },
        retained,
        items: [{ kind: 'slim-round', turn: 1, endSeq: 1, messageCount: 1, toolCallCount: 0, chars: 100, estimatedTokens: 25, preview: 'q1', text: 'q1' }],
        revision: 'ctx-ret-' + retained.count,
      })
    }
    return ok(dataset()[method])
  })
  await view.settle()
  const contextTab = view.nodes().find(node => node.props?.role === 'tab' && textOf(node) === '发送上下文')
  contextTab.props.onClick()
  await view.settle()
  assert.match(view.text(), /插件\/系统保留：2 条 · 4,200 字符 · 约 1,050 tokens/)

  retained = { count: 0, chars: 0, estimatedTokens: 0 }
  await view.click('刷新发送上下文')
  assert.doesNotMatch(view.text(), /插件\/系统保留/)
})
