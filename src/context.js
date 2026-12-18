import { compressionEndReason, describeEndReason, formatStats, hasToolCall, isRealUserMessage, isTimeContext, statsForRound, textOf, visibleBlocks } from './events.js'
import { expandStoredText } from './describe.js'
import { COMPACTION_CLOSE_TAG, COMPACTION_OPEN_TAG, isEmptyMemory, MEMORY_CLOSE_TAG, MEMORY_OPEN_TAG } from './prompts.js'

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

function compactionMessage(compaction, sessionId) {
  if (!compaction?.summary?.trim()) return null
  const range = compaction.coversThroughTurn === 1 ? '1' : '1–' + compaction.coversThroughTurn
  return {
    role: 'user',
    id: 'slim:compaction:' + sessionId + ':' + compaction.coversThroughSeq,
    source: { kind: 'slim-compaction' },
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

function memoryMessage(memory, sessionId, closed, compactionThrough = -1) {
  if (!memory?.summary?.trim() || isEmptyMemory(memory.summary)) return null
  if (memory.coversThroughSeq <= compactionThrough) return null
  const coveredThrough = Math.max(compactionThrough, memory.coversThroughSeq)
  const uncovered = closed.find(r => r.endSeq > coveredThrough)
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

function historyInfo(round) {
  const { finalEvent, toolCalls, interimReports } = statsForRound(round)
  const overflow = round.endReason?.kind === 'error' && round.endReason.error?.code === 'CONTEXT_WINDOW_EXCEEDED'
    && !round.events.some(e => e.type === 'assistant/message')
  return { finalSeq: finalEvent?.seq, toolCalls, interimReports, overflow, userCount: 0 }
}

// A loaded skill is the one historical tool output Slim keeps available in
// full. Discover it from authorized operations only. Never scan raw log-only
// skill events, nor re-read paths mentioned by tools. Deduplicate by name using
// the latest effective load up to `limit` (keeping intra-turn prefix stable).
function retainedSkills(closed, entries, limit = entries.length) {
  const at = new Map()
  for (const round of closed) {
    for (const op of round.operations.records) {
      if (op.name !== 'skill' || op.status !== 'ok' || !op.resultEvent) continue
      const name = op.arguments?.name
      if (typeof name !== 'string' || !name.trim()) continue
      let root = op
      const seen = new Set()
      while (root.parent && !seen.has(root)) { seen.add(root); root = root.parent }
      if (root.kind !== 'direct' || !root.resultEvent) continue
      const seq = root.resultEvent.seq
      const content = op.kind === 'direct' ? op.resultEvent.data.message?.content : op.resultEvent.data.content
      if (!content?.length) continue
      const list = at.get(seq) ?? []
      list.push({ name, content, seq })
      at.set(seq, list)
    }
  }
  // Latest means latest in the effective input, not highest append seq. Keep
  // slash invocations as native messages instead of duplicating their bodies.
  const latest = new Map()
  for (let i = 0; i < limit; i++) {
    const { seq, message } = entries[i]
    for (const skill of at.get(seq) ?? []) {
      latest.delete(skill.name)
      latest.set(skill.name, skill)
    }
    if (message.source?.kind === 'skill-invocation') latest.delete(message.source.name)
  }
  const output = []
  for (const { name, content, seq } of latest.values()) {
    const body = expandStoredText(content)
    if (!body.trim()) continue
    output.push(note('loaded-skill', 'slim:skill:' + seq + ':' + name, '[Slim 已加载技能：' + name + ']\n' + body))
  }
  return output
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
    if (history.overflow) {
      if (!history.userCount && target === 'compression') {
        result.push(note('overflow-input', 'slim:overflow-input:' + round.endSeq, '[Turn ' + turn + ' · User input exceeded context capacity and was not sent]'))
      } else if (!history.userCount) result.push(note('overflow-input', 'slim:overflow-input:' + round.endSeq, '[第 ' + turn + ' 轮 · 用户消息（超出上下文容量，未进入模型）]\n消息超过当时可用的上下文窗口。' + (mode === 'standard' ? '可用 read_chat_turn({turn:' + turn + '}) 查看该轮原文或用 search 按关键词定位需要的片段。' : '可在 run_code 中用 read_chat_turn({turn:' + turn + '}) 读取，仅输出需要的片段。')))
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
    if (!visible.length || (progress && round.endReason?.kind === 'completed')) return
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
export function compressionHistory(view, targetSeq, hiddenThrough = -1) {
  const { byTurn } = view.transcript
  const info = new Map()
  const lines = []
  for (const entry of view.entries) {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || round.endSeq >= targetSeq || round.endSeq <= hiddenThrough) continue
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

// Exact dialogue projection for active compaction over closed rounds in
// (afterSeq, throughSeq]. Preserves natural main-model Q&A order and omits
// system prompts, rules, skills, runtime environment, and third-party context.
export function compactionDialogue(view, afterSeq = -1, throughSeq = Infinity) {
  const { byTurn } = view.transcript
  const info = new Map()
  const last = new Map()
  view.entries.forEach((entry, i) => {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || round.endSeq <= afterSeq || round.endSeq > throughSeq) return
    if (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool') {
      last.set(round.turn, i)
    }
  })
  const lines = []
  view.entries.forEach((entry, i) => {
    const round = byTurn.get(entry.turn)
    if (!round?.closed || round.endSeq <= afterSeq || round.endSeq > throughSeq) return
    if (!info.has(round.turn)) info.set(round.turn, historyInfo(round))
    const history = info.get(round.turn)
    if (isRealUserMessage(entry.message) || entry.message.role === 'assistant') {
      const messages = []
      appendDialogue(messages, entry, round, history, 'compression')
      for (const message of messages) lines.push(textOf(message))
    }
    if (last.get(round.turn) === i && (round.endReason?.kind !== 'completed' || history.finalSeq === undefined)) {
      lines.push('[Turn ' + round.turn + ' · ' + compressionEndReason(round.endReason) + '] ' +
        (history.finalSeq === undefined ? 'No final reply recorded.' : 'Partial reply only.') + ' Do not assume completion.')
    }
  })
  return lines.join('\n\n')
}

/**
 * Project DSH's effective message sequence into Slim's 10-layer main-request
 * order (shared by both slim-ptc and slim-standard). The raw timeline is
 * deliberately not an input. Unknown/unowned entries keep their native relative
 * order, and intra-turn updates after step 1 stay appended in place to preserve
 * prefix caching.
 *
 * Order (absent layers are omitted):
 *   1. System prompt (leading non-turn entries)
 *   2. Global & project rules (`agent-instructions`, chronological)
 *   3. Skill catalog (`skill-catalog`, chronological)
 *   4. Loaded & still-effective skill bodies (deduplicated by latest valid load)
 *   5. Fixed historical summary (`/compact`)
 *   6. Remaining verbatim historical Q&A (plus non-hoisted native/plugin entries)
 *   7. Latest valid working memory (`slim-memory`)
 *   8. Latest valid runtime environment (`runtime-context`) as of turn start
 *   9. Current user prompt
 *  10. Current turn subsequent messages, tool calls/results, and intra-turn updates
 */
export function autoEligibleClosedRounds(closedRounds, delayEnabled = false) {
  if (!Array.isArray(closedRounds) || closedRounds.length === 0) return []
  return delayEnabled ? closedRounds.slice(0, -1) : closedRounds
}

export function deferredClosedRound(closedRounds, state, delayEnabled = false) {
  if (!delayEnabled || !Array.isArray(closedRounds) || closedRounds.length === 0) return null
  const latest = closedRounds.at(-1)
  const coveredThrough = Math.max(
    state?.compaction?.coversThroughSeq ?? -1,
    state?.memory?.coversThroughSeq ?? -1,
  )
  return latest.endSeq > coveredThrough ? latest : null
}

export function buildSlimMessages({ view, state, sessionId, mode = 'ptc', delayCompressionByOneTurn = false }) {
  const { entries, transcript: { closedRounds: closed, byTurn, openRound } } = view
  const info = new Map(closed.map(r => [r.turn, historyInfo(r)]))
  const compacted = state?.compaction?.summary?.trim()
    ? closed.filter(r => r.endSeq <= state.compaction.coversThroughSeq)
    : []
  const compactionThrough = compacted.at(-1)?.endSeq ?? -1
  const archived = closed.filter(r => r.endSeq > compactionThrough && r.endSeq <= (state?.archive?.throughSeq ?? -1))
  const archiveThrough = archived.at(-1)?.endSeq ?? -1
  const hiddenThrough = Math.max(compactionThrough, archiveThrough)
  const spill = openRound && state?.spill?.turn === openRound.turn ? state.spill : null
  const spilledResults = new Set(spill?.resultSeqs)
  const spilledReasoning = new Set(spill?.reasoningSeqs)
  const operations = new Map()
  if (spilledResults.size) for (const op of openRound.operations.records) {
    for (const seq of op.resultEventSeqs) operations.set(seq, op)
  }

  const last = new Map()
  let firstDialogueIndex = entries.length
  let boundary = entries.length
  let openStep2Index = entries.length
  entries.forEach((entry, i) => {
    if (firstDialogueIndex === entries.length && (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool')) {
      firstDialogueIndex = i
    }
    const r = byTurn.get(entry.turn)
    if (r?.closed) {
      if (isRealUserMessage(entry.message) || entry.message.role === 'assistant' || entry.message.role === 'tool') last.set(r.turn, i)
    }
    if (entry.turn !== undefined && entry.turn === openRound?.turn) {
      if (boundary === entries.length) boundary = i
      if (openStep2Index === entries.length && (entry.message.role === 'assistant' || entry.message.role === 'tool')) {
        openStep2Index = i
      }
    }
  })

  let latestRuntime = null
  for (let i = 0; i < openStep2Index; i++) {
    if (isRuntimeContext(entries[i].message)) latestRuntime = entries[i].message
  }

  const leading = []
  const rules = []
  const catalogs = []
  const deferred = deferredClosedRound(closed, state, delayCompressionByOneTurn)
  const eligibleClosed = deferred ? closed.filter(r => r !== deferred) : closed
  const loadedSkills = retainedSkills(eligibleClosed, entries, openStep2Index)
  const compaction = compactionThrough >= 0 ? compactionMessage(state?.compaction, sessionId) : null
  const history = []
  const memory = memoryMessage(state?.memory, sessionId, eligibleClosed, compactionThrough)
  const live = []

  let archiveShown = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const { seq, message, turn } = entry
    if (isTimeContext(message)) continue

    // Turn-start structured context (before open turn's first assistant/tool
    // message) is placed into its canonical layer. Mid-turn updates at or after
    // openStep2Index stay appended in Layer 10 to preserve intra-turn prefix cache.
    if (i < openStep2Index) {
      if (isAgentInstructions(message)) { rules.push(message); continue }
      if (isSkillCatalog(message)) { catalogs.push(message); continue }
      if (isRuntimeContext(message)) continue
    }

    if (i < firstDialogueIndex) {
      leading.push(message)
      continue
    }

    const round = byTurn.get(turn)
    const roundInfo = info.get(turn)
    const realUser = isRealUserMessage(message)

    if (i < boundary) {
      if (turn === undefined || (!realUser && message.role !== 'assistant' && message.role !== 'tool')) {
        history.push(message) // native system updates, developer messages, skill-invocations and plugin context
      } else if (!round) {
        // A closed empty/cancelled turn is not a conversation.
      } else if (round.endSeq <= compactionThrough) {
        // Replaced by Layer 5 fixed historical summary.
      } else if (round.endSeq <= archiveThrough) {
        if (!archiveShown) {
          const first = archived[0].turn, tail = archived.at(-1).turn
          history.push(note('archive-notice', 'slim:archive:' + archiveThrough,
            '[Slim 历史归档]\n较早的 ' + archived.length + ' 个' + (archived.every(r => r.endReason?.kind === 'completed') ? '已完成' : '已结束') + '轮次（第 ' + first + (first === tail ? '' : '–' + tail) + ' 轮）已移出逐字问答区。原始日志没有被删除；可用 read_chat_turn({turn:轮次号}) 回查仍有效的记录。'))
          archiveShown = true
        }
      } else if (deferred && round === deferred && !roundInfo.overflow) {
        history.push(message)
      } else {
        appendDialogue(history, entry, round, roundInfo, 'main', mode)
      }
      if (round?.closed && round.endSeq > hiddenThrough && last.get(turn) === i
        && (round.endReason?.kind !== 'completed' || roundInfo.finalSeq === undefined)) {
        history.push(unfinished(round, roundInfo.finalSeq !== undefined))
      }
      continue
    }

    // Layers 9–10: open turn (and any trailing non-turn entries) in native order.
    if (turn === undefined || (!realUser && message.role !== 'assistant' && message.role !== 'tool')) {
      live.push(message)
    } else if (!round) {
      // Closed empty/cancelled turn after boundary (defensive).
    } else if (!round.closed) {
      const op = spilledResults.has(seq) && operations.get(seq)
      if (message.role === 'tool' && op) {
        live.push(withContent(message, [{ type: 'text', text: '[Slim 上下文保护] 这次工具调用的返回原文已暂时移出当前轮模型上下文，以腾出空间。需要时调用 read_tool_call({turn:' + turn + ', call:"' + op.displayId + '"}) 查看有效结果。' }]))
      } else if (message.role === 'assistant' && spilledReasoning.has(seq)) {
        const content = message.content.filter(b => b.type !== 'reasoning')
        if (content.length) live.push(withContent(message, content))
      } else {
        live.push(message)
      }
    }
  }

  const result = [...leading, ...rules, ...catalogs, ...loadedSkills]
  if (compaction) result.push(compaction)
  result.push(...history)
  if (memory) result.push(memory)
  if (latestRuntime) result.push(latestRuntime)
  result.push(...live)
  return result
}
