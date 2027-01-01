import { formatResultBlocks, textOfBlocks } from './events.js'

export function singleLine(value, max = 140) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

function pathOf(args) {
  return firstString(args.file_path, args.path, args.target, args.filename, args.file)
}

/** Short human description of one invocation; never includes result bodies. */
export function summarizeInvocation(record) {
  const name = record.name
  const args = asObject(record.arguments)
  const lower = name.toLowerCase()
  const path = pathOf(args)

  if (lower === 'read' || lower === 'read_file') {
    if (!path) return `读取文件${record.validJson ? '' : `（参数不是合法 JSON：${singleLine(record.rawArguments, 80)}）`}`
    const offset = Number.isInteger(args.offset) ? args.offset : undefined
    const limit = Number.isInteger(args.limit) ? args.limit : undefined
    if (offset !== undefined && limit !== undefined) {
      return `读取 ${path}，第 ${offset}–${offset + limit - 1} 行（最多 ${limit} 行）`
    }
    if (offset !== undefined) return `读取 ${path}，从第 ${offset} 行起`
    if (limit !== undefined) return `读取 ${path}，前 ${limit} 行`
    return `读取 ${path}`
  }
  if (lower === 'read_image') return path ? `查看图片 ${path}` : '查看图片'
  if (lower === 'write' || lower === 'write_file') {
    const length = typeof args.content === 'string' ? `（写入 ${args.content.length} 字符）` : ''
    return path ? `写入 ${path}${length}` : '写入文件'
  }
  if (lower === 'edit' || lower === 'edit_file' || lower === 'str_replace_editor' || lower === 'str_replace') {
    if (!path) return '编辑文件'
    return args.replace_all === true ? `编辑 ${path}（全部匹配）` : `编辑 ${path}`
  }
  if (lower === 'apply_patch') {
    const first = String(args.input ?? '').split(/\r?\n/).find(line => line.startsWith('*** Update File:') || line.startsWith('*** Add File:') || line.startsWith('*** Delete File:'))
    return first ? `应用补丁（${singleLine(first.replace(/^\*\*\* /, ''), 100)}）` : '应用补丁'
  }
  if (lower === 'pwsh' || lower === 'bash' || lower === 'shell' || lower === 'exec' || lower === 'run_command') {
    const description = firstString(args.description, args.title)
    const command = firstString(args.command, args.cmd, args.script)
    const background = args.run_in_background === true ? '（后台）' : ''
    if (description && command) return `执行命令：${singleLine(description, 90)}${background}`
    if (description) return `执行命令：${singleLine(description, 120)}${background}`
    if (command) return `执行命令：${singleLine(command, 120)}${background}`
    return '执行命令'
  }
  if (lower === 'grep' || lower === 'rg' || lower === 'search' || lower === 'fs_search') {
    const pattern = firstString(args.pattern, args.query, args.text)
    const where = path ? `，路径 ${path}` : ''
    const include = firstString(args.include, args.glob) ? `，只看 ${singleLine(firstString(args.include, args.glob), 50)}` : ''
    if (pattern) return `搜索 /${singleLine(pattern, 80)}/${where}${include}`
    return `搜索文件${where}`
  }
  if (lower === 'glob' || lower === 'find' || lower === 'list_files') {
    const pattern = firstString(args.pattern, args.glob, args.query)
    if (pattern) return `查找文件 ${singleLine(pattern, 90)}${path ? `（目录 ${path}）` : ''}`
    return '查找文件'
  }
  if (lower === 'skill') {
    const skillName = firstString(args.name, args.skill)
    return skillName ? `加载技能 ${skillName}` : '加载技能'
  }
  if (lower === 'present') {
    const files = Array.isArray(args.files) ? args.files : []
    const names = files.map(file => (file && typeof file.path === 'string' ? file.path : undefined)).filter(Boolean)
    if (names.length > 0) {
      const shown = names.slice(0, 2).join('、')
      return `交付文件：${singleLine(shown, 110)}${names.length > 2 ? ` 等 ${names.length} 个` : ''}`
    }
    return '交付文件'
  }
  if (lower === 'web_search') {
    const queries = Array.isArray(args.queries) ? args.queries.filter(query => typeof query === 'string') : []
    if (queries.length > 0) return `搜索网页：“${singleLine(queries[0], 90)}”${queries.length > 1 ? ` 等 ${queries.length} 个查询` : ''}`
    return '搜索网页'
  }
  if (lower === 'web_fetch') return args.url ? `抓取网页 ${singleLine(args.url, 110)}` : '抓取网页'
  if (lower === 'ask_user_question' || lower === 'ask_user') {
    const questions = Array.isArray(args.questions) ? args.questions : []
    const first = questions[0]?.question
    if (typeof first === 'string') return `询问用户：${singleLine(first, 100)}${questions.length > 1 ? ` 等 ${questions.length} 个问题` : ''}`
    return '询问用户'
  }
  if (lower === 'todo_write' || lower === 'todo') {
    const todos = Array.isArray(args.todos) ? args.todos : []
    const completed = todos.filter(item => item?.status === 'completed').length
    return todos.length > 0 ? `更新待办（${todos.length} 项，${completed} 项已完成）` : '更新待办'
  }
  if (lower === 'subagent' || lower === 'subagent_fork') {
    const description = firstString(args.description, args.name)
    return description ? `启动${lower === 'subagent_fork' ? '分支' : ''}子代理：${singleLine(description, 100)}` : '启动子代理'
  }
  if (lower === 'job_output') return args.job_id ? `读取后台任务 ${args.job_id}` : '读取后台任务'
  if (lower === 'job_kill') return args.job_id ? `停止后台任务 ${args.job_id}` : '停止后台任务'
  if (lower === 'read_chat_turn' && args.mode === 'list') return '查看会话轮次目录'
  if (lower === 'read_chat_turn' && args.mode === 'search') {
    const keywords = Array.isArray(args.keywords)
      ? args.keywords.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
      : []
    const scope = Number.isSafeInteger(args.turn) && args.turn >= 1 ? `（第 ${args.turn} 轮）` : ''
    return keywords.length > 0 ? `搜索历史记录：“${singleLine(keywords.join(' / '), 80)}”${scope}` : `搜索历史记录${scope}`
  }
  if (lower === 'read_chat_turn' || lower === 'history_turn') return `读取第 ${args.turn ?? '?'} 轮对话`
  if (lower === 'read_tool_call' || lower === 'history_tool') {
    const call = String(args.call ?? '?')
    const token = call.trim().replace(/^\[([Pp]?)(\d+)\]$/, '$1$2')
    if (/^\d+$/.test(token)) return `读取第 ${args.turn ?? '?'} 轮第 ${Number(token)} 次工具调用`
    if (/^[Pp]\d+$/.test(token)) return `读取第 ${args.turn ?? '?'} 轮程序入口 P${Number(token.slice(1))}`
    return `读取第 ${args.turn ?? '?'} 轮调用 ${call}`
  }
  if (lower === 'run_code') {
    const description = firstString(args.description)
    if (description) return `运行程序：${singleLine(description, 110)}`
    const code = firstString(args.code)
    return code ? `运行程序（${code.split(/\r?\n/).length} 行）` : '运行程序'
  }

  // Unknown tools: preserve the name and pick a human-meaningful argument if
  // one exists. Never claim semantics the name does not reveal.
  const hint = firstString(
    args.description, args.title, args.question, args.objective, args.file_path, args.path,
    args.command, args.pattern, args.url, args.name, args.job_id, args.prompt,
  )
  if (hint) return `调用 ${name}：${singleLine(hint, 110)}`
  if (Array.isArray(args.queries) && typeof args.queries[0] === 'string') return `调用 ${name}：${singleLine(args.queries[0], 110)}`
  if (record.arguments !== undefined && record.arguments !== null && typeof record.arguments === 'object' && Object.keys(args).length > 0) {
    return `调用 ${name}：${singleLine(JSON.stringify(args), 100)}`
  }
  if (typeof record.rawArguments === 'string' && record.rawArguments.trim().length > 0 && !/^\s*\{\s*\}\s*$/.test(record.rawArguments)) {
    return `调用 ${name}：${singleLine(record.rawArguments, 100)}`
  }
  return `调用 ${name}`
}

export function resultTextOfRecord(record) {
  if (!record.resultEvent) return undefined
  if (record.kind === 'direct') return formatResultBlocks(record.resultEvent.data.message?.content)
  return formatResultBlocks(record.resultEvent.data.content)
}

export function resultContentOfRecord(record) {
  if (!record.resultEvent) return undefined
  if (record.kind === 'direct') return record.resultEvent.data.message?.content ?? []
  return record.resultEvent.data.content ?? []
}

const COMMAND_TOOLS = new Set(['pwsh', 'bash', 'shell', 'exec', 'run_command', 'job_output'])

/** Append a short success/failure hint to an overview line. */
export function statusHint(record) {
  if (!record.resultEvent) {
    return record.startEvent?.hiddenResult ? '（原生有效历史未提供）' : '（已开始，结果未记录）'
  }
  const text = resultTextOfRecord(record) ?? ''
  if (record.isError) {
    const code = record.error?.code ? `：${record.error.code}` : ''
    return `（${record.statusLabel}${code}）`
  }
  if (COMMAND_TOOLS.has(String(record.name ?? '').toLowerCase())) {
    const exit = /(?:\[exit code:\s*|exit code[:\s]+)(-?\d+)/i.exec(text)
    if (exit && Number(exit[1]) !== 0) return `（退出码 ${exit[1]}）`
    const killed = /\[killed by signal:\s*([^\]\r\n]+)\]/i.exec(text)
    if (killed) return `（被信号终止：${killed[1].trim()}）`
    if (/\[(?:command )?timed out[^\]]*\]|\btimed out after\b/i.test(text)) return '（已超时）'
    if (/(?:^|\n)\[exit code:\s*null\]\s*$/i.test(text)) return '（已中止，退出码未知）'
  }
  return ''
}

/**
 * Recognize host-style spill/truncation notices in stored content. DSH's own
 * spill notice identifies a text convention, not an authenticated origin, and
 * the spill service offers no retrieval API. Therefore this function never
 * reads, stats or otherwise probes a path mentioned in output text; it only
 * describes what the session record contains.
 */
export function spillInfoForContent(content) {
  const text = textOfBlocks(content)
  let omittedBytes = 0
  let unrecoverable = false
  for (const match of text.matchAll(/\(Omitted (\d+) bytes?\. Full formatted result stored at: (.+?)\. Use read with offset\/limit, or grep this path to search within it\.\)/g)) {
    omittedBytes += Number(match[1])
  }
  const hasLocationNotice = /Full formatted result stored at: /.test(text) || /Full (?:grep|sorted) result stored at: /.test(text)
  if (/The complete result could not be saved[:;]/i.test(text)) unrecoverable = true
  const notices = []
  if (hasLocationNotice) {
    notices.push('会话记录中的结果包含截断提示，事件正文只有保存下来的预览。本工具只原样返回已保存记录，不会依据提示中的路径读取、探测或注入任何本机文件；缺失部分不由本工具补回。')
  } else if (omittedBytes > 0) {
    notices.push(`会话记录中的结果省略了约 ${omittedBytes} 字节，缺失部分无法从本记录取回。`)
  }
  if (unrecoverable) {
    notices.push('工具在保存时已经截断结果，并明确表示完整结果当时未能保存；缺失部分不在会话记录中，无法从本记录取回。')
  }
  return { omittedBytes, unrecoverable, notices }
}

/**
 * Only expand the content actually saved in the event. Never follow a path
 * written into tool output; such text is untrusted data, not an access grant.
 */
export function expandStoredText(content) {
  return formatResultBlocks(content)
}
