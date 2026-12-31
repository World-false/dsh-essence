const HIDDEN_BLOCKS = new Set(['reasoning', 'tool-call', 'tool-addition', 'tool-removal'])

// Native time-context snapshots are hidden from Slim requests in both modes
// and are never treated as user dialogue or foreign dialogue replacements.
export function isTimeContext(message) {
  return message?.role === 'user' && message.source?.kind === 'time-context'
}

export function isRealUserMessage(message) {
  return message?.role === 'user' && message?.source?.kind === 'user'
}

/** Blocks that belong to the user-visible reply (never reasoning or tool protocol). */
export function visibleBlocks(content) {
  return (content ?? []).filter(block => block && !HIDDEN_BLOCKS.has(block.type))
}

export function hasMeaningfulBlocks(blocks) {
  return blocks?.some(block => block?.type === 'text' ? Boolean(block.text?.trim()) : Boolean(block)) ?? false
}

export function hasToolCall(message) {
  return (message?.content ?? []).some(block => block?.type === 'tool-call')
}

export function textOf(message) {
  return (message?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('')
}

export function textOfBlocks(content) {
  return (content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('')
}

export function safeParseJson(text) {
  if (typeof text !== 'string') return { ok: true, value: text }
  if (text.trim() === '') return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: text }
  }
}

export function formatResultBlocks(content, { compression = false } = {}) {
  const parts = []
  for (const block of content ?? []) {
    if (block?.type === 'text') {
      parts.push(block.text)
    } else if (block?.type === 'image') {
      const a = block.attachment ?? {}
      if (compression) {
        const details = [a.width && a.height && `${a.width}×${a.height}`, a.name, a.attachmentId || 'no attachmentId', block.offloaded && 'excluded by host']
        parts.push(`[Image reference: ${details.filter(Boolean).join(', ')}]`)
        continue
      }
      const dimensions = a.width && a.height ? `，${a.width}×${a.height}` : ''
      const name = a.name ? `，${a.name}` : ''
      parts.push(`[图片引用${dimensions}${name}：${a.attachmentId ?? '(无 attachmentId)'}${block.offloaded ? '；已被宿主标记为不随请求发送' : ''}]`)
    } else if (block?.type === 'file') {
      const a = block.attachment ?? {}
      if (compression) {
        parts.push(`[File reference: ${a.name ?? a.attachmentId ?? 'unknown'}${a.bytes !== undefined ? `, ${a.bytes} bytes` : ''}]`)
        continue
      }
      parts.push(`[文件引用：${a.name ?? a.attachmentId ?? '(未知)'}${a.bytes !== undefined ? `，${a.bytes} 字节` : ''}]`)
    } else if (block?.type === 'reasoning') {
      // Reasoning is intentionally never copied into history-query output.
    } else {
      parts.push(compression ? `[${block?.type ?? 'unknown'} block]` : `[${block?.type ?? '未知'} 内容块]`)
    }
  }
  return parts.join('\n')
}

export function normalizeCallToken(token) {
  const raw = String(token ?? '').trim()
  let value = raw
  const bracket = /^\[([Pp]?)(\d+)\]$/.exec(value)
  if (bracket) value = `${bracket[1]}${bracket[2]}`
  if (/^p\d+$/i.test(value)) return `P${Number(value.slice(1))}`
  if (/^\d+$/.test(value)) return String(Number(value)).padStart(3, '0')
  return value
}

function parseArguments(raw, fromString) {
  if (fromString) {
    const parsed = safeParseJson(raw)
    return { args: parsed.value, validJson: parsed.ok }
  }
  return { args: raw, validJson: true }
}

function statusInfo(resultEvent, kind) {
  if (resultEvent === undefined) {
    return {
      status: 'incomplete',
      statusLabel: '已开始，结果未记录（可能被中断）',
      isError: undefined,
      error: undefined,
    }
  }
  const error = kind === 'direct' ? resultEvent.data.error : resultEvent.data.error
  const isError = kind === 'direct' ? resultEvent.data.message?.isError === true : resultEvent.data.isError === true
  if (!isError) return { status: 'ok', statusLabel: '成功', isError: false, error: undefined }
  const code = error?.code ?? ''
  if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH' || code === 'TOOL_ABORTED') {
    return { status: 'aborted', statusLabel: code === 'ABORTED_BEFORE_DISPATCH' ? '调度前已取消（未执行）' : '执行被取消/中止', isError: true, error }
  }
  if (code === 'TOOL_NOT_STARTED' || code === 'TOOL_OUTCOME_UNKNOWN') {
    return {
      status: 'synthetic',
      statusLabel: code === 'TOOL_NOT_STARTED' ? '未开始执行（宿主补记）' : '执行已开始但结果未知（宿主补记）',
      isError: true,
      error,
    }
  }
  return { status: 'error', statusLabel: '失败', isError: true, error }
}

/**
 * Index started invocations from the events supplied for this view.
 *
 * Numbering rule: every actually-started direct `tool/call` or PTC
 * `tool/ptc-dispatch-start` is one record. Settlements never get a second
 * number. A program wrapper (`run_code`) or any tool that owns PTC children is
 * shown under a `P<n>` id; real leaf operations use `[NNN]`. A wrapper with
 * children is not also counted as a leaf tool call in statistics.
 */
export function buildOperations(round, programToolName = 'run_code') {
  const starts = []
  const directResults = new Map()
  const ptcOutcomes = new Map()

  for (const event of round.events) {
    if (event.type === 'tool/call') {
      starts.push({
        kind: 'direct',
        startSeq: event.seq,
        operationKey: event.operationSeq,
        parentKey: event.parentOperationSeq,
        callId: String(event.data.callId),
        name: event.data.name,
        rawArguments: event.data.arguments,
        fromString: true,
        parentCallId: null,
        step: event.data.step,
        turn: event.data.turn,
        startEvent: event,
      })
    } else if (event.type === 'tool/ptc-dispatch-start') {
      starts.push({
        kind: 'ptc',
        startSeq: event.seq,
        operationKey: event.operationSeq,
        parentKey: event.parentOperationSeq,
        callId: String(event.data.subCallId),
        name: event.data.name,
        rawArguments: event.data.arguments,
        fromString: false,
        parentCallId: event.data.parentCallId === undefined ? null : String(event.data.parentCallId),
        rootCallId: event.data.rootCallId === undefined ? undefined : String(event.data.rootCallId),
        step: undefined,
        turn: round.turn,
        startEvent: event,
      })
    } else if (event.type === 'tool/result') {
      const callId = event.operationSeq ?? String(event.data.message?.toolCallId ?? event.data.message?.source?.callId ?? '')
      if (callId !== '') {
        const list = directResults.get(callId) ?? []
        list.push(event)
        directResults.set(callId, list)
      }
    } else if (event.type === 'tool/ptc-dispatch') {
      ptcOutcomes.set(event.operationSeq ?? String(event.data.subCallId), event)
    }
  }

  if (!round.effective) starts.sort((a, b) => a.startSeq - b.startSeq)
  const keyOf = record => record.operationKey ?? record.callId
  const byCallId = new Map(starts.map(record => [keyOf(record), record]))
  const children = new Map()
  for (const record of starts) {
    record.children = []
    record.parent = byCallId.get(record.parentKey ?? record.parentCallId)
    if (record.parent) {
      const list = children.get(keyOf(record.parent)) ?? []
      list.push(record)
      children.set(keyOf(record.parent), list)
    }
  }
  for (const record of starts) {
    record.children = children.get(keyOf(record)) ?? []
  }

  let nextCall = 0
  let nextProgram = 0
  for (const record of starts) {
    const parsed = parseArguments(record.rawArguments, record.fromString)
    record.arguments = parsed.args
    record.validJson = parsed.validJson
    record.hasChildren = record.children.length > 0
    record.isWrapper = record.name === programToolName || record.hasChildren
    record.isProgram = record.name === programToolName
    record.counted = !(record.isWrapper && record.hasChildren)
    if (record.isWrapper) {
      nextProgram += 1
      record.displayId = `P${nextProgram}`
    } else {
      nextCall += 1
      record.displayId = String(nextCall).padStart(3, '0')
    }
    if (record.kind === 'direct') {
      const versions = directResults.get(keyOf(record)) ?? []
      // In the runtime view only current native result nodes can be present.
      record.resultEvent = versions.at(-1)
      record.resultEventSeqs = versions.map(event => event.seq)
    } else {
      record.resultEvent = ptcOutcomes.get(keyOf(record))
      record.resultEventSeqs = record.resultEvent ? [record.resultEvent.seq] : []
    }
    Object.assign(record, statusInfo(record.resultEvent, record.kind))
    if (!record.resultEvent && record.startEvent.hiddenResult) record.statusLabel = '当前有效历史未提供返回结果'
  }

  // Depth is only for readability; the parent id chain is the source of truth.
  for (const record of starts) {
    let depth = 0
    let cursor = record.parent
    const seen = new Set()
    while (cursor && !seen.has(cursor.callId)) {
      seen.add(cursor.callId)
      depth += 1
      cursor = cursor.parent
    }
    record.depth = depth
  }

  const byDisplayId = new Map(starts.map(record => [record.displayId, record]))
  return {
    records: starts,
    byDisplayId,
    toolCallCount: starts.filter(record => record.counted).length,
  }
}

export function compressionEndReason(reason) {
  if (reason?.kind === 'aborted') {
    const cause = reason.reason?.kind
    return ['user', 'parent', 'disposed', 'hook'].includes(cause) ? 'aborted by ' + cause : 'aborted'
  }
  const code = reason?.error?.code
  if (reason?.kind === 'error' && typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) return 'error (' + code + ')'
  return ['completed', 'error', 'max-tokens', 'blocked', 'interrupted', 'forked'].includes(reason?.kind) ? reason.kind : 'unknown'
}

export function describeEndReason(reason) {
  switch (reason?.kind) {
    case 'completed': return '正常完成'
    case 'aborted': {
      const cause = reason.reason?.kind
      if (cause === 'user') return '用户中断'
      if (cause === 'parent') return '父任务取消'
      if (cause === 'disposed') return '会话被关闭'
      if (cause === 'hook') return '被扩展中止'
      return '被中断'
    }
    case 'error': {
      const code = reason.error?.code
      return `模型或工具执行出错${typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? `（${code}）` : ''}`
    }
    case 'max-tokens': return '输出达到上限'
    case 'blocked': return '步骤被阻止'
    case 'interrupted': return '进程中断或恢复时补记'
    case 'forked': return '分支继承边界'
    default: return '未正常完成'
  }
}

/**
 * Low-level raw timeline reader for archival fixtures, NOT a model-facing view.
 * For requests, memory and retrieval use captureEffective instead.
 * Group raw events into DSH turns. A turn interval owns every event from its
 * turn/start (inclusive) through turn/end (inclusive); PTC events have no turn
 * field and are therefore assigned by this interval, not by guessing from ids.
 */
export function parseTranscript(events, programToolName = 'run_code') {
  const rounds = []
  let current = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = {
        turn: event.data.turn,
        startSeq: event.seq,
        endSeq: null,
        closed: false,
        endReason: null,
        events: [],
      }
      rounds.push(current)
    }
    if (current !== null) {
      if (event.seq > current.startSeq) current.events.push(event)
      if (event.type === 'turn/end' && event.data.turn === current.turn) {
        current.endSeq = event.seq
        current.closed = true
        current.endReason = event.data.reason
        current.operations = buildOperations(current, programToolName)
        current = null
      }
    }
  }
  if (current !== null) {
    current.operations = buildOperations(current, programToolName)
  }
  return {
    rounds,
    closedRounds: rounds.filter(round => round.closed),
    openRound: rounds.find(round => !round.closed) ?? null,
    byTurn: new Map(rounds.map(round => [round.turn, round])),
  }
}

export function realUserEvents(round) {
  return round.events.filter(event => event.type === 'user/message' && isRealUserMessage(event.data))
}

export function assistantEvents(round) {
  return round.events.filter(event => event.type === 'assistant/message')
}

export function finalAssistantEvent(round) {
  const candidates = assistantEvents(round).filter((event) => {
    const message = event.data.message
    if (hasToolCall(message)) return false
    return hasMeaningfulBlocks(visibleBlocks(message.content))
  })
  const last = candidates.at(-1)
  if (!last) return undefined
  // A completed turn only has a final reply. For abnormal turns the last
  // delivered text-only message is useful but is labelled as unfinished.
  return last
}

export function interimAssistantEvents(round, finalEvent) {
  // "中途汇报" is visible text attached to a step that continues with tools.
  // A text-only assistant message is a complete reply; when steering keeps the
  // same DSH turn open it is preserved as a prior reply (see priorReplyEvents).
  return assistantEvents(round).filter(event => event !== finalEvent && hasToolCall(event.data.message))
}

export function priorReplyEvents(round, finalEvent) {
  return assistantEvents(round).filter((event) => {
    if (event === finalEvent) return false
    const message = event.data.message
    return !hasToolCall(message) && hasMeaningfulBlocks(visibleBlocks(message.content))
  })
}

export function statsForRound(round) {
  const operations = round.operations
  const finalEvent = finalAssistantEvent(round)
  const interim = interimAssistantEvents(round, finalEvent).filter(event => textOf(event.data.message).trim().length > 0)
  return {
    toolCalls: operations.toolCallCount,
    interimReports: interim.length,
    finalEvent,
    interimEvents: interim,
  }
}

export function formatStats(stats, { omitZero = true } = {}) {
  const parts = []
  if (!omitZero || stats.toolCalls > 0) parts.push(`${stats.toolCalls} tool call(s)`)
  if (!omitZero || stats.interimReports > 0) parts.push(`${stats.interimReports} progress report(s)`)
  if (parts.length === 0) return ''
  return ` (${parts.join(', ')})`
}

export function isNormallyCompletedRound(round) {
  return round?.endReason?.kind === 'completed'
}

function makeCompressionUnit(rounds) {
  return {
    rounds,
    startTurn: rounds[0].turn,
    endTurn: rounds.at(-1).turn,
    startSeq: rounds[0].startSeq,
    endSeq: rounds.at(-1).endSeq,
    roundEndSeqs: rounds.map(round => round.endSeq),
    completed: isNormallyCompletedRound(rounds.at(-1)),
  }
}

/**
 * Group effective closed turns into automatic-compression units. A unit runs
 * from the turn after the previous normal completion through the next normal
 * completion, so failed/aborted/interrupted turns stay with the work that
 * follows them. A trailing run without a normal completion is pending: it is
 * retained verbatim for the main request but never auto-compressed on its own.
 */
export function compressionUnits(closedRounds) {
  if (!Array.isArray(closedRounds) || closedRounds.length === 0) return { units: [], pending: null }
  const units = []
  let start = 0
  for (let i = 0; i < closedRounds.length; i += 1) {
    if (!isNormallyCompletedRound(closedRounds[i])) continue
    units.push(makeCompressionUnit(closedRounds.slice(start, i + 1)))
    start = i + 1
  }
  return {
    units,
    pending: start < closedRounds.length ? makeCompressionUnit(closedRounds.slice(start)) : null,
  }
}

/** Completed units whose delay window has passed. Pending units are never eligible. */
export function autoEligibleUnits(closedRounds, delay = 0) {
  const { units } = compressionUnits(closedRounds)
  return delay > 0 ? units.slice(0, -delay) : units
}

export function compressionUnitForEnd(closedRounds, endSeq) {
  return compressionUnits(closedRounds).units.find(unit => unit.endSeq === endSeq) ?? null
}

/** Whether any effective round in a unit is still uncovered by memory/active summaries. */
export function unitHasUncoveredRounds(unit, coveredSeq, compactedSeqs) {
  return unit.rounds.some(round => round.endSeq > coveredSeq && !compactedSeqs.has(round.endSeq))
}
