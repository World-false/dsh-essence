import {
  describeEndReason,
  finalAssistantEvent,
  formatResultBlocks,
  hasToolCall,
  isRealUserMessage,
  textOf,
} from './events.js'
import {
  resultContentOfRecord,
  resultTextOfRecord,
  singleLine,
  spillInfoForContent,
  statusHint,
  summarizeInvocation,
} from './describe.js'

function assistantText(message) {
  return textOf(message)
}

function timelineForRound(round) {
  const closed = round.closed === true
  const finalEvent = closed ? finalAssistantEvent(round) : undefined
  const items = []
  let firstRealUser = true
  for (const event of round.events) {
    if (event.type === 'user/message' && isRealUserMessage(event.data)) {
      items.push({ kind: 'user', seq: event.seq, message: event.data, first: firstRealUser })
      firstRealUser = false
    } else if (event.replacesDialogue) {
      items.push({ kind: 'replacement-context', seq: event.seq, message: event.data })
    } else if (event.type === 'assistant/message' && event !== finalEvent) {
      if (assistantText(event.data.message).trim().length > 0) {
        const kind = closed ? (hasToolCall(event.data.message) ? 'interim' : 'prior-reply') : 'live-assistant'
        items.push({ kind, seq: event.seq, message: event.data.message })
      }
    } else if (event.type === 'assistant/message' && event === finalEvent) {
      items.push({ kind: 'final', seq: event.seq, message: event.data.message })
    }
  }
  for (const record of round.operations.records) {
    items.push({ kind: 'operation', seq: record.startSeq, record })
  }
  const order = new Map(round.events.map((e,i) => [e.seq,i]))
  items.sort((a,b) => order.get(a.seq) - order.get(b.seq))
  return { items, finalEvent, closed }
}

function renderOperationLine(record) {
  const indent = '  '.repeat(record.depth)
  const wrapperNote = record.isWrapper
    ? `（程序入口${record.hasChildren ? `，内部 ${record.children.length} 次调用；入口不重复计入统计` : '，无内部工具调用'}）`
    : ''
  return `${indent}[${record.displayId}] ${summarizeInvocation(record)}${wrapperNote}${statusHint(record)}`
}

/** One short preview per native turn, including archived and in-progress turns. */
export function formatTurnList(rounds) {
  const lines = [`当前会话共 ${rounds.length} 轮`]
  for (const round of rounds) {
    const user = round.events.find(event => event.type === 'user/message' && isRealUserMessage(event.data))
    const preview = user ? singleLine(textOf(user.data), 60) || '[无文本内容]' : '[无用户消息]'
    const status = round.closed ? singleLine(describeEndReason(round.endReason)) : '进行中'
    lines.push(`第 ${round.turn} 轮｜${preview}｜${round.operations.toolCallCount} 次工具调用｜${status}`)
  }
  return lines.join('\n') + '\n'
}

function lookupHintForRound(round, resultOnly = false) {
  const records = round.operations.records
  const example = records.find(record => !record.isWrapper) ?? records[0]
  if (!example) return '本轮没有工具调用。'
  const args = `turn: ${round.turn}, call: ${JSON.stringify(example.displayId)}`
  if (resultOnly) {
    return `只读返回结果：read_tool_call({ ${args}, mode: "result" })。需要调用参数时省略 mode。`
  }
  const instruction = round.closed ? '查询某次调用详情' : '当前轮尚未结束；如需查看已有调用详情'
  return `${instruction}：read_tool_call({ ${args} })（P1 等程序入口同样可查）。`
}

/** Plain-text full work-process overview for one round, before paging. */
export function formatTurnOverview(round) {
  const { items, closed } = timelineForRound(round)
  const interim = items.filter(item => item.kind === 'interim').length
  const toolCalls = round.operations.toolCallCount
  const lines = [`第 ${round.turn} 轮`]
  const statsParts = []
  if (toolCalls > 0) statsParts.push(`${toolCalls} 次工具调用`)
  if (interim > 0) statsParts.push(`${interim} 次中途汇报`)
  if (statsParts.length > 0) lines.push(`共 ${statsParts.join('，')}`)
  lines.push(`状态：${closed ? describeEndReason(round.endReason) : '进行中（当前轮尚未结束）'}`)
  lines.push('说明：[NNN] 是真实工具操作编号；[P1] 是程序入口编号，P1 的子调用仍各自占 [NNN] 且可单独查询。')
  lines.push('')

  for (const item of items) {
    if (item.kind === 'user') {
      lines.push(`${item.first ? '用户' : '用户追加'}：`)
      lines.push(assistantText(item.message) || '[无文本内容]')
      lines.push('')
    } else if (item.kind === 'replacement-context') {
      lines.push('原生替换上下文（不是用户原话）：', formatResultBlocks(item.message.content), '')
    } else if (item.kind === 'interim') {
      lines.push('助手中途汇报：')
      lines.push(assistantText(item.message))
      lines.push('')
    } else if (item.kind === 'prior-reply') {
      lines.push('助手先行回复（已发送给用户，随后同一轮继续）：')
      lines.push(assistantText(item.message))
      lines.push('')
    } else if (item.kind === 'live-assistant') {
      lines.push('助手已发送内容（当前轮尚未结束，不是最终回复）：')
      lines.push(assistantText(item.message))
      lines.push('')
    } else if (item.kind === 'operation') {
      lines.push(renderOperationLine(item.record))
    } else if (item.kind === 'final') {
      const abnormal = round.endReason?.kind !== 'completed'
      lines.push(abnormal ? `助手最后已发送内容（未正常完成：${describeEndReason(round.endReason)}）：` : '助手最终回复：')
      lines.push(assistantText(item.message) || '[无文本内容]')
      lines.push('')
    }
  }
  lines.push(lookupHintForRound(round))
  return lines.join('\n').trimEnd() + '\n'
}

/** A separate view for finding call ids without pulling dialogue or results into the model. */
export function formatTurnToolCatalog(round) {
  const { records, toolCallCount } = round.operations
  const lines = [
    `第 ${round.turn} 轮`,
    `共 ${toolCallCount} 次工具调用`,
    `状态：${round.closed ? describeEndReason(round.endReason) : '进行中（当前轮尚未结束）'}`,
  ]
  if (records.length > 0) {
    lines.push('工具调用目录（[P编号] 是程序入口，其内部调用可单独查询）：')
    for (const record of records) {
      const indent = '  '.repeat(record.depth)
      const summary = singleLine(summarizeInvocation(record), 120)
      const wrapper = record.isWrapper ? '（程序入口）' : ''
      const parent = record.parent ? `（父调用 [${record.parent.displayId}]）` : ''
      const status = statusHint(record) || '（成功）'
      lines.push(`${indent}[${record.displayId}] ${summary}${wrapper}${status}${parent}`)
    }
  }
  lines.push(lookupHintForRound(round, true))
  return lines.join('\n').trimEnd() + '\n'
}

function prettyArguments(record) {
  if (record.validJson === false) {
    return `以下为模型给出的原始参数（不是合法 JSON，仍原样保留）：\n${record.rawArguments}`
  }
  try {
    return JSON.stringify(record.arguments, null, 2)
  } catch {
    return String(record.rawArguments ?? '')
  }
}

/** Plain-text detail for one invocation, optionally limited to its saved outcome. */
export function formatCallDetail(round, record, { resultOnly = false } = {}) {
  const lines = []
  lines.push(record.isWrapper
    ? `第 ${round.turn} 轮 · 程序入口 [${record.displayId}]`
    : `第 ${round.turn} 轮 · 调用 [${record.displayId}]`)
  lines.push(`工具：${record.name}`)
  const errorCode = record.error?.code ? `（${record.error.code}）` : ''
  lines.push(`状态：${record.statusLabel}${record.isError ? errorCode : ''}`)
  if (record.error) {
    const reason = record.error.reason ? `；${singleLine(record.error.reason, 500)}` : ''
    lines.push(`错误信息：${record.error.name ?? '(未提供名称)'} / ${record.error.code ?? '(未提供代码)'}${reason}`)
  }
  if (!resultOnly) {
    lines.push(`调用类型：${record.kind === 'ptc' ? 'PTC 程序内部调用' : '模型直接调用'}`)
    if (record.isWrapper) {
      lines.push(`程序入口：是（${record.hasChildren ? `包含 ${record.children.length} 次内部调用` : '没有内部工具调用'}${record.hasChildren ? '；入口不重复计入工具调用统计' : ''}）`)
    }
    if (record.parentCallId) lines.push(`父调用 ID：${record.parentCallId}`)
    if (record.rootCallId && record.rootCallId !== record.callId) lines.push(`根程序调用 ID：${record.rootCallId}`)
    lines.push(`原始调用标识：${record.callId}`)
    lines.push(`开始事件 seq：${record.startSeq}${record.resultEvent ? `；返回事件 seq：${record.resultEvent.seq}` : ''}`)
    lines.push('', '调用参数（完整）：', prettyArguments(record))
  }
  lines.push('')

  const content = resultContentOfRecord(record)
  if (content === undefined) {
    if (record.startEvent.hiddenResult) lines.push('返回结果：原生有效历史未提供；不从原始日志恢复。')
    else lines.push('返回结果：未记录。', '会话事件中只有这次调用的开始记录，没有对应的结束记录。它可能被中断、被取消，或宿主在崩溃前没有保存结束事件；不能把它当作成功。')
  } else {
    lines.push('返回结果（会话记录实际保存的完整内容）：')
    lines.push(formatResultBlocks(content) || '（返回内容为空）')
  }
  lines.push('')

  if (!resultOnly && (record.resultEventSeqs?.length ?? 0) > 1) {
    lines.push(`结果版本说明：这次调用共有 ${record.resultEventSeqs.length} 条结果事件（seq ${record.resultEventSeqs.join('、')}）。上面展示当前有效顺序中的最后一个结果，不返回已替换的旧正文。`)
  }
  if (content !== undefined) {
    const spill = spillInfoForContent(content)
    for (const notice of spill.notices) lines.push(`保存完整性提示：${notice}`)
    if ((content ?? []).some(block => block?.type === 'image')) {
      lines.push('图片说明：会话事件保存的是图片引用（attachmentId)，不是图片字节；附件是否仍可读取取决于宿主的附件存储。')
    }
  }
  if (!resultOnly) {
    lines.push('取回边界：以上返回内容限于当前会话实际保存且原生有效的记录。模型曾看到的临时值、工具内部结构化值，以及宿主在保存时已经截断或删除的内容，本工具无法补回，也不会声称已经返回这些内容。')
  }
  // Trim only formatting, not the end of a saved result without any notices.
  if (resultOnly && lines.at(-1) === '') return lines.join('\n')
  return lines.join('\n').trimEnd() + '\n'
}

function trimSurrogatePair(text, end, total) {
  if (end <= 0 || end >= total) return end
  const code = text.charCodeAt(end - 1)
  if (code >= 0xD800 && code <= 0xDBFF) return end - 1
  return end
}

/**
 * Slice one long tool result by UTF-16 character offsets. Never silently drops
 * the tail: always return totalChars, and nextOffset if more content exists.
 */
export function pageText(fullText, { offset = 0, limit = 1_000_000, min = 1000, max = 1_000_000 } = {}) {
  const total = fullText.length
  const requested = Math.max(0, Number.isInteger(offset) ? offset : 0)
  const start = Math.min(requested, total)
  if (start === total) {
    const text = requested > total
      ? `[分页：offset=${requested} 已越界；当前视图内容总长度为 ${total} 个字符。]`
      : `[分页：已到内容末尾，当前视图共 ${total} 个字符。]`
    return { text, offset: start, totalChars: total }
  }
  const clampedLimit = Math.min(max, Math.max(min, Number.isInteger(limit) ? limit : max))
  const end = trimSurrogatePair(fullText, Math.min(total, start + clampedLimit), total)
  const slice = fullText.slice(start, end)
  const hasMore = end < total
  const text = hasMore
    ? `${slice}\n\n[分页：本页展示第 ${start}–${end - 1} 个字符，共 ${total} 个字符。还有 ${total - end} 个字符未显示；请以 offset=${end}（nextOffset=${end}）继续查询，不要假设本页就是完整内容。]`
    : slice
  return {
    text,
    offset: start,
    totalChars: total,
    ...(hasMore ? { nextOffset: end } : {}),
  }
}

/** For downstream tests/diagnostics: the page hint is part of the returned text. */
export function pageOpened(round, record, page) {
  return {
    turn: round.turn,
    call: record.displayId,
    ...page,
  }
}

function compressionArgs(record) {
  if (record.validJson === false) return `原始参数（非法 JSON，原样保留）：\n${record.rawArguments}`
  try {
    return JSON.stringify(record.arguments, null, 2)
  } catch {
    return String(record.rawArguments ?? '')
  }
}

function normalizedResultForComparison(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
}

/**
 * Find only the safest compression-material duplicate: a direct PTC child
 * whose saved result is exactly the same as its program wrapper's saved result
 * after line-ending normalization and outer whitespace trim. Both invocations
 * keep their own headers, status and arguments; only the repeated result body
 * is replaced by a reference to the earlier wrapper. Missing/empty results and
 * merely similar or contained text are never deduplicated. Raw events and
 * history queries are untouched.
 */
function findExactWrapperChildResultDuplicates(round) {
  const duplicates = new Map()
  const wrappers = new Map()
  for (const record of round.operations.records) {
    // A program entry such as run_code is a top-level record (no parent), so
    // requiring a wrapper parent here excluded every real PTC entry.
    if (!record.isWrapper) continue
    if (record.resultEvent === undefined) continue
    const normalized = normalizedResultForComparison(resultTextOfRecord(record))
    if (normalized.length === 0) continue
    wrappers.set(record.displayId, normalized)
  }
  for (const record of round.operations.records) {
    const parent = record.parent
    if (!parent?.isWrapper || record.isWrapper || record.resultEvent === undefined) continue
    const wrapperText = wrappers.get(parent.displayId)
    if (wrapperText === undefined) continue
    const normalized = normalizedResultForComparison(resultTextOfRecord(record))
    if (normalized.length > 0 && normalized === wrapperText) {
      duplicates.set(record.displayId, parent.displayId)
    }
  }
  return duplicates
}

/**
 * Full, chronological records for the compression model. Material is returned
 * as fragments so the caller can pack or split them without dropping bytes.
 */
export function buildCompressionMaterial(rounds) {
  const fragments = []
  for (const round of rounds) {
    const { items, finalEvent, closed } = timelineForRound(round)
    const duplicateResults = findExactWrapperChildResultDuplicates(round)
    fragments.push(`## 第 ${round.turn} 轮\n状态：${closed ? describeEndReason(round.endReason) : '尚未结束'}\n`)
    for (const item of items) {
      if (item.kind === 'user') {
        fragments.push(`${item.first ? '### 用户原话（用户真实输入，原样保留）' : '### 用户追加原话（本轮进行中追加，原样保留）'}\n${textOf(item.message) || '（无文本；可能只有附件）'}\n`)
      } else if (item.kind === 'replacement-context') {
        fragments.push(`### 原生替换上下文（不是用户原话）\n${formatResultBlocks(item.message.content)}\n`)
      } else if (item.kind === 'interim') {
        fragments.push(`### 助手中途汇报（已发送给用户；不是待发送草稿）\n${textOf(item.message)}\n`)
      } else if (item.kind === 'prior-reply') {
        fragments.push(`### 助手先行回复（已发送给用户；不是最终回复，同一轮随后继续）\n${textOf(item.message)}\n`)
      } else if (item.kind === 'operation') {
        const record = item.record
        const resultText = resultTextOfRecord(record)
        const duplicateOf = duplicateResults.get(record.displayId)
        const resultSection = duplicateOf !== undefined
          ? `返回结果：与上方 [${duplicateOf}] 的返回结果完全相同（仅统一换行并去掉首尾空白），此处只引用一次，不重复正文；原记录未改动。`
          : (resultText === undefined ? '（没有保存到结束记录；调用结果未知）' : (resultText || '（空内容）'))
        fragments.push([
          `### 工具调用 [${record.displayId}] · ${record.name}`,
          `状态：${record.statusLabel}${record.error?.code ? `（${record.error.code}）` : ''}`,
          `说明：${summarizeInvocation(record)}`,
          '调用参数：',
          compressionArgs(record),
          '返回结果（会话保存内容）：',
          resultSection,
          '',
        ].join('\n'))
      } else if (item.kind === 'final') {
        const abnormal = round.endReason?.kind !== 'completed'
        fragments.push(`${abnormal ? '### 助手最后已发送内容（本轮未正常完成；已发送给用户）' : '### 助手最终回复（已经发送给用户；不要再次发送或重新作答）'}\n${textOf(item.message)}\n`)
      }
    }
    if (!finalEvent) {
      fragments.push(closed
        ? '### 本轮结束状态\n本轮没有保存到最终助手回复，不能视为已经回答完成。\n'
        : '### 当前记录结尾\n本轮仍在进行中。\n')
    }
  }
  return fragments
}

export function createCompressionQueue(fragments) {
  const queue = []
  for (const item of fragments) {
    if (typeof item === 'string') {
      if (item.length > 0) queue.push({ text: item, part: 1 })
    } else if (item && typeof item.text === 'string' && item.text.length > 0) {
      queue.push({ text: item.text, part: Number.isSafeInteger(item.part) && item.part >= 1 ? item.part : 1 })
    }
  }
  return queue
}

function takeFragmentPrefix(text, part, maxChars) {
  const suffix = `\n（同一段材料续，第 ${part} 片）\n`
  let cut = maxChars - suffix.length
  const newline = text.lastIndexOf('\n', cut - 1)
  if (newline >= Math.floor(cut * 0.5)) cut = newline + 1
  cut = trimSurrogatePair(text, cut, text.length)
  if (cut <= 0) cut = 1
  return {
    chunk: text.slice(0, cut) + suffix,
    rest: text.slice(cut),
  }
}

/**
 * Pop one request-sized chunk from the front of a mutable queue of unsent
 * fragments. Never discards bytes, avoids standalone tiny header batches, and
 * leaves remaining material intact so later batches can repack cleanly when
 * working memory grows.
 */
export function takeCompressionChunk(queue, budgetChars) {
  if (!Array.isArray(queue) || queue.length === 0) return null
  const max = Math.max(1000, Math.floor(budgetChars))
  let current = ''
  while (queue.length > 0) {
    const next = queue[0]
    if (current.length === 0) {
      if (next.text.length <= max) {
        current = queue.shift().text
        continue
      }
      const { chunk, rest } = takeFragmentPrefix(next.text, next.part, max)
      if (rest.length > 0) queue[0] = { text: rest, part: next.part + 1 }
      else queue.shift()
      return chunk
    }
    if (current.length + 1 + next.text.length <= max) {
      current = `${current}\n${queue.shift().text}`
      continue
    }
    if (next.text.length > max && current.length <= Math.floor(max * 0.5)) {
      const combined = `${current}\n${next.text}`
      const { chunk, rest } = takeFragmentPrefix(combined, next.part, max)
      if (rest.length > 0) queue[0] = { text: rest, part: next.part + 1 }
      else queue.shift()
      return chunk
    }
    break
  }
  return current || null
}

/** Greedy packing into request-sized chunks. Splitting never discards text. */
export function packCompressionFragments(fragments, budgetChars) {
  const queue = createCompressionQueue(fragments)
  const chunks = []
  for (;;) {
    const chunk = takeCompressionChunk(queue, budgetChars)
    if (chunk === null) break
    chunks.push(chunk)
  }
  return chunks
}

export function findRound(transcript, turn) {
  const round = transcript.byTurn.get(turn)
  if (!round) return undefined
  return round
}
