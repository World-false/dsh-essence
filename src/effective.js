// The log is an index, not a transcript. An event seq identifies a storage
// slot, not the current position of a replacement. Never fall back to the
// original body when a native message is missing or changed.
import { createHash } from 'node:crypto'
import { buildOperations, isRealUserMessage, isTimeContext, visibleBlocks } from './events.js'

const upstream = new WeakMap()
const cache = new WeakMap()

export function hasNativeSource(session) {
  return upstream.has(session)
}

export function registerNativeSource(session, getter) {
  upstream.set(session, getter)
  return () => {
    if (upstream.get(session) === getter) upstream.delete(session)
  }
}

const TYPES = {
  system: 'system/message', developer: 'developer/message', user: 'user/message',
  assistant: 'assistant/message', tool: 'tool/result',
}
const END_KINDS = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'])
const CANCEL_CAUSES = new Set(['user', 'parent', 'hook', 'disposed', 'legacy'])
const HISTORY_TOOLS = new Set(['read_chat_turn', 'read_tool_call', 'history_turn', 'history_tool'])
export const ORIGINAL_BASIS = 'native-history-v1'
const RETIRED = '[Essence：这次历史查询所依赖的有效历史已更新，请按当前轮次和调用编号重新查询。]'

const messageOf = e => e?.type === 'user/message' ? e.data : e?.data?.message
const callIdOf = m => m?.toolCallId ?? m?.source?.callId
const dialogue = m => m?.role === 'assistant' || m?.role === 'tool' || isRealUserMessage(m)
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b)
const key = (...parts) => JSON.stringify(parts)
const meaningful = blocks => blocks?.some(b => b?.type === 'text' ? Boolean(b.text?.trim()) : Boolean(b))

// Preserve the boundary classification, not free-form diagnostics that may
// quote earlier prompts, model output or tool arguments.
function endStatus(reason = {}) {
  const status = { kind: END_KINDS.has(reason.kind) ? reason.kind : 'unfinished' }
  if (status.kind === 'aborted' && CANCEL_CAUSES.has(reason.reason?.kind)) {
    status.reason = { kind: reason.reason.kind }
  }
  const code = reason.error?.code
  if (status.kind === 'error' && typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) {
    status.error = { code }
  }
  return status
}

function firstDialogueIn(slots, from, through) {
  let low = 0
  let high = slots.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (slots[mid].origin < from) low = mid + 1
    else high = mid
  }
  return slots[low]?.origin <= through ? slots[low] : undefined
}

// DSH exclusively determines membership + order. This map only tracks original
// slot ownership. A late replacement inherits a position, not the turn during
// which it was appended or a turn mentioned among its citations.
function indexSlot(event, turn, slots, dialogueSlots) {
  const { seq, surfaceOp } = event
  if (surfaceOp === 'append') {
    const slot = { origin: seq, through: seq, turn, dialogue: dialogue(messageOf(event)) }
    slots.set(seq, slot)
    if (slot.dialogue) dialogueSlots.push(slot)
  } else if (surfaceOp?.op === 'replace') {
    const from = slots.get(surfaceOp.startSeq)
    const to = slots.get(surfaceOp.endSeq)
    if (!from || !to) return
    const first = firstDialogueIn(dialogueSlots, from.origin, to.through)
    slots.set(seq, {
      origin: from.origin, through: to.through, turn: from.turn ?? first?.turn ?? to.turn,
      dialogue: Boolean(first),
    })
  }
}

function indexLog(events) {
  const bySeq = new Map()
  const slots = new Map()
  const dialogueSlots = []
  const rounds = new Map()
  const calls = []
  const assistantAnchors = new Map()
  const direct = new Map()
  const active = new Map()
  const started = new Map()
  let round
  for (const event of events) {
    const { seq, type, data } = event
    bySeq.set(seq, event)
    if (type === 'turn/start') {
      round = { turn: data.turn, startSeq: seq, endSeq: null, closed: false, endReason: null, events: [], effective: true }
      rounds.set(round.turn, round)
    }
    const turn = round?.turn
    indexSlot(event, turn, slots, dialogueSlots)

    // rc.3 emits an attempt only after the provider stream started, or a
    // message if a prefix was committed. Only the fact of dispatch matters.
    // Don't read or copy a trace frame or private reasoning into the index.
    const recordsDispatch = type === 'assistant/attempt' || (type === 'assistant/message' && event.surfaceOp === 'append')
    if (round && recordsDispatch && data.turn === turn && Number.isSafeInteger(data.step) && data.step > 0) {
      round.dispatched = true
    }

    if (type === 'assistant/message' && event.surfaceOp === 'append') {
      for (const block of data.message.content ?? []) {
        if (block.type === 'tool-call') assistantAnchors.set(key(turn, data.step, block.id), seq)
      }
    } else if (type === 'tool/call' && round) {
      const id = key(turn, data.step, data.callId)
      const call = { event, turn, anchor: assistantAnchors.get(id), results: [], nested: [] }
      calls.push(call)
      direct.set(id, call)
      active.set(key(turn, data.callId), call)
      started.set(seq, call)
    } else if (type === 'tool/result' && event.surfaceOp === 'append') {
      const id = callIdOf(data.message)
      const cited = event.sourceEventSeqs?.map(s => started.get(s)).find(call =>
        call?.turn === turn && call?.event.data.step === data.step && call?.event.data.callId === id)
      const call = cited ?? direct.get(key(turn, data.step, id))
      if (call) {
        call.results.push(event)
        // rc.3 drains nested dispatches before committing the wrapper result.
        const activeKey = key(turn, id)
        if (active.get(activeKey) === call) active.delete(activeKey)
      }
    } else if ((type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') && round) {
      active.get(key(turn, data.rootCallId))?.nested.push(event)
    } else if (type === 'turn/end' && round && round.turn === data.turn) {
      Object.assign(round, { closed: true, endSeq: seq, endReason: endStatus(data.reason) })
      round = undefined
    }
  }
  return { bySeq, slots, rounds, calls }
}

function unique(map, id, value) {
  if (id != null) map.set(id, map.has(id) ? null : value)
}

function makeEntry(raw, slot, message, order) {
  const entry = { seq: raw?.seq, turn: slot?.turn, event: undefined, message, order, originSeq: slot?.origin }
  if (!raw || !slot || !Object.hasOwn(TYPES, message?.role)) return entry
  // Whitelist fields: assistant frames, raw tool meta and errors can contain
  // a second copy of content that a projection just changed.
  const data = message.role === 'user' ? message : { turn: slot.turn, step: raw.data.step, message }
  if (message.role === 'assistant' && raw.data.interrupted) data.interrupted = true
  if (message.role === 'tool' && raw.surfaceOp === 'append' && raw.type === 'tool/result' &&
      raw.data.error && same(message, raw.data.message)) {
    data.error = raw.data.error
  }
  entry.event = { seq: raw.seq, type: TYPES[message.role], surfaceOp: raw.surfaceOp, data, order }
  return entry
}

function mappedEntries(session, index, nodes, incoming) {
  const byId = new Map()
  const byObject = new Map()
  const native = []
  // deriveEventMessage(event) alone is NOT a membership test: even a removed
  // event can still have a perfectly good projection.
  for (const seq of nodes) {
    const raw = index.bySeq.get(seq)
    if (!raw) throw new Error('DSH surface references a missing event')
    const message = session.deriveEventMessage(raw)
    if (!message) continue
    const item = { raw, slot: index.slots.get(seq), message }
    native.push(item)
    unique(byId, message.id, item)
    unique(byObject, message, item)
  }
  if (incoming === undefined) {
    return { entries: native.map(({ raw, slot, message }, i) => makeEntry(raw, slot, message, i)), cacheable: false }
  }
  const matched = incoming.map(m => byObject.get(m) ?? byId.get(m?.id))
  const seen = new Set()
  const ambiguous = new Set()
  for (const hit of matched) {
    if (!hit) continue
    if (seen.has(hit)) ambiguous.add(hit)
    seen.add(hit)
  }
  const cacheable = incoming.every((m, i) => m === matched[i]?.message && Object.isFrozen(m))
  const entries = incoming.map((message, i) => {
    const hit = matched[i]
    // Unknown or ambiguous upstream injections stay in the request but can't
    // authorize reads of historic metadata or masquerade as original dialogue.
    return hit && !ambiguous.has(hit) ? makeEntry(hit.raw, hit.slot, message, i) : makeEntry(undefined, undefined, message, i)
  })
  return { entries, cacheable }
}

function isHistoryLookupResult(event, name) {
  return typeof event.data.meta?.slimHistoryBasis === 'string' || HISTORY_TOOLS.has(name)
}

function collectLookupCutoffSeqs(calls) {
  const cutoffs = new Set()
  for (const call of calls) {
    const name = call.event.data.name
    for (const e of call.nested) {
      if (e.type === 'tool/ptc-dispatch' && isHistoryLookupResult(e, e.data.name)) {
        cutoffs.add(e.seq)
      }
    }
    for (const raw of call.results) {
      if (isHistoryLookupResult(raw, name)) {
        cutoffs.add(raw.seq)
      }
    }
  }
  return cutoffs
}

// Durable provenance for our own tool's returned pages. A lookup at result seq
// S could only observe effective history with raw.seq < S, so later retractions
// or replacements strictly after S do not invalidate earlier lookups. Ordinary
// appends add nothing to this fingerprint; any edit, retraction, replacement or
// reorder within the prefix before S conservatively expires that lookup and any
// later dependent lookup. No matching of words inside the results.
function computeLookupBases(events, byOrigin, cutoffSeqs) {
  let hash
  const write = v => { (hash ??= createHash('sha256')).update(JSON.stringify(v)).update('\n') }
  const bases = new Map()
  let priorOrder = -1
  for (const raw of events) {
    if (cutoffSeqs.has(raw.seq)) {
      bases.set(raw.seq, hash ? hash.copy().digest('hex') : ORIGINAL_BASIS)
    }
    if (raw.surfaceOp !== 'append') continue
    const before = messageOf(raw)
    const entry = byOrigin.get(raw.seq)
    const after = entry?.message
    if (!dialogue(before) && !dialogue(after) && !entry?.event?.replacesDialogue) continue
    if (before?.role === 'assistant' && before.content?.length === 0 && !after) continue
    if (!after || raw.seq !== entry.seq || !same(before, after)) write([raw.seq, entry?.seq, after])
    if (entry) {
      if (entry.order < priorOrder) write(['order', raw.seq, entry.seq, entry.order])
      else priorOrder = entry.order
    }
  }
  const current = hash ? hash.digest('hex') : ORIGINAL_BASIS
  return { current, bases }
}

function isHistoryLookupError(event) {
  if (event?.type === 'tool/ptc-dispatch') return event.data?.isError === true
  if (event?.type === 'tool/result') return event.data?.message?.isError === true
  return false
}

function wasLookupRetired(event, name, basis) {
  const stamp = event.data.meta?.slimHistoryBasis
  if (typeof stamp !== 'string' && isHistoryLookupError(event)) return false
  return isHistoryLookupResult(event, name) && (stamp ?? ORIGINAL_BASIS) !== basis
}

function hideResult(entry) {
  const message = { ...entry.message, content: [{ type: 'text', text: RETIRED }] }
  entry.message = message
  entry.event.data = { turn: entry.turn, step: entry.event.data.step, message }
}

function appendNested(call, round, order) {
  const family = new Map([[call.event.data.callId, call.event.seq]])
  const running = new Set([call.event.data.callId])
  for (const { type, seq, data } of call.nested) {
    const { rootCallId, parentCallId, subCallId, name, arguments: params, isError, content, error } = data
    const parentSeq = family.get(parentCallId)
    if (parentSeq === undefined || !running.has(parentCallId)) continue
    if (type === 'tool/ptc-dispatch-start') {
      if (family.has(subCallId)) continue
      family.set(subCallId, seq)
      running.add(subCallId)
      round.events.push({ type, seq, order, operationSeq: seq, parentOperationSeq: parentSeq,
        data: { rootCallId, parentCallId, subCallId, name, arguments: params } })
    } else if (running.delete(subCallId)) {
      round.events.push({ type, seq, order, operationSeq: family.get(subCallId),
        data: { rootCallId, parentCallId, subCallId, name, isError, content, ...(error && { error }) } })
    }
  }
}

// Raw nested details need an unchanged effective root invocation and, if
// committed, an unchanged root result. Missing or ambiguous roots grant no
// access. The result of an expired Slim lookup (or wrapper) isn't evidence.
function connectTools(index, byOrigin, lookupBases) {
  const basisFor = seq => lookupBases.bases.get(seq) ?? lookupBases.current
  for (const call of index.calls) {
    const { event: start, anchor, turn } = call
    const { callId, name, step } = start.data
    const parent = byOrigin.get(anchor)
    const blocks = parent?.message?.role === 'assistant'
      ? parent.message.content.filter(b => b.type === 'tool-call' && b.id === callId) : []
    const invoked = blocks.length === 1 ? blocks[0] : undefined
    const staleChild = call.nested.some(e => e.type === 'tool/ptc-dispatch' && wasLookupRetired(e, e.data.name, basisFor(e.seq)))
    let allowNested = invoked && !staleChild && parent.seq === anchor &&
      name === invoked.name && same(start.data.arguments, invoked.arguments)
    let hasResult = false
    for (const raw of call.results) {
      const entry = byOrigin.get(raw.seq)
      if (entry?.event?.type !== 'tool/result' || callIdOf(entry.message) !== callId) {
        allowNested = false
        continue
      }
      hasResult = true
      if (entry.seq !== raw.seq || !same(entry.message, raw.data.message)) allowNested = false
      // Native result rewrites retain the same result identity. Even a newly
      // projected image/paragraph may coexist with old lookup text.
      if (staleChild || wasLookupRetired(raw, name, basisFor(raw.seq))) {
        hideResult(entry)
        allowNested = false
      }
      if (invoked) entry.event.operationSeq = start.seq
    }
    if (!invoked) continue
    const order = parent.order + 0.5
    const round = index.rounds.get(turn)
    round.events.push({ type: 'tool/call', seq: start.seq, order, operationSeq: start.seq,
      data: { turn, step, callId, name: invoked.name, arguments: invoked.arguments },
      hiddenResult: Boolean(call.results.length && !hasResult) })
    if (allowNested) appendNested(call, round, order)
  }
}

function keepRound(round) {
  if (!round.closed || round.operations.records.length) return true
  const hasReply = round.events.some(e => e.type === 'assistant/message' && meaningful(visibleBlocks(e.data.message.content)))
  if (hasReply) return true
  const users = round.events.filter(e => e.type === 'user/message' && isRealUserMessage(e.data) && meaningful(e.data.content))
  if (round.endReason?.kind === 'aborted' || round.endReason?.kind === 'interrupted') {
    return users.length > 1 || (users.length > 0 && round.dispatched)
  }
  // A replacement consisting solely of plugin context stays in the native
  // request. It does not by itself constitute a user turn to remember.
  return users.length > 0
}

/** Native request order plus a narrower, provenance-checked index for Slim. */
export function captureEffective(session, programToolName = 'run_code', nativeMessages) {
  // Always consult a registered upstream. Foreign wrappers may change their
  // output with no intervening append, including a change of order or content.
  const getter = upstream.get(session)
  const incoming = nativeMessages !== undefined ? nativeMessages : getter?.()
  if ((getter || incoming !== undefined) && !Array.isArray(incoming)) throw new Error('DSH native messages are unavailable')
  const nodes = session?.surface?.nodes
  if (!nodes || typeof session.deriveEventMessage !== 'function') {
    throw new Error('Essence 不能读取当前 DSH 的有效历史；不回退到原始会话日志。')
  }
  const events = session.snapshotEvents()
  const generation = session.surface.contentGeneration
  const previous = cache.get(session)
  if (previous && previous.events === events && previous.generation === generation && previous.programToolName === programToolName &&
      incoming?.length === previous.inputs.length && incoming.every((m, i) => m === previous.inputs[i])) {
    return previous.view
  }

  const index = indexLog(events)
  const { entries, cacheable } = mappedEntries(session, index, nodes, incoming)
  const byOrigin = new Map()
  for (const entry of entries) {
    if (!entry.event) continue
    byOrigin.set(entry.originSeq, entry)
    if (entry.event.type === 'user/message' && !isRealUserMessage(entry.message) && !isTimeContext(entry.message) &&
        index.slots.get(entry.seq)?.dialogue) {
      entry.event.replacesDialogue = true
    }
    index.rounds.get(entry.turn)?.events.push(entry.event)
  }
  const lookupBases = computeLookupBases(events, byOrigin, collectLookupCutoffSeqs(index.calls))
  connectTools(index, byOrigin, lookupBases)

  const rounds = []
  for (const round of index.rounds.values()) {
    round.events.sort((a, b) => a.order - b.order || a.seq - b.seq)
    round.operations = buildOperations(round, programToolName)
    if (keepRound(round)) rounds.push(round)
  }
  const transcript = {
    rounds, closedRounds: rounds.filter(r => r.closed), openRound: rounds.find(r => !r.closed) ?? null,
    byTurn: new Map(rounds.map(r => [r.turn, r])), entries, lookupBasis: lookupBases.current,
  }
  const view = { events, entries, transcript }
  // rc.3 guarantees a deeply frozen, identity-stable full snapshot. Only cache
  // when the input objects are those immutable native messages; mutable or
  // unknown wrapper outputs can change in place without any observable event.
  if (cacheable && Object.isFrozen(events) && Number.isSafeInteger(generation)) {
    cache.set(session, { events, generation, programToolName, inputs: [...incoming], view })
  } else {
    cache.delete(session)
  }
  return view
}

export function effectiveTranscript(session, programToolName) {
  return captureEffective(session, programToolName).transcript
}
