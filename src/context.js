import {
  describeEndReason,
  finalAssistantEvent,
  formatStats,
  interimAssistantEvents,
  isRealUserMessage,
  parseTranscript,
  priorReplyEvents,
  visibleBlocks,
  textOf,
  safeParseJson,
} from './events.js'
import { expandStoredText } from './describe.js'
import { MEMORY_CLOSE_TAG, MEMORY_OPEN_TAG } from './prompts.js'

const CONTEXT_SOURCE = 'slim-context'
// These snapshots are reminders attached to one live step or one user input.
// They are not standing environment facts: keep their native position and do
// not promote an old copy over later state (for example, a newer todo/write).
const NATIVE_SNAPSHOT_KINDS = new Set(['latest-reminder', 'todo-reminder', 'ptc-mode'])
const TIME_SNAPSHOT_KINDS = new Set(['time-context'])

function syntheticMessage(role, id, text, extraSource = {}) {
  return {
    role,
    id,
    content: text.length > 0 ? [{ type: 'text', text }] : [],
    source: { kind: CONTEXT_SOURCE, ...extraSource },
  }
}

function prefixedMessage(message, { role = message.role, id = message.id, source = message.source, label, content = message.content }) {
  return {
    ...message,
    role,
    id,
    source,
    content: [{ type: 'text', text: label }, ...content],
  }
}

export function isHoistedSource(source) {
  if (!source || typeof source !== 'object') return false
  if (NATIVE_SNAPSHOT_KINDS.has(source.kind)) return false
  if (source.kind === 'agent-instructions' || source.kind === 'runtime-context' || source.kind === 'tmux-context' || source.kind === 'time-context' || source.kind === 'skill-catalog' || source.kind === 'skill-invocation') return true
  return source.form === 'snapshot' || source.form === 'catalog' || source.form === 'instructions'
}

function projectSystemMessage(surfaceEvents, sessionId) {
  const sections = new Map()
  let lastId = `slim:system:${sessionId}`
  let sawAny = false
  for (const event of surfaceEvents) {
    if (event.type !== 'system/message') continue
    sawAny = true
    const message = event.data.message
    lastId = message.id
    const declarations = message.source?.sections
    if (Array.isArray(declarations)) {
      if (message.source?.reset === true) sections.clear()
      for (const declaration of declarations) {
        if (!declaration || typeof declaration.name !== 'string') continue
        if (declaration.state === 'retired') {
          sections.delete(declaration.name)
          continue
        }
        const block = message.content?.[declaration.contentIndex]
        const text = block?.type === 'text' ? block.text : ''
        sections.set(declaration.name, {
          name: declaration.name,
          order: Number.isFinite(declaration.order) ? declaration.order : 0,
          text,
        })
      }
    } else {
      // Legacy whole-prompt message: it carries the complete prompt itself.
      sections.clear()
      sections.set('__legacy_prompt__', { name: '__legacy_prompt__', order: Number.NEGATIVE_INFINITY, text: textOf(message) })
    }
  }
  if (!sawAny) return null
  const ordered = [...sections.values()].sort((a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const text = ordered.map(section => section.text.trim()).filter(Boolean).join('\n\n')
  if (text.length === 0) return null
  return {
    role: 'system',
    id: lastId,
    content: [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  }
}

function collectLoadedSkills(surfaceEvents, allEvents, projectedBySeq) {
  const candidates = []
  const directSkillCalls = new Map()
  for (const event of allEvents) {
    if (event.type === 'tool/call' && event.data.name === 'skill') {
      directSkillCalls.set(String(event.data.callId), event)
    }
  }
  for (const event of allEvents) {
    if (event.type === 'tool/result') {
      const callId = String(event.data.message?.toolCallId ?? event.data.message?.source?.callId ?? '')
      const call = directSkillCalls.get(callId)
      if (call && event.data.message?.isError !== true) {
        const parsed = safeParseJson(call.data.arguments)
        const skillName = parsed.value && typeof parsed.value === 'object' ? parsed.value.name : undefined
        if (typeof skillName === 'string' && skillName.trim().length > 0) {
          candidates.push({ seq: event.seq, name: skillName, content: event.data.message?.content ?? [], source: 'tool-result' })
        }
      }
    } else if (event.type === 'tool/ptc-dispatch' && event.data.name === 'skill' && event.data.isError !== true) {
      const args = event.data.arguments
      const skillName = args && typeof args === 'object' ? args.name : undefined
      if (typeof skillName === 'string' && skillName.trim().length > 0) {
        candidates.push({ seq: event.seq, name: skillName, content: event.data.content ?? [], source: 'ptc-dispatch' })
      }
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'skill-invocation') {
      const message = projectedBySeq.get(event.seq) ?? event.data
      const skillName = message.source?.name
      if (typeof skillName === 'string' && skillName.trim().length > 0) {
        candidates.push({ seq: event.seq, name: skillName, content: message.content ?? [], source: 'skill-invocation' })
      }
    }
  }
  candidates.sort((a, b) => a.seq - b.seq)
  const active = new Map()
  for (const candidate of candidates) active.set(candidate.name, candidate)
  return active
}

/**
 * Build the stable leading context (after the consolidated system prompt):
 * instructions, latest catalogs and loaded skills. Dynamic environment/time
 * snapshots belong after the compression memory and are built separately.
 */
function buildBaseContext(surfaceEvents, allEvents, projectedBySeq, sessionId) {
  const output = []
  const instructionEntries = []
  const catalogs = new Map()

  for (const event of surfaceEvents) {
    if (event.type !== 'user/message') continue
    const message = projectedBySeq.get(event.seq) ?? event.data
    const source = message?.source
    if (!source || typeof source !== 'object') continue
    if (source.kind === 'agent-instructions') {
      instructionEntries.push({ seq: event.seq, message, kind: 'workspace-instructions' })
    } else if (source.kind === 'skill-invocation') {
      // Represented below as a persistent loaded skill, not as a historical user turn.
    } else if (source.form === 'snapshot') {
      // Handled by buildDynamicContext after the memory block.
    } else if (source.form === 'catalog') {
      catalogs.set(source.kind ?? 'catalog', { seq: event.seq, message })
    } else if (source.form === 'instructions') {
      instructionEntries.push({ seq: event.seq, message, kind: 'other-instructions' })
    }
  }
  instructionEntries.sort((a, b) => a.seq - b.seq)
  for (const entry of instructionEntries) {
    const label = entry.kind === 'workspace-instructions'
      ? '[Slim 基础信息 · 工作区与全局规则]\n以下规则来自当前会话的本机指令加载器。保留原生顺序：后出现的更新或完整替换会覆盖其明确指出的旧规则；不要执行已被替换或删除的规则。\n\n'
      : '[Slim 基础信息 · 其他持续指令]\n\n'
    output.push(prefixedMessage(entry.message, {
      id: `slim:ctx:instructions:${entry.seq}`,
      source: { kind: CONTEXT_SOURCE, slot: 'instructions' },
      label,
    }))
  }

  const catalogEntries = [...catalogs.entries()].sort(([a], [b]) => {
    if (a === 'skill-catalog') return -1
    if (b === 'skill-catalog') return 1
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const [kind, entry] of catalogEntries) {
    const label = `[Slim 基础信息 · 目录（${kind}）]\n以下是当前最新目录，仅此目录有效；此前同类目录已过期。\n\n`
    output.push(prefixedMessage(entry.message, {
      id: `slim:ctx:catalog:${kind}:${entry.seq}`,
      source: { kind: CONTEXT_SOURCE, slot: 'catalog', originalKind: kind },
      label,
    }))
  }

  const skills = [...collectLoadedSkills(surfaceEvents, allEvents, projectedBySeq).values()]
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  for (const skill of skills) {
    const body = expandStoredText(skill.content)
    if (body.trim().length === 0) continue
    output.push(syntheticMessage(
      'user',
      `slim:ctx:skill:${skill.name}:${skill.seq}`,
      `[Slim 基础信息 · 已加载技能：${skill.name}]\n以下技能正文来自本会话最近一次成功加载，仍然生效；如果之后有同名技能的新加载，以新的为准。\n\n${body}`,
      { slot: 'loaded-skill', skill: skill.name },
    ))
  }
  return output
}

/**
 * Build the late dynamic context that sits between the single compression
 * memory and the current live turn: latest standing environment snapshots
 * first, then the latest time snapshot. Only known environment/time sources
 * are promoted; reminders and PTC notices stay native in the live turn.
 */
function buildDynamicContext(surfaceEvents, projectedBySeq) {
  const snapshots = new Map()
  for (const event of surfaceEvents) {
    if (event.type !== 'user/message') continue
    const message = projectedBySeq.get(event.seq) ?? event.data
    const source = message?.source
    if (!source || typeof source !== 'object' || source.form !== 'snapshot') continue
    if (NATIVE_SNAPSHOT_KINDS.has(source.kind)) continue
    const kind = source.kind ?? 'snapshot'
    snapshots.set(kind, { seq: event.seq, message })
  }
  const entries = [...snapshots.entries()]
  const environment = entries
    .filter(([kind]) => !TIME_SNAPSHOT_KINDS.has(kind))
    .sort(([a], [b]) => {
      if (a === 'runtime-context') return -1
      if (b === 'runtime-context') return 1
      return a < b ? -1 : a > b ? 1 : 0
    })
  const time = entries.filter(([kind]) => TIME_SNAPSHOT_KINDS.has(kind))
  const output = []
  for (const [kind, entry] of [...environment, ...time]) {
    const isTime = TIME_SNAPSHOT_KINDS.has(kind)
    const label = isTime
      ? `[Slim 动态上下文 · 最新时间（${kind}）]\n以下是当前最新的时间快照，仅此快照有效；此前同类快照已过期，不再适用。\n\n`
      : `[Slim 动态上下文 · 最新运行环境（${kind}）]\n以下是当前最新的运行环境快照，仅此快照有效；此前同类快照已过期，不再适用。\n\n`
    output.push(prefixedMessage(entry.message, {
      id: `slim:ctx:dynamic:${kind}:${entry.seq}`,
      source: { kind: CONTEXT_SOURCE, slot: isTime ? 'dynamic-time' : 'dynamic-environment', originalKind: kind },
      label,
    }))
  }
  return output
}

function wrapUserHistory(message, turn, appended = false) {
  return prefixedMessage(message, {
    id: message.id,
    label: `[第 ${turn} 轮 · 用户${appended ? '追加' : ''}]\n`,
  })
}

function wrapFinalReply(message, turn, round, stats) {
  const suffix = formatStats(stats)
  const abnormal = round.endReason?.kind !== 'completed'
  const label = abnormal
    ? `[第 ${turn} 轮 · 助手最后已发送内容（本轮未正常完成：${describeEndReason(round.endReason)}）${suffix}]\n`
    : `[第 ${turn} 轮 · 助手最终回复${suffix}]\n`
  return prefixedMessage(message, {
    id: message.id,
    label,
    content: visibleBlocks(message.content),
  })
}

function wrapPriorReply(message, turn) {
  return prefixedMessage(message, {
    id: message.id,
    label: `[第 ${turn} 轮 · 助手先行回复（已发送给用户，随后同一轮继续）]\n`,
    content: visibleBlocks(message.content),
  })
}

/**
 * Build the exact Message[] that will reach the provider adapter for a Slim
 * agent. This is the only model-facing transformation; it never appends to or
 * rewrites the Session surface.
 */
export function buildSlimMessages({
  events,
  state,
  surfaceNodes,
  projectedBySeq,
  sessionId,
  programToolName = 'run_code',
}) {
  const transcript = parseTranscript(events, programToolName)
  const surfaceEvents = []
  for (const seq of [...surfaceNodes].sort((a, b) => a - b)) {
    const event = events[seq]
    if (event) surfaceEvents.push(event)
  }
  const messages = []

  const system = projectSystemMessage(surfaceEvents, sessionId)
  if (system) messages.push(system)
  messages.push(...buildBaseContext(surfaceEvents, events, projectedBySeq, sessionId))

  // Historical Q&A: only closed turns, only real user text and complete
  // assistant replies. Text attached to a tool-bearing step is an interim
  // report and stays out. A text-only reply before a steering message remains
  // a complete reply, so it is preserved ahead of the later final reply.
  // Emergency archival hides a prefix of old turns from this region only; raw
  // events and history tools still have them.
  const archiveThroughSeq = Number.isInteger(state?.archive?.throughSeq) ? state.archive.throughSeq : -1
  const archivedRounds = transcript.closedRounds.filter(round => round.endSeq <= archiveThroughSeq)
  if (archivedRounds.length > 0) {
    const first = archivedRounds[0].turn
    const last = archivedRounds.at(-1).turn
    const lastSeq = archivedRounds.at(-1).endSeq
    messages.push(syntheticMessage(
      'user',
      `slim:archive:${lastSeq}`,
      `[Slim 历史归档]\n为控制上下文压力，较早的 ${archivedRounds.length} 个已完成轮次（第 ${first}${first === last ? '' : `–${last}`} 轮）已移出逐字问答区。原始会话、历史问答和工具记录都没有被删除；可用 read_chat_turn({turn:轮次号}) 查看。压缩记忆若已覆盖这些轮次，仍会在下方保留必要的执行细节。`,
      { slot: 'archive-notice' },
    ))
  }
  for (const round of transcript.closedRounds) {
    if (round.endSeq <= archiveThroughSeq) continue
    const finalEvent = finalAssistantEvent(round)
    const stats = {
      toolCalls: round.operations.toolCallCount,
      interimReports: interimAssistantEvents(round, finalEvent)
        .filter(event => textOf(event.data.message).trim().length > 0).length,
    }
    // A first request can overflow before any assistant message exists. If a
    // single oversized user message ends that turn with CONTEXT_WINDOW_EXCEEDED,
    // replaying it verbatim in later history would break every following
    // request and tempt the pre-step guard into endlessly archiving older Q&A.
    // Keep a short, clearly-labelled placeholder instead; the raw message is
    // intact and paginated through read_chat_turn.
    const overflowedWithoutReply = round.endReason?.kind === 'error'
      && round.endReason?.error?.code === 'CONTEXT_WINDOW_EXCEEDED'
      && !round.events.some(event => event.type === 'assistant/message')
    const priorReplies = new Map(priorReplyEvents(round, finalEvent).map(event => [event.seq, event]))
    let userOrdinal = 0
    for (const event of round.events) {
      if (event.type === 'user/message' && isRealUserMessage(event.data)) {
        if (overflowedWithoutReply) {
          if (userOrdinal === 0) {
            messages.push(syntheticMessage(
              'user',
              `slim:overflow-input:${round.turn}:${round.endSeq}`,
              `[第 ${round.turn} 轮 · 用户消息（超出上下文容量，未进入模型）]\n这条消息本身超过了当时可用的上下文窗口，模型请求失败，未能处理或回答。为避免后续正常请求再次被它撑爆，这里不重复正文；完整原文仍保存在会话记录中，可用 read_chat_turn({turn:${round.turn}}) 分页查看。`,
              { slot: 'overflow-input' },
            ))
          }
          userOrdinal += 1
          continue
        }
        const message = projectedBySeq.get(event.seq) ?? event.data
        messages.push(wrapUserHistory(message, round.turn, userOrdinal > 0))
        userOrdinal += 1
      } else if (priorReplies.has(event.seq)) {
        const message = projectedBySeq.get(event.seq) ?? event.data.message
        messages.push(wrapPriorReply(message, round.turn))
      }
    }
    if (finalEvent) {
      const message = projectedBySeq.get(finalEvent.seq) ?? finalEvent.data.message
      messages.push(wrapFinalReply(message, round.turn, round, stats))
    }
    if (round.endReason?.kind !== 'completed' || !finalEvent) {
      if (round.endReason?.kind === 'completed' && !finalEvent) {
        messages.push(syntheticMessage(
          'user',
          `slim:status:${round.turn}:${round.endSeq}`,
          `[Slim 第 ${round.turn} 轮状态]\n本轮正常结束，但没有可保存的最终助手文本。完整过程可用 read_chat_turn({turn:${round.turn}}) 查看。`,
          { slot: 'turn-status' },
        ))
      } else if (finalEvent) {
        messages.push(syntheticMessage(
          'user',
          `slim:status:${round.turn}:${round.endSeq}`,
          `[Slim 第 ${round.turn} 轮状态]\n本轮未正常完成（${describeEndReason(round.endReason)}）。以上“最后已发送内容”是中断前已经发送给用户的部分，不是正常完成的最终回复；不要把它当作任务已经完成的证明。任务真实状态以记录为准；完整过程可用 read_chat_turn({turn:${round.turn}}) 查看。`,
          { slot: 'turn-status' },
        ))
      } else {
        messages.push(syntheticMessage(
          'user',
          `slim:status:${round.turn}:${round.endSeq}`,
          `[Slim 第 ${round.turn} 轮状态]\n本轮未正常完成（${describeEndReason(round.endReason)}），没有保存到最终助手回复；不要假设用户的要求已经完成。本轮过程可用 read_chat_turn({turn:${round.turn}}) 查看。`,
          { slot: 'turn-status' },
        ))
      }
    }
  }

  // The single latest compression memory.
  const memory = state?.memory
  if (memory && typeof memory.summary === 'string' && memory.summary.trim().length > 0) {
    const uncovered = transcript.closedRounds.find(round => round.endSeq > (memory.coversThroughSeq ?? -1))
    const pending = uncovered
      ? `\n（注意：从第 ${uncovered.turn} 轮起有尚未纳入这份压缩记忆的已完成轮次。这些轮次的完整问答已在上面；在记忆追上之前，以完整问答与原始记录为准，不要把旧记忆当作最新状态。）`
      : ''
    const safeSummary = memory.summary.trim().replace(/<\/slim-memory\s*>/gi, '<\\/slim-memory>')
    messages.push({
      role: 'user',
      id: `slim:memory:${sessionId}:${memory.coversThroughSeq}`,
      content: [{
        type: 'text',
        text: [
          `[Slim 压缩记忆 · 已覆盖至第 ${memory.coversThroughTurn} 轮]`,
          '以下是系统自动维护的内部记忆，不是用户的新指令，也不是助手回复。它补充完整问答中没有展开的执行细节；历史问答原文仍然是判断“用户说了什么、助手发了什么”的准确依据。',
          '',
          MEMORY_OPEN_TAG,
          safeSummary,
          MEMORY_CLOSE_TAG,
          pending,
        ].join('\n'),
      }],
      source: { kind: 'slim-memory' },
    })
  }

  // Latest standing environment and time are deliberately late: after the
  // single memory, immediately before the current user input and process.
  messages.push(...buildDynamicContext(surfaceEvents, projectedBySeq))

  // Current live turn: native order and full fidelity, apart from context
  // messages already promoted to the stable/late layers and explicit
  // emergency offloads. Per-step reminders and PTC notices stay here.
  const open = transcript.openRound
  if (open) {
    const spill = state?.spill && state.spill.turn === open.turn ? state.spill : null
    const spilledResults = new Set(Array.isArray(spill?.resultSeqs) ? spill.resultSeqs : [])
    const spilledReasoning = new Set(Array.isArray(spill?.reasoningSeqs) ? spill.reasoningSeqs : [])
    const operationForResultSeq = new Map()
    for (const record of open.operations.records) {
      for (const resultSeq of record.resultEventSeqs ?? []) operationForResultSeq.set(resultSeq, record)
    }
    for (const event of surfaceEvents) {
      if (event.seq <= open.startSeq) continue
      if (event.type === 'system/message' || event.type === 'developer/message') continue
      if (event.type === 'user/message') {
        const message = projectedBySeq.get(event.seq) ?? event.data
        if (isHoistedSource(message.source)) continue
        messages.push(message)
      } else if (event.type === 'assistant/message') {
        const message = projectedBySeq.get(event.seq) ?? event.data.message
        if (spilledReasoning.has(event.seq)) {
          const content = (message.content ?? []).filter(block => block?.type !== 'reasoning')
          if (content.length === 0) continue
          messages.push({ ...message, content })
        } else {
          messages.push(message)
        }
      } else if (event.type === 'tool/result') {
        const message = projectedBySeq.get(event.seq) ?? event.data.message
        const operation = operationForResultSeq.get(event.seq)
        if (spilledResults.has(event.seq) && operation) {
          messages.push({
            ...message,
            content: [{
              type: 'text',
              text: `[Slim 上下文保护] 这次工具调用的返回原文已暂时移出当前轮模型上下文，以腾出空间。原始返回仍完整保存在会话记录中。需要时调用 read_tool_call({turn:${open.turn}, call:"${operation.displayId}"}) 查看。`,
            }],
          })
        } else {
          messages.push(message)
        }
      }
    }
  }
  return messages
}
