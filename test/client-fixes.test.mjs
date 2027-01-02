import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const ok = value => ({ ok: true, value })

function textOf(value) {
  if (value?.tag === 'style') return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(textOf).join(' ')
  return value?.children ? textOf(value.children) : ''
}

function collectNodes(value) {
  if (Array.isArray(value)) return value.flatMap(collectNodes)
  return value?.tag ? [value, ...collectNodes(value.children)] : []
}

// Create a minimal React + window environment supporting multiple component instances,
// keyed remounting, ref assignment, window event listeners, and explicit unmount cleanup.
function createClientHarness(rpcImpl, { mockRulerRect = null, mockTickCells = null, lang = 'zh', localStorageMock = undefined } = {}) {
  const slots = new Map()
  const slotsByKey = new Map()
  const listeners = new Map()
  const timers = new Map()
  let nextTimer = 0
  let bundle, messages
  let currentInstance = null
  const instances = new Map()
  const t = (key, values = {}) => (messages?.[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])

  function getOrCreateInstance(id, component) {
    let inst = instances.get(id)
    if (!inst || inst.component !== component) {
      if (inst) unmountInstance(id)
      inst = {
        id,
        component,
        hooks: [],
        index: 0,
        dirty: true,
        effects: [],
        tree: null,
        props: {},
        unmounted: false,
        setStateCallsAfterUnmount: 0,
      }
      instances.set(id, inst)
    }
    return inst
  }

  function unmountInstance(id) {
    const inst = instances.get(id)
    if (!inst) return
    inst.unmounted = true
    for (const slot of inst.hooks) {
      if (slot?.cleanup) {
        const fn = slot.cleanup
        slot.cleanup = undefined
        fn()
      }
    }
    instances.delete(id)
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(tag, props, ...children) {
      return { tag, props: props ?? null, children }
    },
    useRef(initial) {
      const inst = currentInstance
      const i = inst.index++
      if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
      return inst.hooks[i]
    },
    useState(initial) {
      const inst = currentInstance
      const i = inst.index++
      if (!(i in inst.hooks)) {
        inst.hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = inst.hooks[i]
      return [slot.value, update => {
        if (inst.unmounted) inst.setStateCallsAfterUnmount += 1
        const next = typeof update === 'function' ? update(slot.value) : update
        if (Object.is(slot.value, next)) return
        slot.value = next
        inst.dirty = true
      }]
    },
    useCallback(fn, deps) {
      const inst = currentInstance
      const i = inst.index++
      const prev = inst.hooks[i]
      if (prev && prev.deps && deps.length === prev.deps.length && deps.every((d, idx) => Object.is(d, prev.deps[idx]))) {
        return prev.value
      }
      inst.hooks[i] = { value: fn, deps }
      return fn
    },
    useMemo(fn, deps) {
      const inst = currentInstance
      const i = inst.index++
      const prev = inst.hooks[i]
      if (prev && prev.deps && deps.length === prev.deps.length && deps.every((d, idx) => Object.is(d, prev.deps[idx]))) {
        return prev.value
      }
      const value = fn()
      inst.hooks[i] = { value, deps }
      return value
    },
    useEffect(effect, deps) {
      const inst = currentInstance
      const i = inst.index++
      const slot = inst.hooks[i] ??= {}
      if (slot.deps && deps.length === slot.deps.length && deps.every((d, idx) => Object.is(d, slot.deps[idx]))) return
      slot.deps = deps
      slot.effect = effect
      inst.effects.push(() => {
        slot.cleanup?.()
        slot.cleanup = effect()
      })
    },
  }

  const fakeWindow = {
    __ModuleLoader__: { load: entry => { bundle = entry } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    matchMedia() {
      return { matches: false }
    },
  }

  function dispatchWindow(type, event) {
    for (const fn of [...(listeners.get(type) ?? [])]) {
      fn(event)
    }
  }

  const calls = []
  let commandDecorator = null

  runInNewContext(source, {
    window: fakeWindow,
    AbortController,
    ...(localStorageMock ? { localStorage: localStorageMock } : {}),
    setTimeout(fn) {
      const id = ++nextTimer
      timers.set(id, fn)
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    setInterval() { return 0 },
    clearInterval() {},
    requestAnimationFrame() { return 0 },
    cancelAnimationFrame() {},
  })

  bundle.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  }).apply({
    effect(fn) { return fn() },
    locale: {
      register(_ns, dictionaries) { messages = lang === 'en' ? dictionaries.en : dictionaries.zh },
      bind() { return t },
    },
    slots: {
      inject(_name, mount) { mount() },
      register(slot, component) {
        slots.set(slot.id, component)
        slotsByKey.set(`${slot.name}:${slot.id}`, component)
      },
    },
    inject(_deps, cb) {
      cb({
        effect(fn) { return fn() },
        commandUi: {
          decorate(def) { commandDecorator = def; return () => {} },
        },
      })
    },
    connection: {
      rpc: {
        async call(channel, method, payload, signal) {
          assert.equal(channel, '/dsh-slim')
          calls.push({ method, payload })
          return rpcImpl(method, payload, signal)
        },
      },
    },
  })

  function renderOnce(id, component, props) {
    const inst = getOrCreateInstance(id, component)
    inst.props = props
    inst.index = 0
    inst.dirty = false
    currentInstance = inst
    try {
      inst.tree = component(props)
    } finally {
      currentInstance = null
    }
    // Attach mock ref to ruler scroller when present
    if (mockRulerRect && mockTickCells) {
      for (const node of collectNodes(inst.tree)) {
        if (node.props?.className === 'slim-cm-ruler-scroll' && node.props.ref) {
          node.props.ref.current = {
            scrollLeft: 0,
            scrollWidth: mockRulerRect.width,
            clientWidth: mockRulerRect.width,
            getBoundingClientRect: () => mockRulerRect,
            querySelectorAll: () => mockTickCells,
          }
        }
      }
    }
    return inst
  }

  function flushEffects(inst) {
    const pending = inst.effects
    inst.effects = []
    for (const fn of pending) fn()
  }

  async function settle(id, component, props) {
    const inst = getOrCreateInstance(id, component)
    inst.props = props
    inst.dirty = true
    for (let attempt = 0; attempt < 20; attempt++) {
      let didWork = false
      for (const active of [...instances.values()]) {
        if (active.dirty && !active.unmounted) {
          renderOnce(active.id, active.component, active.props)
          flushEffects(active)
          didWork = true
        }
      }
      await nextTick()
      const stillDirty = [...instances.values()].some(active => active.dirty && !active.unmounted)
      if (!didWork && !stillDirty) return instances.get(id)
    }
    assert.fail(`Component ${id} did not settle`)
  }

  async function fireNextTimer(id, component, props) {
    const entry = timers.entries().next().value
    assert.ok(entry, 'expected a pending timer')
    const [timerId, fn] = entry
    timers.delete(timerId)
    fn()
    return settle(id, component, props)
  }

  async function fireAllTimers() {
    const entries = [...timers.entries()]
    timers.clear()
    for (const [, fn] of entries) fn()
    await nextTick()
  }

  return {
    t,
    slots,
    slotsByKey,
    t,
    calls,
    timers,
    instances,
    bundle,
    commandDecorator,
    renderOnce,
    flushEffects,
    settle,
    unmountInstance,
    dispatchWindow,
    fireNextTimer,
    fireAllTimers,
  }
}

function makeOverview(revision, currentRevision = revision, live = true) {
  return { revision, currentRevision, active: false, total: 1, live }
}

function makeBaseDataset(revision, live = true) {
  return {
    compressionOverview: makeOverview(revision, revision, live),
    compressionRecords: { records: [{ turn: 1, seq: 10, status: 'success', reason: 'turn', attempts: 1, revision }], revision, total: 1 },
    compressionCurrent: { revision, memory: { coversThroughTurn: 1, summary: `MEM-${revision}` } },
  }
}

test('Issue 1: context tab deduplicates duplicate kind+endSeq keys and bodyIds without cross-linked expand state', async () => {
  const ds = makeBaseDataset(1, true)
  const ctxData = {
    live: true,
    mode: 'standard',
    presetLabel: 'Essence-标准',
    compressionDelayTurns: 1,
    header: { systemCount: 1, rulesCount: 1, catalogsCount: 0, runtimeCount: 0, totalChars: 100, estimatedTokens: 40 },
    counts: { activeCompaction: 2, autoMemory: 0, slimRound: 2, archiveNotice: 0, deferredRound: 1 },
    totals: { modifiedChars: 200, modifiedEstimatedTokens: 80, deferredChars: 50, deferredEstimatedTokens: 20, historyChars: 250, historyEstimatedTokens: 100 },
    revision: 'dup-rev-1',
    items: [
      { kind: 'active-compaction', segmentId: '10', mode: 'partial', generation: 1, startTurn: 1, endTurn: 1, endSeq: 10, chars: 20, estimatedTokens: 10, text: 'ACTIVE-A' },
      { kind: 'active-compaction', segmentId: '10', mode: 'partial', generation: 1, startTurn: 1, endTurn: 1, endSeq: 10, chars: 20, estimatedTokens: 10, text: 'ACTIVE-B' },
      { kind: 'slim-round', turn: 2, endSeq: 20, endReason: 'completed', incomplete: false, toolCallCount: 0, messageCount: 2, chars: 20, estimatedTokens: 10, preview: 'SLIM-PREVIEW-1', text: 'SLIM-FULL-1' },
      { kind: 'slim-round', turn: 2, endSeq: 20, endReason: 'completed', incomplete: false, toolCallCount: 0, messageCount: 2, chars: 20, estimatedTokens: 10, preview: 'SLIM-PREVIEW-2', text: 'SLIM-FULL-2' },
      // Deliberately collides with sanitized form of duplicate active key if naive separator is used
      { kind: 'active-compaction', segmentId: '10-1', mode: 'partial', generation: 1, startTurn: 1, endTurn: 1, endSeq: 10, chars: 20, estimatedTokens: 10, text: 'ACTIVE-C' },
      { kind: 'deferred-round', turn: 3, endSeq: 30, reason: 'delay-protect', endReason: 'completed', incomplete: false, messageCount: 2, toolCallCount: 0, toolMessageCount: 0, totalChars: 50, estimatedTokens: 20, preview: 'DEFERRED-P3' },
    ],
  }
  const h = createClientHarness(method => ok(method === 'compressionContext' ? ctxData : ds[method]))
  const View = h.slots.get('compression')
  const props = {
    sessionId: 'sess-dup',
    useSession: sel => sel({ running: false }),
    useProjection: () => 'slim-standard',
    t: h.t,
  }
  let inst = await h.settle('view', View, props)
  const ctxTab = collectNodes(inst.tree).find(n => n.props?.role === 'tab' && textOf(n) === '发送上下文')
  ctxTab.props.onClick()
  inst = await h.settle('view', View, props)

  const cards = collectNodes(inst.tree).filter(n => n.props?.className === 'slim-cv-card slim-ctx-card')
  assert.equal(cards.length, 5)
  const keys = cards.map(c => c.props.key)
  assert.equal(new Set(keys).size, keys.length, `expected unique React keys, got ${JSON.stringify(keys)}`)
  assert.equal(keys[0], 'ctx:active:10', 'first occurrence keeps original baseKey')
  assert.equal(keys[2], 'ctx:slim:20', 'first slim-round keeps original baseKey')
  assert.notEqual(keys[2], keys[3], 'duplicate slim-round must receive distinct key')

  const buttons = collectNodes(inst.tree).filter(n => n.tag === 'button' && n.props?.className === 'slim-ctx-card-head')
  const ariaControls = buttons.map(b => b.props['aria-controls'])
  assert.equal(new Set(ariaControls).size, ariaControls.length, `expected unique bodyIds, got ${JSON.stringify(ariaControls)}`)

  // Expand ONLY the first slim-round card (index 2)
  buttons[2].props.onClick()
  inst = await h.settle('view', View, props)
  const getSlimButtons = tree => collectNodes(tree).filter(n => n.tag === 'button' && n.props?.className === 'slim-ctx-card-head' && n.props['aria-controls']?.includes('ctx-slim'))
  let slimBtns = getSlimButtons(inst.tree)
  assert.equal(slimBtns[0].props['aria-expanded'], true)
  assert.equal(slimBtns[1].props['aria-expanded'], false, 'duplicate sibling must NOT toggle with the first card')
  assert.match(textOf(inst.tree), /SLIM-FULL-1/)
  assert.doesNotMatch(textOf(inst.tree), /SLIM-FULL-2/)

  // Switching filter to "全部时间线" and back must preserve the exact expanded state
  const allBtn = collectNodes(inst.tree).find(n => n.props?.className === 'slim-ctx-filter-btn' && /全部时间线/.test(textOf(n)))
  allBtn.props.onClick()
  inst = await h.settle('view', View, props)
  slimBtns = getSlimButtons(inst.tree)
  assert.equal(slimBtns[0].props['aria-expanded'], true)
  assert.equal(slimBtns[1].props['aria-expanded'], false)
  assert.match(textOf(inst.tree), /DEFERRED-P3/)
})

test('Issue 2 & Issue 3: Escape clears dragStateRef synchronously and vertical out-of-bounds pointermove updates drag endpoint', async () => {
  const rulerItems = Array.from({ length: 5 }, (_, i) => ({
    id: `turn-${i + 1}`,
    kind: 'round',
    startTurn: i + 1,
    endTurn: i + 1,
    label: `第 ${i + 1} 轮`,
    shortLabel: `${i + 1}`,
    estimatedMainTokens: 100,
    coveredByMemory: true,
    deferred: false,
    preview: `preview ${i + 1}`,
  }))
  const mockRulerRect = { left: 100, right: 400, top: 200, bottom: 294, width: 300, height: 94 }
  const mockTickCells = rulerItems.map((_, idx) => ({
    getAttribute: name => name === 'data-index' ? String(idx) : null,
    getBoundingClientRect: () => ({ left: 100 + idx * 60, right: 160 + idx * 60, top: 200, bottom: 294 }),
  }))
  const h = createClientHarness(method => {
    if (method === 'compactInspect') {
      return ok({ items: rulerItems, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    }
    return ok(null)
  }, { mockRulerRect, mockTickCells })

  const Overlay = h.slots.get('slim-compact-dialog')
  const overlayProps = { sessionId: 'sess-ruler', useProjection: () => 'slim-standard' }
  let overlayInst = await h.settle('overlay', Overlay, overlayProps)

  // Open /compact dialog via decorated command
  h.commandDecorator.ui.run({ sessionId: 'sess-ruler' })
  overlayInst = await h.settle('overlay', Overlay, overlayProps)
  const modalNode = overlayInst.tree
  assert.equal(modalNode.props.key, 'sess-ruler')
  let modalInst = await h.settle('modal:' + modalNode.props.key, modalNode.tag, modalNode.props)

  const getTickCells = tree => collectNodes(tree).filter(n => n.props?.className === 'slim-cm-tick-cell')
  const getTaskCount = tree => collectNodes(tree).filter(n => n.props?.className === 'slim-cm-task-chip').length

  // --- Test Issue 2: Escape synchronously clears dragStateRef.current ---
  let ticks = getTickCells(modalInst.tree)
  ticks[1].props.onPointerDown({ button: 0, clientX: 190, clientY: 240, preventDefault() {} })
  modalInst = await h.settle('modal:sess-ruler', overlayInst.tree.tag, overlayInst.tree.props)
  // Cross 6px drag threshold to tick 3
  h.dispatchWindow('pointermove', { clientX: 310, clientY: 240 })
  // Press Escape, then IMMEDIATELY fire pointermove + pointerup before React re-renders!
  h.dispatchWindow('keydown', { key: 'Escape', preventDefault() {} })
  h.dispatchWindow('pointermove', { clientX: 370, clientY: 240 })
  h.dispatchWindow('pointerup', { clientX: 370, clientY: 240 })
  overlayInst = await h.settle('overlay', Overlay, overlayProps)
  modalInst = await h.settle('modal:sess-ruler', overlayInst.tree.tag, overlayInst.tree.props)
  assert.equal(getTaskCount(modalInst.tree), 0, 'cancelled drag after Escape must NOT commit any task')
  assert.equal(overlayInst.tree?.props?.compactState?.open, true, 'Escape during drag only cancels drag, not the dialog')

  // --- Test Issue 3: Vertical out-of-bounds pointermove updates drag endpoint continuously ---
  ticks = getTickCells(modalInst.tree)
  ticks[0].props.onPointerDown({ button: 0, clientX: 130, clientY: 240, preventDefault() {} })
  modalInst = await h.settle('modal:sess-ruler', overlayInst.tree.tag, overlayInst.tree.props)
  // Small < 6px jitter must NOT start dragging
  h.dispatchWindow('pointermove', { clientX: 133, clientY: 240 })
  // Move ABOVE the 94px ruler track (clientY = 50), staying inside horizontal bounds (clientX = 250 -> tick 2)
  h.dispatchWindow('pointermove', { clientX: 250, clientY: 50 })
  // Move BELOW the 94px ruler track (clientY = 500), staying inside horizontal bounds (clientX = 370 -> tick 4)
  // No onPointerEnter is fired (simulating vertical drift or touch implicit pointer capture).
  h.dispatchWindow('pointermove', { clientX: 370, clientY: 500 })
  h.dispatchWindow('pointerup', { clientX: 370, clientY: 500 })
  overlayInst = await h.settle('overlay', Overlay, overlayProps)
  modalInst = await h.settle('modal:sess-ruler', overlayInst.tree.tag, overlayInst.tree.props)

  const selectedIndices = getTickCells(modalInst.tree)
    .filter(n => n.props['data-selected'] === 'true')
    .map(n => n.props['data-index'])
  assert.deepEqual(selectedIndices, [0, 1, 2, 3, 4], 'drag moving vertically outside the track must still track endpoint to tick 4')
})

test('Issue 4: CompactDialogOverlay passes key: sessionId and confirmCommit guards state writes after unmount', async () => {
  let resolveCommit
  const h = createClientHarness(method => {
    if (method === 'compactInspect') {
      return ok({ items: [], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 0 })
    }
    if (method === 'compactGenerate') {
      return ok({
        previewId: 'pv-a',
        status: 'ready',
        completedCount: 1,
        totalCount: 1,
        succeededCount: 1,
        failedCount: 0,
        groups: [{
          id: 'g1',
          label: '1',
          status: 'success',
          stale: false,
          defaultChecked: true,
          beforeTokens: 200,
          afterTokens: 80,
          savedTokens: 120,
          savedPercent: 60,
          beforeContent: 'BEFORE',
          afterContent: 'AFTER',
        }],
      })
    }
    if (method === 'compactProgress') {
      return ok({
        previewId: 'pv-a',
        status: 'ready',
        completedCount: 1,
        totalCount: 1,
        succeededCount: 1,
        failedCount: 0,
        groups: [{
          id: 'g1',
          label: '1',
          status: 'success',
          stale: false,
          defaultChecked: true,
          beforeTokens: 200,
          afterTokens: 80,
          savedTokens: 120,
          savedPercent: 60,
          beforeContent: 'BEFORE',
          afterContent: 'AFTER',
        }],
      })
    }
    if (method === 'compactCommit') {
      return new Promise(resolve => { resolveCommit = resolve })
    }
    return ok(true)
  })

  const Overlay = h.slots.get('slim-compact-dialog')
  const propsA = { sessionId: 'sess-a', useProjection: () => 'slim-standard' }
  const propsB = { sessionId: 'sess-b', useProjection: () => 'slim-standard' }

  // Register both sessions and open /compact on both
  await h.settle('overlay-a', Overlay, propsA)
  await h.settle('overlay-b', Overlay, propsB)
  h.commandDecorator.ui.run({ sessionId: 'sess-a' })
  h.commandDecorator.ui.run({ sessionId: 'sess-b' })
  const instA = await h.settle('overlay-a', Overlay, propsA)
  const instB = await h.settle('overlay-b', Overlay, propsB)
  assert.equal(instA.tree.props.key, 'sess-a', 'CompactDialogModal must be keyed by sessionId')
  assert.equal(instB.tree.props.key, 'sess-b', 'switching sessionId must produce a distinct React key')

  // Prepare preview state directly by going through compactInspect -> select -> generate?
  // Easier: inspect returns 1 item, select all, click generate, then click commit, unmount BEFORE commit resolves!
  const modalA = await h.settle('modal-a', instA.tree.tag, instA.tree.props)
  const startFn = modalA.props.compactState
  assert.ok(startFn.open)

  // Switch to a fresh harness with 1 item to drive the full preview -> commit -> unmount sequence
  const h2 = createClientHarness(method => {
    if (method === 'compactInspect') {
      return ok({
        items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }],
        hasMemory: false,
        memoryEstimatedTokens: 0,
        totalClosedRounds: 1,
      })
    }
    if (method === 'compactGenerate' || method === 'compactProgress') {
      return ok({
        previewId: 'pv-unmount',
        status: 'ready',
        completedCount: 1,
        totalCount: 1,
        succeededCount: 1,
        failedCount: 0,
        groups: [{
          id: 'g1',
          label: '1',
          status: 'success',
          stale: false,
          defaultChecked: true,
          beforeTokens: 200,
          afterTokens: 80,
          savedTokens: 120,
          savedPercent: 60,
          beforeContent: 'BEFORE',
          afterContent: 'AFTER',
        }],
      })
    }
    if (method === 'compactCommit') {
      return new Promise(resolve => { resolveCommit = resolve })
    }
    return ok(true)
  })
  const Overlay2 = h2.slots.get('slim-compact-dialog')
  const p2 = { sessionId: 'sess-unmount', useProjection: () => 'slim-standard' }
  let ov2 = await h2.settle('ov2', Overlay2, p2)
  h2.commandDecorator.ui.run({ sessionId: 'sess-unmount' })
  ov2 = await h2.settle('ov2', Overlay2, p2)
  let m2 = await h2.settle('m2', ov2.tree.tag, ov2.tree.props)

  // Click 一键全选 -> 生成预览
  const selectAllBtn = collectNodes(m2.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选')
  assert.ok(selectAllBtn)
  selectAllBtn.props.onClick()
  ov2 = await h2.settle('ov2', Overlay2, p2)
  m2 = await h2.settle('m2', ov2.tree.tag, ov2.tree.props)
  const genBtn = collectNodes(m2.tree).find(n => n.tag === 'button' && /生成预览|开始压缩/.test(textOf(n)))
  assert.ok(genBtn, textOf(m2.tree))
  genBtn.props.onClick()
  ov2 = await h2.settle('ov2', Overlay2, p2)
  m2 = await h2.settle('m2', ov2.tree.tag, ov2.tree.props)

  // Click 替换已勾选内容 (starts in-flight compactCommit)
  const commitBtn = collectNodes(m2.tree).find(n => n.tag === 'button' && /替换已勾选内容/.test(textOf(n)))
  assert.ok(commitBtn, textOf(m2.tree))
  commitBtn.props.onClick()
  await nextTick()

  // Unmount modal BEFORE compactCommit resolves
  const unmountedInst = h2.instances.get('m2')
  h2.unmountInstance('m2')
  assert.ok(resolveCommit, 'compactCommit should be in flight')
  resolveCommit(ok({ committedCount: 1 }))
  await nextTick()
  await nextTick()

  // Must NOT call setClosing / setState on the unmounted modal instance
  assert.equal(unmountedInst.setStateCallsAfterUnmount, 0, 'unmounted modal must not receive setState writes after await')
  // Session state should be cleanly finalized (not stuck in 'processing' or 'done')
  ov2 = await h2.settle('ov2', Overlay2, p2)
  assert.equal(ov2.tree, null, 'completed commit while unmounted should reset session compact state cleanly')
})

test('Issue 5: context tab shows retry button on initial failure, syncs on overview.live flip, and avoids extra RPC on session switch', async () => {
  let failContext = true
  let ds = makeBaseDataset(1, false)
  let contextCalls = []
  const h = createClientHarness((method, payload) => {
    if (method === 'compressionContext') {
      contextCalls.push(payload.sessionId)
      if (failContext) {
        failContext = false
        return { ok: false, error: { message: 'CONTEXT-INIT-FAIL' } }
      }
      return ok({
        live: ds.compressionOverview.live,
        mode: 'standard',
        presetLabel: 'Essence-标准',
        compressionDelayTurns: 1,
        header: { systemCount: 1, rulesCount: 0, catalogsCount: 0, runtimeCount: 0, totalChars: 10, estimatedTokens: 4 },
        counts: { activeCompaction: 0, autoMemory: 0, slimRound: 0, archiveNotice: 0, deferredRound: 0 },
        totals: { modifiedChars: 0, modifiedEstimatedTokens: 0, deferredChars: 0, deferredEstimatedTokens: 0, historyChars: 0, historyEstimatedTokens: 0 },
        items: [],
        revision: ds.compressionOverview.live ? 'live-rev' : 'cold-rev',
      })
    }
    return ok(ds[method])
  })

  const View = h.slots.get('compression')
  const propsA = {
    sessionId: 'sess-A',
    useSession: sel => sel({ running: false }),
    useProjection: () => 'slim-standard',
    t: h.t,
  }
  let inst = await h.settle('view', View, propsA)
  const ctxTab = collectNodes(inst.tree).find(n => n.props?.role === 'tab' && textOf(n) === '发送上下文')
  ctxTab.props.onClick()
  inst = await h.settle('view', View, propsA)

  // 1. Initial load failure displays error AND a retry button reusing context.refresh / context.refreshAria
  assert.match(textOf(inst.tree), /CONTEXT-INIT-FAIL/)
  const retryBtn = collectNodes(inst.tree).find(n => n.tag === 'button' && n.props?.['aria-label'] === '刷新发送上下文')
  assert.ok(retryBtn, 'initial error state must include a refresh/retry button')
  retryBtn.props.onClick()
  inst = await h.settle('view', View, propsA)
  assert.equal(contextCalls.filter(s => s === 'sess-A').length, 2)
  assert.doesNotMatch(textOf(inst.tree), /CONTEXT-INIT-FAIL/)
  const emptyTitles = tree => collectNodes(tree).filter(n => n.props && typeof n.props.title === 'string').map(n => n.props.title)
  assert.ok(emptyTitles(inst.tree).includes('会话未在运行，无法读取实时发送顺序'))

  // 2. Flip overview.live from false -> true while keeping revision & currentRevision identical
  ds = makeBaseDataset(1, true)
  inst = await h.fireNextTimer('view', View, propsA)
  assert.equal(contextCalls.filter(s => s === 'sess-A').length, 3, 'overview.live transition must auto-sync compressionContext')
  assert.ok(!emptyTitles(inst.tree).includes('会话未在运行，无法读取实时发送顺序'))

  // 3. Switch from sess-A (while on context tab) to sess-B -> zero compressionContext RPC for sess-B!
  const propsB = { ...propsA, sessionId: 'sess-B' }
  inst = await h.settle('view', View, propsB)
  assert.equal(contextCalls.filter(s => s === 'sess-B').length, 0, 'switching sessions must NOT fire a wasted compressionContext RPC for sess-B')
})

test('Issue 6: FailureNotice isolates notices by sessionId and does not flicker when running toggles', async () => {
  const noticesBySession = {
    'sess-1': { id: 'n1', turn: 1, seq: 10, errorCode: 'NETWORK', errorMessage: 'ERR-SESSION-1', coveredThroughTurn: 0, updatedAt: 1000 },
    'sess-2': { id: 'n2', turn: 2, seq: 20, errorCode: 'NETWORK', errorMessage: 'ERR-SESSION-2', coveredThroughTurn: 1, updatedAt: 2000 },
  }
  const noticeCalls = []
  let pendingResolve2
  let delaySession2 = false

  const h = createClientHarness((method, payload) => {
    if (method === 'compressionNotice') {
      noticeCalls.push(payload.sessionId)
      if (payload.sessionId === 'sess-2' && delaySession2) {
        return new Promise(resolve => { pendingResolve2 = () => resolve(ok({ notice: noticesBySession['sess-2'] })) })
      }
      return ok({ notice: noticesBySession[payload.sessionId] ?? null })
    }
    return ok(true)
  })

  const Notice = h.slots.get('slim-failure-notice')
  let running = false
  const makeProps = sid => ({
    sessionId: sid,
    useSession: sel => sel({ running }),
    useProjection: () => 'slim-standard',
  })

  // Render session 1 and verify notice appears
  let inst = await h.settle('notice', Notice, makeProps('sess-1'))
  assert.match(textOf(inst.tree), /ERR-SESSION-1/)
  const callsBeforeToggle = noticeCalls.length

  // Toggle running false -> true -> false: banner must NEVER flicker to null or trigger extra immediate polls
  running = true
  inst = h.renderOnce('notice', Notice, makeProps('sess-1'))
  assert.match(textOf(inst.tree), /ERR-SESSION-1/, 'toggling running=true must keep notice visible without flashing null')
  h.flushEffects(inst)
  assert.match(textOf(inst.tree), /ERR-SESSION-1/)
  running = false
  inst = h.renderOnce('notice', Notice, makeProps('sess-1'))
  h.flushEffects(inst)
  assert.match(textOf(inst.tree), /ERR-SESSION-1/)
  await nextTick()
  assert.equal(noticeCalls.length, callsBeforeToggle, 'toggling running must NOT restart polling immediately')

  // Switch to session 2 with delayed RPC: BEFORE effects run, render output must IMMEDIATELY be null (no stale flash!)
  delaySession2 = true
  inst = h.renderOnce('notice', Notice, makeProps('sess-2'))
  assert.equal(inst.tree, null, 'must NOT flash session 1 notice when rendering session 2')
  h.flushEffects(inst)
  await nextTick()
  assert.equal(inst.tree, null)
  pendingResolve2()
  inst = await h.settle('notice', Notice, makeProps('sess-2'))
  assert.match(textOf(inst.tree), /ERR-SESSION-2/)
})

test('Issue 7: CSS focus-visible fallback typo is fixed and minimized background progress error stays visible in dock', async () => {
  assert.equal(source.includes('--dsw-alias-state-brand-primary'), false, 'typo --dsw-alias-state-brand-primary must be removed')

  let failProgress = false
  const h = createClientHarness(method => {
    if (method === 'compactInspect') {
      return ok({
        items: [{ id: 't1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 100, coveredByMemory: true, deferred: false, preview: 'p' }],
        hasMemory: false,
        memoryEstimatedTokens: 0,
        totalClosedRounds: 1,
      })
    }
    if (method === 'compactGenerate') {
      return ok({
        previewId: 'pv-bg',
        status: 'running',
        completedCount: 0,
        totalCount: 1,
        succeededCount: 0,
        failedCount: 0,
        groups: [],
      })
    }
    if (method === 'compactProgress') {
      if (failProgress) return { ok: false, error: { message: '后台生成超时' } }
      return ok({ previewId: 'pv-bg', status: 'running', completedCount: 0, totalCount: 1, succeededCount: 0, failedCount: 0, groups: [] })
    }
    return ok(true)
  })

  const Overlay = h.slots.get('slim-compact-dialog')
  const Dock = h.slots.get('slim-compact-dock')
  const p = { sessionId: 'sess-bg', useProjection: () => 'slim-standard' }

  let ov = await h.settle('ov', Overlay, p)
  await h.settle('dock', Dock, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-bg' })
  ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)

  // Start generation
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && /生成预览|开始压缩/.test(textOf(n))).props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)

  // Minimize dialog while generating
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '暂时收起').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  let dock = await h.settle('dock', Dock, p)
  assert.equal(ov.tree, null)
  assert.match(textOf(dock.tree), /主动压缩中/)

  // Now fail background progress poll repeatedly -> retries without cancel/discard, then surfaces error on dock
  failProgress = true
  for (let i = 0; i < 4; i += 1) {
    await h.fireAllTimers()
    ov = await h.settle('ov', Overlay, p)
  }
  dock = await h.settle('dock', Dock, p)
  assert.equal(ov.tree, null, 'modal should not abruptly pop open over user input')
  assert.match(textOf(dock.tree), /进度同步中断：后台生成超时/, 'dock pill must surface background poll error instead of swallowing it')
  assert.equal(h.calls.some(c => c.method === 'compactCancel' || c.method === 'compactDiscard'), false, 'transient background poll error must not destroy backend preview')

  // Clicking "查看" reopens modal preserving the error message and keeping previewId for retry
  collectNodes(dock.tree).find(n => n.tag === 'button' && textOf(n) === '查看').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.match(textOf(modal.tree), /后台生成超时/)

  // Cancelling generation cleans up the backend task
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '取消生成').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  assert.ok(h.calls.some(c => c.method === 'compactCancel' && c.payload?.previewId === 'pv-bg'), 'explicit cancel must cancel backend task')
  assert.ok(h.calls.some(c => c.method === 'compactDiscard' && c.payload?.previewId === 'pv-bg'), 'explicit cancel must discard backend preview')
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && n.props?.['aria-label'] === '关闭').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  dock = await h.settle('dock', Dock, p)
  assert.equal(dock.tree, null)
})

test('issue #12: switching sessionId isolates compact dialog & dock on first frame without cross-session RPC', async () => {
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        hasMemory: false,
        memoryEstimatedTokens: 0,
        items: [{ id: 't1', kind: 'turn', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '#1', estimatedMainTokens: 100, preview: 'hi', coveredByMemory: false, deferred: false }],
      })
    }
    if (method === 'compactGenerate') {
      return ok({ previewId: 'pv-a', status: 'running', completedCount: 0, totalCount: 1, succeededCount: 0, failedCount: 0, groups: [] })
    }
    if (method === 'compactProgress') {
      return ok({ previewId: 'pv-a', status: 'running', completedCount: 0, totalCount: 1, succeededCount: 0, failedCount: 0, groups: [] })
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const Dock = h.slots.get('slim-compact-dock')
  const pA = { sessionId: 'sess-A', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, pA)
  h.commandDecorator.ui.run({ sessionId: 'sess-A' })
  let ov = await h.settle('ov', Overlay, pA)
  assert.ok(ov.tree, 'session A modal opens')

  const callsBefore = h.calls.length
  const pB = { sessionId: 'sess-B', useProjection: () => 'slim' }
  ov = await h.settle('ov', Overlay, pB)
  const dock = await h.settle('dock', Dock, pB)
  assert.equal(ov.tree, null, 'session B must not flash session A modal')
  assert.equal(dock.tree, null, 'session B must not flash session A dock')
  assert.equal(h.calls.slice(callsBefore).some(c => c.method === 'compactProgress' && c.payload?.sessionId === 'sess-B'), false)
})

test('issue #13: English locale renders /compact dialog and dock labels in English', async () => {
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        hasMemory: false,
        memoryEstimatedTokens: 0,
        items: [{ id: 't1', kind: 'turn', startTurn: 1, endTurn: 1, label: 'Turn 1', shortLabel: '#1', estimatedMainTokens: 100, preview: 'hi', coveredByMemory: false, deferred: false }],
      })
    }
    return ok(true)
  }, { lang: 'en' })
  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-en', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-en' })
  const ov = await h.settle('ov', Overlay, p)
  const modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const text = textOf(modal.tree)
  assert.match(text, /Active Compaction/)
  assert.match(text, /Select all/)
  assert.match(text, /Start compaction/)
  assert.equal(/[\u4e00-\u9fff]/.test(text), false, `unexpected Chinese text in EN mode: ${text}`)
})

test('issue #14: inspect retry, background cancel/discard, compression load error, settings lock, and localStorage dismissal', async () => {
  let failInspect = true
  let failSettings = true
  const storeMap = new Map()
  const localStorageMock = {
    getItem: k => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, String(v)),
  }
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      if (failInspect) return { ok: false, error: { code: 'ERR', message: 'inspect failed' } }
      return ok({ hasMemory: false, memoryEstimatedTokens: 0, items: [] })
    }
    if (method === 'getSettings') {
      if (failSettings) return { ok: false, error: { code: 'ERR', message: 'settings failed' } }
      return ok({ enableSlimPtc: true, enableSlimStandard: true, compressionDelayTurns: 2, compressionMode: 'tools' })
    }
    if (method === 'compressionOverview') throw new Error('network down')
    if (method === 'compressionNotice') return ok({ notice: { id: 'n1', turn: 1, errorMessage: 'boom' } })
    return ok(true)
  }, { localStorageMock })

  // 1. Inspect error shows Retry button and recovers
  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-14', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-14' })
  let ov = await h.settle('ov', Overlay, p)
  await h.settle('modal', ov.tree.tag, ov.tree.props)
  ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const retryBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '重试')
  assert.ok(retryBtn, 'compactInspect failure must offer retry')
  failInspect = false
  retryBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.ok(collectNodes(modal.tree).some(n => n.props?.title === '当前还没有可压缩的已完成轮次'))

  // 2. Settings load failure disables controls and offers retry
  const Settings = h.slotsByKey.get('settings.section:dsh-slim')
  let settingsView = await h.settle('settings', Settings, {})
  const switches = collectNodes(settingsView.tree).filter(n => typeof n.props?.onToggle === 'function')
  assert.ok(switches.length >= 2 && switches.every(sw => sw.props.disabled === true))
  const sRetry = collectNodes(settingsView.tree).find(n => n.tag === 'button' && textOf(n) === '重试')
  assert.ok(sRetry, 'settings load failure must offer retry')
  failSettings = false
  sRetry.props.onClick()
  settingsView = await h.settle('settings', Settings, {})
  const switchesAfter = collectNodes(settingsView.tree).filter(n => typeof n.props?.onToggle === 'function')
  assert.ok(switchesAfter.every(sw => sw.props.disabled === false))

  // 3. Compression view initial load error hides empty states
  const CompressionView = h.slots.get('compression')
  const cv = await h.settle('cv', CompressionView, { sessionId: 'sess-14', useSession: () => false, useProjection: () => 'slim', t: h.t })
  const cvNodes = collectNodes(cv.tree)
  assert.equal(cvNodes.some(n => n.props?.title === '尚未执行主动压缩'), false)
  assert.equal(cvNodes.some(n => n.props?.title === '还没有压缩记录'), false)
  assert.equal(cvNodes.some(n => n.props?.title === '当前还没有自动记忆'), false)

  // 4. Dismissed notice persists in localStorage
  const Notice = h.slots.get('slim-failure-notice')
  const notice = await h.settle('notice', Notice, { sessionId: 'sess-14', useSession: () => false, useProjection: () => 'slim', t: h.t })
  const dismissBtn = collectNodes(notice.tree).find(n => n.tag === 'button' && /关闭|知道了/.test(textOf(n)))
  assert.ok(dismissBtn, 'failure notice should expose dismiss button')
  dismissBtn.props.onClick()
  await h.settle('notice', Notice, { sessionId: 'sess-14', useSession: () => false, useProjection: () => 'slim' })
  assert.ok(storeMap.has('slim:dismissed:sess-14'))
})

test('issue #15: generating poll retries transient errors without cancel/discard, surfaces dock+modal retry on exhaustion, and exits cleanly on PREVIEW_NOT_FOUND', async () => {
  // Part A: transient errors retry 3 times without cancel/discard, exhaust into pollError on dock + modal, manual retry recovers same previewId.
  let progressMode = 'error'
  let progressCalls = 0
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        hasMemory: false,
        memoryEstimatedTokens: 0,
        items: [{ id: 'turn:10', kind: 'turn', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '#1', estimatedMainTokens: 100, preview: 'hi', coveredByMemory: false, deferred: false }],
      })
    }
    if (method === 'compactGenerate') {
      return ok({ previewId: 'pv-retry', status: 'running', completedCount: 0, totalCount: 1, succeededCount: 0, failedCount: 0, groups: [] })
    }
    if (method === 'compactProgress') {
      progressCalls += 1
      if (progressMode === 'error') {
        return { ok: false, error: { code: 'RPC_TIMEOUT', message: 'temporary timeout' } }
      }
      if (progressMode === 'throw') {
        throw new Error('network blip')
      }
      if (progressMode === 'not-found') {
        return { ok: false, error: { code: 'PREVIEW_NOT_FOUND', message: 'preview gone' } }
      }
      return ok({
        previewId: 'pv-retry',
        status: 'ready',
        completedCount: 1,
        totalCount: 1,
        succeededCount: 1,
        failedCount: 0,
        groups: [{ id: 'g1', label: '1', status: 'success', stale: false, defaultChecked: true, beforeTokens: 100, afterTokens: 40, savedTokens: 60, savedPercent: 60, beforeContent: 'B', afterContent: 'A' }],
      })
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const Dock = h.slots.get('slim-compact-dock')
  const p = { sessionId: 'sess-15', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-15' })
  let ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const selectAll = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选')
  selectAll.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const startBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩')
  startBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  // Minimize to dock while generating
  const minBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '暂时收起')
  minBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  let dock = await h.settle('dock', Dock, p)

  // Initial poll + 3 retries = 4 failures -> pollError exhausted, zero cancel/discard calls
  for (let i = 0; i < 4; i += 1) {
    if (i === 2) progressMode = 'throw'
    await h.fireNextTimer('ov', Overlay, p)
  }
  assert.equal(progressCalls, 4)
  assert.equal(h.calls.some(c => c.method === 'compactCancel' || c.method === 'compactDiscard'), false, 'transient errors must NOT cancel or discard preview')
  dock = await h.settle('dock', Dock, p)
  assert.match(textOf(dock.tree), /进度同步中断/)

  // Reopen from dock -> error banner with Retry button visible; clicking Retry polls same previewId and reaches preview
  const viewBtn = collectNodes(dock.tree).find(n => n.tag === 'button' && textOf(n) === '查看')
  viewBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.match(textOf(modal.tree), /后台任务可能仍在运行/)
  progressMode = 'ready'
  const retryBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '重试')
  assert.ok(retryBtn, 'poll error must expose Retry button')
  retryBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  await h.fireNextTimer('ov', Overlay, p)
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.match(textOf(modal.tree), /替换已勾选内容/)
  assert.ok(h.calls.filter(c => c.method === 'compactProgress').every(c => c.payload?.previewId === 'pv-retry'))

  // Part B: PREVIEW_NOT_FOUND transitions back to select without calling cancel/discard
  progressMode = 'not-found'
  const h2 = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({ hasMemory: false, memoryEstimatedTokens: 0, items: [{ id: 'turn:1', kind: 'turn', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '#1', estimatedMainTokens: 50, preview: 'hi', coveredByMemory: false, deferred: false }] })
    }
    if (method === 'compactGenerate') {
      return ok({ previewId: 'pv-gone', status: 'running', completedCount: 0, totalCount: 1, succeededCount: 0, failedCount: 0, groups: [] })
    }
    if (method === 'compactProgress') {
      return { ok: false, error: { code: 'PREVIEW_NOT_FOUND', message: 'preview gone' } }
    }
    return ok(true)
  })
  const Overlay2 = h2.slots.get('slim-compact-dialog')
  const p2 = { sessionId: 'sess-15b', useProjection: () => 'slim' }
  await h2.settle('ov', Overlay2, p2)
  h2.commandDecorator.ui.run({ sessionId: 'sess-15b' })
  let ov2 = await h2.settle('ov', Overlay2, p2)
  let modal2 = await h2.settle('modal', ov2.tree.tag, ov2.tree.props)
  collectNodes(modal2.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov2 = await h2.settle('ov', Overlay2, p2)
  modal2 = await h2.settle('modal', ov2.tree.tag, ov2.tree.props)
  collectNodes(modal2.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩').props.onClick()
  ov2 = await h2.settle('ov', Overlay2, p2)
  await h2.fireNextTimer('ov', Overlay2, p2)
  ov2 = await h2.settle('ov', Overlay2, p2)
  modal2 = await h2.settle('modal', ov2.tree.tag, ov2.tree.props)
  assert.match(textOf(modal2.tree), /开始压缩/)
  assert.equal(h2.calls.some(c => c.method === 'compactCancel' || c.method === 'compactDiscard'), false)
})

test('issue #16: ruler tasks track itemIds and remap safely or drop when items shift/collapse on reload', async () => {
  const h = createClientHarness(async () => ok(true))
  const { toggleSingleTick, applyDragRange, remapTasksToItems } = h.bundle.factory(() => ({}))._testing
  const plain = value => JSON.parse(JSON.stringify(value))
  const initialItems = [
    { id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' },
  ]
  let tasks = toggleSingleTick([], 1, initialItems)
  assert.deepEqual(plain(tasks[0].itemIds), ['t2'])
  tasks = applyDragRange(tasks, 2, 3, { items: initialItems })
  assert.deepEqual(plain(tasks.map(t => t.itemIds)), [['t2'], ['t3', 't4']])

  // After a summary replaces t1 (or new turn inserted at front), indices shift cleanly by itemIds.
  const shifted = [{ id: 'sum0' }, { id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }, { id: 't5' }]
  const remapped = remapTasksToItems(tasks, shifted)
  assert.equal(remapped.droppedCount, 0)
  assert.deepEqual(plain(remapped.tasks.map(t => ({ startIdx: t.startIdx, endIdx: t.endIdx, itemIds: t.itemIds }))), [
    { startIdx: 2, endIdx: 2, itemIds: ['t2'] },
    { startIdx: 3, endIdx: 4, itemIds: ['t3', 't4'] },
  ])

  // If t3 was folded into a summary, task ['t3','t4'] is dropped cleanly while ['t2'] survives.
  const collapsed = [{ id: 't1' }, { id: 't2' }, { id: 'sum34' }, { id: 't5' }]
  const afterCollapse = remapTasksToItems(tasks, collapsed)
  assert.equal(afterCollapse.droppedCount, 1)
  assert.deepEqual(plain(afterCollapse.tasks.map(t => ({ startIdx: t.startIdx, endIdx: t.endIdx, itemIds: t.itemIds }))), [
    { startIdx: 1, endIdx: 1, itemIds: ['t2'] },
  ])
})

test('EN locale localizes preview uncheckedReasonCode, staleReasonCode, and known RPC error codes without Chinese leakage', async () => {
  const previewSnapshot = {
    previewId: 'pv-en-codes',
    status: 'ready',
    totalCount: 4,
    completedCount: 4,
    succeededCount: 2,
    failedCount: 2,
    groups: [
      {
        id: 'g-flat', label: '1', status: 'success', stale: false, defaultChecked: false,
        beforeTokens: 100, afterTokens: 100, savedTokens: 0, savedPercent: 0,
        uncheckedReasonCode: 'tokens_flat',
        uncheckedReason: '压缩后预估上下文占用与压缩前持平，默认不勾选',
        beforeContent: 'a', afterContent: 'b', beforeDetails: [],
      },
      {
        id: 'g-mem', label: '2', status: 'success', stale: false, defaultChecked: false,
        beforeTokens: 100, afterTokens: 130, savedTokens: -30, savedPercent: -30,
        uncheckedReasonCode: 'memory_preserved_increase',
        uncheckedReason: '预览期间已生成更新的自动补充记忆将被保留，按当前上下文核算净占用反而增加，默认不勾选',
        beforeContent: 'a', afterContent: 'b', beforeDetails: [],
      },
      {
        id: 'g-stale', label: '3', status: 'failed', stale: true, defaultChecked: false,
        beforeTokens: null, afterTokens: null, savedTokens: null, savedPercent: null,
        staleReasonCode: 'summary_changed',
        staleReason: '涉及的已有摘要在预览期间已被其他操作更新，已阻止替换，请重新选择压缩',
        errorCode: 'PREVIEW_STALE',
        errorMessage: '涉及的已有摘要在预览期间已被其他操作更新，已阻止替换，请重新选择压缩',
        beforeDetails: [],
      },
      {
        id: 'g-provider', label: '4', status: 'failed', stale: false, defaultChecked: false,
        beforeTokens: 100, afterTokens: null, savedTokens: null, savedPercent: null,
        errorCode: 'PROVIDER_TIMEOUT',
        errorMessage: 'Provider gateway 504',
        beforeDetails: [],
      },
    ],
  }
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        hasMemory: false,
        memoryEstimatedTokens: 0,
        items: [{ id: 't1', kind: 'turn', startTurn: 1, endTurn: 1, label: 'Turn 1', shortLabel: '#1', estimatedMainTokens: 100, preview: 'hi', coveredByMemory: false, deferred: false }],
      })
    }
    if (method === 'compactGenerate') return ok(previewSnapshot)
    if (method === 'compactProgress') return ok(previewSnapshot)
    return ok(true)
  }, { lang: 'en' })

  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-en-codes', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-en-codes' })
  let ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === 'Select all').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === 'Start compaction').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const text = textOf(modal.tree)

  assert.match(text, /Estimated context usage matches the original/)
  assert.match(text, /Newer automatic memory created during preview will be kept/)
  assert.match(text, /An existing summary covered by this item changed during preview/)
  assert.match(text, /Provider gateway 504/, 'unknown provider error must fall back to raw message')
  assert.equal(/[\u4e00-\u9fff]/.test(text), false, `unexpected Chinese leakage in EN preview: ${text}`)

  // Known RPC error code PREVIEW_RUNNING localizes in EN instead of leaking Chinese error.message
  const hErr = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return { ok: false, error: { code: 'AGENT_BUSY', message: '已有主动压缩正在执行，请等待当前操作完成' } }
    }
    return ok(true)
  }, { lang: 'en' })
  const OverlayErr = hErr.slots.get('slim-compact-dialog')
  const pErr = { sessionId: 'sess-en-err', useProjection: () => 'slim' }
  await hErr.settle('ov', OverlayErr, pErr)
  hErr.commandDecorator.ui.run({ sessionId: 'sess-en-err' })
  let ovErr = await hErr.settle('ov', OverlayErr, pErr)
  await hErr.settle('modal', ovErr.tree.tag, ovErr.tree.props)
  ovErr = await hErr.settle('ov', OverlayErr, pErr)
  const modalErr = await hErr.settle('modal', ovErr.tree.tag, ovErr.tree.props)
  const errText = textOf(modalErr.tree)
  assert.match(errText, /Another active compaction is already running/)
  assert.equal(/[\u4e00-\u9fff]/.test(errText), false, `unexpected Chinese leakage in EN RPC error: ${errText}`)
})

test('isPreviewGone matches only PREVIEW_NOT_FOUND and refreshLive keeps preview on non-matching error text', async () => {
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        hasMemory: false,
        memoryEstimatedTokens: 0,
        items: [{ id: 't1', kind: 'turn', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '#1', estimatedMainTokens: 100, preview: 'hi', coveredByMemory: false, deferred: false }],
      })
    }
    if (method === 'compactGenerate') {
      return ok({
        previewId: 'pv-stay',
        status: 'ready',
        totalCount: 1,
        completedCount: 1,
        succeededCount: 1,
        failedCount: 0,
        groups: [{
          id: 'g1', label: '1', status: 'success', stale: false, defaultChecked: true,
          beforeTokens: 100, afterTokens: 50, savedTokens: 50, savedPercent: 50,
          beforeContent: 'B', afterContent: 'A', beforeDetails: [],
        }],
      })
    }
    if (method === 'compactProgress') {
      return { ok: false, error: { code: 'PROVIDER_ERROR', message: 'model not found / 令牌已过期' } }
    }
    return ok(true)
  })
  const { isPreviewGone } = h.bundle.factory(() => ({}))._testing
  assert.equal(isPreviewGone({ ok: false, error: { code: 'PREVIEW_NOT_FOUND', message: 'gone' } }), true)
  assert.equal(isPreviewGone({ ok: false, error: { code: 'MODEL_ERROR', message: 'model not found' } }), false)
  assert.equal(isPreviewGone({ ok: false, error: { code: 'TOKEN_EXPIRED', message: '凭证已过期' } }), false)
  assert.equal(isPreviewGone({ ok: false, error: { message: 'preview not found' } }), false)
  assert.equal(isPreviewGone(null), false)

  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-stay', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-stay' })
  let ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  // Preview-stage refreshLive fires immediately in useEffect and returns PROVIDER_ERROR containing 'not found' and '过期'
  assert.ok(h.calls.some(c => c.method === 'compactProgress'), 'refreshLive should have polled compactProgress')
  const text = textOf(modal.tree)
  assert.match(text, /替换已勾选内容/, 'non-PREVIEW_NOT_FOUND error must NOT eject user out of preview')
  assert.match(text, /model not found/)
})

test('EN locale renders WaitNotice and extended COMPACT_ERROR_CODES without Chinese text', async () => {
  const newCodes = ['CONTEXT_WINDOW_EXCEEDED', 'INCOMPLETE_STREAM', 'MAX_TOKENS', 'invalid-request', 'internal']
  for (const code of newCodes) {
    const hErr = createClientHarness(async (method) => {
      if (method === 'compactInspect') {
        return { ok: false, error: { code, message: '后端中文错误' } }
      }
      return ok(true)
    }, { lang: 'en' })
    const OverlayErr = hErr.slots.get('slim-compact-dialog')
    const pErr = { sessionId: `sess-en-${code}`, useProjection: () => 'slim' }
    await hErr.settle('ov', OverlayErr, pErr)
    hErr.commandDecorator.ui.run({ sessionId: `sess-en-${code}` })
    let ovErr = await hErr.settle('ov', OverlayErr, pErr)
    await hErr.settle('modal', ovErr.tree.tag, ovErr.tree.props)
    ovErr = await hErr.settle('ov', OverlayErr, pErr)
    const modalErr = await hErr.settle('modal', ovErr.tree.tag, ovErr.tree.props)
    const errText = textOf(modalErr.tree)
    assert.equal(/[\u4e00-\u9fff]/.test(errText), false, `Chinese leaked for code ${code}: ${errText}`)
    assert.doesNotMatch(errText, /后端中文错误/, `code ${code} must use localized EN message`)
  }

  const hWait = createClientHarness(async () => ok(true), { lang: 'en' })
  const WaitNotice = hWait.slots.get('slim-wait')
  const waitProps = {
    sessionId: 'sess-wait-en',
    useSession: sel => sel({ running: true }),
    useProjection: key => (key === 'agentPreset' ? 'slim' : [{ turn: 2, prompt: '' }]),
  }
  await hWait.settle('wait', WaitNotice, waitProps)
  const waitInst = await hWait.fireNextTimer('wait', WaitNotice, waitProps)
  const waitText = textOf(waitInst.tree)
  assert.match(waitText, /Compressing previous turn memory/)
  assert.equal(/[\u4e00-\u9fff]/.test(waitText), false, `Chinese leaked in EN WaitNotice: ${waitText}`)
})

test('batch3 #19: ruler total visible context and share percent include retainedEstimatedTokens without inflating selected tokens', async () => {
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        items: [
          { id: 'r1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', preview: 'q1', estimatedMainTokens: 400 },
          { id: 'r2', kind: 'round', startTurn: 2, endTurn: 2, label: '第 2 轮', shortLabel: '2', preview: 'q2', estimatedMainTokens: 600 },
        ],
        totalClosedRounds: 2,
        hasMemory: false,
        memoryEstimatedTokens: 0,
        retainedEstimatedTokens: 1000,
        headerEstimatedTokens: 999,
        fixedRetainedEstimatedTokens: 1200,
        mainEstimatedTokens: 2200,
        compressionDelayTurns: 0,
        busy: false,
      })
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-retained-19', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-retained-19' })
  let ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  // Click "一键全选" to select rounds 1-2 (400 + 600 = 1000 tokens).
  // Total visible = 400 + 600 + retained(1000) = 2000 tokens -> share = 50% (not 100%).
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const text = textOf(modal.tree)
  // fixedRetainedEstimatedTokens (1200) wins over retained+header (1000+999):
  // total visible = 400 + 600 + 1200 = 2200 tokens -> share = 1000/2200 = 45%.
  assert.match(text, /当前可见上下文约\s+2,200\s+tokens/)
  assert.match(text, /~1,000/)
  const animated = collectNodes(modal.tree).filter(n => typeof n.tag === 'function' && typeof n.props?.value === 'number')
  assert.ok(animated.some(n => n.props.value === 1000), `expected selected AnimatedNumber(1000), got ${animated.map(n => n.props.value)}`)
  const shareNode = animated.find(n => typeof n.props.format === 'function')
  assert.ok(shareNode, 'expected share percent AnimatedNumber')
  assert.equal(shareNode.props.value, 45)
  assert.equal(shareNode.props.format(shareNode.props.value), '45%')
})

test('paused FailureNotice (zh): explains the pause, data safety and recovery, and dismisses by paused id', async () => {
  const notice = {
    id: 'seq20:digest:MAX_TOKENS:paused', paused: true, exhausted: true,
    turn: 4, seq: 20, startTurn: 2, endTurn: 4,
    errorCode: 'MAX_TOKENS', errorMessage: 'output cap', coveredThroughTurn: 1, updatedAt: 2000,
  }
  const h = createClientHarness(method => (method === 'compressionNotice' ? ok({ notice }) : ok(true)))
  const Notice = h.slots.get('slim-failure-notice')
  const props = { sessionId: 'sess-paused-zh', useSession: sel => sel({ running: false }), useProjection: () => 'slim-standard' }
  let inst = await h.settle('notice', Notice, props)
  const text = textOf(inst.tree)
  assert.match(text, /第 2～4 轮自动压缩已暂停/)
  assert.match(text, /请切更大模型或运行 \/compact 恢复/)
  assert.match(text, /记忆至第 1 轮，原文已保留/)

  const dismissBtn = collectNodes(inst.tree).find(n => n.tag === 'button' && /知道了/.test(textOf(n)))
  assert.ok(dismissBtn, 'paused notice should expose the dismiss button')
  dismissBtn.props.onClick()
  inst = await h.settle('notice', Notice, props)
  assert.equal(inst.tree, null, 'dismissed paused notice must disappear')
  assert.ok(
    h.calls.some(c => c.method === 'dismissCompressionNotice' && c.payload?.id === notice.id),
    'dismissal must be reported with the paused notice id',
  )
})

test('paused FailureNotice (en): explains the pause, data safety and recovery in English', async () => {
  const notice = {
    id: 'seq10:digest:CONTEXT_WINDOW_EXCEEDED:paused', paused: true, exhausted: true,
    turn: 1, seq: 10, startTurn: 1, endTurn: 1,
    errorCode: 'CONTEXT_WINDOW_EXCEEDED', errorMessage: 'too long', coveredThroughTurn: 0, updatedAt: 1000,
  }
  const h = createClientHarness(method => (method === 'compressionNotice' ? ok({ notice }) : ok(true)), { lang: 'en' })
  const Notice = h.slots.get('slim-failure-notice')
  const props = { sessionId: 'sess-paused-en', useSession: sel => sel({ running: false }), useProjection: () => 'slim' }
  const inst = await h.settle('notice', Notice, props)
  const text = textOf(inst.tree)
  assert.match(text, /Turn 1 auto-compression paused/)
  assert.match(text, /switch to a larger model or run \/compact to resume/)
  assert.match(text, /No memory yet; originals kept/)
  assert.equal(/[\u4e00-\u9fff]/.test(text), false, `unexpected Chinese text in EN mode: ${text}`)
})

test('directed #2: ruler share falls back to retained+header when fixedRetainedEstimatedTokens is absent', async () => {
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        items: [
          { id: 'r1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', preview: 'q1', estimatedMainTokens: 400 },
          { id: 'r2', kind: 'round', startTurn: 2, endTurn: 2, label: '第 2 轮', shortLabel: '2', preview: 'q2', estimatedMainTokens: 600 },
        ],
        totalClosedRounds: 2,
        hasMemory: false,
        memoryEstimatedTokens: 0,
        retainedEstimatedTokens: 1000,
        headerEstimatedTokens: 200,
        compressionDelayTurns: 0,
        busy: false,
      })
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-retained-fallback', useProjection: () => 'slim' }
  await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-retained-fallback' })
  let ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const text = textOf(modal.tree)
  // Total visible = 400 + 600 + (1000 retained + 200 header) = 2200 -> share 45%.
  assert.match(text, /当前可见上下文约\s+2,200\s+tokens/)
  const shareNode = collectNodes(modal.tree).filter(n => typeof n.tag === 'function' && typeof n.props?.value === 'number').find(n => typeof n.props.format === 'function')
  assert.ok(shareNode, 'expected share percent AnimatedNumber')
  assert.equal(shareNode.props.value, 45)
})

test('directed #3: /compact available prefers preset on session; overlay records synchronously and survives transient empty preset', async () => {
  const h = createClientHarness(async () => ok(true))
  const Overlay = h.slots.get('slim-compact-dialog')
  // Direct-field sessions are available before any overlay mounts or cache fills.
  assert.equal(h.commandDecorator.available({ sessionId: 'd1', agentPreset: 'slim' }), true)
  assert.equal(h.commandDecorator.available({ sessionId: 'd2', presetId: 'slim-standard' }), true)
  assert.equal(h.commandDecorator.available({ sessionId: 'd3', agentPreset: 'native-default' }), false)
  assert.equal(h.commandDecorator.available({ sessionId: 'unknown' }), false)
  // First render records the preset synchronously, before effects flush.
  h.renderOnce('ov3', Overlay, { sessionId: 'sess-sync', useProjection: () => 'slim' })
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-sync' }), true, 'preset must be recorded during render, before useEffect')
  // A direct field on the session wins over the cache.
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-sync', agentPreset: 'other' }), false)
  h.flushEffects(h.instances.get('ov3'))
  // A transient empty preset must not erase the known-good cache entry.
  h.renderOnce('ov3', Overlay, { sessionId: 'sess-sync', useProjection: () => '' })
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-sync' }), true, 'transient empty preset must not clear the cached preset')
  // Genuine unmount cleanup removes the cache entry.
  h.unmountInstance('ov3')
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-sync' }), false, 'unmount cleanup must clear the cached preset')
})

test('directed #6: rapid double-click on start sends exactly one compactGenerate RPC', async () => {
  const preview = {
    previewId: 'pv-dbl',
    status: 'ready',
    completedCount: 1,
    totalCount: 1,
    succeededCount: 1,
    failedCount: 0,
    groups: [{
      id: 'g1', label: '1', status: 'success', stale: false, defaultChecked: true,
      beforeTokens: 200, afterTokens: 80, savedTokens: 120, savedPercent: 60,
      beforeContent: 'BEFORE', afterContent: 'AFTER',
    }],
  }
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }],
        hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1,
      })
    }
    if (method === 'compactGenerate' || method === 'compactProgress') return ok(preview)
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const p = { sessionId: 'sess-dbl', useProjection: () => 'slim-standard' }
  let ov = await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-dbl' })
  ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const genBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩')
  assert.ok(genBtn)
  // Two clicks in the same tick, before React re-renders to the generating phase.
  genBtn.props.onClick()
  genBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.equal(h.calls.filter(c => c.method === 'compactGenerate').length, 1, 'double-click must send exactly one compactGenerate RPC')
  assert.equal(h.calls.some(c => c.method === 'compactCancel' || c.method === 'compactDiscard'), false, 'the single generation must not be cancelled/discarded by a second click')
})

test('directed #10: minimized preview restore with failed validation keeps preview visible, footer exits validating, commit stays disabled until retry succeeds', async () => {
  const snapshot = {
    previewId: 'pv-restore',
    status: 'ready',
    completedCount: 1,
    totalCount: 1,
    succeededCount: 1,
    failedCount: 0,
    groups: [{
      id: 'g1', label: '1', status: 'success', stale: false, defaultChecked: true,
      beforeTokens: 200, afterTokens: 80, savedTokens: 120, savedPercent: 60,
      beforeContent: 'BEFORE', afterContent: 'AFTER',
    }],
  }
  let progressFails = false
  const h = createClientHarness(async (method) => {
    if (method === 'compactInspect') {
      return ok({
        items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }],
        hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1,
      })
    }
    if (method === 'compactGenerate') return ok(snapshot)
    if (method === 'compactProgress') {
      return progressFails
        ? { ok: false, error: { code: 'PROVIDER_ERROR', message: '校验服务暂不可用' } }
        : ok(snapshot)
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const Dock = h.slots.get('slim-compact-dock')
  const p = { sessionId: 'sess-restore10', useProjection: () => 'slim-standard' }
  let ov = await h.settle('ov', Overlay, p)
  h.commandDecorator.ui.run({ sessionId: 'sess-restore10' })
  ov = await h.settle('ov', Overlay, p)
  let modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '一键全选').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  assert.ok(collectNodes(modal.tree).some(n => n.props?.className === 'slim-cm-preview-row'), 'preview rows visible before minimize')
  // Minimize the preview, then restore it while validation RPCs fail.
  collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '暂时收起').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  assert.equal(ov.tree, null, 'modal minimized')
  h.unmountInstance('modal') // overlay returning null unmounts the modal in React; mirror that here
  progressFails = true
  let dock = await h.settle('dock', Dock, p)
  collectNodes(dock.tree).find(n => n.tag === 'button' && textOf(n) === '恢复预览').props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  // Failed validation: preview stays visible, footer no longer stuck on validating, commit locked.
  assert.ok(collectNodes(modal.tree).some(n => n.props?.className === 'slim-cm-preview-row'), 'preview rows must remain visible after validation failure')
  assert.match(textOf(modal.tree), /校验当前历史失败：校验服务暂不可用/)
  assert.match(textOf(modal.tree), /预览校验失败/)
  assert.doesNotMatch(textOf(modal.tree), /正在校验当前历史，请稍候/, 'footer must not stay on validating after failure')
  const commitBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && /替换已勾选内容/.test(textOf(n)))
  assert.ok(commitBtn)
  assert.equal(commitBtn.props.disabled, true, 'commit must stay disabled until validation passes')
  const checkbox = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-checkbox')
  assert.equal(checkbox.props.disabled, true, 'preview stays read-only while unvalidated')
  // Retry with a healthy backend: validation passes and commit unlocks.
  progressFails = false
  const retryBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '重试')
  assert.ok(retryBtn, 'failed validation must offer retry')
  retryBtn.props.onClick()
  ov = await h.settle('ov', Overlay, p)
  modal = await h.settle('modal', ov.tree.tag, ov.tree.props)
  const textAfter = textOf(modal.tree)
  assert.doesNotMatch(textAfter, /校验当前历史失败/, 'error bar clears after successful retry')
  assert.doesNotMatch(textAfter, /正在校验当前历史，请稍候/)
  const commitBtnAfter = collectNodes(modal.tree).find(n => n.tag === 'button' && /替换已勾选内容/.test(textOf(n)))
  assert.equal(commitBtnAfter.props.disabled, false, 'commit re-enables after successful revalidation')
  assert.ok(collectNodes(modal.tree).some(n => n.props?.className === 'slim-cm-preview-row'), 'preview rows still visible after retry')
})

test('directed #3: CompactDialogOverlay keeps session preset cache across React StrictMode double-mount and concurrent instances', async () => {
  const h = createClientHarness(() => ok(true))
  const Overlay = h.slots.get('slim-compact-dialog')

  // Case 1: StrictMode cleanup -> re-setup without re-render keeps preset cache alive.
  let currentPreset = ''
  const propsA = { sessionId: 'sess-strict', useProjection: () => currentPreset }
  let inst = await h.settle('ov-strict-1', Overlay, propsA)
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), false)

  // Preset arrives on a subsequent render without changing sessionId (so effect does not re-run).
  currentPreset = 'slim-standard'
  inst = await h.settle('ov-strict-1', Overlay, propsA)
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), true)

  const effectSlot = inst.hooks.find(slot => typeof slot?.cleanup === 'function' && typeof slot?.effect === 'function')
  assert.ok(effectSlot, 'expected CompactDialogOverlay effect slot')
  // Simulate React StrictMode: cleanup -> setup with NO re-render in between.
  effectSlot.cleanup()
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), false)
  effectSlot.cleanup = effectSlot.effect()
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), true, 'StrictMode re-setup must restore sessionPresets cache without re-render')

  // Case 2: Second instance mounts for the same sessionId; unmounting the first must not delete the newer entry.
  await h.settle('ov-strict-2', Overlay, { sessionId: 'sess-strict', useProjection: () => 'slim' })
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), true)
  h.unmountInstance('ov-strict-1')
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), true, 'older instance unmount must not evict newer owner entry')

  // Unmounting the active owner clears the cache.
  h.unmountInstance('ov-strict-2')
  assert.equal(h.commandDecorator.available({ sessionId: 'sess-strict' }), false)
})

test('compact dialog model pickers seed from settings, override per run, survive cancel, and reseed after close', async () => {
  const settingsDefaults = {
    compressionProvider: 'p1', compressionModel: 'reasoning-m', compressionReasoningEffort: 'xhigh',
    compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
    enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
  }
  const catalog = {
    groups: [{
      id: 'p1', name: 'Provider One',
      models: [
        { id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
        { id: 'plain-m', name: 'Plain' },
      ],
    }],
    failures: [],
  }
  const runningPreview = {
    previewId: 'pv-model', status: 'running', completedCount: 0, totalCount: 1,
    succeededCount: 0, failedCount: 0,
    groups: [{ id: 'g1', label: '1', status: 'pending', stale: false, beforeTokens: 200, beforeContent: 'BEFORE' }],
  }
  const h = createClientHarness(method => {
    if (method === 'getSettings') return ok(settingsDefaults)
    if (method === 'listModels') return ok(catalog)
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    if (method === 'compactGenerate' || method === 'compactProgress') return ok(runningPreview)
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-model', useProjection: () => 'slim-standard' }
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  const optionValues = select => select.children.flat().filter(n => n.tag === 'option').map(n => n.props.value)
  const findButton = (tree, text) => collectNodes(tree).find(n => n.tag === 'button' && textOf(n) === text)
  async function settleDialog() {
    // Two rounds: the modal's async model-catalog load updates overlay state,
    // and the refreshed props must flow back into the modal instance.
    let ov = await h.settle('ov-model', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-model', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-model', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-model', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-model', Overlay, props)
    return { ov, modal }
  }

  await h.settle('ov-model', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-model' })
  let { ov, modal } = await settleDialog()
  assert.ok(modal, 'dialog modal must render after opening')

  // Seeded from settings; xhigh is not supported by reasoning-m (low/high) so it adjusts to high.
  let modelSelect = findSelect(modal.tree, '模型')
  let effortSelect = findSelect(modal.tree, '思考努力程度')
  assert.ok(modelSelect && effortSelect, 'model and reasoning pickers must exist in select phase')
  assert.equal(modelSelect.props.value, JSON.stringify(['p1', 'reasoning-m']))
  assert.equal(effortSelect.props.value, 'high')
  assert.deepEqual(optionValues(effortSelect), ['default', 'follow', 'low', 'high'])
  assert.equal(effortSelect.props.disabled, false)

  // Explicitly picking follow creates a follow override instead of falling back to the settings model.
  modelSelect.props.onChange({ target: { value: JSON.stringify(['', '']) } })
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.modelOverride.mode, 'follow')
  effortSelect = findSelect(modal.tree, '思考努力程度')
  assert.deepEqual(optionValues(effortSelect), ['default', 'follow', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

  // A known non-reasoning model disables the effort picker with an explanation.
  modelSelect = findSelect(modal.tree, '模型')
  modelSelect.props.onChange({ target: { value: JSON.stringify(['p1', 'plain-m']) } })
  ;({ ov, modal } = await settleDialog())
  effortSelect = findSelect(modal.tree, '思考努力程度')
  assert.equal(effortSelect.props.disabled, true)
  assert.match(textOf(modal.tree), /该模型不支持调节思考档位/)

  // Select the only tick and start generation: overrides ride along in the RPC payload.
  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  const generateCall = h.calls.find(call => call.method === 'compactGenerate')
  assert.ok(generateCall, 'compactGenerate must be called')
  assert.equal(generateCall.payload.modelOverride.mode, 'custom')
  assert.equal(generateCall.payload.modelOverride.provider, 'p1')
  assert.equal(generateCall.payload.modelOverride.model, 'plain-m')
  assert.equal(typeof generateCall.payload.reasoningEffortOverride, 'string')

  // Cancelling generation returns to select and keeps this run's pickers.
  findButton(modal.tree, '取消生成').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.phase, 'select')
  assert.equal(ov.tree.props.compactState.modelOverride.mode, 'custom')
  assert.equal(ov.tree.props.compactState.modelOverride.provider, 'p1')
  assert.equal(ov.tree.props.compactState.modelOverride.model, 'plain-m')

  // Fully closing and reopening reseeds from the latest settings defaults.
  findButton(modal.tree, '取消').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree, null)
  h.unmountInstance('modal-model')
  h.commandDecorator.ui.run({ sessionId: 'sess-model' })
  ;({ ov, modal } = await settleDialog())
  modelSelect = findSelect(modal.tree, '模型')
  effortSelect = findSelect(modal.tree, '思考努力程度')
  assert.equal(modelSelect.props.value, JSON.stringify(['p1', 'reasoning-m']))
  assert.equal(effortSelect.props.value, 'high')
})

test('settings page model picker keeps unavailable saved models, adjusts effort atomically, and disables unsupported efforts', async () => {
  let currentSettings = {
    compressionProvider: 'gone-p', compressionModel: 'gone-m', compressionReasoningEffort: 'xhigh',
    compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
    enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
  }
  const catalog = {
    groups: [{
      id: 'p1', name: 'Provider One',
      models: [
        { id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
        { id: 'plain-m', name: 'Plain' },
      ],
    }],
    failures: [],
  }
  const h = createClientHarness((method, payload) => {
    if (method === 'getSettings') return ok({ ...currentSettings })
    if (method === 'listModels') return ok(catalog)
    if (method === 'listPresets') return ok({ presets: [] })
    if (method === 'getShellInfo') return ok({ platform: 'linux', isWindows: false, gitBash: { available: false, path: null } })
    if (method === 'updateSettings') {
      currentSettings = { ...currentSettings, ...payload }
      return ok({ ...currentSettings })
    }
    return ok(null)
  })
  const SettingsComp = h.slotsByKey.get('settings.section:dsh-slim')
  assert.ok(SettingsComp)
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  const optionValues = select => select.children.flat().filter(n => n.tag === 'option').map(n => n.props.value)

  let inst = await h.settle('settings-model', SettingsComp, {})
  assert.match(textOf(inst.tree), /未在当前列表/)
  let effortSelect = findSelect(inst.tree, '自动压缩思考努力程度')
  assert.ok(effortSelect)
  assert.equal(effortSelect.props.disabled, false, 'unknown saved model shows the full effort list')
  assert.deepEqual(optionValues(effortSelect), ['default', 'follow', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

  const modelSelect = findSelect(inst.tree, '自动压缩模型')
  assert.ok(modelSelect)
  modelSelect.props.onChange({ target: { value: JSON.stringify(['p1', 'reasoning-m']) } })
  inst = await h.settle('settings-model', SettingsComp, {})
  const updateCall = h.calls.filter(call => call.method === 'updateSettings').at(-1)
  assert.equal(updateCall.payload.compressionProvider, 'p1')
  assert.equal(updateCall.payload.compressionModel, 'reasoning-m')
  assert.equal(updateCall.payload.compressionReasoningEffort, 'high')
  effortSelect = findSelect(inst.tree, '自动压缩思考努力程度')
  assert.deepEqual(optionValues(effortSelect), ['default', 'follow', 'low', 'high'])
  assert.equal(effortSelect.props.disabled, false)

  findSelect(inst.tree, '自动压缩模型').props.onChange({ target: { value: JSON.stringify(['p1', 'plain-m']) } })
  inst = await h.settle('settings-model', SettingsComp, {})
  effortSelect = findSelect(inst.tree, '自动压缩思考努力程度')
  assert.equal(effortSelect.props.disabled, true)
  assert.match(textOf(inst.tree), /该模型不支持调节思考档位/)
})

test('compact dialog blocks generation until settings seeding settles and never shows follow/default as ready', async () => {
  let releaseSettings
  const settingsGate = new Promise(resolve => { releaseSettings = resolve })
  const h = createClientHarness(method => {
    if (method === 'getSettings') return settingsGate.then(() => ok({
      compressionProvider: 'p1', compressionModel: 'reasoning-m', compressionReasoningEffort: 'high',
      compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
      enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
    }))
    if (method === 'listModels') {
      return ok({
        groups: [{
          id: 'p1', name: 'Provider One',
          models: [{ id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }],
        }],
        failures: [],
      })
    }
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-slow-settings', useProjection: () => 'slim-standard' }
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  async function settleDialog() {
    let ov = await h.settle('ov-slow', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-slow', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-slow', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-slow', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-slow', Overlay, props)
    return { ov, modal }
  }

  await h.settle('ov-slow', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-slow-settings' })
  let { modal } = await settleDialog()
  assert.ok(modal)
  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ modal } = await settleDialog())
  const startBtn = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩')
  assert.ok(startBtn)
  assert.equal(startBtn.props.disabled, true, 'start stays disabled while settings seeding is pending')
  assert.equal(findSelect(modal.tree, '模型').props.disabled, true)
  assert.equal(findSelect(modal.tree, '思考努力程度').props.disabled, true)
  startBtn.props.onClick()
  assert.equal(h.calls.some(call => call.method === 'compactGenerate'), false, 'no generation may start before seeding settles')

  releaseSettings()
  ;({ modal } = await settleDialog())
  const startBtnAfter = collectNodes(modal.tree).find(n => n.tag === 'button' && textOf(n) === '开始压缩')
  assert.equal(startBtnAfter.props.disabled, false)
  assert.equal(findSelect(modal.tree, '模型').props.value, JSON.stringify(['p1', 'reasoning-m']))
})

test('client catalog helpers treat reasoningUnknown models as unknown effort-wise, not as non-reasoning', async () => {
  const h = createClientHarness(async () => ok(true))
  const { normalizeModelCatalog, clientEffortOptions, adjustClientReasoningEffort } = h.bundle.factory(() => ({}))._testing
  const groups = normalizeModelCatalog({
    groups: [{
      id: 'p1', name: 'Provider One',
      models: [
        { id: 'unknown-m', name: 'Unknown', reasoningUnknown: true },
        { id: 'plain-m', name: 'Plain' },
        { id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
      ],
    }],
    failures: [],
  })
  const [unknownEntry, plainEntry, reasoningEntry] = groups[0].models
  assert.equal(unknownEntry.reasoningUnknown, true, 'normalizeModelCatalog preserves reasoningUnknown')
  assert.equal(unknownEntry.reasoning, undefined)
  assert.equal(plainEntry.reasoningUnknown, undefined)
  assert.equal(reasoningEntry.reasoningUnknown, undefined)
  assert.equal([...reasoningEntry.reasoning.efforts].join(','), 'low,high')

  const unknownInfo = clientEffortOptions(unknownEntry, 'high')
  assert.equal(unknownInfo.disabled, false, 'unknown-capability model keeps the full effort list enabled')
  assert.equal([...unknownInfo.options].map(o => o.value).join(','), 'default,follow,off,minimal,low,medium,high,xhigh,max')
  assert.equal(adjustClientReasoningEffort('xhigh', unknownEntry), 'xhigh', 'unknown-capability model keeps the requested level')

  // Even a stray efforts list must not override the unknown treatment.
  const strayUnknown = { id: 'stray-m', reasoningUnknown: true, reasoning: { efforts: ['low'] } }
  assert.equal(clientEffortOptions(strayUnknown, 'xhigh').disabled, false)
  assert.equal(adjustClientReasoningEffort('xhigh', strayUnknown), 'xhigh')

  const plainInfo = clientEffortOptions(plainEntry, 'default')
  assert.equal(plainInfo.disabled, true, 'known non-reasoning model still disables the effort picker')
  assert.equal([...plainInfo.options].map(o => o.value).join(','), 'default,follow')
  assert.equal(adjustClientReasoningEffort('xhigh', reasoningEntry), 'high', 'known reasoning model still adjusts to its supported levels')
})

test('compact dialog shows settings-page default (not follow/default) when getSettings fails, until manually overridden', async () => {
  const catalog = {
    groups: [{
      id: 'p1', name: 'Provider One',
      models: [
        { id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
        { id: 'plain-m', name: 'Plain' },
      ],
    }],
    failures: [],
  }
  const runningPreview = {
    previewId: 'pv-fallback', status: 'running', completedCount: 0, totalCount: 1,
    succeededCount: 0, failedCount: 0,
    groups: [{ id: 'g1', label: '1', status: 'pending', stale: false, beforeTokens: 200, beforeContent: 'BEFORE' }],
  }
  // Fail only the first read: later reads would succeed with a custom
  // settings model, so any silent reseed after cancel is observable.
  let settingsCalls = 0
  const h = createClientHarness(method => {
    if (method === 'getSettings') {
      settingsCalls += 1
      if (settingsCalls === 1) return { ok: false, error: { code: 'internal', message: 'settings exploded' } }
      return ok({
        compressionProvider: 'p1', compressionModel: 'reasoning-m', compressionReasoningEffort: 'high',
        compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
        enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
      })
    }
    if (method === 'listModels') return ok(catalog)
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    if (method === 'compactGenerate' || method === 'compactProgress') return ok(runningPreview)
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-settings-failed', useProjection: () => 'slim-standard' }
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  const findButton = (tree, text) => collectNodes(tree).find(n => n.tag === 'button' && textOf(n) === text)
  const optionByLabel = (select, label) => select.children.flat().find(n => n.tag === 'option' && textOf(n) === label)
  async function settleDialog() {
    let ov = await h.settle('ov-fallback', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-fallback', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-fallback', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-fallback', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-fallback', Overlay, props)
    return { ov, modal }
  }
  const generateCalls = () => h.calls.filter(call => call.method === 'compactGenerate')

  await h.settle('ov-fallback', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-settings-failed' })
  let { ov, modal } = await settleDialog()
  assert.ok(modal, 'dialog modal must render after opening')

  // Failed settings load: both untouched pickers show the settings-page
  // default instead of follow/model-default, with an explanatory hint.
  assert.equal(ov.tree.props.compactState.settingsLoadFailed, true)
  assert.equal(ov.tree.props.compactState.modelOverride, null)
  assert.equal(ov.tree.props.compactState.reasoningEffortOverride, null)
  let modelSelect = findSelect(modal.tree, '模型')
  let effortSelect = findSelect(modal.tree, '思考努力程度')
  const settingsDefaultModelOption = optionByLabel(modelSelect, '沿用设置页默认')
  const settingsDefaultEffortOption = optionByLabel(effortSelect, '沿用设置页默认')
  assert.ok(settingsDefaultModelOption && settingsDefaultEffortOption, 'both pickers offer the settings-page default')
  assert.equal(modelSelect.props.value, settingsDefaultModelOption.props.value)
  assert.equal(effortSelect.props.value, settingsDefaultEffortOption.props.value)
  assert.equal(effortSelect.props.disabled, false)
  assert.match(textOf(modal.tree), /默认设置读取失败/)
  assert.match(textOf(modal.tree), /手动选择/)

  // Starting untouched omits both overrides, so the backend settings-page
  // configuration is what actually runs — now matching what is shown.
  // (The tick selection survives every cancel below, so tick only once.)
  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(generateCalls().length, 1)
  assert.equal('modelOverride' in generateCalls()[0].payload, false, 'untouched model omits the override')
  assert.equal('reasoningEffortOverride' in generateCalls()[0].payload, false, 'untouched effort omits the override')

  // Cancelling back to select keeps the failed-load display, even though a
  // fresh getSettings would now succeed: this run must not reseed, and the
  // untouched fields keep omitting their overrides.
  findButton(modal.tree, '取消生成').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(settingsCalls, 1, 'settings are not re-read after a recorded load failure within this run')
  assert.equal(ov.tree.props.compactState.phase, 'select')
  assert.equal(ov.tree.props.compactState.settingsLoadFailed, true)
  assert.equal(ov.tree.props.compactState.modelOverride, null)
  assert.equal(findSelect(modal.tree, '模型').props.value, settingsDefaultModelOption.props.value)
  assert.equal(findSelect(modal.tree, '思考努力程度').props.value, settingsDefaultEffortOption.props.value)

  // Manually changing only the effort makes it explicit while the model
  // still defers to the settings page.
  findSelect(modal.tree, '思考努力程度').props.onChange({ target: { value: 'low' } })
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.modelOverride, null)
  assert.equal(ov.tree.props.compactState.reasoningEffortOverride, 'low')
  assert.equal(ov.tree.props.compactState.settingsLoadFailed, true, 'model is still uninitialized, so the failure marker remains')
  assert.equal(findSelect(modal.tree, '模型').props.value, settingsDefaultModelOption.props.value)
  assert.equal(findSelect(modal.tree, '思考努力程度').props.value, 'low')
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(generateCalls().length, 2)
  assert.equal('modelOverride' in generateCalls()[1].payload, false, 'model still defers to the settings page')
  assert.equal(generateCalls()[1].payload.reasoningEffortOverride, 'low')

  // Cancelling and explicitly picking "follow current session" sends a real
  // follow override (never a fall back to the settings-page model).
  findButton(modal.tree, '取消生成').props.onClick()
  ;({ ov, modal } = await settleDialog())
  findSelect(modal.tree, '模型').props.onChange({ target: { value: JSON.stringify(['', '']) } })
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.modelOverride.mode, 'follow')
  assert.equal(ov.tree.props.compactState.reasoningEffortOverride, 'low', 'explicit effort survives the model pick')
  assert.equal(ov.tree.props.compactState.settingsLoadFailed, false, 'both fields explicit clears the failure marker')
  assert.equal(findSelect(modal.tree, '模型').props.value, JSON.stringify(['', '']))
  assert.equal(optionByLabel(findSelect(modal.tree, '模型'), '沿用设置页默认'), undefined)
  assert.equal(optionByLabel(findSelect(modal.tree, '思考努力程度'), '沿用设置页默认'), undefined)
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(generateCalls().length, 3)
  assert.deepEqual(
    { mode: generateCalls()[2].payload.modelOverride.mode },
    { mode: 'follow' },
  )
  assert.equal(generateCalls()[2].payload.reasoningEffortOverride, 'low')
})

test('preview expiry re-locks model seeding until the refetch settles', async () => {
  const catalog = {
    groups: [{
      id: 'p1', name: 'Provider One',
      models: [{ id: 'reasoning-m', name: 'Reasoning', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }],
    }],
    failures: [],
  }
  const settingsValue = {
    compressionProvider: 'p1', compressionModel: 'reasoning-m', compressionReasoningEffort: 'high',
    compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
    enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
  }
  let settingsCalls = 0
  let releaseSecondSettings
  const secondSettingsGate = new Promise(r => { releaseSecondSettings = r })
  const readyPreview = {
    previewId: 'pv-expire', status: 'ready', completedCount: 1, totalCount: 1,
    succeededCount: 1, failedCount: 0,
    groups: [{
      id: 'g1', label: '1', status: 'success', stale: false,
      beforeTokens: 200, afterTokens: 40, beforeContent: 'BEFORE', afterContent: 'AFTER',
      generator: { provider: 'p1', model: 'reasoning-m' }, reasoningEffort: 'high',
    }],
  }
  const h = createClientHarness(method => {
    if (method === 'getSettings') {
      settingsCalls += 1
      if (settingsCalls === 1) return ok({ ...settingsValue })
      return secondSettingsGate.then(() => ok({ ...settingsValue }))
    }
    if (method === 'listModels') return ok(catalog)
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    if (method === 'compactGenerate') return ok(readyPreview)
    if (method === 'compactProgress') return { ok: false, error: { code: 'PREVIEW_NOT_FOUND', message: 'gone' } }
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-expire', useProjection: () => 'slim-standard' }
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  const findButton = (tree, text) => collectNodes(tree).find(n => n.tag === 'button' && textOf(n) === text)
  async function settleDialog() {
    let ov = await h.settle('ov-expire', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-expire', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-expire', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-expire', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-expire', Overlay, props)
    return { ov, modal }
  }

  await h.settle('ov-expire', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-expire' })
  let { ov, modal } = await settleDialog()
  assert.ok(modal)
  assert.equal(findSelect(modal.tree, '模型').props.disabled, false, 'seeded pickers start enabled')
  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.ok(['preview', 'select'].includes(ov.tree.props.compactState.phase), `dialog must have left select after generation (phase=${ov.tree.props.compactState.phase})`)
  // Fire timers: the preview-phase refresh polls compactProgress, which now
  // reports the preview gone; the dialog returns to select and re-runs the
  // settings seed load.
  await h.fireAllTimers()
  ;({ ov, modal } = await settleDialog())
  await h.settle('modal-expire', ov.tree.tag, ov.tree.props)
  assert.equal(ov.tree.props.compactState.phase, 'select')
  assert.ok(h.calls.some(c => c.method === 'compactProgress'), 'expiry path must have polled the gone preview')
  assert.equal(findSelect(modal.tree, '模型').props.disabled, true, 'model picker re-locks during the post-expiry refetch')
  assert.equal(findSelect(modal.tree, '思考努力程度').props.disabled, true, 'effort picker re-locks during the post-expiry refetch')
  const startBtn = findButton(modal.tree, '开始压缩')
  assert.ok(startBtn)
  assert.equal(startBtn.props.disabled, true, 'start button re-locks during the post-expiry refetch')

  releaseSecondSettings()
  ;({ ov, modal } = await settleDialog())
  assert.equal(findSelect(modal.tree, '模型').props.disabled, false, 'pickers unlock again once the refetch settles')
  // The start button also needs a selection; expiry cleared the tasks, so
  // reselect the tick before checking the unlock.
  const tick2 = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  assert.ok(tick2, 'ruler tick must render after expiry')
  tick2.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  assert.equal(findButton(modal.tree, '开始压缩').props.disabled, false, 'start unlocks once refetch settles and a task is selected')
})

test('failed preview group still shows its model and reasoning effort; stale group does not', async () => {
  const readyPreview = {
    previewId: 'pv-failed-meta', status: 'ready', completedCount: 3, totalCount: 3,
    succeededCount: 1, failedCount: 1,
    groups: [
      {
        id: 'g-ok', label: '1', status: 'success', stale: false,
        beforeTokens: 200, afterTokens: 40, beforeContent: 'BEFORE OK', afterContent: 'AFTER OK',
        generator: { provider: 'p1', model: 'reasoning-m' }, reasoningEffort: 'high',
      },
      {
        id: 'g-fail', label: '2', status: 'failed', stale: false,
        beforeTokens: 180, afterTokens: null, beforeContent: 'BEFORE FAIL', afterContent: null,
        errorMessage: 'provider exploded',
        generator: { provider: 'p2', model: 'fail-m' }, reasoningEffort: 'low',
      },
      {
        id: 'g-stale', label: '3', status: 'failed', stale: true,
        beforeTokens: 150, afterTokens: null, beforeContent: 'BEFORE STALE', afterContent: null,
        errorMessage: 'history changed',
        generator: { provider: 'p3', model: 'stale-m' }, reasoningEffort: 'max',
      },
    ],
  }
  const h = createClientHarness(method => {
    if (method === 'getSettings') return ok({
      compressionProvider: '', compressionModel: '', compressionReasoningEffort: 'default',
      compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
      enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
    })
    if (method === 'listModels') return ok({ groups: [], failures: [] })
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    if (method === 'compactGenerate') return ok(readyPreview)
    if (method === 'compactProgress') return ok(readyPreview)
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-failed-meta', useProjection: () => 'slim-standard' }
  const findButton = (tree, text) => collectNodes(tree).find(n => n.tag === 'button' && textOf(n) === text)
  async function settleDialog() {
    let ov = await h.settle('ov-fmeta', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-fmeta', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-fmeta', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-fmeta', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-fmeta', Overlay, props)
    return { ov, modal }
  }

  await h.settle('ov-fmeta', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-failed-meta' })
  let { ov, modal } = await settleDialog()
  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.phase, 'preview')
  const text = textOf(modal.tree)
  assert.match(text, /p2 \/ fail-m/, 'failed group shows its generator')
  assert.match(text, /low/, 'failed group shows its reasoning effort')
  assert.doesNotMatch(text, /p3 \/ stale-m/, 'stale group must not show generator meta')
})


test('blank settings with static fallback: dialog seeds the static route instead of follow; settings page warns; explicit follow still works', async () => {
  const catalog = {
    groups: [{
      id: 'static-p', name: 'Static Provider',
      models: [{ id: 'static-m', name: 'Static', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }],
    }],
    failures: [],
  }
  const settingsValue = {
    compressionProvider: '', compressionModel: '', compressionReasoningEffort: 'default',
    compressionMode: 'tools', compressionDelayTurns: 0, hiddenPresetIds: [],
    enableSlimPtc: true, enableSlimStandard: true, useGitBashInFullAccess: false, includeCompactionInUsage: true,
    staticCompressionRoute: { provider: 'static-p', model: 'static-m' },
    hasStaticCompressionRoute: true,
  }
  const runningPreview = {
    previewId: 'pv-static', status: 'running', completedCount: 0, totalCount: 1,
    succeededCount: 0, failedCount: 0,
    groups: [{ id: 'g1', label: '1', status: 'pending', stale: false, beforeTokens: 200, beforeContent: 'BEFORE' }],
  }
  let currentSettings = { ...settingsValue }
  const h = createClientHarness((method, payload) => {
    if (method === 'getSettings') return ok({ ...currentSettings })
    if (method === 'updateSettings') {
      // Mirror the fixed backend: the save response carries the same
      // static-fallback fields as getSettings.
      currentSettings = { ...currentSettings, ...payload }
      return ok({ ...currentSettings })
    }
    if (method === 'listModels') return ok(catalog)
    if (method === 'listPresets') return ok({ presets: [] })
    if (method === 'getShellInfo') return ok({ platform: 'linux', isWindows: false, gitBash: { available: false, path: null } })
    if (method === 'compactInspect') {
      return ok({ items: [{ id: 'turn-1', kind: 'round', startTurn: 1, endTurn: 1, label: '第 1 轮', shortLabel: '1', estimatedMainTokens: 200, coveredByMemory: true, deferred: false, preview: 'p1' }], hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 1 })
    }
    if (method === 'compactGenerate' || method === 'compactProgress') return ok(runningPreview)
    return ok(true)
  })
  const Overlay = h.slots.get('slim-compact-dialog')
  const props = { sessionId: 'sess-static', useProjection: () => 'slim-standard' }
  const findSelect = (tree, label) => collectNodes(tree).find(n => n.tag === 'select' && n.props?.['aria-label'] === label)
  const findButton = (tree, text) => collectNodes(tree).find(n => n.tag === 'button' && textOf(n) === text)
  async function settleDialog() {
    let ov = await h.settle('ov-static', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    let modal = await h.settle('modal-static', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-static', Overlay, props)
    if (!ov.tree) return { ov, modal: null }
    modal = await h.settle('modal-static', ov.tree.tag, ov.tree.props)
    ov = await h.settle('ov-static', Overlay, props)
    return { ov, modal }
  }

  const SettingsComp = h.slotsByKey.get('settings.section:dsh-slim')
  assert.ok(SettingsComp)
  let settingsInst = await h.settle('settings-static', SettingsComp, {})
  const settingsText = textOf(settingsInst.tree)
  assert.match(settingsText, /旧静态配置/, 'settings page must disclose the static fallback')
  assert.match(settingsText, /static-p \/ static-m/)

  // Saving any setting (here the delay input) must not wash the static
  // note away: updateSettings now returns the static-fallback fields, so
  // normalizeClientSettings keeps them instead of resetting to null/false.
  const delayInput = () => collectNodes(settingsInst.tree).find(n => n.tag === 'input')
  delayInput().props.onChange({ target: { value: '1' } })
  settingsInst = await h.settle('settings-static', SettingsComp, {})
  await delayInput().props.onBlur()
  settingsInst = await h.settle('settings-static', SettingsComp, {})
  assert.ok(h.calls.some(c => c.method === 'updateSettings'), 'delay blur must save settings')
  assert.match(textOf(settingsInst.tree), /旧静态配置/, 'static fallback note survives a settings save')
  assert.match(textOf(settingsInst.tree), /static-p \/ static-m/)

  await h.settle('ov-static', Overlay, props)
  h.commandDecorator.ui.run({ sessionId: 'sess-static' })
  let { ov, modal } = await settleDialog()
  assert.ok(modal)
  assert.deepEqual(
    { mode: ov.tree.props.compactState.modelOverride?.mode, provider: ov.tree.props.compactState.modelOverride?.provider, model: ov.tree.props.compactState.modelOverride?.model },
    { mode: 'custom', provider: 'static-p', model: 'static-m' },
  )
  assert.equal(findSelect(modal.tree, '模型').props.value, JSON.stringify(['static-p', 'static-m']))

  const tick = collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-tick-cell')
  tick.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  ;({ ov, modal } = await settleDialog())
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  const firstGenerate = h.calls.filter(c => c.method === 'compactGenerate').at(-1)
  assert.ok(firstGenerate)
  assert.equal(firstGenerate.payload.modelOverride.mode, 'custom')
  assert.equal(firstGenerate.payload.modelOverride.provider, 'static-p')
  assert.equal(firstGenerate.payload.modelOverride.model, 'static-m')

  findButton(modal.tree, '取消生成').props.onClick()
  ;({ ov, modal } = await settleDialog())
  findSelect(modal.tree, '模型').props.onChange({ target: { value: JSON.stringify(['', '']) } })
  ;({ ov, modal } = await settleDialog())
  assert.equal(ov.tree.props.compactState.modelOverride.mode, 'follow')
  findButton(modal.tree, '开始压缩').props.onClick()
  ;({ ov, modal } = await settleDialog())
  const secondGenerate = h.calls.filter(c => c.method === 'compactGenerate').at(-1)
  assert.equal(secondGenerate.payload.modelOverride.mode, 'follow')
})
