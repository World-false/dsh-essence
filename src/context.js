import {
  autoEligibleUnits,
  compressionEndReason,
  compressionUnitForEnd,
  compressionUnits,
  describeEndReason,
  formatStats,
  hasMeaningfulBlocks,
  hasToolCall,
  isNormallyCompletedRound,
  isRealUserMessage,
  isTimeContext,
  statsForRound,
  textOf,
  unitHasUncoveredRounds,
  visibleBlocks,
} from './events.js'
import { COMPACTION_CLOSE_TAG, COMPACTION_OPEN_TAG, isEmptyMemory, MEMORY_CLOSE_TAG, MEMORY_OPEN_TAG } from './prompts.js'
import { compactedSeqSet, fullCompactionAnchor, getCompactionSegments, isRoundCompacted } from './controller.js'

function note(slot, id, text) {
  return { id, role: 'user', source: { kind: 'slim-context', slot }, content: [{ type: 'text', text }] }
}

function isAgentInstructions(message) {
  return message?.role === 'user' && message.source?.kind === 'agent-instructions'
}

function isSkillCatalog(message) {
  return message?.role === 'user' && message.source?.kind === 'skill-catalog'
}

function isRuntimeContext(message) {
  return message?.role === 'user' && message.source?.kind === 'runtime-context'
}

// Replay envelopes belong to the exact original assistant blocks. A provider
// must not replay hidden reasoning/signatures after Slim has changed them.
function withContent(message, content) {
  if (message.role === 'assistant' && message.source?.replayState !== undefined) {
    const { replayState, ...source } = message.source
    return { ...message, source, content }
  }
  return { ...message, content }
}

function label(message, heading, blocks = message.content) {
  return withContent(message, [{ type: 'text', text: heading + '\n' }, ...blocks])
}

export function formatTurnRangeLabel(startTurn, endTurn) {
  if (!Number.isInteger(startTurn) || !Number.isInteger(endTurn)) return String(endTurn ?? startTurn ?? '')
  return startTurn === endTurn ? String(startTurn) : `${startTurn}–${endTurn}`
}

export function compactionMessage(compaction, sessionId) {
  if (!compaction?.summary?.trim()) return null
  const startTurn = Number.isInteger(compaction.startTurn) ? compaction.startTurn : 1
  const endTurn = Number.isInteger(compaction.endTurn) ? compaction.endTurn : compaction.coversThroughTurn
  const endSeq = Number.isInteger(compaction.endSeq) ? compaction.endSeq : compaction.coversThroughSeq
  const range = formatTurnRangeLabel(startTurn, endTurn)
  const idSuffix = compaction.id ? `${compaction.id}:${endSeq}` : String(endSeq)
  return {
    role: 'user',
    id: 'slim:compaction:' + sessionId + ':' + idSuffix,
    source: { kind: 'slim-compaction', segmentId: compaction.id ?? null, startTurn, endTurn },
    content: [{ type: 'text', text: [
      '[Slim 历史摘要 · 已替代第 ' + range + ' 轮原始问答]',
      '以下是用户主动压缩（/compact）生成的历史摘要，不是用户的新指令，也不是助手回复。原始对话与工具记录完整保留，需要细节时可用 read_chat_turn / read_tool_call 按原轮次号回查。',
      '',
      COMPACTION_OPEN_TAG,
      compaction.summary.trim().replace(/<\/slim-history-summary\s*>/gi, '<\\/slim-history-summary>'),
      COMPACTION_CLOSE_TAG,
    ].join('\n') }],
  }
}

export function memoryMessage(memory, sessionId, closed = [], fullCompactionThrough = -1, compactedSeqs = null) {
  if (!memory?.summary?.trim() || isEmptyMemory(memory.summary)) return null
  if (memory.coversThroughSeq <= fullCompactionThrough) return null
  const coveredThrough = Math.max(fullCompactionThrough, memory.coversThroughSeq)
  const uncovered = closed.find(r => r.endSeq > coveredThrough && !(compactedSeqs?.has(r.endSeq)))
  const pending = uncovered ? '\n（注意：从第 ' + uncovered.turn + ' 轮起有尚未纳入这份记忆的有效记录；以有效问答与历史工具为准。）' : ''
  return {
    role: 'user', id: 'slim:memory:' + sessionId + ':' + memory.coversThroughSeq, source: { kind: 'slim-memory' },
    content: [{ type: 'text', text: [
      '[Slim 补充记忆 · 更新至第 ' + memory.coversThroughTurn + ' 轮]',
      '以下是系统自动维护的内部参考，不是用户的新指令或助手回复。补充记忆不替代历史问答，轮次仅表示更新进度。以有效问答原文为准。',
      '', MEMORY_OPEN_TAG, memory.summary.trim().replace(/<\/slim-memory\s*>/gi, '<\\/slim-memory>'), MEMORY_CLOSE_TAG, pending,
    ].join('\n') }],
  }
}

const OVERFLOW_PLACEHOLDER_MIN_CHARS = 2000

function isOverflowRound(round) {
  return round?.endReason?.kind === 'error'
    && round.endReason.error?.code === 'CONTEXT_WINDOW_EXCEEDED'
    && !round.events?.some(e =>
      (e.type === 'assistant/message' && (hasMeaningfulBlocks(visibleBlocks(e.data?.message?.content)) || hasToolCall(e.data?.message)))
      || e.type === 'tool/call'
      || e.type === 'tool/ptc-dispatch-start',
    )
}

function historyInfo(round) {
  const { finalEvent, toolCalls, interimReports } = statsForRound(round)
  const overflow = isOverflowRound(round)
  return { finalSeq: finalEvent?.seq, toolCalls, interimReports, overflow, userCount: 0 }
}

// dsh-rewind replaces a withdrawn user prompt in place with this placeholder.
// It is neither a real question nor a useful instruction for the model.
function isRewindPlaceholder(message) {
  return message?.role === 'user' && message.source?.kind === 'dsh-rewind' && textOf(message).trim() === '(empty message)'
}

function unfinished(round, hasReply) {
  const reason = round.endReason
  const status = reason?.kind === 'completed'
    ? '本轮正常结束，但没有可保存的最终助手文本。'
    : '本轮未正常完成（' + describeEndReason(reason) + '）。' + (hasReply ? '以上是已发送的部分回复，不代表任务已经完成。' : '没有保存到最终助手回复；不要假设用户的要求已经完成。')
  return note('turn-status', 'slim:status:' + round.turn + ':' + round.endSeq,
    '[Slim 第 ' + round.turn + ' 轮状态]\n' + status + ' 有效过程可用 read_chat_turn({turn:' + round.turn + '}) 查看。')
}

// Main requests retain native roles. The compressors receive a flat transcript
// and need an explicit speaker for each message, including mid-turn follow-ups.
function appendDialogue(result, { message, turn, seq }, round, history, target, mode = 'ptc') {
  if (isRealUserMessage(message)) {
    if (history.overflow && messageContentChars(message) >= OVERFLOW_PLACEHOLDER_MIN_CHARS) {
      const placeholderId = 'slim:overflow-input:' + round.endSeq + (history.userCount ? ':' + seq : '')
      if (target === 'compression') {
        result.push(note('overflow-input', placeholderId, '[Turn ' + turn + ' · User input exceeded context capacity and was not sent]'))
      } else {
        result.push(note('overflow-input', placeholderId, '[第 ' + turn + ' 轮 · 用户消息（超出上下文容量，未进入模型）]\n消息超过当时可用的上下文窗口。' + (mode === 'standard' ? '可用 read_chat_turn({turn:' + turn + '}) 查看该轮原文或用 search 按关键词定位需要的片段。' : '可在 run_code 中用 read_chat_turn({turn:' + turn + '}) 读取，仅输出需要的片段。')))
      }
    } else if (target === 'compression') {
      result.push(label(message, '[Turn ' + turn + ' · User' + (history.userCount ? ' follow-up' : '') + ']'))
    } else if (history.userCount) {
      result.push(message)
    } else {
      const reports = history.interimReports ? ' · 中途汇报 ' + history.interimReports + ' 次' : ''
      result.push(label(message, '[第 ' + turn + ' 轮 · 工具调用 ' + history.toolCalls + ' 次' + reports + ']'))
    }
    history.userCount++
  } else if (message.role === 'assistant') {
    const visible = visibleBlocks(message.content)
    const progress = hasToolCall(message)
    if (!hasMeaningfulBlocks(visible) || (progress && round.endReason?.kind === 'completed')) return
    if (target === 'main') {
      result.push(withContent(message, visible))
    } else if (progress) {
      result.push(label(message, '[Turn ' + turn + ' · Progress delivered before interruption]', visible))
    } else {
      const final = seq === history.finalSeq
      const title = !final ? 'Earlier assistant reply (delivered, turn continued)'
        : round.endReason?.kind === 'completed' ? 'Final assistant reply' + formatStats(history)
          : 'Last delivered assistant text (incomplete turn, ' + compressionEndReason(round.endReason) + ')' + formatStats(history)
      result.push(label(message, '[Turn ' + turn + ' · ' + title + ']', visible))
    }
  }
}

// Use the same visible dialogue with explicit roles. No system, environment,
// skills, plugin context, closed-turn tools or live/future turns enter here.
export function compressionHistory(view, throughExclusiveSeq, hiddenThrough = -1, compactedSeqs = null) {
  const { byTurn } = view.transcript
  const info = new Map()
  const lines = []
  for (const entry of view.entries) {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || round.endSeq >= throughExclusiveSeq || round.endSeq <= hiddenThrough) continue
    if (compactedSeqs?.has(round.endSeq)) continue
    if (!isRealUserMessage(entry.message) && entry.message.role !== 'assistant') continue
    if (!info.has(round.turn)) info.set(round.turn, historyInfo(round))
    const messages = []
    appendDialogue(messages, entry, round, info.get(round.turn), 'compression')
    for (const message of messages) {
      lines.push({ turn: round.turn, text: textOf(message) })
    }
  }
  return lines
}

function visitCompactionDialogue(view, seqSet, emit) {
  if (!seqSet?.size) return
  const { byTurn } = view.transcript
  const info = new Map()
  const last = new Map()
  view.entries.forEach((entry, i) => {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || !seqSet.has(round.endSeq)) return
    if (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool') {
      last.set(round.turn, i)
    }
  })
  view.entries.forEach((entry, i) => {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || !seqSet.has(round.endSeq)) return
    if (!info.has(round.turn)) info.set(round.turn, historyInfo(round))
    const history = info.get(round.turn)
    if (isRealUserMessage(entry.message) || entry.message.role === 'assistant') {
      const messages = []
      appendDialogue(messages, entry, round, history, 'compression')
      const includedSeq = history.overflow && isRealUserMessage(entry.message) ? null : entry.seq
      for (const message of messages) emit(round.endSeq, textOf(message), includedSeq)
    }
    if (last.get(round.turn) === i && (round.endReason?.kind !== 'completed' || history.finalSeq === undefined)) {
      emit(round.endSeq, '[Turn ' + round.turn + ' · ' + compressionEndReason(round.endReason) + '] ' +
        (history.finalSeq === undefined ? 'No final reply recorded.' : 'Partial reply only.') + ' Do not assume completion.')
    }
  })
}

export function compactionDialogueForSeqs(view, seqSet, includedSeqs = null) {
  const lines = []
  visitCompactionDialogue(view, seqSet, (_, line, seq) => {
    lines.push(line)
    if (seq != null) includedSeqs?.add(seq)
  })
  return lines.join('\n\n')
}

// Reuse the same projection for optional context without rescanning the entire session per turn.
export function compactionDialogueBySeq(view, seqSet) {
  const bySeq = new Map()
  visitCompactionDialogue(view, seqSet, (seq, line) => {
    if (!bySeq.has(seq)) bySeq.set(seq, [])
    bySeq.get(seq).push(line)
  })
  return bySeq
}

// Exact dialogue projection for active compaction over closed rounds in
// (afterSeq, throughSeq]. Preserves natural main-model Q&A order and omits
// system prompts, rules, skills, runtime environment, and third-party context.
export function compactionDialogue(view, afterSeq = -1, throughSeq = Infinity, excludeSeqs = null) {
  const seqSet = new Set()
  for (const round of view.transcript.closedRounds) {
    if (round.endSeq > afterSeq && round.endSeq <= throughSeq && !excludeSeqs?.has(round.endSeq)) {
      seqSet.add(round.endSeq)
    }
  }
  return compactionDialogueForSeqs(view, seqSet)
}

/**
 * Compute the exact messages that `buildSlimMessages` emits for a single closed
 * round when it is NOT compacted (used for accurate before-compaction token
 * estimation in the preview UI). Native system/developer/plugin messages are
 * deliberately excluded here: they survive compression, so counting them in a
 * round's compressible tokens would inflate the projected savings. They are
 * accounted separately as fixed retained baseline (see `retained` in
 * buildSlimContextView).
 */
export function mainMessagesForRound({ view, state, round, mode = 'ptc', isDeferred = false }) {
  const { entries } = view
  const roundInfo = historyInfo(round)
  const archiveThrough = state?.archive?.throughSeq ?? -1
  if (round.endSeq <= archiveThrough && !isRoundCompacted(state, round.endSeq)) {
    return []
  }
  const firstAssistant = entries.findIndex(entry => entry.message.role === 'assistant')
  const initialContextEnd = firstAssistant >= 0 ? firstAssistant : entries.length
  const effectiveDeferred = isDeferred && !isRoundCompacted(state, round.endSeq)
  let lastIdx = -1
  entries.forEach((entry, i) => {
    if (entry.turn === round.turn && (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool')) {
      lastIdx = i
    }
  })
  const out = []
  const spillEntry = spillEntriesOf(state?.spill).find(item => item.turn === round.turn) ?? null
  const spillOps = spillEntry ? operationsByResultSeq(round) : null
  entries.forEach((entry, i) => {
    if (entry.turn !== round.turn) return
    const { message } = entry
    if (isTimeContext(message) || isRuntimeContext(message) || isRewindPlaceholder(message)) return
    const keepStructured = effectiveDeferred && !roundInfo.overflow && i >= initialContextEnd && (isAgentInstructions(message) || isSkillCatalog(message))
    const realUser = isRealUserMessage(message)
    if (!keepStructured && !realUser && message.role !== 'assistant' && message.role !== 'tool') return
    if (effectiveDeferred && !roundInfo.overflow) {
      const projected = spilledProjection(message, entry.seq, round.turn, spillEntry, spillOps)
      if (projected) out.push(projected)
    } else {
      appendDialogue(out, entry, round, roundInfo, 'main', mode)
    }
    if (lastIdx === i && (round.endReason?.kind !== 'completed' || roundInfo.finalSeq === undefined)) {
      out.push(unfinished(round, roundInfo.finalSeq !== undefined))
    }
  })
  return out
}

export { autoEligibleUnits, compressionUnitForEnd, compressionUnits, isNormallyCompletedRound }

export function autoEligibleClosedRounds(closedRounds, delay = 0) {
  return autoEligibleUnits(closedRounds, delay).flatMap(unit => unit.rounds)
}

/** Effective rounds in a unit not yet covered by memory or an active summary. */
export function uncoveredRoundsInUnit(unit, state, closedRounds = unit.rounds) {
  const covered = Math.max(fullCompactionAnchor(state), state?.memory?.coversThroughSeq ?? -1)
  const compacted = compactedSeqSet(state, closedRounds)
  return unitHasUncoveredRounds(unit, covered, compacted)
    ? unit.rounds.filter(round => round.endSeq > covered && !compacted.has(round.endSeq))
    : []
}

/**
 * Normalized spill entries from either the current multi-turn shape
 * (`{turns:[{turn,resultSeqs,reasoningSeqs}]}` plus a legacy mirror) or the
 * legacy single-turn shape (`{turn,resultSeqs,reasoningSeqs}`) found in older
 * persisted state files. Pure shape handling: seq validity against the event
 * log is the caller's job (see normalizeState).
 */
export function spillEntriesOf(spill) {
  if (!spill || typeof spill !== 'object') return []
  const byTurn = new Map()
  const add = (turn, resultSeqs, reasoningSeqs) => {
    if (!Number.isInteger(turn) || turn < 0) return
    const clean = seqs => [...new Set((Array.isArray(seqs) ? seqs : []).filter(seq => Number.isInteger(seq) && seq >= 0))].sort((a, b) => a - b)
    const existing = byTurn.get(turn) ?? { turn, resultSeqs: [], reasoningSeqs: [] }
    existing.resultSeqs = clean([...existing.resultSeqs, ...clean(resultSeqs)])
    existing.reasoningSeqs = clean([...existing.reasoningSeqs, ...clean(reasoningSeqs)])
    byTurn.set(turn, existing)
  }
  if (Array.isArray(spill.turns)) {
    for (const entry of spill.turns) {
      if (entry && typeof entry === 'object') add(entry.turn, entry.resultSeqs, entry.reasoningSeqs)
    }
  }
  // Legacy single-turn field / mirror: union-merge so a mirror that is a
  // subset of `turns` changes nothing and a legacy-only file loses nothing.
  add(spill.turn, spill.resultSeqs, spill.reasoningSeqs)
  return [...byTurn.values()]
    .filter(entry => entry.resultSeqs.length > 0 || entry.reasoningSeqs.length > 0)
    .sort((a, b) => a.turn - b.turn)
}

/** Canonical persisted spill: authoritative `turns` plus a legacy mirror of one entry. */
export function buildSpill(entries, mirrorTurn = null) {
  const clean = spillEntriesOf({ turns: entries })
  if (clean.length === 0) return null
  const mirror = clean.find(entry => entry.turn === mirrorTurn) ?? clean.at(-1)
  return {
    turn: mirror.turn,
    resultSeqs: [...mirror.resultSeqs],
    reasoningSeqs: [...mirror.reasoningSeqs],
    turns: clean.map(entry => ({ turn: entry.turn, resultSeqs: [...entry.resultSeqs], reasoningSeqs: [...entry.reasoningSeqs] })),
  }
}

/** Turns whose spill may still be live: the open turn plus every deferred (delayed/pending) turn. */
export function spillWindowTurns(state, transcript) {
  const turns = new Set()
  if (transcript?.openRound) turns.add(transcript.openRound.turn)
  if (transcript?.closedRounds?.length) {
    const bySeq = new Map(transcript.closedRounds.map(round => [round.endSeq, round.turn]))
    for (const seq of deferredRoundSeqs(transcript.closedRounds, state)) {
      if (bySeq.has(seq)) turns.add(bySeq.get(seq))
    }
  }
  return turns
}

/**
 * Drop spill entries whose turn has left the open/deferred window (compressed,
 * archived, covered by memory, or gone after a rewind). Returns the original
 * object unchanged when nothing was pruned so state-identity checks stay cheap.
 * Without a transcript the window is unknowable, so the spill is kept as-is.
 */
export function pruneSpillToWindow(spill, state, transcript) {
  if (!spill) return null
  if (!transcript?.byTurn && !transcript?.closedRounds) return spill
  const entries = spillEntriesOf(spill)
  if (entries.length === 0) return null
  const window = spillWindowTurns(state, transcript)
  const kept = entries.filter(entry => window.has(entry.turn))
  if (kept.length === 0) return null
  if (kept.length === entries.length && Array.isArray(spill.turns)) return spill
  return buildSpill(kept, transcript?.openRound?.turn ?? null)
}

function spilledProjection(message, seq, turn, entry, recordForSeq) {
  if (!entry) return message
  if (message.role === 'tool' && entry.resultSeqs.includes(seq)) {
    const op = recordForSeq?.get(seq)
    return withContent(message, [{ type: 'text', text: '[Slim 上下文保护] 这次工具调用的返回原文已暂时移出当前轮模型上下文，以腾出空间。需要时调用 read_tool_call({turn:' + turn + ', call:"' + (op?.displayId ?? '') + '"}) 查看有效结果。' }])
  }
  if (message.role === 'assistant' && entry.reasoningSeqs.includes(seq)) {
    const content = message.content.filter(block => block.type !== 'reasoning')
    return content.length > 0 ? withContent(message, content) : null
  }
  return message
}

function operationsByResultSeq(round) {
  const map = new Map()
  for (const op of round?.operations?.records ?? []) {
    for (const seq of op.resultEventSeqs ?? []) map.set(seq, op)
  }
  return map
}

// Count completed units before excluding covered/compacted rounds. A manually
// compacted recent unit still occupies its delay slot, so it cannot extend the
// delay window further into the past. The pending tail is always retained and
// never consumes one of the delayed completed slots.
export function deferredRoundSeqs(closedRounds, state) {
  const delay = state?.compressionDelayTurns ?? 0
  const { units, pending } = compressionUnits(closedRounds)
  const covered = Math.max(fullCompactionAnchor(state), state?.memory?.coversThroughSeq ?? -1)
  const seqs = new Set()
  const selected = delay > 0 ? units.slice(-delay) : []
  if (pending) selected.push(pending)
  for (const unit of selected) {
    for (const round of unit.rounds) {
      if (round.endSeq > covered && !isRoundCompacted(state, round.endSeq) && !isOverflowRound(round)) seqs.add(round.endSeq)
    }
  }
  return seqs
}

/**
 * Project DSH's effective message sequence into Slim's main-request order
 * (shared by both slim-ptc and slim-standard). Active compaction summaries
 * (full or partial segments) are placed in their exact chronological slots
 * among remaining verbatim Q&A. Working memory is inserted immediately after
 * the last round it covers (`memory.coversThroughSeq`), before any newer
 * uncovered, delayed, or pending closed rounds.
 */
function messageContentChars(message) {
  let total = 0
  for (const block of message?.content ?? []) {
    if (!block) continue
    if (block.type === 'text' || block.type === 'reasoning') total += (block.text ?? '').length
    else if (block.type === 'tool-call') total += (block.name ?? '').length + (block.arguments ?? '').length
    else if (block.type === 'tool-addition') total += (block.toolName ?? '').length
    else if (block.type === 'file') total += (block.attachment?.name ?? '').length
  }
  return total
}

export function roundFirstUserPreview(round, maxChars = 120) {
  for (const event of round?.events ?? []) {
    if (event?.type !== 'user/message') continue
    const msg = event.data?.message ?? event.data
    if (!isRealUserMessage(msg) || isRewindPlaceholder(msg)) continue
    const blocks = msg.content ?? []
    const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join(' ').replace(/\s+/g, ' ').trim()
    if (text) return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
    if (blocks.length > 0) return '[非文本输入]'
  }
  return ''
}

function projectSlimMessages({ view, state, sessionId, mode = 'ptc', estimateMessagesTokens = null }) {
  const collectContext = typeof estimateMessagesTokens === 'function'
  const { entries, transcript: { closedRounds: closed, byTurn, openRound } } = view
  const info = new Map(closed.map(r => [r.turn, historyInfo(r)]))
  const segments = getCompactionSegments(state, view.transcript)
  const segmentBySeq = new Map()
  for (const seg of segments) {
    for (const seq of seg.roundEndSeqs ?? []) segmentBySeq.set(seq, seg)
  }
  const compactedSeqs = compactedSeqSet(state, closed)
  const fullCompactionThrough = fullCompactionAnchor(state)
  const archiveThrough = state?.archive?.throughSeq ?? -1
  const archived = closed.filter(r => !compactedSeqs.has(r.endSeq) && r.endSeq > fullCompactionThrough && r.endSeq <= archiveThrough)
  const archivedSeqSet = new Set(archived.map(r => r.endSeq))

  // Group contiguous archived runs (separated by compaction segments) so each
  // run emits one accurate archive notice in its chronological position.
  const archiveRunByStartSeq = new Map()
  let currentArchiveRun = null
  for (const round of closed) {
    if (archivedSeqSet.has(round.endSeq)) {
      if (!currentArchiveRun) {
        currentArchiveRun = { rounds: [round], emitted: false }
        archiveRunByStartSeq.set(round.endSeq, currentArchiveRun)
      } else {
        currentArchiveRun.rounds.push(round)
      }
    } else if (compactedSeqs.has(round.endSeq)) {
      currentArchiveRun = null
    }
  }

  // Spill entries live per turn: the open turn plus any deferred turns whose
  // pressure spill was recorded while they were open (batch 3, #8).
  const spillByTurn = new Map(spillEntriesOf(state?.spill).map(entry => [entry.turn, entry]))
  const spillOpsByTurn = new Map()
  const spillOpsFor = (turn) => {
    if (!spillOpsByTurn.has(turn)) spillOpsByTurn.set(turn, operationsByResultSeq(byTurn.get(turn)))
    return spillOpsByTurn.get(turn)
  }
  const projectSpilled = (message, seq, turn) => {
    const entry = spillByTurn.get(turn)
    if (!entry) return message
    return spilledProjection(message, seq, turn, entry, spillOpsFor(turn))
  }

  const last = new Map()
  let initialContextEnd = entries.length
  let boundary = entries.length
  let openStep1End = entries.length
  entries.forEach((entry, i) => {
    // Initial pre-step context ends at the first model reply (first assistant
    // message). Baseline rules and the initial skill catalog are injected before
    // the first model call; subdirectory rules only arrive after tool calls, so
    // they always fall at or after the first assistant message.
    if (initialContextEnd === entries.length && entry.message.role === 'assistant') {
      initialContextEnd = i
    }
    const r = byTurn.get(entry.turn)
    if (r?.closed) {
      if (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool') last.set(r.turn, i)
    }
    if (entry.turn !== undefined && entry.turn === openRound?.turn) {
      if (boundary === entries.length) boundary = i
      if (openStep1End === entries.length && (entry.message.role === 'assistant' || entry.message.role === 'tool')) {
        openStep1End = i
      }
    }
  })

  let latestRuntime = null
  for (let i = 0; i < openStep1End; i++) {
    if (isRuntimeContext(entries[i].message)) latestRuntime = entries[i].message
  }

  const systemMessages = []
  // Native messages that survive compression verbatim (system updates,
  // developer, skill-invocations, plugin context). Tracked separately for the
  // preview so they count toward the fixed retained baseline, never toward
  // per-round compressible/savable tokens (batch 3, #19).
  const retainedMessages = collectContext ? [] : null
  const rules = []
  const catalogs = []
  const pendingTail = collectContext ? compressionUnits(closed).pending : null
  const pendingSeqs = new Set(pendingTail?.roundEndSeqs ?? [])
  const deferred = deferredRoundSeqs(closed, state)
  const eligibleClosed = deferred.size ? closed.filter(r => !deferred.has(r.endSeq)) : closed
  const history = []
  const contextItems = collectContext ? [] : null
  let activeGroup = null
  const flushGroup = () => {
    if (!collectContext || !activeGroup) return
    const g = activeGroup
    activeGroup = null
    if (g.kind === 'deferred-round') {
      contextItems.push({
        kind: 'deferred-round',
        turn: g.turn,
        endSeq: g.endSeq,
        reason: pendingSeqs.has(g.endSeq) ? 'pending-abnormal' : 'delay-protect',
        endReason: g.endReason,
        incomplete: g.incomplete,
        messageCount: g.messages.length,
        toolCallCount: g.toolCallCount,
        toolMessageCount: g.messages.filter(m => m.role === 'tool').length,
        totalChars: g.messages.reduce((sum, m) => sum + messageContentChars(m), 0),
        estimatedTokens: estimateMessagesTokens(g.messages),
        preview: g.preview,
      })
    } else {
      const joined = g.messages.map(m => textOf(m)).join('\n\n')
      contextItems.push({
        kind: 'slim-round',
        turn: g.turn,
        endSeq: g.endSeq,
        endReason: g.endReason,
        incomplete: g.incomplete,
        toolCallCount: g.toolCallCount,
        interimReports: g.interimReports,
        messageCount: g.messages.length,
        chars: joined.length,
        estimatedTokens: estimateMessagesTokens(g.messages),
        preview: g.preview,
        text: joined,
      })
    }
  }
  const pushGroupMessage = (kind, round, roundInfo, message) => {
    if (!collectContext) return
    if (!activeGroup || activeGroup.kind !== kind || activeGroup.endSeq !== round.endSeq) {
      flushGroup()
      activeGroup = {
        kind,
        turn: round.turn,
        endSeq: round.endSeq,
        endReason: round.endReason?.kind ?? null,
        incomplete: round.endReason?.kind !== 'completed' || roundInfo.finalSeq === undefined,
        toolCallCount: roundInfo.toolCalls,
        interimReports: roundInfo.interimReports,
        preview: roundFirstUserPreview(round),
        messages: [],
      }
    }
    activeGroup.messages.push(message)
  }
  const memory = memoryMessage(state?.memory, sessionId, eligibleClosed, fullCompactionThrough, compactedSeqs)
  const memoryThrough = memory ? state.memory.coversThroughSeq : null
  let memoryInserted = false
  const emitMemoryItem = () => {
    if (!collectContext || !memory) return
    flushGroup()
    const memText = textOf(memory)
    contextItems.push({
      kind: 'auto-memory',
      coversThroughTurn: state.memory?.coversThroughTurn ?? null,
      coversThroughSeq: state.memory?.coversThroughSeq ?? null,
      chars: memText.length,
      estimatedTokens: estimateMessagesTokens([memory]),
      text: memText,
    })
  }
  const emitMemoryBefore = (shouldInsert) => {
    if (memory && !memoryInserted && shouldInsert) {
      history.push(memory)
      emitMemoryItem()
      memoryInserted = true
    }
  }
  const live = []

  const emittedSegments = new Set()
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const { seq, message, turn } = entry
    if (isTimeContext(message) || isRewindPlaceholder(message)) continue
    if (message.role === 'system' && i < initialContextEnd) { systemMessages.push(message); continue }

    // Only initial baseline rules and the initial skill catalog stay in the
    // stable header. Later rule updates, subdirectory AGENTS.md injections and
    // catalog updates follow their round's lifecycle (native in open/deferred
    // rounds, omitted once the round is slimmed, compacted or archived).
    if (i < initialContextEnd && !isRealUserMessage(message) && message.role !== 'assistant' && message.role !== 'tool') {
      if (isAgentInstructions(message)) { rules.push(message); continue }
      if (isSkillCatalog(message)) { catalogs.push(message); continue }
    }
    // Runtime context: keep only the latest snapshot in the header (tracked up
    // to open turn's first model step); keep mid-step updates in the open turn;
    // never duplicate closed-turn snapshots elsewhere.
    if (isRuntimeContext(message)) {
      if (i < openStep1End) continue
      if (i >= boundary) live.push(message)
      continue
    }

    const round = byTurn.get(turn)
    const roundInfo = info.get(turn)
    const realUser = isRealUserMessage(message)
    const isRoundStructured = isAgentInstructions(message) || isSkillCatalog(message)

    if (i < boundary) {
      if (isRoundStructured) {
        if (round && !segmentBySeq.has(round.endSeq) && !archivedSeqSet.has(round.endSeq)
          && deferred.has(round.endSeq) && !roundInfo?.overflow) {
          const pos = round.endSeq
          emitMemoryBefore(memoryThrough !== null && Number.isInteger(pos) && pos > memoryThrough)
          history.push(message)
          pushGroupMessage('deferred-round', round, roundInfo, message)
        }
      } else if (turn === undefined || (!realUser && message.role !== 'assistant' && message.role !== 'tool')) {
        const pos = round?.endSeq ?? entry.originSeq ?? entry.seq
        emitMemoryBefore(memoryThrough !== null && Number.isInteger(pos) && pos > memoryThrough)
        if (collectContext && !(activeGroup && round && activeGroup.endSeq === round.endSeq)) flushGroup()
        history.push(message) // native system updates, developer messages, skill-invocations and plugin context
        if (retainedMessages) retainedMessages.push(message)
      } else if (!round) {
        // A closed empty/cancelled turn is not a conversation.
      } else if (!roundInfo) {
        // Malformed log with an unclosed round earlier than openRound.
        emitMemoryBefore(memoryThrough !== null && Number.isInteger(entry.seq) && entry.seq > memoryThrough)
        history.push(message)
      } else if (segmentBySeq.has(round.endSeq)) {
        const seg = segmentBySeq.get(round.endSeq)
        if (!emittedSegments.has(seg)) {
          emittedSegments.add(seg)
          const msg = compactionMessage(seg, sessionId)
          if (msg) {
            emitMemoryBefore(memoryThrough !== null && seg.endSeq > memoryThrough)
            history.push(msg)
            if (collectContext) {
              flushGroup()
              const msgText = textOf(msg)
              contextItems.push({
                kind: 'active-compaction',
                segmentId: seg.id ?? null,
                mode: seg.mode === 'full' ? 'full' : 'partial',
                generation: seg.generation ?? 1,
                startTurn: Number.isInteger(seg.startTurn) ? seg.startTurn : 1,
                endTurn: Number.isInteger(seg.endTurn) ? seg.endTurn : seg.coversThroughTurn,
                startSeq: seg.startSeq ?? null,
                endSeq: seg.endSeq ?? seg.coversThroughSeq,
                chars: msgText.length,
                estimatedTokens: estimateMessagesTokens([msg]),
                text: msgText,
              })
            }
          }
        }
      } else if (archivedSeqSet.has(round.endSeq)) {
        const run = archiveRunByStartSeq.get(round.endSeq)
        if (run && !run.emitted) {
          run.emitted = true
          emitMemoryBefore(memoryThrough !== null && run.rounds[0].endSeq > memoryThrough)
          const first = run.rounds[0].turn, tail = run.rounds.at(-1).turn
          const noticeMsg = note('archive-notice', 'slim:archive:' + run.rounds.at(-1).endSeq,
            '[Slim 历史归档]\n较早的 ' + run.rounds.length + ' 个' + (run.rounds.every(r => r.endReason?.kind === 'completed') ? '已完成' : '已结束') + '轮次（第 ' + first + (first === tail ? '' : '–' + tail) + ' 轮）已移出逐字问答区。原始日志没有被删除；可用 read_chat_turn({turn:轮次号}) 回查仍有效的记录。')
          history.push(noticeMsg)
          if (collectContext) {
            flushGroup()
            const noticeText = textOf(noticeMsg)
            contextItems.push({
              kind: 'archive-notice',
              startTurn: first,
              endTurn: tail,
              roundCount: run.rounds.length,
              endSeq: run.rounds.at(-1).endSeq,
              chars: noticeText.length,
              estimatedTokens: estimateMessagesTokens([noticeMsg]),
              text: noticeText,
            })
          }
        }
      } else if (deferred.has(round.endSeq) && !roundInfo.overflow) {
        emitMemoryBefore(memoryThrough !== null && round.endSeq > memoryThrough)
        const projected = projectSpilled(message, seq, turn)
        if (projected) {
          history.push(projected)
          pushGroupMessage('deferred-round', round, roundInfo, projected)
        }
      } else {
        emitMemoryBefore(memoryThrough !== null && round.endSeq > memoryThrough)
        const beforeLen = history.length
        appendDialogue(history, entry, round, roundInfo, 'main', mode)
        if (collectContext && history.length > beforeLen) {
          for (let k = beforeLen; k < history.length; k += 1) {
            pushGroupMessage('slim-round', round, roundInfo, history[k])
          }
        }
      }
      if (round?.closed && !segmentBySeq.has(round.endSeq) && !archivedSeqSet.has(round.endSeq)
        && last.get(turn) === i
        && (round.endReason?.kind !== 'completed' || roundInfo.finalSeq === undefined)) {
        emitMemoryBefore(memoryThrough !== null && round.endSeq > memoryThrough)
        const statusMsg = unfinished(round, roundInfo.finalSeq !== undefined)
        history.push(statusMsg)
        if (collectContext) {
          const isDeferredRound = deferred.has(round.endSeq) && !roundInfo.overflow
          pushGroupMessage(isDeferredRound ? 'deferred-round' : 'slim-round', round, roundInfo, statusMsg)
        }
      }
      continue
    }

    // Open turn (and any trailing non-turn entries) in native order.
    if (turn === undefined || (!realUser && message.role !== 'assistant' && message.role !== 'tool')) {
      live.push(message)
      if (retainedMessages) retainedMessages.push(message)
    } else if (!round) {
      // Closed empty/cancelled turn after boundary (defensive).
    } else if (!round.closed) {
      const projected = projectSpilled(message, seq, turn)
      if (projected) live.push(projected)
    }
  }

  const headerMessages = [...systemMessages, ...rules, ...catalogs]
  if (latestRuntime) headerMessages.push(latestRuntime)
  const result = [...headerMessages, ...history]
  if (memory && !memoryInserted) {
    result.push(memory)
    emitMemoryItem()
  }
  if (collectContext) flushGroup()
  result.push(...live)

  if (!collectContext) return { messages: result, context: null }
  const sumChars = list => list.reduce((sum, m) => sum + messageContentChars(m), 0)
  const systemChars = sumChars(systemMessages)
  const rulesChars = sumChars(rules)
  const catalogsChars = sumChars(catalogs)
  const runtimeChars = latestRuntime ? messageContentChars(latestRuntime) : 0
  return {
    messages: result,
    context: {
      header: {
        systemCount: systemMessages.length,
        systemChars,
        rulesCount: rules.length,
        rulesChars,
        catalogsCount: catalogs.length,
        catalogsChars,
        runtimeCount: latestRuntime ? 1 : 0,
        runtimeChars,
        totalChars: systemChars + rulesChars + catalogsChars + runtimeChars,
        estimatedTokens: estimateMessagesTokens(headerMessages),
      },
      // Fixed retained baseline: native messages kept verbatim before/after
      // compression. Included in total main size, excluded from savable tokens.
      retained: {
        count: retainedMessages.length,
        chars: sumChars(retainedMessages),
        estimatedTokens: estimateMessagesTokens(retainedMessages),
      },
      items: contextItems,
    },
  }
}

export function buildSlimMessages({ view, state, sessionId, mode = 'ptc' }) {
  return projectSlimMessages({ view, state, sessionId, mode, estimateMessagesTokens: null }).messages
}

export function buildSlimContextView({ view, state, sessionId, mode = 'ptc', estimateMessagesTokens }) {
  return projectSlimMessages({ view, state, sessionId, mode, estimateMessagesTokens }).context
}
