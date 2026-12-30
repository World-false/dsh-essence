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

// Minimal React + window/document environment (modeled on client-fixes.test.mjs)
// extended with focus tracking: mock elements record focus() into
// document.activeElement, tick callback refs and the dialog object ref are
// attached after each render, and the focusable list mirrors DOM order.
function createClientHarness(rpcImpl, { mockRulerRect = null, mockTickCells = null, lang = 'zh' } = {}) {
  const slots = new Map()
  const slotsByKey = new Map()
  const listeners = new Map()
  const timers = new Map()
  let nextTimer = 0
  let bundle, messages, plugin = null
  let currentInstance = null
  const instances = new Map()
  const t = (key, values = {}) => (messages?.[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name])

  const docElements = new Set()
  const fakeDocument = {
    activeElement: null,
    body: {},
    contains(el) { return docElements.has(el) },
  }
  function makeMockEl(label) {
    const el = { __label: label, disabled: false, tabIndex: undefined, focus() { fakeDocument.activeElement = el } }
    docElements.add(el)
    return el
  }
  const triggerEl = makeMockEl('trigger')
  fakeDocument.activeElement = triggerEl

  function getOrCreateInstance(id, component) {
    let inst = instances.get(id)
    if (!inst || inst.component !== component) {
      if (inst) unmountInstance(id)
      inst = {
        id, component, hooks: [], index: 0, dirty: true, effects: [], tree: null, props: {},
        unmounted: false, setStateCallsAfterUnmount: 0, tickEls: new Map(), focusables: null, dialogEl: null,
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
    document: fakeDocument,
    AbortController,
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

  plugin = bundle.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  plugin.apply({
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

  function attachMocks(inst) {
    const nodes = collectNodes(inst.tree)
    if (mockRulerRect && mockTickCells) {
      for (const node of nodes) {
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
    const dialogNode = nodes.find(n => n.props?.className === 'slim-cm-dialog')
    if (dialogNode) {
      if (!inst.dialogEl) {
        inst.dialogEl = {
          __label: 'dialog',
          disabled: false,
          focus() { fakeDocument.activeElement = inst.dialogEl },
          querySelectorAll() { return inst.focusables ?? [] },
        }
        docElements.add(inst.dialogEl)
      }
      if (dialogNode.props.ref && typeof dialogNode.props.ref === 'object') {
        dialogNode.props.ref.current = inst.dialogEl
      }
    }
    inst.focusables = []
    for (const node of nodes) {
      const p = node.props ?? {}
      if (p.className === 'slim-cm-tick-cell' && typeof p.ref === 'function') {
        const idx = Number(p['data-index'])
        let el = inst.tickEls.get(idx)
        if (!el) {
          el = makeMockEl('tick-' + idx)
          inst.tickEls.set(idx, el)
        }
        el.tabIndex = p.tabIndex
        p.ref(el)
      }
      const isButton = node.tag === 'button' && !p.disabled
      const isTabbable = typeof p.tabIndex === 'number' && p.tabIndex === 0
      if (isButton || isTabbable) {
        let el = null
        if (p.className === 'slim-cm-tick-cell') el = inst.tickEls.get(Number(p['data-index']))
        else el = makeMockEl(p.className || p['aria-label'] || textOf(node))
        if (el) inst.focusables.push(el)
      }
    }
  }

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
    attachMocks(inst)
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
    t, slots, slotsByKey, calls, timers, instances, bundle, plugin,
    testing: plugin._testing,
    commandDecorator: () => commandDecorator,
    document: fakeDocument, triggerEl,
    renderOnce, flushEffects, settle, unmountInstance, dispatchWindow, fireNextTimer, fireAllTimers,
  }
}

const rulerItems = n => Array.from({ length: n }, (_, i) => ({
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
const mockTickCells = Array.from({ length: 5 }, (_, idx) => ({
  getAttribute: name => name === 'data-index' ? String(idx) : null,
  getBoundingClientRect: () => ({ left: 100 + idx * 60, right: 160 + idx * 60, top: 200, bottom: 294 }),
}))

function readySnapshot(previewId) {
  return {
    previewId,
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
}

function runningSnapshot(previewId) {
  return {
    previewId,
    status: 'running',
    completedCount: 0,
    totalCount: 1,
    succeededCount: 0,
    failedCount: 0,
    groups: [{
      id: 'g1', label: '1', status: 'running', stale: false,
      beforeTokens: 200, afterTokens: null, savedTokens: null,
    }],
  }
}

async function settleDialog(h, Overlay, sessionId) {
  const props = { sessionId, useProjection: () => 'slim-standard' }
  let ov = null, modal = null
  for (let i = 0; i < 6; i++) {
    ov = await h.settle('overlay', Overlay, props)
    if (!ov?.tree?.props?.compactState) {
      modal = h.instances.get('modal:' + sessionId) ?? null
      break
    }
    modal = await h.settle('modal:' + sessionId, ov.tree.tag, ov.tree.props)
  }
  return { overlay: ov, modal, props }
}

function openDialog(h, sessionId) {
  h.commandDecorator().ui.run({ sessionId })
}

const getTicks = modal => collectNodes(modal.tree).filter(n => n.props?.className === 'slim-cm-tick-cell')
const selectedIndices = modal => getTicks(modal)
  .filter(n => n.props['data-selected'] === 'true')
  .map(n => n.props['data-index'])
const chipCount = modal => collectNodes(modal.tree).filter(n => n.props?.className === 'slim-cm-task-chip').length
function findButton(modal, pred) {
  const node = collectNodes(modal.tree).find(n => n.tag === 'button' && pred(n))
  assert.ok(node, 'expected button not found')
  return node
}
function backdropNodeOf(modal) {
  return collectNodes(modal.tree).find(n => n.props?.className === 'slim-cm-backdrop')
}
function directBackdropClick(modal) {
  const b = backdropNodeOf(modal)
  assert.ok(b, 'backdrop not found')
  b.props.onPointerDown({ target: b, currentTarget: b })
  b.props.onPointerUp({ target: b, currentTarget: b })
  b.props.onClick({ target: b, currentTarget: b })
}
async function clickTick(h, Overlay, sessionId, idx, pointerId = 1) {
  let { modal } = await settleDialog(h, Overlay, sessionId)
  getTicks(modal)[idx].props.onPointerDown({ button: 0, clientX: 130, clientY: 240, pointerId, preventDefault() {} })
  await settleDialog(h, Overlay, sessionId)
  h.dispatchWindow('pointerup', { clientX: 130, pointerId })
  return settleDialog(h, Overlay, sessionId)
}

test('batch5 #4: drag released on backdrop keeps dialog & selection; direct backdrop press closes; press inside dialog does not', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-b4'

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)
  assert.ok(modal?.tree, 'dialog should render')

  // Drag tick 0 -> tick 2, releasing over the backdrop.
  getTicks(modal)[0].props.onPointerDown({ button: 0, clientX: 130, clientY: 240, pointerId: 1, preventDefault() {} })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  h.dispatchWindow('pointermove', { clientX: 250, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  h.dispatchWindow('pointerup', { clientX: 250, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [0, 1, 2], 'drag should commit ticks 0..2')

  // Browser dispatches the trailing click to the common ancestor (backdrop).
  const backdrop = backdropNodeOf(modal)
  backdrop.props.onPointerUp({ target: backdrop, currentTarget: backdrop })
  backdrop.props.onClick({ target: backdrop, currentTarget: backdrop })
  const afterDragClick = await settleDialog(h, Overlay, sid)
  assert.equal(afterDragClick.overlay.tree?.props?.compactState?.open, true, 'drag released on backdrop must not close the dialog')
  assert.deepEqual(selectedIndices(afterDragClick.modal), [0, 1, 2], 'committed selection must survive the backdrop click')

  // Press that started inside the dialog, released on backdrop: no close either.
  const b2 = backdropNodeOf(afterDragClick.modal)
  const dialogNode = collectNodes(afterDragClick.modal.tree).find(n => n.props?.className === 'slim-cm-dialog')
  b2.props.onPointerDown({ target: dialogNode, currentTarget: b2 })
  b2.props.onPointerUp({ target: b2, currentTarget: b2 })
  b2.props.onClick({ target: b2, currentTarget: b2 })
  const afterInsidePress = await settleDialog(h, Overlay, sid)
  assert.equal(afterInsidePress.overlay.tree?.props?.compactState?.open, true, 'press inside dialog must not close via backdrop click')

  // Direct press+release+click on the backdrop itself still closes (minimizes/resets in select phase).
  directBackdropClick(afterInsidePress.modal)
  const closed = await settleDialog(h, Overlay, sid)
  assert.equal(closed.overlay.tree?.props?.compactState?.open ?? false, false, 'direct backdrop click must close the dialog')
})

test('batch5 #16: a second finger cannot hijack, move or end the first finger drag', async () => {
  const { dragPointerMatches, advanceDragOnPointerEnter } = (() => {
    const h0 = createClientHarness(method => ok(null))
    return h0.testing
  })()
  assert.equal(dragPointerMatches({ pointerId: 1 }, 2), false)
  assert.equal(dragPointerMatches({ pointerId: 1 }, 1), true)
  assert.equal(dragPointerMatches({ pointerId: null }, 5), true, 'synthetic events without pointerId keep legacy behavior')
  assert.equal(dragPointerMatches({ pointerId: 1 }, undefined), true, 'events without pointerId keep legacy behavior')
  assert.equal(dragPointerMatches(null, 1), false)
  const entered = advanceDragOnPointerEnter(
    { anchorIdx: 0, currentIdx: 0, anchorClientX: 100, hasDragged: true, pointerId: 1 }, 3, 400, 2)
  assert.equal(entered.currentIdx, 0, 'pointerenter from another finger must not advance the drag')
  const enteredOk = advanceDragOnPointerEnter(
    { anchorIdx: 0, currentIdx: 0, anchorClientX: 100, hasDragged: true, pointerId: 1 }, 3, 400, 1)
  assert.equal(enteredOk.currentIdx, 3)

  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-b16'

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)

  // First finger starts drag at tick 0.
  getTicks(modal)[0].props.onPointerDown({ button: 0, clientX: 130, clientY: 240, pointerId: 1, preventDefault() {} })
  ;({ modal } = await settleDialog(h, Overlay, sid))

  // Second finger presses tick 2, moves, enters tick 3, lifts: all ignored.
  getTicks(modal)[2].props.onPointerDown({ button: 0, clientX: 250, clientY: 240, pointerId: 2, preventDefault() {} })
  h.dispatchWindow('pointermove', { clientX: 370, pointerId: 2 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  getTicks(modal)[3].props.onPointerEnter({ clientX: 370, pointerId: 2 })
  h.dispatchWindow('pointerup', { clientX: 370, pointerId: 2 })

  // First finger keeps dragging to tick 2; a stray cancel from finger 2 is ignored.
  h.dispatchWindow('pointermove', { clientX: 250, pointerId: 1 })
  h.dispatchWindow('pointercancel', { pointerId: 2 })
  h.dispatchWindow('pointermove', { clientX: 250, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  h.dispatchWindow('pointerup', { clientX: 250, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))

  assert.deepEqual(selectedIndices(modal), [0, 1, 2], 'first finger drag 0->2 must commit despite second finger interference')
  assert.equal(h.testing.getCompactState(sid).open, true, 'dialog stays open')
})

test('batch5 #9: re-invoking /compact while open preserves generating/preview; minimized restores; orphan reset discards first', async () => {
  const items = rulerItems(5)
  const h = createClientHarness((method, payload) => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    if (method === 'compactGenerate') {
      return ok(payload.sessionId === 'sess9-prev' ? readySnapshot('pv-prev') : runningSnapshot('pv-gen'))
    }
    if (method === 'compactProgress') {
      return ok(payload.previewId === 'pv-prev' ? readySnapshot('pv-prev') : runningSnapshot('pv-gen'))
    }
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess9-gen'

  openDialog(h, sid)
  let r = await clickTick(h, Overlay, sid, 0)
  findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-primary') && !n.props.className.includes('commit')).props.onClick()
  r = await settleDialog(h, Overlay, sid)
  let st = h.testing.getCompactState(sid)
  assert.equal(st.phase, 'generating')
  assert.equal(st.previewId, 'pv-gen')
  assert.equal(st.tasks.length, 1)
  const seqBefore = st.launchSeq
  const nonceBefore = st.focusNonce || 0
  const cancelsBefore = h.calls.filter(c => c.method === 'compactCancel' || c.method === 'compactDiscard').length

  // /compact again while generating in the open dialog: nothing is reset.
  openDialog(h, sid)
  r = await settleDialog(h, Overlay, sid)
  st = h.testing.getCompactState(sid)
  assert.equal(st.open, true)
  assert.equal(st.phase, 'generating', 're-open must not reset the generating phase')
  assert.equal(st.previewId, 'pv-gen', 're-open must not drop the previewId')
  assert.equal(st.tasks.length, 1, 're-open must keep the selection')
  assert.equal(st.launchSeq, seqBefore, 're-open must not bump launchSeq')
  assert.equal((st.focusNonce || 0), nonceBefore + 1, 're-open only asks to refocus')
  assert.equal(h.calls.filter(c => c.method === 'compactCancel' || c.method === 'compactDiscard').length, cancelsBefore,
    're-open must not cancel/discard the running generation')

  // Minimize during generation, then /compact restores the same run.
  findButton(r.modal, n => n.props.className === 'slim-cm-close').props.onClick()
  r = await settleDialog(h, Overlay, sid)
  st = h.testing.getCompactState(sid)
  assert.equal(st.open, false)
  assert.equal(st.minimized, true)
  openDialog(h, sid)
  r = await settleDialog(h, Overlay, sid)
  st = h.testing.getCompactState(sid)
  assert.equal(st.open, true, 'minimized generating state restores')
  assert.equal(st.phase, 'generating')
  assert.equal(st.previewId, 'pv-gen')

  // Preview phase: re-invoking /compact keeps the preview untouched.
  const sidPrev = 'sess9-prev'
  openDialog(h, sidPrev)
  r = await clickTick(h, Overlay, sidPrev, 1)
  findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-primary') && !n.props.className.includes('commit')).props.onClick()
  r = await settleDialog(h, Overlay, sidPrev)
  st = h.testing.getCompactState(sidPrev)
  assert.equal(st.phase, 'preview')
  assert.equal(st.previewId, 'pv-prev')
  openDialog(h, sidPrev)
  r = await settleDialog(h, Overlay, sidPrev)
  st = h.testing.getCompactState(sidPrev)
  assert.equal(st.phase, 'preview', 're-open in preview must not reset')
  assert.equal(st.previewId, 'pv-prev')

  // Defensive path: a closed, non-restorable state that still carries a
  // previewId must be cancelled/discarded before the fresh launch resets it.
  const orphan = h.testing.getCompactState(sidPrev)
  orphan.open = false
  orphan.minimized = false
  orphan.phase = 'preview'
  orphan.previewId = 'pv-orphan'
  openDialog(h, sidPrev)
  r = await settleDialog(h, Overlay, sidPrev)
  const discardCalls = h.calls.filter(c => c.method === 'compactDiscard' && c.payload.previewId === 'pv-orphan')
  assert.equal(discardCalls.length, 1, 'resetting a state with previewId must discard the backend preview first')
  st = h.testing.getCompactState(sidPrev)
  assert.equal(st.open, true)
  assert.equal(st.phase, 'select')
  assert.equal(st.previewId, null)
})

test('batch5 #17: WaitNotice retries after a transient RPC failure and stops after bounded consecutive failures', async () => {
  const waitProps = {
    sessionId: 'sess-wait17',
    useSession: sel => sel({ running: true }),
    useProjection: key => (key === 'agentPreset' ? 'slim' : [{ turn: 2, prompt: '' }]),
  }

  // Transient failure, then recovery.
  let calls1 = 0
  const h1 = createClientHarness(async () => {
    calls1 += 1
    if (calls1 === 1) throw new Error('transient rpc failure')
    return ok(true)
  })
  const WaitNotice1 = h1.slots.get('slim-wait')
  let inst = await h1.settle('wait', WaitNotice1, waitProps)
  assert.equal(textOf(inst.tree).trim(), '')
  inst = await h1.fireNextTimer('wait', WaitNotice1, waitProps)
  assert.equal(calls1, 1)
  assert.equal(textOf(inst.tree).trim(), '', 'notice hidden right after the transient failure')
  assert.ok(h1.timers.size > 0, 'a retry must be scheduled after a transient failure')
  inst = await h1.fireNextTimer('wait', WaitNotice1, waitProps)
  assert.equal(calls1, 2)
  assert.ok(textOf(inst.tree).includes(h1.t('wait.label')), 'waiting notice reappears after recovery')

  // Persistent failure: exactly 5 attempts, then polling stops.
  const h2 = createClientHarness(async () => { throw new Error('rpc down') })
  const WaitNotice2 = h2.slots.get('slim-wait')
  const props2 = { ...waitProps, sessionId: 'sess-wait17b' }
  await h2.settle('wait', WaitNotice2, props2)
  for (let i = 0; i < 10 && h2.timers.size > 0; i++) {
    await h2.fireNextTimer('wait', WaitNotice2, props2)
  }
  const waitingCalls = h2.calls.filter(c => c.method === 'waiting').length
  assert.equal(waitingCalls, 5, 'persistent failures stop after the bounded retry count')
  assert.equal(h2.timers.size, 0, 'no timer remains scheduled after giving up')
})

test('batch5 #18a: reads do not grow the state table; idle close/discard drops entries; generating survives session switch', async () => {
  const items = rulerItems(5)
  const h = createClientHarness((method, payload) => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    if (method === 'compactGenerate') {
      return ok(payload.sessionId === 'sess18-disc' ? readySnapshot('pv-d') : runningSnapshot('pv-g'))
    }
    if (method === 'compactProgress') {
      return ok(payload.previewId === 'pv-d' ? readySnapshot('pv-d') : runningSnapshot('pv-g'))
    }
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')

  assert.equal(h.testing.compactSessionStateSize(), 0)
  for (let i = 0; i < 50; i++) h.testing.getCompactState('unused-' + i)
  assert.equal(h.testing.compactSessionStateSize(), 0, 'reading unused sessions must not allocate table entries')
  assert.equal(h.testing.hasCompactSessionState('unused-0'), false)

  // Closing an empty select dialog drops the entry.
  const sidEmpty = 'sess18-empty'
  openDialog(h, sidEmpty)
  let r = await settleDialog(h, Overlay, sidEmpty)
  assert.equal(h.testing.hasCompactSessionState(sidEmpty), true, 'open dialog stores state')
  directBackdropClick(r.modal)
  r = await settleDialog(h, Overlay, sidEmpty)
  assert.equal(h.testing.hasCompactSessionState(sidEmpty), false, 'closing an empty dialog drops the entry')

  // Discarding a preview drops the entry and discards server-side.
  const sidDisc = 'sess18-disc'
  openDialog(h, sidDisc)
  r = await clickTick(h, Overlay, sidDisc, 0)
  findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-primary') && !n.props.className.includes('commit')).props.onClick()
  r = await settleDialog(h, Overlay, sidDisc)
  assert.equal(h.testing.getCompactState(sidDisc).phase, 'preview')
  findButton(r.modal, n => textOf(n).includes(h.t('compact.discardAll'))).props.onClick()
  r = await settleDialog(h, Overlay, sidDisc)
  assert.equal(h.testing.hasCompactSessionState(sidDisc), false, 'discarded preview drops the entry')
  assert.ok(h.calls.some(c => c.method === 'compactDiscard' && c.payload.previewId === 'pv-d'))

  // Generating session switched away and back: entry (and previewId) retained.
  const sidGen = 'sess18-gen'
  openDialog(h, sidGen)
  r = await clickTick(h, Overlay, sidGen, 0)
  findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-primary') && !n.props.className.includes('commit')).props.onClick()
  r = await settleDialog(h, Overlay, sidGen)
  assert.equal(h.testing.getCompactState(sidGen).phase, 'generating')
  // Switch the overlay to another (closed) session.
  await h.settle('overlay', Overlay, { sessionId: sidEmpty, useProjection: () => 'slim-standard' })
  assert.equal(h.testing.hasCompactSessionState(sidGen), true, 'generating state retained while switched away')
  openDialog(h, sidGen)
  r = await settleDialog(h, Overlay, sidGen)
  assert.equal(h.testing.getCompactState(sidGen).previewId, 'pv-g', 'generating run restored after switching back')
})

test('batch5 #18b: minimized preview survives a session switch; successful commit drops the entry', async () => {
  const items = rulerItems(5)
  const h = createClientHarness((method, payload) => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    if (method === 'compactGenerate') return ok(readySnapshot('pv-c'))
    if (method === 'compactProgress') return ok(readySnapshot('pv-c'))
    if (method === 'compactCommit') return ok({ committed: true })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess18-commit'

  openDialog(h, sid)
  let r = await clickTick(h, Overlay, sid, 0)
  findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-primary') && !n.props.className.includes('commit')).props.onClick()
  r = await settleDialog(h, Overlay, sid)
  assert.equal(h.testing.getCompactState(sid).phase, 'preview')

  // Minimize the preview and switch away: the entry must be retained.
  findButton(r.modal, n => n.props.className === 'slim-cm-close').props.onClick()
  r = await settleDialog(h, Overlay, sid)
  assert.equal(h.testing.getCompactState(sid).minimized, true)
  // Real React unmounts the modal while minimized; simulate that here.
  h.unmountInstance('modal:' + sid)
  await h.settle('overlay', Overlay, { sessionId: 'sess18-other', useProjection: () => 'slim-standard' })
  assert.equal(h.testing.hasCompactSessionState(sid), true, 'minimized preview retained while switched away')

  // Restore and commit; afterwards the entry is dropped.
  openDialog(h, sid)
  r = await settleDialog(h, Overlay, sid)
  assert.equal(h.testing.getCompactState(sid).previewId, 'pv-c')
  const commitBtn = findButton(r.modal, n => n.props.className?.includes('slim-cm-btn-commit'))
  assert.equal(commitBtn.props.disabled, false, 'commit button enabled once preview is refreshed')
  commitBtn.props.onClick()
  for (let i = 0; i < 6; i++) {
    await h.fireAllTimers()
    r = await settleDialog(h, Overlay, sid)
  }
  assert.equal(h.testing.hasCompactSessionState(sid), false, 'entry dropped after commit completes')
  assert.equal(h.testing.getCompactState(sid).open, false)
  assert.equal(h.testing.getCompactState(sid).previewId, null)
})

test('batch5 #5 keyboard: roving tabIndex, arrows/Home/End move cursor & focus, Enter toggles single, Shift+arrows+Enter commits a range', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-kb'
  const key = (modal, idx, k, extra = {}) => {
    const tick = getTicks(modal)[idx]
    assert.ok(tick, 'tick ' + idx + ' missing')
    assert.equal(typeof tick.props.onKeyDown, 'function', 'tick exposes a keyboard handler')
    tick.props.onKeyDown({ key: k, preventDefault() {}, ...extra })
  }

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)

  const tabbable = () => getTicks(modal).filter(n => n.props.tabIndex === 0).map(n => n.props['data-index'])
  assert.deepEqual(tabbable(), [0], 'exactly the cursor tick is tabbable (roving tabIndex)')
  assert.equal(getTicks(modal)[0].props['data-keyboard-cursor'], 'true')

  // Simulate focus landing on the tabbable tick, then ArrowRight.
  modal.tickEls.get(0).focus()
  key(modal, 0, 'ArrowRight')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(tabbable(), [1], 'cursor moved to tick 1')
  assert.equal(h.document.activeElement, modal.tickEls.get(1), 'DOM focus follows the keyboard cursor')
  assert.match(textOf(modal.tree), /第 2 轮/, 'hover hint follows the keyboard cursor')

  // Enter toggles a single tick on, then off.
  key(modal, 1, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1], 'Enter selects the single tick')
  key(modal, 1, ' ')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [], 'Space toggles the single tick back off')

  // Shift+ArrowRight twice extends a range; Enter commits it as one task.
  key(modal, 1, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 2, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'live keyboard range preview shows 1..3')
  assert.equal(chipCount(modal), 1, 'live keyboard range is a single task')
  key(modal, 3, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  // A plain arrow collapses the keyboard range state; the committed task remains.
  key(modal, 3, 'ArrowRight')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'Enter committed the keyboard range')
  assert.equal(chipCount(modal), 1)
  assert.deepEqual(tabbable(), [4], 'plain arrow moved cursor to tick 4')

  // Home / End jump to the ends.
  key(modal, 4, 'Home')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(tabbable(), [0])
  assert.equal(h.document.activeElement, modal.tickEls.get(0))
  key(modal, 0, 'End')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(tabbable(), [4])
  assert.equal(h.document.activeElement, modal.tickEls.get(4))

  // Enter on a tick inside the committed range removes the whole group (click semantics).
  key(modal, 4, 'ArrowLeft')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 3, 'ArrowLeft')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 2, 'ArrowLeft')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 1, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [], 'Enter inside a range cancels the whole group')
})

test('batch5 #5 focus: open moves focus in, Tab/Shift+Tab wrap inside, re-/compact refocuses, close returns focus', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-focus'

  assert.equal(h.document.activeElement, h.triggerEl)
  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)
  assert.ok(modal.focusables?.length > 1, 'modal exposes focusable elements')
  assert.notEqual(h.document.activeElement, h.triggerEl, 'opening moves focus inside the dialog')
  assert.equal(h.document.activeElement.__label, 'slim-cm-close', 'first focusable element receives focus')

  // Tab from the last focusable wraps to the first.
  const firstLabel = modal.focusables[0].__label
  const lastEl = modal.focusables[modal.focusables.length - 1]
  const lastLabel = lastEl.__label
  lastEl.focus()
  h.dispatchWindow('keydown', { key: 'Tab', shiftKey: false, preventDefault() {} })
  assert.equal(h.document.activeElement.__label, firstLabel, 'Tab on last element wraps to first')

  // Shift+Tab from the first wraps to the last.
  h.dispatchWindow('keydown', { key: 'Tab', shiftKey: true, preventDefault() {} })
  assert.equal(h.document.activeElement.__label, lastLabel, 'Shift+Tab on first element wraps to last')

  // /compact while open pulls focus back inside from outside.
  h.document.activeElement = h.triggerEl
  openDialog(h, sid)
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.equal(h.document.activeElement.__label, firstLabel, 're-invoking /compact refocuses the dialog')

  // Closing returns focus to the element that had it before opening.
  directBackdropClick(modal)
  await settleDialog(h, Overlay, sid)
  h.unmountInstance('modal:' + sid)
  assert.equal(h.document.activeElement, h.triggerEl, 'closing returns focus to the trigger element')
})

test('batch5 #5 iso: keyboard preview ignores pointermove/pointerenter/pointerup and backdrop click still closes', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-kbiso'
  const key = (modal, idx, k, extra = {}) => getTicks(modal)[idx].props.onKeyDown({ key: k, preventDefault() {}, ...extra })

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)
  modal.tickEls.get(0).focus()
  key(modal, 0, 'ArrowRight')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 1, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 2, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'keyboard preview shows 1..3')

  // Bare mouse motion / enter / up during the preview must not hijack it.
  h.dispatchWindow('pointermove', { clientX: 370, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'pointermove must not rewrite the keyboard preview')
  getTicks(modal)[4].props.onPointerEnter({ clientX: 370, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'pointerenter must not rewrite the keyboard preview')
  h.dispatchWindow('pointerup', { clientX: 370, pointerId: 1 })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'pointerup must not commit the keyboard preview')

  // Prove nothing was committed: a plain arrow collapses the preview and no task remains.
  key(modal, 3, 'ArrowRight')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [], 'no task was committed by the stray pointer events')

  // Rebuild a preview, then click the bare backdrop: the window pointerup that
  // precedes the click must not swallow the close.
  key(modal, 4, 'ArrowLeft', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 3, 'ArrowLeft', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [2, 3, 4], 'keyboard preview rebuilt as 2..4')
  const backdrop = backdropNodeOf(modal)
  backdrop.props.onPointerDown({ target: backdrop, currentTarget: backdrop })
  h.dispatchWindow('pointerup', { clientX: 100, pointerId: 1 })
  backdrop.props.onPointerUp({ target: backdrop, currentTarget: backdrop })
  backdrop.props.onClick({ target: backdrop, currentTarget: backdrop })
  const closed = await settleDialog(h, Overlay, sid)
  assert.equal(closed.overlay.tree?.props?.compactState?.open ?? false, false,
    'backdrop click during keyboard preview closes normally (not swallowed as drag end)')
})

test('batch5 #5 iso: mouse click on a tick clears the old keyboard anchor; next Shift+arrow expands from the new tick', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-kbmouse'
  const key = (modal, idx, k, extra = {}) => getTicks(modal)[idx].props.onKeyDown({ key: k, preventDefault() {}, ...extra })

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)
  modal.tickEls.get(0).focus()
  key(modal, 0, 'ArrowRight')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 1, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  key(modal, 2, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [1, 2, 3], 'keyboard preview anchored at tick 1')

  // Mouse takes over: clicking tick 4 commits it alone and forgets the anchor.
  ;({ modal } = await clickTick(h, Overlay, sid, 4))
  assert.deepEqual(selectedIndices(modal), [4], 'mouse click commits tick 4 only; keyboard preview discarded')

  // Shift+Left now expands from tick 4 (new anchor), not from the stale tick 1.
  key(modal, 4, 'ArrowLeft', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [3, 4], 'range expands from the mouse-clicked tick, not the old keyboard anchor')
  key(modal, 3, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [3, 4], 'Enter commits the new-anchor range')
  assert.equal(chipCount(modal), 1)
})

test('batch5 #5 iso: Shift+arrow back to the anchor exits preview mode and Enter toggles the single tick', async () => {
  const items = rulerItems(5)
  const h = createClientHarness(method => {
    if (method === 'compactInspect') return ok({ items, hasMemory: false, memoryEstimatedTokens: 0, totalClosedRounds: 5 })
    return ok(null)
  }, { mockRulerRect, mockTickCells })
  const Overlay = h.slots.get('slim-compact-dialog')
  const sid = 'sess-kbcollapse'
  const key = (modal, idx, k, extra = {}) => getTicks(modal)[idx].props.onKeyDown({ key: k, preventDefault() {}, ...extra })

  openDialog(h, sid)
  let { modal } = await settleDialog(h, Overlay, sid)
  modal.tickEls.get(0).focus()

  key(modal, 0, 'ArrowRight', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [0, 1], 'shift+right previews 0..1')

  key(modal, 1, 'ArrowLeft', { shiftKey: true })
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [], 'collapsing back to the anchor exits preview mode')
  assert.equal(getTicks(modal)[0].props['data-keyboard-cursor'], 'true', 'cursor back on tick 0')

  key(modal, 0, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [0], 'Enter after collapse toggles the single tick on')
  key(modal, 0, 'Enter')
  ;({ modal } = await settleDialog(h, Overlay, sid))
  assert.deepEqual(selectedIndices(modal), [], 'Enter again toggles it back off')
})

test('batch5 #7: SETTINGS_STYLES defines .slim-cv-button with hover and disabled states', () => {
  const start = source.indexOf('const SETTINGS_STYLES')
  const end = source.indexOf('const COMPACT_MODAL_STYLES')
  assert.ok(start > 0 && end > start, 'SETTINGS_STYLES block located')
  const block = source.slice(start, end)
  assert.match(block, /\.slim-cv-button \{/, 'base .slim-cv-button rule present in SETTINGS_STYLES')
  assert.match(block, /\.slim-cv-button:hover/, 'hover rule present')
  assert.match(block, /\.slim-cv-button:disabled/, 'disabled rule present')
})
