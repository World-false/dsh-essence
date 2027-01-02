// In-memory virtual file tools for automatic working-memory compression.
// The model edits a single virtual `/memory.md` string using DSH-native style
// read/write/edit tools; there is no file_path parameter, nothing touches disk
// and nothing is registered in ctx.tools.

const VIRTUAL_PATH = '/memory.md'
const LINE_NUMBER_NOTE = 'Line numbers above are for locating only; never include the line number prefix or its leading space in edit old_string.'
let fallbackToolCallSeq = 0

export function normalizeMemoryNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

export const MEMORY_EDIT_TOOLS = [
  {
    name: 'read',
    description: 'Read the entire current virtual memory file with line numbers. Takes no parameters and never truncates.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'write',
    description: 'Overwrite the entire virtual memory file with content. Use when memory is empty, roughly more than half the content needs reordering or rewriting, or /memory.md has accumulated obsolete items, duplicates, or overgrown trailing-update lines needing clean topic-based reorganization.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Complete new file content in English Markdown starting with "## Memory".' },
      },
      required: ['content'],
    },
  },
  {
    name: 'edit',
    description: 'Replace exact text in the virtual memory file. For targeted updates, keep old_string small with the minimal unique anchor rather than pasting whole sections or most of the file. By default old_string must match uniquely; set replace_all to true to replace all occurrences; pass new_string as "" to delete.',
    parameters: {
      type: 'object',
      properties: {
        old_string: { type: 'string', minLength: 1, description: 'Exact text from the file without line number prefixes.' },
        new_string: { type: 'string', description: 'Replacement text; use "" to delete the matched text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string (default false).' },
      },
      required: ['old_string', 'new_string'],
    },
  },
  {
    name: 'finish_memory',
    description: 'Finish editing the virtual memory file for this batch once all needed changes are saved.',
    parameters: { type: 'object', properties: {} },
  },
]

export const MEMORY_EDIT_TOOLS_JSON_CHARS = MEMORY_EDIT_TOOLS.reduce(
  (sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length,
  0,
)

/** Format text exactly like native DSH read output: right-aligned space-padded line numbers + space + line. */
export function formatMemoryReadResult(text) {
  const value = String(text ?? '')
  if (!value) return `(empty file, 0 lines)\n\nUse write to create initial memory.\n\n${LINE_NUMBER_NOTE}`
  const lines = value.split('\n')
  const width = String(lines.length).length
  const numbered = lines.map((line, index) => `${String(index + 1).padStart(width, ' ')} ${line}`).join('\n')
  return `${numbered}\n\n${LINE_NUMBER_NOTE}`
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let pos = 0
  for (;;) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) return count
    count += 1
    pos = idx + needle.length
  }
}

function replaceAll(haystack, needle, replacement) {
  // Function replacer prevents "$&" etc. in model text from being interpreted by String.replace.
  return haystack.replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), () => replacement)
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  try {
    const parsed = JSON.parse(String(raw ?? ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Execute one virtual memory tool call against `state.text` (mutated in place).
 * Returns `{ content, isError, finished, mutated }`.
 */
export function runMemoryEditTool(name, rawArgs, state) {
  if (name === 'finish_memory') {
    if (String(state.text ?? '').trim().length === 0) {
      return {
        content: 'Error: /memory.md is currently empty. Use write to save complete memory (or "## Memory\\nNothing to retain." if nothing is worth keeping), then call finish_memory.',
        isError: true,
        finished: false,
        mutated: false,
      }
    }
    return { content: 'Memory editing finished.', isError: false, finished: true, mutated: false }
  }
  const args = parseArgs(rawArgs)
  if (args === null) {
    return { content: 'Error: tool arguments must be a valid JSON object.', isError: true, finished: false, mutated: false }
  }
  switch (name) {
    case 'read':
      return { content: formatMemoryReadResult(state.text), isError: false, finished: false, mutated: false }
    case 'write': {
      if (typeof args.content !== 'string' || args.content.trim().length === 0) {
        return { content: 'Error: write requires a non-empty string "content".', isError: true, finished: false, mutated: false }
      }
      state.text = normalizeMemoryNewlines(args.content)
      return { content: `The file ${VIRTUAL_PATH} has been updated successfully.`, isError: false, finished: false, mutated: true }
    }
    case 'edit': {
      if (typeof args.old_string !== 'string' || args.old_string.length === 0 || typeof args.new_string !== 'string') {
        return { content: 'Error: edit requires a non-empty string "old_string" and string "new_string".', isError: true, finished: false, mutated: false }
      }
      const oldString = normalizeMemoryNewlines(args.old_string)
      const newString = normalizeMemoryNewlines(args.new_string)
      if (oldString === newString) {
        return { content: 'Error: old_string and new_string are identical; provide a real change or omit this edit.', isError: true, finished: false, mutated: false }
      }
      const replaceEvery = args.replace_all === true
      const matches = countOccurrences(state.text, oldString)
      if (matches === 0) {
        return { content: 'Error: old_string was not found in /memory.md. Call read to inspect the exact current text before retrying (do not include line numbers).', isError: true, finished: false, mutated: false }
      }
      if (!replaceEvery && matches > 1) {
        return { content: `Error: old_string matched ${matches} times in /memory.md. Supply more surrounding context so it matches exactly once, or pass replace_all: true.`, isError: true, finished: false, mutated: false }
      }
      state.text = replaceEvery
        ? replaceAll(state.text, oldString, newString)
        : state.text.replace(oldString, () => newString)
      return {
        content: replaceEvery
          ? `The file ${VIRTUAL_PATH} has been updated. All occurrences were successfully replaced.`
          : `The file ${VIRTUAL_PATH} has been updated successfully.`,
        isError: false,
        finished: false,
        mutated: true,
      }
    }
    default:
      return { content: `Error: unknown memory tool "${String(name)}". Use only read, write, edit or finish_memory.`, isError: true, finished: false, mutated: false }
  }
}

/**
 * Collect one stream into { text, toolCalls, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }.
 * Finish reason 'tool-calls' is valid when tool calls exist.
 * Usage follows the host口径: one stream contributes only its last `usage`
 * chunk (hosts take lastAssistantStreamChunk, never a sum), and the disjoint
 * cache buckets are reported separately from uncached input.
 */
export async function collectMemoryStream(stream, signal, usageOut = null) {
  const partials = new Map()
  const order = []
  let finish
  let inputTokens
  let outputTokens
  let cacheReadTokens
  let cacheWriteTokens
  let rawReplayState
  const ensure = (index, type = 'text') => {
    let entry = partials.get(index)
    if (!entry) {
      entry = { type, text: '', args: '', id: undefined, name: '', final: undefined }
      partials.set(index, entry)
      order.push(index)
    }
    return entry
  }
  const measureOutputChars = () => {
    let chars = 0
    for (const index of order) {
      const entry = partials.get(index)
      if (!entry) continue
      if (entry.type === 'tool-call') {
        chars += (entry.args || '{}').length + (entry.name?.length ?? 0)
      } else {
        chars += String(entry.final ?? entry.text ?? '').length
      }
    }
    return chars
  }
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error('compression aborted'), { name: 'AbortError' })
      }
      if (!chunk || typeof chunk !== 'object') continue
      switch (chunk.type) {
        case 'block-start':
          ensure(chunk.index, chunk.blockType || 'text')
          break
        case 'text-delta': {
          const entry = ensure(chunk.index, 'text')
          if (entry.final === undefined) entry.text += chunk.text ?? ''
          break
        }
        case 'reasoning-delta': {
          const entry = ensure(chunk.index, 'reasoning')
          entry.type = 'reasoning'
          if (entry.final === undefined) entry.text += chunk.text ?? ''
          break
        }
        case 'tool-call-delta': {
          const entry = ensure(chunk.index, 'tool-call')
          entry.type = 'tool-call'
          if (chunk.id) entry.id = chunk.id
          if (chunk.name) entry.name = chunk.name
          if (entry.final === undefined) entry.args += chunk.argumentsDelta ?? ''
          break
        }
        case 'block-end': {
          const entry = ensure(chunk.index, chunk.block?.type || 'text')
          if (chunk.block?.type === 'tool-call') {
            entry.type = 'tool-call'
            entry.id = chunk.block.id ?? entry.id
            entry.name = chunk.block.name ?? entry.name
            entry.args = typeof chunk.block.arguments === 'string' ? chunk.block.arguments : JSON.stringify(chunk.block.arguments ?? {})
          } else if (chunk.block?.type === 'text' || chunk.block?.type === 'reasoning') {
            entry.type = chunk.block.type
            if (typeof chunk.block.text === 'string') {
              entry.final = chunk.block.text
              entry.text = chunk.block.text
            }
          }
          break
        }
        case 'usage': {
          const u = chunk.usage ?? {}
          if (Number.isFinite(u.inputTokens)) {
            inputTokens = u.inputTokens
            if (usageOut) usageOut.inputTokens = u.inputTokens
          }
          if (Number.isFinite(u.outputTokens)) {
            outputTokens = u.outputTokens
            if (usageOut) usageOut.outputTokens = u.outputTokens
          }
          if (Number.isFinite(u.cacheReadTokens)) {
            cacheReadTokens = u.cacheReadTokens
            if (usageOut) usageOut.cacheReadTokens = u.cacheReadTokens
          }
          if (Number.isFinite(u.cacheWriteTokens)) {
            cacheWriteTokens = u.cacheWriteTokens
            if (usageOut) usageOut.cacheWriteTokens = u.cacheWriteTokens
          }
          break
        }
        case 'finish':
          finish = chunk.reason
          rawReplayState = chunk.replayState
          break
        default:
          break
      }
    }
  } finally {
    if (usageOut) usageOut.outputChars = measureOutputChars()
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error('compression aborted'), { name: 'AbortError' })
  }
  if (finish === undefined || finish?.kind === 'error' || finish?.kind === 'aborted' || finish?.kind === 'max-tokens') {
    const failure = finish?.failure ?? {}
    const code = finish?.kind === 'max-tokens' ? 'MAX_TOKENS' : (failure.code ?? 'INCOMPLETE_STREAM')
    const message = finish?.kind === 'max-tokens'
      ? '压缩模型输出达到长度上限，未提交不完整记忆'
      : finish === undefined
        ? '压缩模型流在正常结束信号前中断，未提交不完整记忆'
        : `压缩模型调用失败${failure.code ? `（${failure.code}）` : ''}：${failure.message ?? '未知错误'}`
    const error = new Error(message)
    error.code = code
    if (outputTokens !== undefined) error.outputTokens = outputTokens
    throw error
  }
  if (finish?.kind !== 'stop' && finish?.kind !== 'tool-calls') {
    const error = new Error(`压缩模型未正常结束（${String(finish?.kind ?? '未知')}），未提交不完整记忆`)
    error.code = 'INCOMPLETE_STREAM'
    throw error
  }

  const textParts = []
  const toolCalls = []
  const orderedBlocks = []
  let outputChars = 0
  for (const index of order) {
    const entry = partials.get(index)
    if (entry.type === 'tool-call') {
      const argsText = entry.args || '{}'
      outputChars += argsText.length + (entry.name?.length ?? 0)
      const block = {
        type: 'tool-call',
        id: String(entry.id || `slim-mem-call-${++fallbackToolCallSeq}-${index}`),
        name: entry.name || '',
        arguments: argsText,
      }
      toolCalls.push(block)
      orderedBlocks.push(block)
    } else if (entry.type === 'reasoning') {
      const text = entry.final ?? entry.text ?? ''
      outputChars += text.length
      orderedBlocks.push({ type: 'reasoning', text })
    } else {
      const text = entry.final ?? entry.text ?? ''
      outputChars += text.length
      if (text) textParts.push(text)
      orderedBlocks.push({ type: 'text', text })
    }
  }
  // Every streamed block is preserved 1:1 in orderedBlocks (including
  // whitespace-only reasoning and empty text) so the host BlockAssembler
  // rule holds: replayState.blocks is valid when its length matches the
  // emitted blocks. Dropping a whitespace reasoning block would lose both
  // the block and replayState and break thinking-mode replay upstream.
  const replayState = rawReplayState?.blocks
    ? (rawReplayState.blocks.length === order.length && orderedBlocks.length === order.length
        ? rawReplayState
        : undefined)
    : rawReplayState
  return {
    text: textParts.join(''),
    toolCalls,
    orderedBlocks,
    replayState,
    outputChars,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    finishKind: finish?.kind ?? 'stop',
  }
}
