import { normalizeCallToken, parseTranscript } from './events.js'
import { formatCallDetail, formatTurnOverview, formatTurnToolCatalog, pageText } from './history.js'

const pageOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    turn: { type: 'integer' },
    call: { type: 'string' },
    text: { type: 'string' },
    offset: { type: 'integer' },
    totalChars: { type: 'integer' },
    nextOffset: { type: 'integer' },
  },
  required: ['turn', 'text', 'offset', 'totalChars'],
}

function renderPage(_args, value) {
  return [{ type: 'text', text: value.text }]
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
  const raw = typeof call === 'string' ? call.trim() : String(call ?? '')
  const token = normalizeCallToken(raw)
  if (/^\d+$/.test(token)) return `读取第 ${turn} 轮第 ${Number(token)} 次工具调用`
  if (/^P\d+$/.test(token)) return `读取第 ${turn} 轮程序入口 ${token}`
  return `读取第 ${turn} 轮调用 ${raw}`
}

function resolveRound(exec, args, config, getController) {
  if (typeof args.turn !== 'number' || !Number.isSafeInteger(args.turn) || args.turn < 1) {
    throw new Error('turn 必须是正整数（会话中的轮次号）。')
  }
  const session = exec.agent?.session
  const ctl = getController(session)
  if (!session || !ctl) throw new Error('历史查询工具只能在已启用的 Slim 会话中使用。')
  const transcript = parseTranscript(session.snapshotEvents(), config.programToolName)
  const round = transcript.byTurn.get(args.turn)
  if (!round) throw new Error(`未找到第 ${args.turn} 轮。当前会话存在的轮次：${availableTurns(transcript)}`)
  return { round, transcript }
}

function pageOptions(args, config) {
  const offset = args.offset === undefined ? 0 : args.offset
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数（字符偏移量）。')
  }
  const requested = args.limit === undefined ? config.historyPageChars : args.limit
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
  if (args.mode === undefined || args.mode === 'full') return false
  if (args.mode === compactMode) return true
  throw new Error(`mode 必须是 "full" 或 "${compactMode}"。`)
}

export function registerSlimTools(ctx, config, getController) {
  ctx.tools.register({
    name: 'read_chat_turn',
    description: [
      '读取当前 Slim 会话中指定历史轮次的对话与工作过程。',
      '只想定位编程操作时，使用 mode:"tools"：只看调用编号、简述、状态和 PTC 层级，不读取问答或中途汇报。需要核对原话与工作过程时用默认 mode:"full"。',
      '按实际发生顺序列出调用。[NNN] 是真实工具操作（含 run_code 内部调用）；[P编号] 是程序入口。两种编号均可传给 read_tool_call，不在此工具中展开结果正文。',
      '内容过长时会分页。继续传入相同 mode 和 offset=nextOffset，直到没有 nextOffset；总长度是所选视图的字符数。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: { type: 'integer', description: '要查看的轮次号（从 1 开始，界面与历史问答中的第 N 轮）。' },
        mode: { type: 'string', enum: ['full', 'tools'], description: '可选。tools：工具调用目录；full（默认）：完整问答、过程和调用目录。' },
        offset: { type: 'integer', description: '可选：所选视图中的字符偏移量，默认 0。' },
        limit: { type: 'integer', description: '可选：本页最多返回的字符数；过长会自动分页。' },
      },
      required: ['turn'],
    },
    output: { schema: pageOutputSchema, render: renderPage },
    host: 'independent',
    isConcurrencySafe: () => true,
    presentCall(args) {
      return { card: 'generic', title: `读取第 ${args.turn} 轮对话`, kind: 'read', rawInput: `第 ${args.turn} 轮` }
    },
    async execute(args, exec) {
      const { round } = resolveRound(exec, args, config, getController)
      const toolsOnly = useCompactMode(args, 'tools')
      const options = pageOptions(args, config)
      const page = pageText(toolsOnly ? formatTurnToolCatalog(round) : formatTurnOverview(round), options)
      return { turn: round.turn, ...page }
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
    output: { schema: pageOutputSchema, render: renderPage },
    host: 'independent',
    isConcurrencySafe: () => true,
    presentCall(args) {
      return { card: 'generic', title: callDisplayTitle(args.turn, args.call), kind: 'read', rawInput: `第 ${args.turn} 轮 ${args.call}` }
    },
    async execute(args, exec) {
      const { round } = resolveRound(exec, args, config, getController)
      if (typeof args.call !== 'string' || args.call.trim().length === 0) {
        throw new Error('call 必须是非空字符串，请使用该轮实际列出的调用标识。')
      }
      const token = normalizeCallToken(args.call)
      // Exact raw id wins. Numeric ids such as "1" must not be silently
      // re-pointed to display index [001] when that raw id actually exists.
      // presentCall receives only validated args (no session), so its title
      // cannot resolve arbitrary raw ids; it is exact for the documented
      // numeric and Pn display identifiers.
      const record = round.operations.records.find(item => item.callId === args.call.trim())
        ?? round.operations.byDisplayId.get(token)
      if (!record) {
        const ids = round.operations.records.map(item => item.displayId)
        throw new Error(`未找到第 ${round.turn} 轮中的调用 “${args.call}”。本轮可用调用标识：${ids.length > 0 ? ids.join('、') : '（没有工具调用）'}`)
      }
      const resultOnly = useCompactMode(args, 'result')
      const options = pageOptions(args, config)
      const page = pageText(formatCallDetail(round, record, { resultOnly }), options)
      return { turn: round.turn, call: record.displayId, ...page }
    },
  })
}
