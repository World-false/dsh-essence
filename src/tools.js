import { normalizeCallToken } from './events.js'
import { effectiveTranscript, ORIGINAL_BASIS } from './effective.js'
import { formatCallDetail, formatTurnList, formatTurnOverview, formatTurnToolCatalog, pageText } from './history.js'

const pageOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    turn: { type: 'integer' },
    historyBasis: { type: 'string' },
    call: { type: 'string' },
    text: { type: 'string' },
    offset: { type: 'integer' },
    totalChars: { type: 'integer' },
    nextOffset: { type: 'integer' },
  },
  required: ['turn', 'text', 'offset', 'totalChars'],
}

// PTC sees the same canonical page. Durable presentation metadata lets
// Slim retire only obsolete lookup copies, without modifying the raw log.
function stamp(transcript) {
  return transcript.lookupBasis === ORIGINAL_BASIS ? {} : {historyBasis:transcript.lookupBasis}
}
function presentationMeta(_args, value) {
  return {slimHistoryBasis:value.historyBasis ?? ORIGINAL_BASIS}
}

function renderPage(_args, value) {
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
  if (!session || !ctl) throw new Error('历史查询工具只能在已启用的 Slim 会话中使用。')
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

function pageOptions(args, config) {
  const input = args && typeof args === 'object' ? args : {}
  const offset = input.offset === undefined ? 0 : input.offset
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数（字符偏移量）。')
  }
  const requested = input.limit === undefined ? config.historyPageChars : input.limit
  if (typeof requested !== 'number' || !Number.isSafeInteger(requested)) {
    throw new Error('limit 必须是整数（希望返回的最大字符数）。')
  }
  return {
    offset,
    limit: Math.min(config.maxToolPageChars, Math.max(config.minToolPageChars, requested)),
    min: config.minToolPageChars,
    max: config.maxToolPageChars,
  }
}

function useCompactMode(args, compactMode) {
  const input = args && typeof args === 'object' ? args : {}
  if (input.mode === undefined || input.mode === 'full') return false
  if (input.mode === compactMode) return true
  throw new Error(compactMode === 'tools' ? 'mode 必须是 "full"、"tools" 或 "list"。' : 'mode 必须是 "full" 或 "result"。')
}

export function registerSlimTools(ctx, config, getController) {
  ctx.tools.register({
    name: 'read_chat_turn',
    description: [
      '查找当前 Slim 会话中的轮次、对话和工作过程。',
      '不知道轮次号时用 read_chat_turn({ mode: "list" })，无需 turn。按顺序列出所有轮次的用户消息预览、工具调用次数和状态，含已归档轮次和当前轮。',
      '只想定位编程操作时，使用 mode:"tools"：只看调用编号、简述、状态和 PTC 层级，不读取问答或中途汇报。需要核对原话与工作过程时用默认 mode:"full"。',
      '按实际发生顺序列出调用。[NNN] 是真实工具操作（含 run_code 内部调用）；[P编号] 是程序入口。两种编号均可传给 read_tool_call，不在此工具中展开结果正文。',
      '内容过长时会分页。继续传入相同 mode 和 offset=nextOffset，直到没有 nextOffset；总长度是所选视图的字符数。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: { type: 'integer', description: '从 1 开始的轮次号。full 和 tools 模式必填，list 模式无需提供。' },
        mode: { type: 'string', enum: ['full', 'tools', 'list'], description: 'list：会话轮次目录；tools：单轮工具调用目录；full（默认）：单轮完整问答、过程和调用目录。' },
        offset: { type: 'integer', description: '可选：所选视图中的字符偏移量，默认 0。' },
        limit: { type: 'integer', description: '可选：本页最多返回的字符数；过长会自动分页。' },
      },
    },
    output: {
      schema: {
        ...pageOutputSchema,
        properties: { ...pageOutputSchema.properties, totalTurns: { type: 'integer' } },
        required: ['text', 'offset', 'totalChars'],
      },
      render: renderPage, presentationMeta,
    },
    host: 'independent',
    isConcurrencySafe: () => true,
    presentCall(args) {
      const input = args && typeof args === 'object' ? args : {}
      if (input.mode === 'list') return { card: 'generic', title: '查看会话轮次目录', kind: 'read', rawInput: '全部轮次' }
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
        return { totalTurns: transcript.rounds.length, ...pageText(formatTurnList(transcript.rounds), pageOptions(input, config)), ...stamp(transcript) }
      }
      const toolsOnly = useCompactMode(input, 'tools')
      const { round, transcript } = resolveRound(exec, input, config, getController, 'read_chat_turn')
      const options = pageOptions(input, config)
      const page = pageText(toolsOnly ? formatTurnToolCatalog(round) : formatTurnOverview(round), options)
      return { turn: round.turn, ...page, ...stamp(transcript) }
    },
  })

  ctx.tools.register({
    name: 'read_tool_call',
    description: [
      '读取当前 Slim 会话中某一次工具调用的详细记录。',
      '传入 read_chat_turn 在该轮实际列出的 turn 和调用标识 call，可查普通调用或 PTC 程序入口。',
      '只想找回输出时，使用 mode:"result"：返回会话实际保存的结果、状态、错误和截断说明，省略调用参数和 PTC 程序代码。需要检查参数、代码或调用元数据时用默认 mode:"full"。',
      '结果过长时会分页。继续传入相同 mode 和 offset=nextOffset，直到没有 nextOffset；总长度是所选视图的字符数。',
      '如果结果在会话保存时已被宿主截断/卸载或根本没有结束记录，工具会明确说明；不会把未保存的内容冒充为完整结果。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: { type: 'integer', description: '该调用所属的轮次号。' },
        call: { type: 'string', description: 'read_chat_turn 显示的调用标识："001"（或 "1"/"[001]"）或程序入口 "P1"。也接受完整原始 callId。' },
        mode: { type: 'string', enum: ['full', 'result'], description: '可选。result：仅保存的结果与状态、错误及截断说明；full（默认）：含完整参数和元数据。' },
        offset: { type: 'integer', description: '可选：所选视图中的字符偏移量，默认 0。' },
        limit: { type: 'integer', description: '可选：本页最多返回的字符数；过长会自动分页。' },
      },
      required: ['turn', 'call'],
    },
    output: { schema: pageOutputSchema, render: renderPage, presentationMeta },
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
      const options = pageOptions(input, config)
      const page = pageText(formatCallDetail(round, record, { resultOnly }), options)
      return { turn: round.turn, call: record.displayId, ...page, ...stamp(transcript) }
    },
  })
}
