import { normalizeCallToken } from './events.js'
import { effectiveTranscript, ORIGINAL_BASIS } from './effective.js'
import { formatCallDetail, formatHistorySearch, formatTurnList, formatTurnOverview, formatTurnToolCatalog, normalizeSearchKeywords } from './history.js'

const historyOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    turn: { type: 'integer' },
    historyBasis: { type: 'string' },
    call: { type: 'string' },
    text: { type: 'string' },
    totalChars: { type: 'integer' },
  },
  required: ['turn', 'text', 'totalChars'],
}

// Keep the lookup basis so a later edit can retire stale copies of a result.
function historyResult(transcript, text) {
  const result = { text, totalChars: text.length }
  if (transcript.lookupBasis !== ORIGINAL_BASIS) result.historyBasis = transcript.lookupBasis
  return result
}

function presentationMeta(_args, value) {
  return {slimHistoryBasis:value.historyBasis ?? ORIGINAL_BASIS}
}

function renderHistory(_args, value) {
  return [{ type: 'text', text: value.text }]
}

function isValidTurn(value) {
  return Number.isSafeInteger(value) && value >= 1
}

function availableTurns(transcript) {
  const turns = transcript.rounds.map(round => round.turn)
  return turns.length === 0 ? '（当前还没有任何轮次）' : turns.join('、')
}

/**
 * Human title for one saved call. Numeric display ids lose padding ("001" →
 * "第 1 次"); program entries keep their Pn identity and read as an entry,
 * not as a tool-call count. An arbitrary raw id keeps its original spelling
 * under a neutral "call" title; only execute() can resolve it to a record.
 */
export function callDisplayTitle(turn, call) {
  const validTurn = isValidTurn(turn)
  const raw = typeof call === 'string' ? call.trim() : ''
  if (!validTurn && raw.length === 0) return '读取工具调用（参数缺失或无效）'
  if (!validTurn) return turn === undefined ? '读取工具调用（缺少轮次号）' : '读取工具调用（轮次号无效）'
  if (raw.length === 0) return call === undefined ? `读取第 ${turn} 轮工具调用（缺少调用标识）` : `读取第 ${turn} 轮工具调用（调用标识无效）`
  const token = normalizeCallToken(raw)
  if (/^\d+$/.test(token)) return `读取第 ${turn} 轮第 ${Number(token)} 次工具调用`
  if (/^P\d+$/.test(token)) return `读取第 ${turn} 轮程序入口 ${token}`
  return `读取第 ${turn} 轮调用 ${raw}`
}

function sessionTranscript(exec, config, getController) {
  const session = exec.agent?.session
  const ctl = getController(session)
  if (!session || !ctl) throw new Error('历史查询工具只能在已启用的 Essence 会话中使用。')
  return effectiveTranscript(session, config.programToolName)
}

function resolveRound(exec, args, config, getController, toolName = 'read_chat_turn') {
  const input = args && typeof args === 'object' ? args : {}
  if (input.turn === undefined) {
    if (toolName === 'read_tool_call') {
      throw new Error('缺少必填参数 turn（turn 必须是正整数，即从 1 开始的轮次号）。请先调用 read_chat_turn({ mode: "list" }) 或 read_chat_turn({ turn: 1, mode: "tools" }) 确认轮次号与调用标识。')
    }
    throw new Error('缺少必填参数 turn（turn 必须是正整数，即从 1 开始的轮次号）。要查看所有轮次目录请调用 read_chat_turn({ mode: "list" })；已知轮次时请传入如 read_chat_turn({ turn: 1 })。')
  }
  if (!isValidTurn(input.turn)) {
    throw new Error(`参数 turn 无效（收到 ${JSON.stringify(input.turn)}）：必须是从 1 开始的正整数。不知道轮次号时可用 read_chat_turn({ mode: "list" })。`)
  }
  const transcript = sessionTranscript(exec, config, getController)
  const round = transcript.byTurn.get(input.turn)
  if (!round) throw new Error(`未找到第 ${input.turn} 轮。当前会话存在的轮次：${availableTurns(transcript)}`)
  return { round, transcript }
}

function useCompactMode(args, compactMode) {
  const input = args && typeof args === 'object' ? args : {}
  if (input.mode === undefined || input.mode === 'full') return false
  if (input.mode === compactMode) return true
  throw new Error(compactMode === 'tools' ? 'mode 必须是 "full"、"tools"、"list" 或 "search"。' : 'mode 必须是 "full" 或 "result"。')
}

export function registerSlimTools(ctx, config, getController) {
  const isStandard = config.mode === 'standard'
  ctx.tools.register({
    name: 'read_chat_turn',
    description: [
      '查找当前 Essence 会话中的有效轮次、对话、工具目录与关键词证据（含已主动压缩或归档但仍可合法回查的轮次）。',
      isStandard
        ? '只记得部分内容或不确定发生在哪一轮时，优先用 read_chat_turn({ mode: "search", keywords: [...] }) 按关键词搜索有效问答、助手进度、工具名、参数、脚本代码和已保存结果。支持中英文混合关键词（英文不区分大小写，任意一个命中即返回）；可附加 turn 仅搜单轮。搜索只返回命中的轮次、来源、调用编号和简短片段，用于定位后再按需读全文。'
        : '只记得部分内容或不确定发生在哪一轮时，优先用 read_chat_turn({ mode: "search", keywords: [...] }) 按关键词搜索有效问答、助手进度、工具名、参数、PTC 代码和已保存结果。支持中英文混合关键词（英文不区分大小写，任意一个命中即返回）；可附加 turn 仅搜单轮。搜索只返回命中的轮次、来源、调用编号和简短片段，用于定位后再按需读全文。',
      '需要了解整个会话结构时用 read_chat_turn({ mode: "list" })，无需 turn。',
      '已知轮次、只想定位工具操作时用 mode:"tools"；需要核对原话与工作过程时用默认 mode:"full"。',
      isStandard
        ? '按实际发生顺序列出调用。[NNN] 是工具调用；旧 PTC 会话中若存在程序入口则显示为 [P编号]。两种编号均可传给 read_tool_call。list/tools/full 均一次返回所选视图的完整文本，totalChars 是文本长度。'
        : '按实际发生顺序列出调用。[NNN] 是真实工具操作（含 run_code 内部调用）；[P编号] 是程序入口。两种编号均可传给 read_tool_call。list/tools/full 均一次返回所选视图的完整文本，totalChars 是文本长度。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: { type: 'integer', description: '从 1 开始的轮次号。full 和 tools 模式必填；list 模式无需提供；search 模式可选（传入则只搜该轮）。' },
        mode: { type: 'string', enum: ['full', 'tools', 'list', 'search'], description: 'search：按关键词搜索有效历史；list：会话轮次目录；tools：单轮工具调用目录；full（默认）：单轮完整问答、过程和调用目录。' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'search 模式必填。一个或多个关键词，支持中英文混合与近义词（英文不区分大小写，命中任意一个即返回）。' },
      },
    },
    output: {
      schema: {
        ...historyOutputSchema,
        properties: { ...historyOutputSchema.properties, totalTurns: { type: 'integer' }, matchCount: { type: 'integer' } },
        required: ['text', 'totalChars'],
      },
      render: renderHistory, presentationMeta,
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    presentCall(args) {
      const input = args && typeof args === 'object' ? args : {}
      if (input.mode === 'list') return { card: 'generic', title: '查看会话轮次目录', kind: 'read', rawInput: '全部轮次' }
      if (input.mode === 'search') {
        const terms = Array.isArray(input.keywords)
          ? input.keywords.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
          : []
        const scope = isValidTurn(input.turn) ? `第 ${input.turn} 轮 · ` : (input.turn !== undefined ? `无效轮次：${String(input.turn)} · ` : '')
        if (terms.length === 0) {
          const title = input.keywords === undefined ? '搜索历史记录（缺少关键词）' : '搜索历史记录（关键词无效）'
          return { card: 'generic', title, kind: 'read', rawInput: `${scope}${input.keywords === undefined ? '未提供关键词' : '关键词无效'}` }
        }
        return { card: 'generic', title: '搜索历史记录', kind: 'read', rawInput: `${scope}${terms.join(' / ')}` }
      }
      if (isValidTurn(input.turn)) {
        return { card: 'generic', title: `读取第 ${input.turn} 轮对话`, kind: 'read', rawInput: `第 ${input.turn} 轮` }
      }
      if (input.turn === undefined) {
        return { card: 'generic', title: '读取历史对话（缺少轮次号）', kind: 'read', rawInput: '未提供轮次号' }
      }
      return { card: 'generic', title: '读取历史对话（轮次号无效）', kind: 'read', rawInput: `无效轮次：${String(input.turn)}` }
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      if (input.mode === 'list') {
        const transcript = sessionTranscript(exec, config, getController)
        return { totalTurns: transcript.rounds.length, ...historyResult(transcript, formatTurnList(transcript.rounds)) }
      }
      if (input.mode === 'search') {
        if (!Array.isArray(input.keywords)) {
          throw new Error('search 模式缺少必填参数 keywords（非空字符串数组，如 ["handlebar", "车把"]）。')
        }
        if (input.keywords.some(item => typeof item !== 'string')) {
          throw new Error('参数 keywords 无效：数组中的每一项都必须是非空字符串。')
        }
        const terms = normalizeSearchKeywords(input.keywords)
        if (terms.length === 0) {
          throw new Error('参数 keywords 不能为空：请至少提供一个非空关键词（如 ["handlebar", "车把"]）。')
        }
        const transcript = sessionTranscript(exec, config, getController)
        let rounds = transcript.rounds
        let targetTurn
        if (input.turn !== undefined) {
          if (!isValidTurn(input.turn)) {
            throw new Error(`参数 turn 无效（收到 ${JSON.stringify(input.turn)}）：必须是从 1 开始的正整数，或省略以搜索全部轮次。`)
          }
          const round = transcript.byTurn.get(input.turn)
          if (!round) throw new Error(`未找到第 ${input.turn} 轮。当前会话存在的轮次：${availableTurns(transcript)}`)
          rounds = [round]
          targetTurn = round.turn
        }
        const { matchCount, text } = formatHistorySearch(rounds, input.keywords, { turn: targetTurn })
        return { matchCount, ...(targetTurn !== undefined ? { turn: targetTurn } : {}), ...historyResult(transcript, text) }
      }
      const toolsOnly = useCompactMode(input, 'tools')
      const { round, transcript } = resolveRound(exec, input, config, getController, 'read_chat_turn')
      const text = toolsOnly ? formatTurnToolCatalog(round) : formatTurnOverview(round)
      return { turn: round.turn, ...historyResult(transcript, text) }
    },
  })

  ctx.tools.register({
    name: 'read_tool_call',
    description: [
      '读取当前 Essence 会话中某一次工具调用的详细记录。',
      isStandard
        ? '传入 read_chat_turn（含 mode:"search" / "tools" / "full"）实际列出的 turn 和调用标识 call，可查普通调用，也兼容旧 PTC 会话中的程序入口。'
        : '传入 read_chat_turn（含 mode:"search" / "tools" / "full"）实际列出的 turn 和调用标识 call，可查普通调用或 PTC 程序入口。',
      isStandard
        ? '只想找回输出时，使用 mode:"result"：返回会话实际保存的结果、状态、错误和截断说明，省略调用参数和元数据。需要检查参数、代码或调用元数据时用默认 mode:"full"。'
        : '只想找回输出时，使用 mode:"result"：返回会话实际保存的结果、状态、错误和截断说明，省略调用参数和 PTC 程序代码。需要检查参数、代码或调用元数据时用默认 mode:"full"。',
      '一次返回所选视图的完整文本，totalChars 是文本长度。',
      '如果结果在会话保存时已被宿主截断/卸载或根本没有结束记录，工具会明确说明；不会把未保存的内容冒充为完整结果。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: { type: 'integer', description: '该调用所属的轮次号。' },
        call: { type: 'string', description: 'read_chat_turn 显示的调用标识："001"（或 "1"/"[001]"）或程序入口 "P1"。也接受完整原始 callId。' },
        mode: { type: 'string', enum: ['full', 'result'], description: '可选。result：仅保存的结果与状态、错误及截断说明；full（默认）：含完整参数和元数据。' },
      },
      required: ['turn', 'call'],
    },
    output: { schema: historyOutputSchema, render: renderHistory, presentationMeta },
    host: 'independent',
    isConcurrencySafe: () => true,
    presentCall(args) {
      const input = args && typeof args === 'object' ? args : {}
      const validTurn = isValidTurn(input.turn)
      const rawCall = typeof input.call === 'string' ? input.call.trim() : ''
      let rawInput
      if (validTurn && rawCall.length > 0) rawInput = `第 ${input.turn} 轮 ${rawCall}`
      else if (validTurn) rawInput = `第 ${input.turn} 轮（${input.call === undefined ? '缺少调用标识' : '调用标识无效'}）`
      else if (rawCall.length > 0) rawInput = `${input.turn === undefined ? '未提供轮次号' : `无效轮次：${String(input.turn)}`} · ${rawCall}`
      else rawInput = '缺少轮次号与调用标识'
      return { card: 'generic', title: callDisplayTitle(input.turn, input.call), kind: 'read', rawInput }
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const resultOnly = useCompactMode(input, 'result')
      const { round, transcript } = resolveRound(exec, input, config, getController, 'read_tool_call')
      if (input.call === undefined) {
        throw new Error(`缺少必填参数 call（调用标识，如 "001" 或 "P1"）。请先调用 read_chat_turn({ turn: ${round.turn}, mode: "tools" }) 查看本轮可用调用标识。`)
      }
      if (typeof input.call !== 'string' || input.call.trim().length === 0) {
        throw new Error(`参数 call 无效：必须是非空字符串（如 "001" 或 "P1"）。请调用 read_chat_turn({ turn: ${round.turn}, mode: "tools" }) 查看本轮可用调用标识。`)
      }
      const token = normalizeCallToken(input.call)
      // Exact raw id wins. Numeric ids such as "1" must not be silently
      // re-pointed to display index [001] when that raw id actually exists.
      // presentCall receives only validated args (no session), so its title
      // cannot resolve arbitrary raw ids; it is exact for the documented
      // numeric and Pn display identifiers.
      const record = round.operations.records.find(item => item.callId === input.call.trim())
        ?? round.operations.byDisplayId.get(token)
      if (!record) {
        const ids = round.operations.records.map(item => item.displayId)
        throw new Error(`未找到第 ${round.turn} 轮中的调用 “${input.call}”。本轮可用调用标识：${ids.length > 0 ? ids.join('、') : '（没有工具调用）'}`)
      }
      const text = formatCallDetail(round, record, { resultOnly })
      return { turn: round.turn, call: record.displayId, ...historyResult(transcript, text) }
    },
  })
}
