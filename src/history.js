import {
  compressionEndReason,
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

/**
 * Dialogue body for display/search: plain text plus image/file placeholders
 * (with attachment names), reusing formatResultBlocks' `[图片引用…]` /
 * `[文件引用…]` style. Pure-text messages are unchanged; attachment-only
 * messages no longer collapse to empty/`[无文本内容]`.
 */
function messageBodyText(message, { compression = false } = {}) {
  const text = textOf(message)
  const media = formatResultBlocks(
    (message?.content ?? []).filter(block => block?.type === 'image' || block?.type === 'file'),
    compression ? { compression: true } : undefined,
  )
  if (!media) return text
  return text ? `${text}\n${media}` : media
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
      if (messageBodyText(event.data.message).trim().length > 0) {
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

function operationStats({ records, toolCallCount }) {
  const entries = records.filter(record => record.isWrapper)
  if (!entries.length) return `${toolCallCount} 次工具调用`
  const standalone = entries.filter(record => record.counted).length
  const note = standalone ? `（含 ${standalone} 个无子调用的入口）` : ''
  return `程序入口 ${entries.length} 个 · 工具调用 ${toolCallCount} 次${note}`
}

/** One short preview per native turn, including archived and in-progress turns. */
export function formatTurnList(rounds) {
  const lines = [`当前会话共 ${rounds.length} 轮`]
  for (const round of rounds) {
    const user = round.events.find(event => event.type === 'user/message' && isRealUserMessage(event.data))
    if (!user) {
      lines.push(`第 ${round.turn} 轮｜[无用户消息]｜${operationStats(round.operations)}｜${round.closed ? singleLine(describeEndReason(round.endReason)) : '进行中'}`)
      continue
    }
    const hasMedia = (user.data.content ?? []).some(block => block?.type === 'image' || block?.type === 'file')
    // Media-bearing previews get a wider slice so the placeholder/attachment
    // name survives truncation; pure-text previews keep the original 60 chars.
    const preview = singleLine(messageBodyText(user.data), hasMedia ? 120 : 60) || '[无文本内容]'
    const status = round.closed ? singleLine(describeEndReason(round.endReason)) : '进行中'
    lines.push(`第 ${round.turn} 轮｜${preview}｜${operationStats(round.operations)}｜${status}`)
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

/** Plain-text full work-process overview for one round. */
export function formatTurnOverview(round) {
  const { items, closed } = timelineForRound(round)
  const interim = items.filter(item => item.kind === 'interim').length
  const lines = [`第 ${round.turn} 轮`]
  const statsParts = []
  if (round.operations.toolCallCount > 0) statsParts.push(operationStats(round.operations))
  if (interim > 0) statsParts.push(`${interim} 次中途汇报`)
  if (statsParts.length > 0) lines.push(statsParts.join(' · '))
  lines.push(`状态：${closed ? describeEndReason(round.endReason) : '进行中（当前轮尚未结束）'}`)
  if (round.operations.records.length) lines.push('说明：[NNN] 是工具调用编号，[P编号] 是程序入口。有子调用的入口不重复计入工具调用次数。')
  lines.push('')

  for (const item of items) {
    if (item.kind === 'user') {
      lines.push(`${item.first ? '用户' : '用户追加'}：`)
      lines.push(messageBodyText(item.message) || '[无文本内容]')
      lines.push('')
    } else if (item.kind === 'replacement-context') {
      lines.push('原生替换上下文（不是用户原话）：', formatResultBlocks(item.message.content), '')
    } else if (item.kind === 'interim') {
      lines.push('助手中途汇报：')
      lines.push(messageBodyText(item.message))
      lines.push('')
    } else if (item.kind === 'prior-reply') {
      lines.push('助手先行回复（已发送给用户，随后同一轮继续）：')
      lines.push(messageBodyText(item.message))
      lines.push('')
    } else if (item.kind === 'live-assistant') {
      lines.push('助手已发送内容（当前轮尚未结束，不是最终回复）：')
      lines.push(messageBodyText(item.message))
      lines.push('')
    } else if (item.kind === 'operation') {
      lines.push(renderOperationLine(item.record))
    } else if (item.kind === 'final') {
      const abnormal = round.endReason?.kind !== 'completed'
      lines.push(abnormal ? `助手最后已发送内容（未正常完成：${describeEndReason(round.endReason)}）：` : '助手最终回复：')
      lines.push(messageBodyText(item.message) || '[无文本内容]')
      lines.push('')
    }
  }
  lines.push(lookupHintForRound(round))
  return lines.join('\n').trimEnd() + '\n'
}

/** A separate view for finding call ids without pulling dialogue or results into the model. */
export function formatTurnToolCatalog(round) {
  const { records } = round.operations
  const lines = [
    `第 ${round.turn} 轮`,
    operationStats(round.operations),
    `状态：${round.closed ? describeEndReason(round.endReason) : '进行中（当前轮尚未结束）'}`,
  ]
  if (records.length > 0) {
    lines.push('工具调用目录（[P编号] 是程序入口，有子调用的入口不重复计数。子调用可单独查询）：')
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

function compressionArgs(record) {
  if (record.validJson === false) return `Raw arguments (invalid JSON):\n${record.rawArguments}`
  try {
    return JSON.stringify(record.arguments, null, 2)
  } catch {
    return String(record.rawArguments ?? '')
  }
}

function compressionResult(record) {
  const content = resultContentOfRecord(record)
  return content === undefined ? undefined : formatResultBlocks(content, { compression: true })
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
    const normalized = normalizedResultForComparison(compressionResult(record))
    if (normalized.length === 0) continue
    wrappers.set(record.displayId, normalized)
  }
  for (const record of round.operations.records) {
    const parent = record.parent
    if (!parent?.isWrapper || record.isWrapper || record.resultEvent === undefined) continue
    const wrapperText = wrappers.get(parent.displayId)
    if (wrapperText === undefined) continue
    const normalized = normalizedResultForComparison(compressionResult(record))
    if (normalized.length > 0 && normalized === wrapperText) {
      duplicates.set(record.displayId, parent.displayId)
    }
  }
  return duplicates
}

const RECORD_BODY_TAG_RE = /<(\/?record-body)>/gi

function escapeRecordBodyTags(text) {
  return String(text ?? '').replace(RECORD_BODY_TAG_RE, '&lt;$1&gt;')
}

/**
 * Full, chronological records for the compression model. Material is returned
 * as fragments so the caller can pack or split them without dropping bytes.
 * Pass `{ delimited: true }` only when sending material to the compression
 * model so default digest hashing in `store.js` remains byte-for-byte stable.
 */
export function buildCompressionMaterial(rounds, { includedSeqs, delimited = false } = {}) {
  const body = text => (delimited ? `<record-body>\n${escapeRecordBodyTags(text)}\n</record-body>` : text)
  const fragments = []
  for (const round of rounds) {
    const { items, finalEvent, closed } = timelineForRound(round)
    const duplicateResults = findExactWrapperChildResultDuplicates(round)
    fragments.push(`## Turn ${round.turn}\nStatus: ${closed ? compressionEndReason(round.endReason) : 'in progress'}\n`)
    for (const item of items) {
      // In a partial preview the shared history already carries the visible dialogue.
      // Keep the event positions relative to calls, and retain anything absent from that projection.
      if (item.message && includedSeqs?.has(item.seq)) {
        fragments.push(`[${item.kind} · see dialogue for Turn ${round.turn}]\n`)
        continue
      }
      if (item.kind === 'user') {
        const userText = delimited ? messageBodyText(item.message, { compression: true }) : textOf(item.message)
        fragments.push(`${item.first ? '### User (verbatim)' : '### User follow-up (verbatim, same turn)'}\n${body(userText || '(No text, possibly attachments only)')}\n`)
      } else if (item.kind === 'replacement-context') {
        fragments.push(`### Native replacement context (not user text)\n${body(formatResultBlocks(item.message.content, { compression: true }))}\n`)
      } else if (item.kind === 'interim') {
        const text = messageBodyText(item.message, { compression: true })
        if (text.trim()) fragments.push(`### Assistant progress (delivered, not a draft)\n${body(text)}\n`)
      } else if (item.kind === 'prior-reply') {
        const text = messageBodyText(item.message, { compression: true })
        if (text.trim()) fragments.push(`### Earlier assistant reply (delivered, turn continued)\n${body(text)}\n`)
      } else if (item.kind === 'operation') {
        const record = item.record
        const resultText = compressionResult(record)
        const duplicateOf = duplicateResults.get(record.displayId)
        const resultSection = duplicateOf !== undefined
          ? `Same result as [${duplicateOf}] above after normalizing line endings and trimming outer whitespace. Original record unchanged.`
          : (resultText === undefined ? '(No end record, outcome unknown)' : (resultText ? body(resultText) : '(Empty)'))
        fragments.push([
          `### Tool call [${record.displayId}] · ${record.name}`,
          `Status: ${record.status}${record.error?.code ? ` (${record.error.code})` : ''}`,
          'Arguments:',
          body(compressionArgs(record)),
          'Recorded result:',
          resultSection,
          '',
        ].join('\n'))
      } else if (item.kind === 'final') {
        const abnormal = round.endReason?.kind !== 'completed'
        const text = messageBodyText(item.message, { compression: true })
        if (text.trim()) {
          fragments.push(`${abnormal ? '### Last delivered assistant text (incomplete turn)' : '### Final assistant reply (delivered, do not answer again)'}\n${body(text)}\n`)
        }
      }
    }
    if (!finalEvent) {
      fragments.push(closed
        ? '### End of turn\nNo final reply recorded. Do not assume completion.\n'
        : '### End of available records\nTurn still in progress.\n')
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
  const suffix = `\n(continued, part ${part})\n`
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

const HISTORY_LOOKUP_TOOLS = new Set(['read_chat_turn', 'read_tool_call', 'history_turn', 'history_tool'])
const HISTORY_LOOKUP_NAMES_GROUP = `(?:${[...HISTORY_LOOKUP_TOOLS].join('|')})`
const HISTORY_LOOKUP_CALL_RE = new RegExp(
  `(?:\\btools\\s*(?:\\.\\s*|\\[\\s*['"\`])${HISTORY_LOOKUP_NAMES_GROUP}|\\b${HISTORY_LOOKUP_NAMES_GROUP}\\s*\\()`
)
const MAX_SEARCH_HITS = 30
const MAX_SEARCH_OUTPUT_CHARS = 8000
const MAX_SNIPPETS_PER_HIT = 2
const SNIPPET_RADIUS = 55
const MAX_SNIPPET_CHARS = 140
const MAX_OCCURRENCE_COUNT = 100

function isHistoryLookupOperation(record) {
  if (HISTORY_LOOKUP_TOOLS.has(record.name)) return true
  return Boolean(record.isWrapper && record.hasChildren && record.children.every(child => isHistoryLookupOperation(child)))
}

function containsHistoryLookup(record) {
  if (HISTORY_LOOKUP_TOOLS.has(record.name)) return true
  return (record.children ?? []).some(child => containsHistoryLookup(child))
}

/**
 * A program wrapper that (also) runs a history lookup must not match the
 * search through its own `code` field — the code literally contains the
 * keywords being searched. Mixed wrappers keep every other field searchable
 * (ordinary children, params, results). For a wrapper with no recorded
 * children yet, fall back to matching history-tool calls only while the call
 * is still in progress (`!record.resultEvent` and `status === 'incomplete'`),
 * so completed ordinary `run_code` calls remain searchable even if their code
 * mentions a history tool name.
 */
function shouldSkipOwnCodeField(record) {
  if (!record.isProgram) return false
  if (record.hasChildren) return (record.children ?? []).some(child => containsHistoryLookup(child))
  if (record.resultEvent || record.status !== 'incomplete') return false
  const code = record.arguments && typeof record.arguments === 'object' ? record.arguments.code : undefined
  return typeof code === 'string' && HISTORY_LOOKUP_CALL_RE.test(code)
}

export function normalizeSearchKeywords(keywords) {
  const seen = new Set()
  const terms = []
  for (const item of keywords) {
    const raw = item.trim()
    if (!raw) continue
    const lower = raw.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    terms.push({ raw, lower })
  }
  return terms
}

function buildSnippet(text, pos, len) {
  let start = Math.max(0, pos - SNIPPET_RADIUS)
  let end = Math.min(text.length, pos + len + SNIPPET_RADIUS)
  if (start > 0) {
    const code = text.charCodeAt(start)
    if (code >= 0xDC00 && code <= 0xDFFF) start += 1
  }
  end = trimSurrogatePair(text, end, text.length)
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const clipped = raw.length > MAX_SNIPPET_CHARS ? `${raw.slice(0, MAX_SNIPPET_CHARS - 1)}…` : raw
  return `${start > 0 ? '…' : ''}${clipped}${end < text.length ? '…' : ''}`
}

function matchText(text, terms) {
  if (!text) return null
  const lower = text.toLowerCase()
  const matched = []
  let occurrences = 0
  for (const term of terms) {
    const first = lower.indexOf(term.lower)
    if (first === -1) continue
    matched.push({ term, pos: first })
    let count = 1
    let cursor = first + term.lower.length
    while (occurrences + count < MAX_OCCURRENCE_COUNT) {
      const next = lower.indexOf(term.lower, cursor)
      if (next === -1) break
      count += 1
      cursor = next + term.lower.length
    }
    occurrences = Math.min(MAX_OCCURRENCE_COUNT, occurrences + count)
  }
  if (matched.length === 0) return null
  matched.sort((a, b) => a.pos - b.pos)
  const snippets = []
  const used = []
  for (const hit of matched) {
    if (snippets.length >= MAX_SNIPPETS_PER_HIT) break
    if (used.some(p => Math.abs(p - hit.pos) < SNIPPET_RADIUS)) continue
    used.push(hit.pos)
    snippets.push(buildSnippet(text, hit.pos, hit.term.lower.length))
  }
  if (snippets.length < MAX_SNIPPETS_PER_HIT && matched.length === 1) {
    const only = matched[0]
    const second = lower.indexOf(only.term.lower, only.pos + SNIPPET_RADIUS * 2)
    if (second !== -1) snippets.push(buildSnippet(text, second, only.term.lower.length))
  }
  return {
    matchedTerms: matched.map(m => m.term.raw),
    occurrences,
    snippets,
  }
}

function searchFieldsOfOperation(record, skipResult, { skipCode = false } = {}) {
  const fields = [{ label: '工具名', text: record.name }]
  if (record.isProgram && record.validJson && record.arguments && typeof record.arguments === 'object' && !Array.isArray(record.arguments) && typeof record.arguments.code === 'string') {
    if (!skipCode) fields.push({ label: '程序代码', text: record.arguments.code })
    const rest = Object.fromEntries(Object.entries(record.arguments).filter(([k]) => k !== 'code'))
    if (Object.keys(rest).length > 0) fields.push({ label: '调用参数', text: JSON.stringify(rest) })
  } else {
    fields.push({ label: '调用参数', text: prettyArguments(record) })
  }
  if (record.error) {
    const errText = [record.error.name, record.error.code, record.error.reason].filter(Boolean).join(' ')
    if (errText) fields.push({ label: '错误信息', text: errText })
  }
  if (!skipResult) {
    const resultText = resultTextOfRecord(record)
    if (resultText) fields.push({ label: '返回结果', text: resultText })
  }
  return fields
}

function selectSearchHits(hits) {
  if (hits.length <= MAX_SEARCH_HITS) return hits
  const perTurnSeen = new Map()
  const scored = hits.map((hit, order) => {
    const rankInTurn = perTurnSeen.get(hit.turn) ?? 0
    perTurnSeen.set(hit.turn, rankInTurn + 1)
    const diversityBonus = rankInTurn < 2 ? 2 : 0
    return { hit, order, score: hit.matchedTerms.length * 10 + diversityBonus }
  })
  scored.sort((a, b) => b.score - a.score || a.order - b.order)
  return scored.slice(0, MAX_SEARCH_HITS).sort((a, b) => a.order - b.order).map(item => item.hit)
}

function formatRemainingDistribution(allHits, shownSet) {
  const counts = new Map()
  for (const hit of allHits) {
    if (shownSet.has(hit)) continue
    counts.set(hit.turn, (counts.get(hit.turn) ?? 0) + 1)
  }
  const parts = [...counts.entries()].slice(0, 12).map(([t, c]) => `第 ${t} 轮（${c} 条）`)
  if (counts.size > 12) parts.push(`等共 ${counts.size} 个轮次`)
  return parts.join('、')
}

/** Keyword search across effective history (dialogue, tool args/code, saved results). */
export function formatHistorySearch(rounds, rawKeywords, { turn } = {}) {
  const terms = normalizeSearchKeywords(rawKeywords)
  const hits = []
  for (const round of rounds) {
    const { items } = timelineForRound(round)
    const duplicates = findExactWrapperChildResultDuplicates(round)
    const wrappersWithChildDuplicate = new Set()
    for (const [childId, wrapperId] of duplicates.entries()) {
      const child = round.operations.byDisplayId.get(childId)
      if (child && !isHistoryLookupOperation(child)) wrappersWithChildDuplicate.add(wrapperId)
    }
    for (const item of items) {
      if (item.kind === 'operation') {
        const record = item.record
        if (isHistoryLookupOperation(record)) continue
        const fields = searchFieldsOfOperation(record, wrappersWithChildDuplicate.has(record.displayId), {
          skipCode: shouldSkipOwnCodeField(record),
        })
        const matchedFields = []
        const matchedTermSet = new Set()
        const snippets = []
        let occurrences = 0
        for (const field of fields) {
          const res = matchText(field.text, terms)
          if (!res) continue
          matchedFields.push(field.label)
          for (const t of res.matchedTerms) matchedTermSet.add(t)
          occurrences = Math.min(MAX_OCCURRENCE_COUNT, occurrences + res.occurrences)
          for (const snippet of res.snippets) {
            if (snippets.length < MAX_SNIPPETS_PER_HIT) snippets.push(`[${field.label}] ${snippet}`)
          }
        }
        if (matchedFields.length === 0) continue
        const kindLabel = record.isWrapper ? '程序入口' : '工具调用'
        const parentNote = record.parent ? `（父调用 [${record.parent.displayId}]）` : ''
        hits.push({
          turn: round.turn,
          call: record.displayId,
          sourceLabel: `${kindLabel} [${record.displayId}] ${record.name}${parentNote} · ${matchedFields.join('、')}`,
          matchedTerms: [...matchedTermSet],
          occurrences,
          snippets,
        })
        continue
      }
      let sourceLabel
      let text
      if (item.kind === 'user') {
        sourceLabel = item.first ? '用户消息' : '用户追加'
        text = messageBodyText(item.message)
      } else if (item.kind === 'replacement-context') {
        sourceLabel = '原生替换上下文'
        text = formatResultBlocks(item.message.content)
      } else if (item.kind === 'interim') {
        sourceLabel = '助手中途汇报'
        text = messageBodyText(item.message)
      } else if (item.kind === 'prior-reply') {
        sourceLabel = '助手先行回复'
        text = messageBodyText(item.message)
      } else if (item.kind === 'live-assistant') {
        sourceLabel = '助手已发送内容'
        text = messageBodyText(item.message)
      } else if (item.kind === 'final') {
        sourceLabel = round.endReason?.kind !== 'completed' ? '助手最后已发送内容' : '助手最终回复'
        text = messageBodyText(item.message)
      }
      if (!sourceLabel || !text) continue
      const res = matchText(text, terms)
      if (!res) continue
      hits.push({
        turn: round.turn,
        call: null,
        sourceLabel,
        matchedTerms: res.matchedTerms,
        occurrences: res.occurrences,
        snippets: res.snippets,
      })
    }
  }

  const scope = turn !== undefined ? `第 ${turn} 轮` : `当前会话全部 ${rounds.length} 轮`
  const header = [
    `关键词搜索：${terms.map(t => t.raw).join(' / ')}`,
    `范围：${scope}（英文不区分大小写，任意关键词命中即返回；已跳过历史查询工具自身记录）`,
  ]
  if (hits.length === 0) {
    return {
      matchCount: 0,
      text: [
        ...header,
        '未找到匹配记录。可尝试中英文同义词、更短的词根，或调用 read_chat_turn({ mode: "list" }) 查看轮次目录。',
      ].join('\n') + '\n',
    }
  }

  const matchedTurns = [...new Set(hits.map(h => h.turn))]
  header.push(`共命中 ${hits.length} 条记录（分布在 ${matchedTurns.length} 个轮次：第 ${matchedTurns.join('、')} 轮）`)

  const candidates = selectSearchHits(hits)
  const lines = [...header, '']
  const shown = []
  let charBudget = lines.join('\n').length
  for (const hit of candidates) {
    const countNote = hit.occurrences > 1 ? `（${hit.occurrences >= MAX_OCCURRENCE_COUNT ? '100+' : hit.occurrences} 处）` : ''
    const block = [
      `第 ${hit.turn} 轮 · ${hit.sourceLabel}｜命中：${hit.matchedTerms.join('、')}${countNote}`,
      ...hit.snippets.map(s => `  片段：${s}`),
    ]
    const blockChars = block.reduce((sum, l) => sum + l.length + 1, 0)
    if (shown.length > 0 && charBudget + blockChars > MAX_SEARCH_OUTPUT_CHARS) break
    lines.push(...block)
    shown.push(hit)
    charBudget += blockChars
  }

  if (shown.length < hits.length) {
    const shownSet = new Set(shown)
    lines.push('', `仅展示 ${shown.length}/${hits.length} 条命中。其余命中分布：${formatRemainingDistribution(hits, shownSet)}。可传入 turn 缩小范围或换更精确的关键词。`)
  }

  const firstTool = shown.find(h => h.call) ?? hits.find(h => h.call)
  const firstDialogue = shown.find(h => !h.call) ?? hits.find(h => !h.call)
  lines.push('')
  if (firstTool) {
    lines.push(`读取完整工具记录：read_tool_call({ turn: ${firstTool.turn}, call: ${JSON.stringify(firstTool.call)}, mode: "result" })（省略 mode 可查看参数/代码）。`)
  }
  if (firstDialogue) {
    lines.push(`读取整轮问答与工作概览：read_chat_turn({ turn: ${firstDialogue.turn} })。`)
  } else if (firstTool) {
    lines.push(`查看该轮完整上下文：read_chat_turn({ turn: ${firstTool.turn} })。`)
  }

  return {
    matchCount: hits.length,
    text: lines.join('\n').trimEnd() + '\n',
  }
}
