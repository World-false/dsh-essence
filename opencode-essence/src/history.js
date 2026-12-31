// History-tool rendering over archive records (see turns.js).
// Formats follow dsh-essence src/history.js, simplified for the OpenCode
// archive shape (no PTC wrapper entries; every tool call is a flat record).

export function singleLine(text, max = 120) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (line.length <= max) return line
  return line.slice(0, Math.max(0, max - 1)) + '…'
}

function statusText(status) {
  if (!status) return '进行中'
  // Binary end-state: completed vs abnormal (no finer-grained reason).
  return status === 'completed' ? '正常结束' : '异常结束'
}

function statsText(record) {
  const calls = record.toolCalls?.length ?? 0
  const interim = (record.assistantTexts ?? []).filter((t) => t.progress).length
  const parts = []
  if (calls > 0) parts.push(`${calls} 次工具调用`)
  if (interim > 0) parts.push(`${interim} 次中途汇报`)
  return parts.join(' · ')
}

export function summarizeCall(call) {
  let args = ''
  if (call.input !== null && call.input !== undefined) {
    try { args = typeof call.input === 'string' ? call.input : JSON.stringify(call.input) } catch { args = String(call.input) }
  }
  const text = args ? `${call.name} ${args}` : call.name
  return singleLine(text, 120)
}

function statusHint(call) {
  return call.status === 'completed' ? '（成功）' : call.status ? `（${call.status}）` : ''
}

function lookupHint(turn, record, resultOnly = false) {
  const example = record.toolCalls?.[0]
  if (!example) return '本轮没有工具调用。'
  const args = `turn: ${turn}, call: ${JSON.stringify(example.seq)}`
  return resultOnly
    ? `只读返回结果：read_tool_call({ ${args}, mode: "result" })。需要调用参数时省略 mode。`
    : `查询某次调用详情：read_tool_call({ ${args} })。`
}

/** turns: [{turn, record}] sorted ascending. statusOf(turn) -> status|undefined */
export function formatTurnList(turns, statusOf) {
  const lines = [`当前会话共 ${turns.length} 轮`]
  for (const { turn, record } of turns) {
    const preview = singleLine(record.userTexts?.[0] ?? '', 60) || '[无文本内容]'
    const stats = statsText(record) || '无工具调用'
    lines.push(`第 ${turn} 轮｜${preview}｜${stats}｜${statusText(statusOf(turn))}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * Extended turn directory for /essence-compact list: matches formatTurnList
 * numbering/preview/stats/status and adds summary & memory coverage flags.
 */
export function formatCompactTurnList(turns, statusOf, { summaries = [], memoryCoversThroughTurn = 0 } = {}) {
  if (turns.length === 0) return '当前会话共 0 轮（暂无可压缩记录）\n'
  const lines = [`当前会话共 ${turns.length} 轮`]
  const summaryOf = (turn) => summaries.find((s) => turn >= s.startTurn && turn <= s.endTurn) ?? null
  for (const { turn, record } of turns) {
    const preview = singleLine(record.userTexts?.[0] ?? '', 60) || '[无文本内容]'
    const stats = statsText(record) || '无工具调用'
    const sum = summaryOf(turn)
    const sumLabel = sum
      ? `摘要:有(${sum.startTurn === sum.endTurn ? sum.startTurn : `${sum.startTurn}-${sum.endTurn}`})`
      : '摘要:无'
    const memLabel = turn <= memoryCoversThroughTurn ? '记忆:是' : '记忆:否'
    lines.push(`第 ${turn} 轮｜${preview}｜${stats}｜${statusText(statusOf(turn))}｜${sumLabel}｜${memLabel}`)
  }
  return lines.join('\n') + '\n'
}

export function formatTurnOverview(turn, record, statusOf) {
  const status = statusOf(turn)
  const lines = [`第 ${turn} 轮`]
  const stats = statsText(record)
  if (stats) lines.push(stats)
  lines.push(`状态：${status ? statusText(status) : '进行中（当前轮尚未结束）'}`)
  if (record.toolCalls?.length) lines.push('说明：[NNN] 是工具调用编号，可用 read_tool_call 按编号读取参数与结果。')
  lines.push('')
  ;(record.userTexts ?? []).forEach((text, i) => {
    lines.push(`${i === 0 ? '用户' : '用户追加'}：`)
    lines.push(text || '[无文本内容]')
    lines.push('')
  })
  const texts = record.assistantTexts ?? []
  const finalIndex = texts.length > 0 && !texts.at(-1).progress ? texts.length - 1 : -1
  texts.forEach((item, i) => {
    if (item.progress) lines.push('助手中途汇报：')
    else if (i === finalIndex) lines.push(status && status !== 'completed' ? '助手最后已发送内容（未正常结束）：' : '助手最终回复：')
    else lines.push('助手先行回复（已发送给用户，随后同一轮继续）：')
    lines.push(item.text)
    lines.push('')
  })
  for (const call of record.toolCalls ?? []) {
    lines.push(`[${call.seq}] ${summarizeCall(call)}${statusHint(call)}`)
  }
  if (record.toolCalls?.length) lines.push('')
  lines.push(lookupHint(turn, record))
  return lines.join('\n').trimEnd() + '\n'
}

export function formatTurnToolCatalog(turn, record, statusOf) {
  const lines = [
    `第 ${turn} 轮`,
    statsText(record) || '无工具调用',
    `状态：${statusText(statusOf(turn))}`,
  ]
  if (record.toolCalls?.length) {
    lines.push('工具调用目录：')
    for (const call of record.toolCalls) {
      lines.push(`[${call.seq}] ${summarizeCall(call)}${statusHint(call) || '（状态未知）'}`)
    }
  }
  lines.push(lookupHint(turn, record, true))
  return lines.join('\n').trimEnd() + '\n'
}

export function formatToolCall(turn, call, mode) {
  const lines = [`第 ${turn} 轮 · [${call.seq}] ${call.name}`, `Status: ${call.status ?? 'unknown'}`]
  if (mode !== 'result') {
    lines.push('', 'Arguments:')
    if (call.input === null || call.input === undefined) lines.push('(no arguments)')
    else if (typeof call.input === 'string') lines.push(call.input)
    else {
      try { lines.push(JSON.stringify(call.input, null, 2)) } catch { lines.push(String(call.input)) }
    }
  }
  lines.push('', 'Recorded result:')
  lines.push(call.result ?? '(No end record, outcome unknown)')
  return lines.join('\n') + '\n'
}

const OWN_TOOL_NAMES = new Set(['read_chat_turn', 'read_tool_call'])

function snippetAround(text, index, radius = 220) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return prefix + text.slice(start, end).replace(/\s+/g, ' ').trim() + suffix
}

/**
 * Keyword search over effective records. Skips Essence's own lookup tools.
 * turns: [{turn, record}]; keywords: string[]; onlyTurn: number|undefined.
 */
export function formatSearchResults(turns, keywords, onlyTurn = undefined) {
  const terms = (keywords ?? []).map((k) => String(k).trim()).filter(Boolean)
  if (terms.length === 0) return 'read_chat_turn mode:"search" 需要至少一个 keywords 中的词。\n'
  const budget = 8000
  const maxHits = 30
  const hits = []
  let used = 0
  const consider = (turn, kind, label, text, callSeq = null) => {
    if (hits.length >= maxHits || used >= budget) return
    const haystack = text.toLowerCase()
    let bestIndex = -1
    let bestTerm = null
    for (const term of terms) {
      const idx = haystack.indexOf(term.toLowerCase())
      if (idx >= 0 && (bestIndex < 0 || idx < bestIndex)) { bestIndex = idx; bestTerm = term }
    }
    if (bestIndex < 0) return
    const snippet = snippetAround(text, bestIndex)
    used += snippet.length
    hits.push({ turn, kind, label, snippet, term: bestTerm, callSeq })
  }
  for (const { turn, record } of turns) {
    if (onlyTurn !== undefined && turn !== onlyTurn) continue
    ;(record.userTexts ?? []).forEach((text, i) => {
      if (text) consider(turn, 'user', i === 0 ? '用户' : '用户追加', text)
    })
    for (const item of record.assistantTexts ?? []) {
      consider(turn, 'assistant', item.progress ? '助手中途汇报' : '助手回复', item.text)
    }
    for (const call of record.toolCalls ?? []) {
      if (OWN_TOOL_NAMES.has(call.name)) continue
      let argsText = ''
      if (call.input !== null && call.input !== undefined) {
        try { argsText = typeof call.input === 'string' ? call.input : JSON.stringify(call.input) } catch { argsText = String(call.input) }
      }
      consider(turn, 'tool', `${call.name} 参数`, argsText, call.seq)
      if (call.result) consider(turn, 'tool', `${call.name} 结果`, call.result, call.seq)
    }
    if (hits.length >= maxHits || used >= budget) break
  }
  if (hits.length === 0) {
    return `未找到匹配（关键词：${terms.join('、')}）。当前上下文足够时不要无意义重试；可换同义词（中英文各一份）或先用 read_chat_turn({mode:"list"}) 看轮次目录。\n`
  }
  const lines = [`找到 ${hits.length} 处匹配（关键词：${terms.join('、')}）：`]
  for (const hit of hits) {
    const callHint = hit.callSeq ? ` → read_tool_call({turn:${hit.turn}, call:"${hit.callSeq}"})` : ''
    lines.push(`- 第 ${hit.turn} 轮 · ${hit.label}（命中“${hit.term}”）${callHint}：${hit.snippet}`)
  }
  return lines.join('\n') + '\n'
}
