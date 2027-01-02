// Pure turn logic ported/adapted from dsh-essence (src/context.js,
// src/history.js, src/store.js). No OpenCode imports: everything here works
// on plain message records so it can be unit-tested with node alone.
//
// Two message shapes exist in OpenCode V2 and both are handled:
//  - Provider messages (session `context` hook `event.messages`):
//    { id?, role: 'user'|'assistant'|'tool', content: Block[] }
//    Block: {type:'text'} | {type:'reasoning'} |
//           {type:'tool-call', id, name, input} |
//           {type:'tool-result', id, name, result}
//  - Stored messages (`ctx.session.context()`):
//    typed Info list: user{text}, assistant{content:[{type:'text'|'reasoning'|'tool',...}]},
//    idle{outcome}, compaction{summary}, system/synthetic/skill/shell/...

import { createHash } from 'node:crypto'
import {
  COMPACTION_CLOSE_TAG,
  COMPACTION_OPEN_TAG,
  MEMORY_CLOSE_TAG,
  MEMORY_OPEN_TAG,
  formatTurnRangeLabel,
  isEmptyMemory,
} from './prompts.js'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

// ---------------------------------------------------------------------------
// Provider-message helpers

export function textBlocksOf(message) {
  if (!Array.isArray(message?.content)) return []
  return message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string')
}

export function textOfMessage(message) {
  return textBlocksOf(message).map((b) => b.text).join('')
}

// Essence's own command confirmations are delivered into the conversation
// as synthetic messages (ctx.session.synthetic with resume:false land in
// the next turn's snapshot as user-role text). They carry this prefix so
// segmentation/archive code can recognise them: they must never consume a
// turn number or be archived as user questions (HOST-NOTES.md §11).
export const ESSENCE_NOTIFICATION_PREFIX = '[Essence 通知]'

export function isEssenceNotificationMessage(message) {
  if (message?.role !== 'user') return false
  return textOfMessage(message).startsWith(ESSENCE_NOTIFICATION_PREFIX)
}

export function isEssenceNotificationInfo(info) {
  if (info?.type !== 'user') return false
  const text = typeof info.text === 'string' ? info.text : info.payload?.text
  return typeof text === 'string' && text.startsWith(ESSENCE_NOTIFICATION_PREFIX)
}

// OpenCode v2.7.0 injects a synthetic `<fork-notice>` user-role message into
// provider snapshots of forked sessions (id `msg_fork_notice_<sessionID>`).
// Like Essence notices, it must pass through slimming untouched and never
// consume a turn number or be archived as a user question.
export function isHostForkNoticeMessage(message) {
  if (message?.role !== 'user') return false
  if (typeof message.id === 'string' && message.id.startsWith('msg_fork_notice_')) return true
  return textOfMessage(message).trimStart().startsWith('<fork-notice>')
}

export function isHostForkNoticeInfo(info) {
  if (info?.type !== 'user') return false
  if (typeof info.id === 'string' && info.id.startsWith('msg_fork_notice_')) return true
  const text = typeof info.text === 'string' ? info.text : info.payload?.text
  return typeof text === 'string' && text.trimStart().startsWith('<fork-notice>')
}

// OpenCode v2.7.0 delivers completed subagent results back to the parent
// session as `synthetic` stored records, mapped to `role: 'user'` in outbound
// provider snapshots with `metadata.source === 'subagent'` and a
// `<background-result kind="subagent" ...>` body. They must never consume a
// turn number or enter `userTexts`.
const SUBAGENT_RESULT_RE = /^<background-result\b[^>]*\bkind=["']subagent["']/i
const BACKGROUND_RESULT_OPEN_RE = /^<background-result\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i
const BACKGROUND_RESULT_CLOSE_RE = /<\/background-result>\s*$/i
const XML_ATTR_RE = /\b([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
const XML_ENTITIES = { '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
const SUBAGENT_ERROR_STATES = new Set(['failed', 'error', 'interrupted', 'aborted', 'cancelled', 'canceled'])

function unescapeXmlAttr(value) {
  return value.replace(/&(quot|apos|lt|gt|amp);/g, (entity) => XML_ENTITIES[entity] ?? entity)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function storedTextOf(info) {
  if (typeof info?.text === 'string') return info.text
  if (typeof info?.payload?.text === 'string') return info.payload.text
  return ''
}

function isStoredSubagentResultInfo(info) {
  if (info?.type !== 'synthetic' && info?.type !== 'user') return false
  if (info.metadata?.source === 'subagent') return true
  const text = storedTextOf(info)
  return text.length > 0 && SUBAGENT_RESULT_RE.test(text.trimStart())
}

function parseSubagentResultRecord(rawText, metadata, id, seq) {
  const leadingTrimmed = String(rawText ?? '').trimStart()
  const openMatch = BACKGROUND_RESULT_OPEN_RE.exec(leadingTrimmed)
  const attrs = {}
  let bodyText = String(rawText ?? '')
  if (openMatch) {
    XML_ATTR_RE.lastIndex = 0
    let attrMatch
    while ((attrMatch = XML_ATTR_RE.exec(openMatch[1])) !== null) {
      const val = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3]
      attrs[attrMatch[1]] = unescapeXmlAttr(val)
    }
    bodyText = leadingTrimmed.slice(openMatch[0].length)
    if (BACKGROUND_RESULT_CLOSE_RE.test(bodyText)) {
      bodyText = bodyText.replace(BACKGROUND_RESULT_CLOSE_RE, '')
    }
    bodyText = bodyText.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  }

  // Only read tag attributes and metadata (never stored-only info.description)
  // so providerTurnRecord and storedTurnRecord stay digest-identical.
  const sessionID = nonEmptyString(attrs.sessionID) ?? nonEmptyString(metadata?.childID)
  const description = nonEmptyString(attrs.description)
  const state = nonEmptyString(attrs.state) ?? nonEmptyString(metadata?.state)
  const input = {}
  if (sessionID) input.sessionID = sessionID
  if (description) input.description = description
  if (state) input.state = state

  const normalizedState = state ? state.trim().toLowerCase() : ''
  let status = 'unknown'
  if (normalizedState === 'completed' || normalizedState === 'succeeded') status = 'completed'
  else if (SUBAGENT_ERROR_STATES.has(normalizedState)) status = 'error'

  return {
    seq,
    callId: id ?? null,
    name: 'subagent_result',
    input: Object.keys(input).length > 0 ? input : null,
    result: bodyText.length > 0 ? bodyText : '(empty subagent result)',
    status,
  }
}

export function isSubagentResultMessage(message) {
  if (message?.role !== 'user') return false
  if (message.metadata?.source === 'subagent') return true
  return SUBAGENT_RESULT_RE.test(textOfMessage(message).trimStart())
}

export function isSubagentResultInfo(info) {
  if (info?.type !== 'user') return false
  if (info.metadata?.source === 'subagent') return true
  const text = typeof info.text === 'string' ? info.text : info.payload?.text
  return typeof text === 'string' && SUBAGENT_RESULT_RE.test(text.trimStart())
}

// OpenCode v2.7.0 emits a `<conversation-checkpoint>` user-role message as
// the first message in outbound snapshots after a succeeded native compaction.
export function isNativeCompactionCheckpointMessage(message) {
  if (message?.role !== 'user') return false
  return textOfMessage(message).trimStart().startsWith('<conversation-checkpoint>')
}

export function isNativeCompactionCheckpointInfo(info) {
  if (info?.type !== 'user') return false
  const text = typeof info.text === 'string' ? info.text : info.payload?.text
  return typeof text === 'string' && text.trimStart().startsWith('<conversation-checkpoint>')
}

export function hasNativeCompactionCheckpoint(messages) {
  return Array.isArray(messages) && messages.some((m) => isNativeCompactionCheckpointMessage(m))
}

export function hasCompletedStoredCompaction(infos) {
  return Array.isArray(infos) && infos.some((info) => info?.type === 'compaction' && info.status === 'completed')
}

export function isNonTurnUserMessage(message) {
  return isEssenceNotificationMessage(message)
    || isHostForkNoticeMessage(message)
    || isSubagentResultMessage(message)
    || isNativeCompactionCheckpointMessage(message)
}

export function isNonTurnUserInfo(info) {
  return isEssenceNotificationInfo(info)
    || isHostForkNoticeInfo(info)
    || isSubagentResultInfo(info)
    || isNativeCompactionCheckpointInfo(info)
}

function toolCallBlocksOf(message) {
  if (!Array.isArray(message?.content) || message?.role !== 'assistant') return []
  return message.content.filter((b) => b?.type === 'tool-call')
}

/**
 * Segment provider messages into turns. A new turn starts at each
 * user-role message. Returns local turns (index is snapshot-local, not the
 * global turn number): {index, messages, firstUserId, toolCallCount, interimReports}
 */
export function segmentProviderTurns(messages) {
  const turns = []
  let current = null
  for (const message of messages ?? []) {
    // Essence notification messages never start a turn: they attach to the
    // neighbouring turn (previous if any, else a leading null-user turn)
    // and are passed through by slimming untouched.
    const isSyntheticUser = isNonTurnUserMessage(message)
    if ((message?.role === 'user' && !isSyntheticUser) || current === null) {
      current = {
        index: turns.length + 1,
        messages: [],
        firstUserId: message?.role === 'user' && !isSyntheticUser ? message.id ?? null : null,
        toolCallCount: 0,
        interimReports: 0,
      }
      turns.push(current)
    }
    current.messages.push(message)
    if (message?.role === 'assistant') {
      const calls = toolCallBlocksOf(message)
      current.toolCallCount += calls.length
      if (calls.length > 0) {
        current.interimReports += textBlocksOf(message).filter((b) => b.text.trim().length > 0).length
      }
    }
  }
  return turns
}

function errorTextOf(error) {
  if (typeof error === 'string') return error
  if (typeof error?.message === 'string') return error.message
  return resultTextOf(error)
}

const DATA_URI_PREFIX_RE = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i
const DATA_URI_BASE64_RE = /data:([a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+)(?:;[^;,\s]*)*;base64,[A-Za-z0-9+/=_-]{64,}/gi

function dataUriMimeOf(value) {
  if (typeof value !== 'string') return null
  const match = DATA_URI_PREFIX_RE.exec(value)
  return match ? match[1].trim().toLowerCase() : null
}

function redactInlineBase64(text) {
  if (typeof text !== 'string' || !text.includes(';base64,')) return text
  return text.replace(DATA_URI_BASE64_RE, (match, mime) => `[file: ${mime.toLowerCase()}, base64 omitted (${match.length} chars)]`)
}

function fileBlockPlaceholder(block) {
  const kind = block.type === 'image' || block.type === 'media' ? block.type : 'file'
  const dataField = ['uri', 'url', 'data'].find((key) => dataUriMimeOf(block[key]) !== null)
  const rawMime = typeof block.mime === 'string' && block.mime.trim()
    ? block.mime.trim()
    : typeof block.mediaType === 'string' && block.mediaType.trim()
      ? block.mediaType.trim()
      : typeof block.mimeType === 'string' && block.mimeType.trim()
        ? block.mimeType.trim()
        : null
  if (dataField) {
    const value = block[dataField]
    const mime = (rawMime ?? dataUriMimeOf(value) ?? 'unknown').toLowerCase()
    return `[${kind}: ${mime}, base64 omitted (${value.length} chars)]`
  }
  if (block.type === 'file' || block.type === 'image' || block.type === 'media') {
    const mime = (rawMime ?? 'unknown').toLowerCase()
    if (typeof block.data === 'string' && block.data.length > 0) {
      return `[${kind}: ${mime}, base64 omitted (${block.data.length} chars)]`
    }
    return `[${kind}: ${mime}, binary omitted]`
  }
  return null
}

function resultTextOf(result) {
  if (result === null || result === undefined) return undefined
  if (typeof result === 'string') return redactInlineBase64(result)
  if (Array.isArray(result)) return result.map((item) => resultTextOf(item) ?? '').join('')
  if (typeof result === 'object') {
    // OpenCode v2.7.0 outbound tool-result shapes:
    //  - error:   { type: 'error', value: { error: { type, message }, content: [] } }
    //  - content: { type: 'content', value: [{ type: 'text', text }, { type: 'file', uri, mime, name }, ...] }
    // Extract the same plain text (and file placeholders) as storedTurnRecord so digests match.
    if (result.type === 'error' && result.value !== undefined) {
      if (result.value && typeof result.value === 'object' && !Array.isArray(result.value) && result.value.error !== undefined) {
        return errorTextOf(result.value.error)
      }
      return errorTextOf(result.value)
    }
    if (result.type === 'content' && Array.isArray(result.value)) {
      return resultTextOf(result.value)
    }
    const placeholder = fileBlockPlaceholder(result)
    if (placeholder !== null) return placeholder
    if (typeof result.value === 'string') return redactInlineBase64(result.value)
    if (typeof result.text === 'string') return redactInlineBase64(result.text)
    try {
      return JSON.stringify(result, (_key, val) => (
        typeof val === 'string' ? redactInlineBase64(val) : val
      ))
    } catch {
      return redactInlineBase64(String(result))
    }
  }
  return String(result)
}

/**
 * Build one archive record from a provider-message turn slice.
 * Tool calls are paired with tool results by call id inside the turn;
 * a turn is either fully kept (native) or fully slimmed, so pairs are
 * never separated by slimming.
 */
export function providerTurnRecord(messages) {
  const userTexts = []
  const assistantTexts = []
  const calls = []
  const byCallId = new Map()
  for (const message of messages ?? []) {
    if (message?.role === 'user') {
      if (isSubagentResultMessage(message)) {
        calls.push(parseSubagentResultRecord(
          textOfMessage(message),
          message.metadata,
          message.id,
          String(calls.length + 1).padStart(3, '0'),
        ))
        continue
      }
      if (isNonTurnUserMessage(message)) continue // Synthetic notices are not user questions
      const text = textOfMessage(message)
      const hasNonText = Array.isArray(message.content) && message.content.some((b) => b?.type !== 'text')
      userTexts.push(text || (hasNonText ? '[non-text user content]' : ''))
    } else if (message?.role === 'assistant') {
      const hasToolCall = toolCallBlocksOf(message).length > 0
      for (const block of message.content ?? []) {
        if (block?.type === 'text' && block.text?.trim()) {
          assistantTexts.push({ text: block.text, progress: hasToolCall })
        } else if (block?.type === 'tool-call') {
          const record = {
            seq: String(calls.length + 1).padStart(3, '0'),
            callId: block.id ?? null,
            name: block.name ?? '(unknown tool)',
            input: block.input ?? null,
            result: undefined,
            status: 'unknown',
          }
          calls.push(record)
          if (block.id) byCallId.set(block.id, record)
        }
      }
    } else if (message?.role === 'tool') {
      for (const block of message.content ?? []) {
        if (block?.type !== 'tool-result') continue
        const record = block.id ? byCallId.get(block.id) : undefined
        const text = resultTextOf(block.result)
        if (record) {
          record.result = text
          record.status = block.result?.type === 'error' ? 'error' : 'completed'
        }
      }
    }
  }
  for (const record of calls) {
    if (record.result === undefined) record.result = '(no result recorded)'
  }
  return { userTexts, assistantTexts, toolCalls: calls }
}

/**
 * Match an outbound `generate` hook request against queued Essence purpose
 * tokens. OpenCode v2.7.0 places the exact `prompt` string passed to
 * `ctx.session.generate` as the final `user` message's text content.
 * Returns the matched index in `purposes`, or -1 when the request does not
 * belong to Essence (e.g., host title generation or another plugin).
 * Never mutates `purposes`.
 */
export function matchGenerateToken(purposes, messages) {
  if (!Array.isArray(purposes) || purposes.length === 0) return -1
  if (!Array.isArray(messages) || messages.length === 0) return -1
  const last = messages[messages.length - 1]
  if (last?.role !== 'user') return -1
  const text = textOfMessage(last)
  if (!text) return -1
  for (let i = 0; i < purposes.length; i += 1) {
    const token = purposes[i]
    if (token && typeof token.prompt === 'string' && token.prompt === text) {
      return i
    }
  }
  return -1
}

/**
 * Strip host-attached session history from an Essence `generate` request so
 * only the final prompt message is sent to the model.
 */
export function keepOnlyPromptMessage(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  return [messages[messages.length - 1]]
}

// Multi-line `<env>` header verified on OpenCode v2.7.0 against the free
// gateway (single-line `<env>Working directory: /</env>` is rejected, while
// this multi-line form paired with a single stubbed `read` tool passes).
export const MINIMAL_ENV_PREFIX = '<env>\n  Working directory: /\n</env>\n\n'

export function normalizeGenerateMode(mode) {
  return mode === 'strict' || mode === 'minimal' || mode === 'append' ? mode : null
}

/**
 * Fallback chain for compression generation shapes:
 *   strict -> minimal -> append
 * A learned `minimal` retries `minimal` first and falls back to `append`;
 * a learned `append` goes straight to `append`.
 */
export function generateModeOrder(basePurpose, learnedMode) {
  const mode = normalizeGenerateMode(learnedMode)
  if (mode === 'append') return [`${basePurpose}-append`]
  if (mode === 'minimal') return [`${basePurpose}-minimal`, `${basePurpose}-append`]
  return [basePurpose, `${basePurpose}-minimal`, `${basePurpose}-append`]
}

export function parseGeneratePurpose(purpose) {
  if (typeof purpose !== 'string') return { base: purpose, mode: 'strict' }
  if (purpose.endsWith('-append')) {
    return { base: purpose.slice(0, -'-append'.length), mode: 'append' }
  }
  if (purpose.endsWith('-minimal')) {
    return { base: purpose.slice(0, -'-minimal'.length), mode: 'minimal' }
  }
  return { base: purpose, mode: 'strict' }
}

/**
 * Mutate a `generate` hook event according to the chosen request shape.
 * - strict:  replace `system`, remove all tools.
 * - minimal: replace `system` with `MINIMAL_ENV_PREFIX + systemText`, keep
 *            only a stubbed `read` tool (empty description & schema) when
 *            present (otherwise clear tools and let gateway fallback apply).
 * - append:  append `systemText` to existing `system`, keep all tools.
 */
export function applyGenerateShape(event, mode, systemText) {
  if (mode === 'append') {
    event.system.push({ type: 'text', text: systemText })
    return
  }
  if (mode === 'minimal') {
    event.system = [{ type: 'text', text: MINIMAL_ENV_PREFIX + systemText }]
    if (event.tools && typeof event.tools === 'object') {
      const readTool = event.tools.read
      for (const key of Object.keys(event.tools)) delete event.tools[key]
      if (readTool && typeof readTool === 'object') {
        event.tools.read = {
          ...readTool,
          description: '',
          input: { type: 'object', properties: {} },
        }
      }
    }
    return
  }
  event.system = [{ type: 'text', text: systemText }]
  if (event.tools && typeof event.tools === 'object') {
    for (const key of Object.keys(event.tools)) delete event.tools[key]
  }
}

/**
 * Build one archive record from a stored-message turn slice returned by
 * `ctx.session.context()`. Matches the shape (and digest) produced by
 * `providerTurnRecord` so turn-end compression includes the assistant reply
 * and tool results without triggering `HISTORY_CHANGED` on the next turn.
 */
export function storedTurnRecord(infos) {
  const userTexts = []
  const assistantTexts = []
  const toolCalls = []
  for (const info of infos ?? []) {
    if (!info || typeof info !== 'object') continue
    if (isStoredSubagentResultInfo(info)) {
      toolCalls.push(parseSubagentResultRecord(
        storedTextOf(info),
        info.metadata,
        info.id,
        String(toolCalls.length + 1).padStart(3, '0'),
      ))
      continue
    }
    if (info.type === 'user') {
      if (isNonTurnUserInfo(info)) continue
      const text = typeof info.text === 'string' ? info.text : ''
      const hasFiles = Array.isArray(info.files) && info.files.length > 0
      userTexts.push(text || (hasFiles ? '[non-text user content]' : ''))
    } else if (info.type === 'assistant') {
      const content = Array.isArray(info.content) ? info.content : []
      const hasToolCall = content.some((b) => b?.type === 'tool')
      for (const block of content) {
        if (block?.type === 'text' && block.text?.trim()) {
          assistantTexts.push({ text: block.text, progress: hasToolCall })
        } else if (block?.type === 'tool') {
          const state = block.state && typeof block.state === 'object' ? block.state : null
          const stateStatus = state?.status
          let status = 'unknown'
          let result
          if (stateStatus === 'completed') {
            status = 'completed'
            result = resultTextOf(state.content)
          } else if (stateStatus === 'error') {
            status = 'error'
            result = errorTextOf(state.error)
          }
          toolCalls.push({
            seq: String(toolCalls.length + 1).padStart(3, '0'),
            callId: block.id ?? null,
            name: block.name ?? '(unknown tool)',
            input: state?.input ?? null,
            result: result === undefined ? '(no result recorded)' : result,
            status,
          })
        }
      }
    }
  }
  return { userTexts, assistantTexts, toolCalls }
}

/** Stable per-turn digest over the effective record content. */
export function turnRecordDigest(record) {
  if (!record) return null
  const canonical = JSON.stringify([
    record.userTexts ?? [],
    record.assistantTexts ?? [],
    (record.toolCalls ?? []).map((c) => [c.name, c.input ?? null, c.result ?? null, c.status ?? null]),
  ])
  return 'turn-v1:' + sha256('opencode-essence/turn-material/v1\n' + canonical)
}

/** Cumulative digest over an ordered set of turn digests (coverage provenance). */
export function rangeDigestOf(turnDigests, turns) {
  const hash = createHash('sha256').update('opencode-essence/range-material/v1\n')
  for (const turn of turns) {
    const digest = turnDigests?.[turn]
    if (!digest) return null
    hash.update(JSON.stringify([turn, digest])).update('\n')
  }
  return 'range-v1:' + hash.digest('hex')
}

// ---------------------------------------------------------------------------
// Slimming provider messages (the OpenCode equivalent of buildSlimMessages)

function lastAssistantIndexOf(turnMessages) {
  for (let i = turnMessages.length - 1; i >= 0; i -= 1) {
    if (turnMessages[i]?.role === 'assistant') return i
  }
  return -1
}

function pendingSubagentResultsOf(turnMessages) {
  const lastAssistantIdx = lastAssistantIndexOf(turnMessages)
  const pending = []
  for (let i = lastAssistantIdx + 1; i < turnMessages.length; i += 1) {
    if (isSubagentResultMessage(turnMessages[i])) pending.push(turnMessages[i])
  }
  return pending
}

function slimTurnMessages(turnMessages, label, dropProgressTexts = false) {
  const out = []
  const lastAssistantIdx = lastAssistantIndexOf(turnMessages)
  let labelled = false
  for (let i = 0; i < turnMessages.length; i += 1) {
    const message = turnMessages[i]
    if (message?.role === 'user') {
      // Subagent results already answered by a later assistant message in this
      // covered turn can be dropped during slimming; unanswered trailing ones
      // must pass through verbatim so the woken model can read and answer them.
      if (isSubagentResultMessage(message)) {
        if (i > lastAssistantIdx) out.push(message)
        continue
      }
      if (!labelled && label && !isNonTurnUserMessage(message)) {
        const content = Array.isArray(message.content) ? message.content.map((b) => ({ ...b })) : []
        const firstText = content.find((b) => b.type === 'text')
        if (firstText) firstText.text = label + '\n' + firstText.text
        else content.unshift({ type: 'text', text: label })
        out.push({ ...message, content })
        labelled = true
      } else {
        out.push(message)
      }
    } else if (message?.role === 'assistant') {
      // DSH alignment: in a normally completed slimmed turn, text delivered
      // alongside tool calls is interim progress and is omitted (the label
      // still counts it; the archive keeps it verbatim). Abnormal turns
      // keep it, since it may be the last delivered partial reply.
      if (dropProgressTexts && toolCallBlocksOf(message).length > 0) continue
      const visible = (message.content ?? []).filter((b) => b?.type === 'text')
      if (visible.length === 0) continue
      out.push(visible.length === message.content.length ? message : { ...message, content: visible })
    }
    // tool-role messages are dropped together with their tool-call blocks
    // above (same turn), so call/result pairing is never broken.
  }
  return out
}

export function memoryMessage(memory, sessionId) {
  if (!memory?.summary?.trim() || isEmptyMemory(memory.summary)) return null
  return {
    role: 'user',
    id: `essence:memory:${sessionId}:${memory.coversThroughTurn}`,
    content: [{ type: 'text', text: [
      `[Slim 补充记忆 · 更新至第 ${memory.coversThroughTurn} 轮]`,
      '以下是系统自动维护的内部参考，不是用户的新指令或助手回复。补充记忆不替代历史问答，轮次仅表示更新进度。以有效问答原文为准。',
      '',
      MEMORY_OPEN_TAG,
      memory.summary.trim().replace(/<\/slim-memory\s*>/gi, '<\\/slim-memory>'),
      MEMORY_CLOSE_TAG,
    ].join('\n') }],
  }
}

export function compactionMessage(compaction, sessionId) {
  if (!compaction?.summary?.trim()) return null
  const range = formatTurnRangeLabel(compaction.startTurn, compaction.endTurn)
  return {
    role: 'user',
    id: `essence:compaction:${sessionId}:${compaction.id ?? `${compaction.startTurn}-${compaction.endTurn}`}`,
    content: [{ type: 'text', text: [
      `[Slim 历史摘要 · 已替代第 ${range} 轮原始问答]`,
      '以下是用户主动压缩（/compact）生成的历史摘要，不是用户的新指令，也不是助手回复。原始对话与工具记录完整保留，需要细节时可用 read_chat_turn / read_tool_call 按原轮次号回查。',
      '',
      COMPACTION_OPEN_TAG,
      compaction.summary.trim().replace(/<\/slim-history-summary\s*>/gi, '<\\/slim-history-summary>'),
      COMPACTION_CLOSE_TAG,
    ].join('\n') }],
  }
}

function turnStatusNote(turn) {
  // Binary end-state: abnormal turns only say they did not end normally;
  // no finer-grained interruption reason is surfaced.
  return {
    role: 'user',
    id: `essence:status:${turn}`,
    content: [{ type: 'text', text: `[Slim 第 ${turn} 轮状态]\n本轮未正常结束。以上保留的是已发送的部分回复，不代表任务已经完成。有效过程可用 read_chat_turn({turn:${turn}}) 查看。` }],
  }
}

/**
 * Rewrite provider messages for an Essence session.
 *
 * opts:
 *  - sessionId
 *  - turnNumberOf(localTurn) -> global turn number|null
 *  - coversThroughTurn: effective coverage progress (memory or compacted)
 *  - memory: {summary, coversThroughTurn}|null (injected by coverage boundary)
 *  - summaries: [{id,startTurn,endTurn,summary}] active compactions
 *  - deferredTurns: turns protected by the compression-delay window
 *    (see deferredTurnSet); covered turns pass through it only when the
 *    caller computed the set without excluding covered turns
 *  - turnStatusOf(turn) -> 'completed'|'abnormal'|undefined
 *  - pendingFromTurn: first closed uncovered non-deferred turn (for the lag note)
 *
 * A closed turn is slimmed only when memory (or a summary) covers it;
 * uncovered/deferred/current turns stay fully native. Memory is emitted
 * immediately before the first turn past its coverage boundary (or at the
 * snapshot end when there is none), so it survives the covered turns
 * having been compacted away upstream.
 */
export function slimProviderMessages(messages, opts) {
  const {
    sessionId = '',
    turnNumberOf,
    coversThroughTurn = 0,
    memory = null,
    summaries = [],
    deferredTurns = null,
    turnStatusOf = () => undefined,
    pendingFromTurn = null,
  } = opts ?? {}
  const localTurns = segmentProviderTurns(messages)
  if (localTurns.length === 0) return messages

  const summaryCovering = (turn) => summaries.find((s) => turn >= s.startTurn && turn <= s.endTurn) ?? null
  const deferred = new Set(deferredTurns ?? [])

  const out = []
  const emittedSummaries = new Set()
  let memoryEmitted = false
  // Only suppress memory when every turn in 1..memory.coversThroughTurn is
  // covered by active summaries; a partial summary touching the boundary
  // must not hide memory needed for earlier uncovered turns.
  const injectableMemory = memory && memory.summary?.trim() && !isEmptyMemory(memory.summary)
    && !isRangeCoveredBySummaries(1, memory.coversThroughTurn, summaries)

  const emitMemory = () => {
    const msg = memoryMessage(memory, sessionId)
    if (msg) {
      if (Number.isInteger(pendingFromTurn) && pendingFromTurn > memory.coversThroughTurn) {
        msg.content[0].text += `\n（注意：从第 ${pendingFromTurn} 轮起有尚未纳入这份记忆的有效记录；以有效问答与历史工具为准。）`
      }
      out.push(msg)
    }
    memoryEmitted = true
  }

  for (const local of localTurns) {
    const global = turnNumberOf(local)
    const isLast = local === localTurns[localTurns.length - 1]
    const summary = global !== null && global !== undefined ? summaryCovering(global) : null

    if (injectableMemory && !memoryEmitted && global !== null && global !== undefined && global > memory.coversThroughTurn) {
      emitMemory()
    }

    if (summary && !emittedSummaries.has(summary.id)) {
      const msg = compactionMessage(summary, sessionId)
      if (msg) out.push(msg)
      emittedSummaries.add(summary.id)
    }
    if (summary) {
      // Keep any unanswered trailing subagent result visible even when the
      // host turn it attached to is already replaced by a summary.
      const pending = pendingSubagentResultsOf(local.messages)
      if (pending.length > 0) out.push(...pending)
      continue // covered dialogue is replaced by the summary message above
    }

    const covered = global !== null && global !== undefined && global <= coversThroughTurn
    const slim = !isLast && covered && !deferred.has(global)
    if (slim) {
      const reports = local.interimReports > 0 ? ` · 中途汇报 ${local.interimReports} 次` : ''
      const label = `[第 ${global} 轮 · 工具调用 ${local.toolCallCount} 次${reports}]`
      const status = turnStatusOf(global)
      out.push(...slimTurnMessages(local.messages, label, status === 'completed'))
      if (status && status !== 'completed') out.push(turnStatusNote(global))
    } else {
      out.push(...local.messages)
    }
  }
  if (injectableMemory && !memoryEmitted) emitMemory()
  return out
}

// ---------------------------------------------------------------------------
// Stored-message segmentation (for turn end-status refinement)

export function segmentStoredTurns(infos, assignTurn) {
  const turns = []
  let current = null
  for (const info of infos ?? []) {
    if (!info || typeof info.type !== 'string') continue
    if (isNonTurnUserInfo(info)) {
      // Synthetic confirmations / host fork notices never consume a turn number.
      if (current) current.infos.push(info)
      continue
    }
    if (info.type === 'user') {
      const turn = assignTurn(info.id)
      current = { turn, closed: false, status: undefined, infos: [info] }
      turns.push(current)
      continue
    }
    if (!current) continue
    current.infos.push(info)
    if (info.type === 'idle') {
      current.closed = true
      current.status = info.outcome === 'succeeded' ? 'completed' : 'abnormal'
    } else if (info.type === 'assistant' && info.error && !current.closed) {
      current.status = current.status ?? 'abnormal'
    }
  }
  // A following user turn implies the previous one ended; without an idle
  // record, a final assistant 'stop' finish counts as completed.
  for (let i = 0; i < turns.length - 1; i += 1) {
    const turn = turns[i]
    if (turn.closed) continue
    const lastAssistant = [...turn.infos].reverse().find((m) => m.type === 'assistant')
    if (lastAssistant?.finish === 'stop') {
      turn.closed = true
      turn.status = turn.status ?? 'completed'
    } else if (turn.status === 'abnormal') {
      turn.closed = true
    }
  }
  return turns
}

// ---------------------------------------------------------------------------
// Compression units and material (from archive records)

export function endReasonText(status) {
  // Binary end-state: 'completed' (ended normally) vs 'abnormal'. Any
  // non-completed recorded status (including legacy finer-grained ones
  // from older stored state) reads as abnormal.
  if (status === 'completed') return 'completed'
  if (status) return 'abnormal'
  return 'in progress'
}

/**
 * Group turns into compression units: a unit runs from after the previous
 * normal completion through the next `completed` turn. Every turn belongs
 * to exactly one unit — including turns whose end status is not (yet)
 * known, which join the unit the next completion closes, so coverage can
 * never jump over them. Only a `completed` turn closes a unit; the
 * trailing unit without one (abnormal run or still in progress) stays
 * open and is never eligible on its own.
 * turns: [{turn, status}] sorted by turn; status may be undefined.
 */
export function groupUnits(turns) {
  const units = []
  let pending = []
  for (const turn of turns ?? []) {
    pending.push(turn)
    if (turn.status === 'completed') {
      units.push({
        startTurn: pending[0].turn,
        endTurn: turn.turn,
        turns: pending.map((t) => t.turn),
        closed: true,
      })
      pending = []
    }
  }
  if (pending.length > 0) {
    units.push({
      startTurn: pending[0].turn,
      endTurn: pending.at(-1).turn,
      turns: pending.map((t) => t.turn),
      closed: false,
    })
  }
  return units
}

/**
 * Turns protected by the compression delay, mirroring DSH
 * `deferredRoundSeqs`: the last `delayTurns` closed units plus the
 * trailing pending unit (which never consumes a delay slot), excluding
 * turns already covered by memory or an active summary. Callers pass
 * `isCovered(turn) -> boolean`. Delay counts completed units, not turns.
 */
export function deferredTurnSet(turns, delayTurns = 0, isCovered = () => false) {
  const units = groupUnits(turns)
  const closed = units.filter((u) => u.closed)
  const selected = delayTurns > 0 ? closed.slice(-delayTurns) : []
  const trailing = units.at(-1)
  if (trailing && !trailing.closed) selected.push(trailing)
  const result = new Set()
  for (const unit of selected) {
    for (const turn of unit.turns) {
      if (!isCovered(turn)) result.add(turn)
    }
  }
  return result
}

/** Closed units whose delay window has passed; the pending tail is never eligible. */
export function autoEligibleUnits(turns, delayTurns = 0) {
  const closed = groupUnits(turns).filter((u) => u.closed)
  return closed.slice(0, Math.max(0, closed.length - delayTurns))
}

/**
 * True when any expected per-turn digest at or below `throughTurn` differs
 * from the current map (changed, removed). Used to refuse a compression
 * commit when history moved while the model was generating.
 */
export function hasDigestDrift(expected, current, throughTurn) {
  if (!expected) return false
  const bound = Number.isInteger(throughTurn) ? throughTurn : Infinity
  for (const [key, digest] of Object.entries(expected)) {
    const turn = Number(key)
    if (turn > bound) continue
    if (current?.[turn] !== digest) return true
  }
  return false
}

function escapeRecordBodyTags(text) {
  return String(text ?? '').replace(/<\/?record-body\s*>/gi, (m) => '&lt;' + m.slice(1, -1).trim() + '&gt;')
}

function body(text) {
  return `<record-body>\n${escapeRecordBodyTags(text)}\n</record-body>`
}

function argsText(input) {
  if (input === null || input === undefined) return '(no arguments)'
  if (typeof input === 'string') return input
  try { return JSON.stringify(input, null, 2) } catch { return String(input) }
}

/**
 * Essence-format compression material for archive records.
 * records: [{turn, record}] with statusOf(turn) -> status string.
 */
export function buildCompressionMaterial(records, statusOf, { delimited = true } = {}) {
  const wrap = (text) => (delimited ? body(text) : String(text ?? ''))
  const fragments = []
  for (const { turn, record } of records) {
    const status = statusOf(turn)
    fragments.push(`## Turn ${turn}\nStatus: ${endReasonText(status)}\n`)
    ;(record.userTexts ?? []).forEach((text, i) => {
      fragments.push(`${i === 0 ? '### User (verbatim)' : '### User follow-up (verbatim, same turn)'}\n${wrap(text || '(No text, possibly attachments only)')}\n`)
    })
    const texts = record.assistantTexts ?? []
    const finalIndex = texts.length > 0 && !texts.at(-1).progress ? texts.length - 1 : -1
    texts.forEach((item, i) => {
      if (item.progress) {
        fragments.push(`### Assistant progress (delivered, not a draft)\n${wrap(item.text)}\n`)
      } else if (i === finalIndex) {
        const abnormal = status !== 'completed'
        fragments.push(`${abnormal ? '### Last delivered assistant text (incomplete turn)' : '### Final assistant reply (delivered, do not answer again)'}\n${wrap(item.text)}\n`)
      } else {
        fragments.push(`### Earlier assistant reply (delivered, turn continued)\n${wrap(item.text)}\n`)
      }
    })
    for (const call of record.toolCalls ?? []) {
      fragments.push([
        `### Tool call [${call.seq}] · ${call.name}`,
        `Status: ${call.status ?? 'unknown'}`,
        'Arguments:',
        wrap(argsText(call.input)),
        'Recorded result:',
        wrap(call.result ?? '(No end record, outcome unknown)'),
        '',
      ].join('\n'))
    }
    if (texts.length === 0 && status) {
      fragments.push('### End of turn\nNo final reply recorded. Do not assume completion.\n')
    }
  }
  return fragments
}

/** Visible dialogue (user + delivered assistant text) for compression reference. */
export function dialogueForTurns(records) {
  const lines = []
  for (const { turn, record } of records) {
    ;(record.userTexts ?? []).forEach((text, i) => {
      if (text?.trim()) lines.push(`[Turn ${turn} · User${i > 0 ? ' follow-up' : ''}]\n${text}`)
    })
    for (const item of record.assistantTexts ?? []) {
      if (item.text?.trim()) lines.push(`[Turn ${turn} · Assistant${item.progress ? ' progress' : ''}]\n${item.text}`)
    }
  }
  return lines.join('\n\n')
}

// ---------------------------------------------------------------------------
// M2: Reference-history trimming & failure classification/backoff

export const DEFAULT_HISTORY_MAX_CHARS = 24000
export const DEFAULT_HISTORY_MAX_TURNS = 20

/**
 * Trim reference dialogue turns by budget, preferring the most recent turns.
 * Drops oldest whole turns when either maxChars or maxTurns would be exceeded
 * (never splits a turn or truncates inside a turn).
 *
 * historyTurns: [{ turn, record }] sorted ascending.
 * Returns { text, keptTurns, droppedTurns, chars, totalTurns, totalChars }.
 */
export function trimHistoryTurns(historyTurns, {
  maxChars = DEFAULT_HISTORY_MAX_CHARS,
  maxTurns = DEFAULT_HISTORY_MAX_TURNS,
} = {}) {
  const list = Array.isArray(historyTurns) ? historyTurns : []
  const charLimit = Number.isInteger(maxChars) ? maxChars : DEFAULT_HISTORY_MAX_CHARS
  const turnLimit = Number.isInteger(maxTurns) ? maxTurns : DEFAULT_HISTORY_MAX_TURNS
  const rendered = list.map((item) => ({
    turn: item.turn,
    text: dialogueForTurns([item]),
  }))
  const totalChars = rendered.length === 0
    ? 0
    : rendered.reduce((sum, item) => sum + item.text.length, 0) + Math.max(0, rendered.length - 1) * 2
  const kept = []
  let usedChars = 0
  if (charLimit > 0 && turnLimit > 0) {
    for (let i = rendered.length - 1; i >= 0; i -= 1) {
      if (kept.length >= turnLimit) break
      const item = rendered[i]
      const sep = usedChars > 0 && item.text.length > 0 ? 2 : 0 // '\n\n'
      const nextChars = usedChars + sep + item.text.length
      if (nextChars > charLimit) continue
      kept.push(item)
      usedChars = nextChars
    }
  }
  kept.reverse()
  const keptSet = new Set(kept.map((item) => item.turn))
  const droppedTurns = rendered
    .filter((item) => !keptSet.has(item.turn))
    .map((item) => item.turn)
    .sort((a, b) => a - b)
  const text = kept.map((item) => item.text).filter(Boolean).join('\n\n')
  return {
    text,
    keptTurns: kept.map((item) => item.turn),
    droppedTurns,
    chars: text.length,
    totalTurns: rendered.length,
    totalChars,
  }
}

const CONTEXT_OVERFLOW_RE = /exceeds\s+(?:the\s+model'?s\s+)?context\s+(?:window|length)|context\s+(?:window|length)\s+(?:exceeded|limit|overflow)|maximum\s+context\s+(?:length|size|window)|too\s+many\s+tokens|input\s+(?:is\s+)?too\s+long|prompt\s+(?:is\s+)?too\s+long|request\s+(?:is\s+)?too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:input\s+)?token\s+limit/i

/** True when an error indicates the request input exceeded the model context window. */
export function isContextOverflowError(error) {
  if (!error) return false
  if (error.code === 'CONTEXT_OVERFLOW' || error.category === 'context_overflow') return true
  const msg = String(error?.message ?? error)
  return CONTEXT_OVERFLOW_RE.test(msg)
}

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ABORT_ERR',
  'ERR_ABORTED',
  'ERR_NETWORK',
  'ERR_SOCKET_CLOSED',
  'EPROTO',
])

const TRANSIENT_HTTP_STATUS_RE = /(?:(?:http(?:\s+error)?|status(?:\s+code)?|statuscode|error\s+code)\s*[:=#]?\s*(?:408|429|5\d\d)\b|\b(?:408|429|5\d\d)\s+(?:request\s+time[- ]?out|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time[- ]?out|overloaded|server\s+error)\b|^(?:error\s*[:\s]+)?(?:408|429|5\d\d)(?:\s*$|\s*[:\-–—]))/i
const NON_TRANSIENT_HTTP_STATUS_RE = /(?:(?:http(?:\s+error)?|status(?:\s+code)?|statuscode|error\s+code)\s*[:=#]?\s*(?:400|401|403|404|422)\b|\b(?:400|401|403|404|422)\s+(?:bad\s+request|unauthorized|forbidden|not\s+found|unprocessable(?:\s+entity|\s+content)?)\b|^(?:error\s*[:\s]+)?(?:400|401|403|404|422)(?:\s*$|\s*[:\-–—]))/i
const TRANSIENT_MESSAGE_RE = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z0-9_]+|fetch\s+failed|network\s+error|socket\s+hang\s+up|connection\s+(?:reset|refused|closed|aborted|lost|dropped)|tls\s+handshake\s+timeout|dns\s+lookup\s+failed|timed?\s*out|timeout|rate[- ]?limit(?:ed|ing)?|too\s+many\s+requests|throttl(?:ed|ing)|overloaded|bad\s+gateway|service\s+unavailable|gateway\s+time[- ]?out|internal\s+server\s+error|temporarily\s+unavailable|upstream\s+(?:error|timeout|unavailable|connect\s+error)|AbortError|aborted)\b/i

function httpStatusesOf(node) {
  if (!node || typeof node !== 'object') return []
  const raw = [
    node.status,
    node.statusCode,
    node.response?.status,
    node.response?.statusCode,
    node.data?.status,
    node.data?.statusCode,
  ]
  const out = []
  for (const value of raw) {
    if (Number.isInteger(value) && value >= 100 && value <= 599) out.push(value)
  }
  return out
}

function collectErrorNodes(error) {
  const nodes = []
  const seen = new Set()
  const queue = [error]
  while (queue.length > 0 && nodes.length < 8) {
    const cur = queue.shift()
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    nodes.push(cur)
    for (const next of [cur.cause, cur.lastError, cur.error]) {
      if (next && typeof next === 'object' && !seen.has(next)) queue.push(next)
    }
  }
  return nodes
}

/**
 * True when a compression generate error is a transient infrastructure failure
 * (408/429/5xx, network drop, timeout, rate limit, overload, abort) rather than
 * a provider/gateway shape rejection (e.g. 400/403/422 validation errors).
 */
export function isTransientGenerateError(error) {
  if (!error || isContextOverflowError(error)) return false
  const nodes = collectErrorNodes(error)

  // Check outermost node statuses first so an explicit outer 400/403/422 is
  // never overridden by an inner cause, and 408/429/5xx wins immediately.
  for (const node of nodes) {
    const statuses = httpStatusesOf(node)
    if (statuses.some((s) => s === 408 || s === 429 || (s >= 500 && s <= 599))) return true
    if (statuses.some((s) => s >= 400 && s < 500)) return false
  }

  for (const node of nodes) {
    if (node.name === 'AbortError' || node.name === 'TimeoutError') return true
    for (const rawCode of [node.code, node.data?.code, node.response?.code]) {
      if (typeof rawCode === 'string') {
        const code = rawCode.toUpperCase()
        if (TRANSIENT_ERROR_CODES.has(code) || code.startsWith('UND_ERR_')) return true
      }
    }
  }

  const rawMessages = nodes
    .flatMap((node) => [node.message, node.data?.message])
    .filter((m) => typeof m === 'string' && m.length > 0)
  const messages = rawMessages.length > 0 ? rawMessages : [String(error)]
  for (const msg of messages) {
    if (NON_TRANSIENT_HTTP_STATUS_RE.test(msg)) return false
    if (TRANSIENT_HTTP_STATUS_RE.test(msg)) return true
  }
  return messages.some((msg) => TRANSIENT_MESSAGE_RE.test(msg))
}

/**
 * Classify a compression failure into one of:
 *   - 'context_overflow' : input exceeded the model context window
 *   - 'shape_rejected'   : gateway refused strict/minimal request shape
 *   - 'format_or_drift'  : missing expected heading or HISTORY_CHANGED drift
 *   - 'persistent'       : transient/repeated request or runtime failure
 */
export function classifyCompressionFailure(error) {
  if (!error) return 'persistent'
  if (isContextOverflowError(error)) return 'context_overflow'
  if (error.code === 'SHAPE_REJECTED' || error.category === 'shape_rejected') return 'shape_rejected'
  if (error.code === 'HISTORY_CHANGED' || error.code === 'BAD_FORMAT' || error.category === 'format_or_drift') {
    return 'format_or_drift'
  }
  const msg = String(error?.message ?? error)
  if (/did not start with ## /i.test(msg) || /history changed/i.test(msg)) return 'format_or_drift'
  return 'persistent'
}

/** Highest turn number whose status is 'completed' (0 when none). */
export function maxCompletedTurn(turns) {
  let max = 0
  for (const item of turns ?? []) {
    if (item?.status === 'completed' && Number.isInteger(item.turn) && item.turn > max) max = item.turn
  }
  return max
}

/**
 * True when an exhausted failure backoff should be lifted so auto-compression
 * may retry the earliest failed unit once: requires a *new* completed turn
 * beyond the max completed turn observed when failure exhausted.
 */
export function shouldClearExhausted(state, turns) {
  if (!state || state.exhaustedThrough === null || state.exhaustedThrough === undefined) return false
  const baseline = Number.isInteger(state.exhaustedAfterTurn)
    ? state.exhaustedAfterTurn
    : state.exhaustedThrough
  return maxCompletedTurn(turns) > baseline
}

// ---------------------------------------------------------------------------
// M3: Summary coverage & multi-segment in-place replacement

/** True when every integer turn in [startTurn, endTurn] is covered by summaries. */
export function isRangeCoveredBySummaries(startTurn, endTurn, summaries) {
  if (!Number.isInteger(startTurn) || !Number.isInteger(endTurn) || endTurn < startTurn) return false
  const relevant = (summaries ?? [])
    .filter((s) => s && Number.isInteger(s.startTurn) && Number.isInteger(s.endTurn) && s.endTurn >= startTurn && s.startTurn <= endTurn)
    .sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)
  let cursor = startTurn
  for (const s of relevant) {
    if (s.startTurn > cursor) return false
    if (s.endTurn >= cursor) cursor = s.endTurn + 1
    if (cursor > endTurn) return true
  }
  return false
}

/** True when summary segment `s` overlaps [startTurn, endTurn]. */
export function summariesOverlap(a, b) {
  return a.startTurn <= b.endTurn && b.startTurn <= a.endTurn
}

/**
 * Merge newly generated summary segments into an existing summaries list.
 * Any old segment overlapping ANY new segment is removed wholesale (no
 * partial overlaps). The resulting list is sorted ascending by startTurn.
 */
export function replaceOverlappingSummaries(existingSummaries, newSegments) {
  const incoming = Array.isArray(newSegments) ? newSegments : []
  const kept = (existingSummaries ?? []).filter((old) => !incoming.some((seg) => summariesOverlap(old, seg)))
  return [...kept, ...incoming].sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)
}

/**
 * Apply an active compaction commit to `state` (mutates nothing, returns new fields).
 *
 * - mode === 'all'  : single full segment, clears memory, advances coversThroughTurn,
 *                     clears backoff/lastError.
 * - mode === 'range': removes overlapping old summaries wholesale, inserts new segments
 *                     sorted ascending, keeps `memory` intact, leaves `coversThroughTurn`
 *                     unchanged so earlier/middle uncovered turns are never skipped or
 *                     falsely slimmed. Clears exhausted backoff only if the new summaries
 *                     now cover `exhaustedThrough`.
 */
export function applyCompactionCommit(state, newSegments, { mode, throughTurn }) {
  if (mode === 'all') {
    return {
      ...state,
      summaries: [...newSegments],
      memory: null,
      coversThroughTurn: Math.max(state.coversThroughTurn ?? 0, throughTurn ?? 0),
      lastError: null,
      exhaustedThrough: null,
      exhaustedAfterTurn: null,
    }
  }
  const summaries = replaceOverlappingSummaries(state.summaries, newSegments)
  const clearBackoff = state.exhaustedThrough !== null && state.exhaustedThrough !== undefined
    && summaries.some((s) => state.exhaustedThrough >= s.startTurn && state.exhaustedThrough <= s.endTurn)
  return {
    ...state,
    summaries,
    lastError: clearBackoff ? null : state.lastError,
    exhaustedThrough: clearBackoff ? null : state.exhaustedThrough,
    exhaustedAfterTurn: clearBackoff ? null : state.exhaustedAfterTurn,
  }
}

/** Group sorted integer turn numbers into contiguous {startTurn, endTurn} spans. */
export function contiguousTurnRanges(turns) {
  const ranges = []
  for (const turn of turns ?? []) {
    const last = ranges.at(-1)
    if (last && turn === last.endTurn + 1) last.endTurn = turn
    else ranges.push({ startTurn: turn, endTurn: turn })
  }
  return ranges
}

/**
 * Verify per-segment digest snapshots against current turnDigests.
 * snapshots: [{ startTurn, endTurn, digests }]
 * Returns the first drifting range or null when all segments are clean.
 */
export function findDriftingSegment(snapshots, currentDigests) {
  for (const snap of snapshots ?? []) {
    if (hasDigestDrift(snap.digests, currentDigests, snap.endTurn)) {
      return snap
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// M4: Fork cloning and boundary trimming

function nonNegativeIntOrZero(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

function deepClone(value) {
  if (value === null || value === undefined) return value
  return structuredClone(value)
}

export function createDefaultState(sessionId) {
  return {
    schema: 1,
    sessionId,
    turnByUserId: {},
    nextTurn: 1,
    turnStatus: {},
    turnDigests: {},
    memory: null,
    coversThroughTurn: 0,
    nativeCompactThrough: 0,
    summaries: [],
    lastError: null,
    exhaustedThrough: null,
    exhaustedAfterTurn: null,
    generateMode: null,
    lastShapeRejection: null,
  }
}

export function createDefaultArchive(sessionId) {
  return { schema: 1, sessionId, turns: {} }
}

// ---------------------------------------------------------------------------
// Storage validation, closed-turn selection, range snapshot, observe cache, LRU

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function corruptStorageError(message) {
  return Object.assign(new Error(message), { code: 'STORAGE_CORRUPT' })
}

/**
 * Validate a stored v1 state record for `sessionId`.
 * Absent (`undefined`/`null`) yields a fresh default state; missing optional
 * container fields in an older v1 record are filled from defaults; wrong
 * schema/sessionId or wrong container field types throw `STORAGE_CORRUPT`.
 */
export function validateStoredState(savedState, sessionId) {
  if (savedState === undefined || savedState === null) return createDefaultState(sessionId)
  if (!isPlainObject(savedState)) throw corruptStorageError('stored state is not an object')
  if (savedState.schema !== 1) throw corruptStorageError(`stored state schema mismatch: ${String(savedState.schema)}`)
  if (savedState.sessionId !== sessionId) throw corruptStorageError(`stored state sessionId mismatch`)
  for (const field of ['turnByUserId', 'turnStatus', 'turnDigests']) {
    if (savedState[field] !== undefined && !isPlainObject(savedState[field])) {
      throw corruptStorageError(`stored state field ${field} must be a non-null object`)
    }
  }
  if (savedState.summaries !== undefined && !Array.isArray(savedState.summaries)) {
    throw corruptStorageError('stored state field summaries must be an array')
  }
  if (savedState.nextTurn !== undefined && (!Number.isInteger(savedState.nextTurn) || savedState.nextTurn < 1)) {
    throw corruptStorageError('stored state field nextTurn must be a positive integer')
  }
  return { ...createDefaultState(sessionId), ...savedState }
}

/**
 * Validate a stored v1 archive record for `sessionId`.
 * Absent (`undefined`/`null`) yields a fresh default archive; wrong
 * schema/sessionId or non-object `turns` throw `STORAGE_CORRUPT`.
 */
export function validateStoredArchive(savedArchive, sessionId) {
  if (savedArchive === undefined || savedArchive === null) return createDefaultArchive(sessionId)
  if (!isPlainObject(savedArchive)) throw corruptStorageError('stored archive is not an object')
  if (savedArchive.schema !== 1) throw corruptStorageError(`stored archive schema mismatch: ${String(savedArchive.schema)}`)
  if (savedArchive.sessionId !== sessionId) throw corruptStorageError('stored archive sessionId mismatch')
  if (!isPlainObject(savedArchive.turns)) throw corruptStorageError('stored archive field turns must be a non-null object')
  return savedArchive
}

/** Highest turn number that has a recorded end status (0 when none). */
export function latestClosedTurn(turns, statusOf) {
  let max = 0
  for (const item of turns ?? []) {
    const turn = typeof item === 'number' ? item : item?.turn
    if (!Number.isInteger(turn)) continue
    if (statusOf(turn) && turn > max) max = turn
  }
  return max
}

/**
 * Capture a single consistent synchronous snapshot for one segment of range
 * compaction before awaiting model generation. Returns null when the range
 * has no archived turns.
 */
export function captureRangeSegmentSnapshot(archiveTurns, state, range) {
  const { startTurn, endTurn } = range
  const turns = Object.keys(archiveTurns ?? {})
    .map(Number)
    .filter(Number.isInteger)
    .sort((a, b) => a - b)
    .map((turn) => ({ turn, record: archiveTurns[turn] }))
  const turnsInRange = turns.filter(({ turn }) => turn >= startTurn && turn <= endTurn)
  if (turnsInRange.length === 0) return null
  const byTurn = new Map(turns.map(({ turn, record }) => [turn, record]))
  const summaries = Array.isArray(state?.summaries) ? [...state.summaries] : []
  const overlapping = summaries.filter((s) => summariesOverlap(s, range))
  const snapStart = Math.min(startTurn, ...overlapping.map((s) => s.startTurn))
  const snapEnd = Math.max(endTurn, ...overlapping.map((s) => s.endTurn))
  const digestsAtBuild = {}
  for (const [key, digest] of Object.entries(state?.turnDigests ?? {})) {
    const n = Number(key)
    if (n >= snapStart && n <= snapEnd) digestsAtBuild[key] = digest
  }
  const turnStatus = { ...(state?.turnStatus ?? {}) }
  return {
    turns,
    turnsInRange,
    chainTurns: turnsInRange.map(({ turn }) => turn),
    byTurn,
    summaries,
    overlapping,
    snapStart,
    snapEnd,
    digestsAtBuild,
    turnStatus,
    coversThroughTurn: state?.coversThroughTurn ?? 0,
    memory: state?.memory ?? null,
    statusOf: (turn) => turnStatus[turn] ?? 'abnormal',
    summaryCovering: (turn) => summaries.find((s) => turn >= s.startTurn && turn <= s.endTurn) ?? null,
  }
}

function hashField(hash, value) {
  const str = value === undefined ? '\u0000undefined' : value === null ? '\u0000null' : String(value)
  hash.update(String(str.length)).update(':').update(str).update('\n')
}

function stableInputText(value) {
  if (value === undefined || value === null) return value
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

/**
 * Lightweight incremental SHA-256 signature over the provider-message fields
 * that affect `providerTurnRecord(messages)`. Covers exact text, tool-call
 * names/inputs/ids, and tool results/error flags (including same-length edits)
 * without allocating a record object or retaining message references.
 */
export function turnMessagesSignature(messages) {
  const hash = createHash('sha256').update('opencode-essence/turn-msg-sig/v3\n')
  const list = Array.isArray(messages) ? messages : []
  hashField(hash, list.length)
  for (const message of list) {
    const role = message?.role ?? ''
    hashField(hash, role)
    const content = Array.isArray(message?.content) ? message.content : null
    if (role === 'user') {
      if (isSubagentResultMessage(message)) {
        hashField(hash, 'SUBAGENT')
        hashField(hash, message.id ?? null)
        hashField(hash, textOfMessage(message))
        hashField(hash, message.metadata?.source ?? null)
        hashField(hash, message.metadata?.childID ?? null)
        hashField(hash, message.metadata?.state ?? null)
        continue
      }
      const synthetic = isNonTurnUserMessage(message)
      hashField(hash, synthetic ? 'S' : 'U')
      if (synthetic) continue
      hashField(hash, content ? content.length : -1)
      if (content) {
        for (const block of content) {
          const type = block?.type ?? ''
          hashField(hash, type)
          if (type === 'text' && typeof block.text === 'string') hashField(hash, block.text)
        }
      }
    } else if (role === 'assistant') {
      const hasToolCall = toolCallBlocksOf(message).length > 0
      hashField(hash, hasToolCall ? 'T' : 'N')
      hashField(hash, content ? content.length : -1)
      if (content) {
        for (const block of content) {
          const type = block?.type ?? ''
          if (type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            hashField(hash, 'text')
            hashField(hash, block.text)
          } else if (type === 'tool-call') {
            hashField(hash, 'tool-call')
            hashField(hash, block.id ?? null)
            hashField(hash, block.name ?? '(unknown tool)')
            hashField(hash, stableInputText(block.input ?? null))
          }
        }
      }
    } else if (role === 'tool') {
      hashField(hash, content ? content.length : -1)
      if (content) {
        for (const block of content) {
          if (block?.type !== 'tool-result') continue
          hashField(hash, 'tool-result')
          hashField(hash, block.id ?? null)
          hashField(hash, block.result?.type === 'error' ? 'error' : 'ok')
          hashField(hash, resultTextOf(block.result))
        }
      }
    }
  }
  return hash.digest('hex')
}

function sameValue(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameValue(a[key], b[key])) return false
  }
  return true
}

/**
 * True when `incoming` (built from outbound provider messages) differs from
 * an already-archived turn record only in tool-result formatting/status — same
 * user/assistant texts and same tool call count/seq/callId/name/input, with no
 * previously-unknown tool call gaining a result. Used on closed turns so host
 * serialization drift between provider and stored views cannot overwrite the
 * authoritative archive and ping-pong `reconcileStaleDigests()`.
 */
export function isToolFormatOnlyDiff(archived, incoming) {
  if (!archived || !incoming) return false
  const ua = archived.userTexts ?? []
  const ub = incoming.userTexts ?? []
  if (ua.length !== ub.length) return false
  for (let i = 0; i < ua.length; i += 1) {
    if (ua[i] !== ub[i]) return false
  }
  const aa = archived.assistantTexts ?? []
  const ab = incoming.assistantTexts ?? []
  if (aa.length !== ab.length) return false
  for (let i = 0; i < aa.length; i += 1) {
    if (aa[i]?.text !== ab[i]?.text || Boolean(aa[i]?.progress) !== Boolean(ab[i]?.progress)) return false
  }
  const ca = archived.toolCalls ?? []
  const cb = incoming.toolCalls ?? []
  if (ca.length !== cb.length) return false
  for (let i = 0; i < ca.length; i += 1) {
    if (
      ca[i]?.seq !== cb[i]?.seq
      || ca[i]?.callId !== cb[i]?.callId
      || ca[i]?.name !== cb[i]?.name
      || !sameValue(ca[i]?.input ?? null, cb[i]?.input ?? null)
    ) {
      return false
    }
    if (ca[i]?.status === 'unknown' && cb[i]?.status !== 'unknown') return false
  }
  return true
}

/** Structural equality check for two turn archive records (avoids double JSON.stringify). */
export function turnRecordsEqual(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  const ua = a.userTexts ?? []
  const ub = b.userTexts ?? []
  if (ua.length !== ub.length) return false
  for (let i = 0; i < ua.length; i += 1) {
    if (ua[i] !== ub[i]) return false
  }
  const aa = a.assistantTexts ?? []
  const ab = b.assistantTexts ?? []
  if (aa.length !== ab.length) return false
  for (let i = 0; i < aa.length; i += 1) {
    if (aa[i]?.text !== ab[i]?.text || Boolean(aa[i]?.progress) !== Boolean(ab[i]?.progress)) return false
  }
  const ca = a.toolCalls ?? []
  const cb = b.toolCalls ?? []
  if (ca.length !== cb.length) return false
  for (let i = 0; i < ca.length; i += 1) {
    if (
      ca[i]?.seq !== cb[i]?.seq
      || ca[i]?.callId !== cb[i]?.callId
      || ca[i]?.name !== cb[i]?.name
      || ca[i]?.result !== cb[i]?.result
      || ca[i]?.status !== cb[i]?.status
      || !sameValue(ca[i]?.input ?? null, cb[i]?.input ?? null)
    ) {
      return false
    }
  }
  return true
}

/** Read from a Map and refresh LRU order (moves hit to most-recently-used tail). */
export function lruGet(map, key) {
  if (!map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key)
  map.set(key, value)
  return value
}

/**
 * Write to a Map at the most-recently-used tail and evict oldest entries
 * above `maxSize`. When `shouldSkipEvict(value, key)` returns true, that
 * entry is kept and older/newer evictable entries are checked instead.
 */
export function lruSet(map, key, value, maxSize, shouldSkipEvict = null) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (!Number.isInteger(maxSize) || maxSize < 1 || map.size <= maxSize) return
  for (const [entryKey, entryValue] of map) {
    if (map.size <= maxSize) break
    if (shouldSkipEvict && shouldSkipEvict(entryValue, entryKey)) continue
    map.delete(entryKey)
  }
}

/** True when a runtime has queued/running tasks or in-flight generate tokens. */
export function isRuntimeActive(runtime) {
  return Boolean(
    runtime && (
      runtime.pendingTasks > 0
      || (Array.isArray(runtime.purposes) && runtime.purposes.length > 0)
    ),
  )
}

/**
 * Determine which parent turn numbers completed strictly before `boundaryMessageId`
 * in chronological (oldest -> newest) stored messages.
 *
 * Essence notification messages never consume a turn number. When the boundary
 * falls on a non-user message while a turn is still open (no `idle` record yet),
 * that in-progress turn is excluded so half-finished turns are not inherited.
 * Returns { found, turns: Set<number> }.
 */
export function turnsBeforeBoundary(storedMessages, turnByUserId, boundaryMessageId) {
  const turns = new Set()
  if (!boundaryMessageId || !Array.isArray(storedMessages)) {
    return { found: false, turns }
  }
  const map = turnByUserId && typeof turnByUserId === 'object' ? turnByUserId : {}
  let found = false
  let activeTurn = null

  for (const info of storedMessages) {
    if (!info || typeof info !== 'object') continue
    if (info.id === boundaryMessageId) {
      found = true
      const isRealUserStart = info.type === 'user' && !isNonTurnUserInfo(info)
      if (!isRealUserStart && activeTurn !== null) {
        turns.delete(activeTurn)
      }
      break
    }
    if (isNonTurnUserInfo(info)) continue
    if (info.type === 'user') {
      const turn = map[info.id]
      if (Number.isInteger(turn) && turn >= 1) {
        turns.add(turn)
        activeTurn = turn
      } else {
        activeTurn = null
      }
      continue
    }
    if (info.type === 'idle') {
      activeTurn = null
    }
  }

  return found ? { found: true, turns } : { found: false, turns: new Set() }
}

function maxTurnInSet(turns) {
  let max = 0
  for (const turn of turns) {
    if (Number.isInteger(turn) && turn > max) max = turn
  }
  return max
}

function collectKnownTurns(state, archive) {
  const set = new Set()
  for (const turn of Object.values(state?.turnByUserId ?? {})) {
    if (Number.isInteger(turn) && turn >= 1) set.add(turn)
  }
  for (const key of Object.keys(state?.turnDigests ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1) set.add(n)
  }
  for (const key of Object.keys(state?.turnStatus ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1) set.add(n)
  }
  for (const key of Object.keys(archive?.turns ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1) set.add(n)
  }
  return set
}

function realUserEntries(storedMessages) {
  const entries = []
  for (const info of storedMessages ?? []) {
    if (!info || typeof info !== 'object') continue
    if (info.type !== 'user') continue
    if (isNonTurnUserInfo(info)) continue
    if (typeof info.id !== 'string' || !info.id) continue
    entries.push({
      id: info.id,
      text: typeof info.text === 'string' ? info.text : undefined,
    })
  }
  return entries
}

/**
 * Deep-clone and trim a parent session's Essence state and archive for a fork
 * child session. Neither parentState nor parentArchive is ever mutated, and
 * no nested objects/arrays are shared between parent and child.
 *
 * - boundary.type === 'through' (or omitted): copy everything intact, rewrite
 *   sessionId, set nextTurn = maxKeptTurn + 1.
 * - boundary.type === 'before' (with boundary.messageID): keep only turns
 *   strictly before that message in chronological `storedMessages`. If the
 *   boundary message cannot be located, return a clean empty state/archive
 *   (preserving only gateway-level generateMode/lastShapeRejection) so
 *   post-boundary history can never leak into the child.
 * - childStoredMessages (optional, chronological): OpenCode v2.7.0 mints new
 *   message IDs when copying messages into a fork child. When both
 *   `storedMessages` and `childStoredMessages` are provided, `turnByUserId`
 *   entries are remapped 1-to-1 from parent user message IDs to child user
 *   message IDs so the child's first request recognizes inherited turns
 *   instead of re-numbering them.
 */
export function forkSessionSnapshot(parentState, parentArchive, {
  childSessionId,
  boundary = null,
  storedMessages = null,
  childStoredMessages = null,
} = {}) {
  const mode = boundary?.type === 'before' ? 'before' : 'through'
  const baseState = parentState && parentState.schema === 1
    ? parentState
    : createDefaultState(childSessionId)
  const baseArchive = parentArchive && parentArchive.schema === 1
    ? parentArchive
    : createDefaultArchive(childSessionId)

  const keepGatewayMeta = (target) => {
    target.generateMode = normalizeGenerateMode(baseState.generateMode)
    target.lastShapeRejection = baseState.lastShapeRejection
      ? deepClone(baseState.lastShapeRejection)
      : null
    return target
  }

  let keptTurns
  if (mode === 'before') {
    const resolved = turnsBeforeBoundary(storedMessages, baseState.turnByUserId, boundary?.messageID)
    if (!resolved.found) {
      return {
        state: keepGatewayMeta(createDefaultState(childSessionId)),
        archive: createDefaultArchive(childSessionId),
        boundaryFound: false,
        keptTurnCount: 0,
        maxKeptTurn: 0,
        idRemapStatus: 'skipped',
        mode,
      }
    }
    keptTurns = resolved.turns
  } else {
    keptTurns = collectKnownTurns(baseState, baseArchive)
  }

  const maxKeptTurn = maxTurnInSet(keptTurns)
  const allParentTurns = collectKnownTurns(baseState, baseArchive)

  const childState = createDefaultState(childSessionId)
  const childArchive = createDefaultArchive(childSessionId)

  let idRemapStatus = 'skipped'
  if (Array.isArray(storedMessages) && Array.isArray(childStoredMessages)) {
    const parentUsers = realUserEntries(storedMessages)
      .filter((entry) => keptTurns.has(baseState.turnByUserId?.[entry.id]))
    const childUsers = realUserEntries(childStoredMessages)
    if (parentUsers.length === childUsers.length) {
      const textsMatch = parentUsers.every((p, i) => (
        p.text === undefined || childUsers[i].text === undefined || p.text === childUsers[i].text
      ))
      if (textsMatch) {
        for (let i = 0; i < parentUsers.length; i += 1) {
          childState.turnByUserId[childUsers[i].id] = baseState.turnByUserId[parentUsers[i].id]
        }
        idRemapStatus = 'matched'
      } else {
        idRemapStatus = 'text-mismatch'
      }
    } else {
      idRemapStatus = `length-mismatch:${parentUsers.length}->${childUsers.length}`
    }
  }
  if (idRemapStatus !== 'matched') {
    for (const [userId, turn] of Object.entries(baseState.turnByUserId ?? {})) {
      if (keptTurns.has(turn)) childState.turnByUserId[userId] = turn
    }
  }
  for (const [key, digest] of Object.entries(baseState.turnDigests ?? {})) {
    const n = Number(key)
    if (keptTurns.has(n)) childState.turnDigests[n] = digest
  }
  for (const [key, status] of Object.entries(baseState.turnStatus ?? {})) {
    const n = Number(key)
    if (keptTurns.has(n)) childState.turnStatus[n] = status
  }
  for (const [key, record] of Object.entries(baseArchive.turns ?? {})) {
    const n = Number(key)
    if (keptTurns.has(n)) childArchive.turns[n] = deepClone(record)
  }

  childState.nextTurn = maxKeptTurn + 1

  const parentSummaries = Array.isArray(baseState.summaries) ? baseState.summaries : []
  const keptSummaries = []
  for (const summary of parentSummaries) {
    if (!summary || !Number.isInteger(summary.startTurn) || !Number.isInteger(summary.endTurn)) continue
    if (summary.startTurn < 1 || summary.endTurn > maxKeptTurn || summary.startTurn > summary.endTurn) continue
    let crossesDroppedTurn = false
    for (let t = summary.startTurn; t <= summary.endTurn; t += 1) {
      if (allParentTurns.has(t) && !keptTurns.has(t)) {
        crossesDroppedTurn = true
        break
      }
    }
    if (!crossesDroppedTurn) keptSummaries.push(deepClone(summary))
  }
  const droppedAnySummary = keptSummaries.length !== parentSummaries.length
  childState.summaries = keptSummaries

  const nativeCompactThrough = Math.min(nonNegativeIntOrZero(baseState.nativeCompactThrough), maxKeptTurn)
  childState.nativeCompactThrough = nativeCompactThrough

  const parentMemory = baseState.memory && typeof baseState.memory === 'object' ? baseState.memory : null
  const memoryInBounds = parentMemory !== null
    && Number.isInteger(parentMemory.coversThroughTurn)
    && parentMemory.coversThroughTurn >= 1
    && parentMemory.coversThroughTurn <= maxKeptTurn
  childState.memory = memoryInBounds ? deepClone(parentMemory) : null
  const memoryDropped = parentMemory !== null && childState.memory === null

  if (memoryDropped) {
    childState.coversThroughTurn = nativeCompactThrough
  } else if (droppedAnySummary) {
    childState.coversThroughTurn = childState.memory
      ? Math.max(nativeCompactThrough, childState.memory.coversThroughTurn)
      : nativeCompactThrough
  } else {
    childState.coversThroughTurn = Math.min(nonNegativeIntOrZero(baseState.coversThroughTurn), maxKeptTurn)
  }

  if (
    Number.isInteger(baseState.exhaustedThrough)
    && baseState.exhaustedThrough >= 1
    && baseState.exhaustedThrough <= maxKeptTurn
    && keptTurns.has(baseState.exhaustedThrough)
  ) {
    childState.exhaustedThrough = baseState.exhaustedThrough
    childState.exhaustedAfterTurn = Number.isInteger(baseState.exhaustedAfterTurn)
      && baseState.exhaustedAfterTurn <= maxKeptTurn
      ? baseState.exhaustedAfterTurn
      : null
  } else {
    childState.exhaustedThrough = null
    childState.exhaustedAfterTurn = null
  }

  const err = baseState.lastError
  if (
    err && typeof err === 'object'
    && Number.isInteger(err.throughTurn)
    && err.throughTurn >= 1
    && err.throughTurn <= maxKeptTurn
    && keptTurns.has(err.throughTurn)
  ) {
    const clonedErr = deepClone(err)
    if (Array.isArray(clonedErr.affectedTurns)) {
      clonedErr.affectedTurns = clonedErr.affectedTurns.filter((t) => keptTurns.has(t))
    }
    childState.lastError = clonedErr
  } else {
    childState.lastError = null
  }

  keepGatewayMeta(childState)

  return {
    state: childState,
    archive: childArchive,
    boundaryFound: true,
    keptTurnCount: keptTurns.size,
    maxKeptTurn,
    idRemapStatus,
    mode,
  }
}

// ---------------------------------------------------------------------------
// Host revert rollback, detection, and stale digest reconciliation

function maxKnownUserTurn(list, turnByUserId, isStored) {
  let max = 0
  if (!Array.isArray(list) || !turnByUserId) return max
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    if (isStored) {
      if (item.type !== 'user' || isNonTurnUserInfo(item)) continue
    } else {
      if (item.role !== 'user' || isNonTurnUserMessage(item)) continue
    }
    const turn = typeof item.id === 'string' ? turnByUserId[item.id] : undefined
    if (Number.isInteger(turn) && turn > max) max = turn
  }
  return max
}

/**
 * True when outbound provider messages alone cannot distinguish a full revert
 * to 0 from a native compaction (recorded turns exist, no known user turn
 * survives, and no `<conversation-checkpoint>` marker is present), regardless
 * of `nativeCompactThrough`. Callers must fetch stored messages to decide.
 */
export function needsStoredRevertCheck(state, archive, messages) {
  if (!Array.isArray(messages)) return false
  const knownMax = maxTurnInSet(collectKnownTurns(state, archive))
  const hasRecorded = knownMax > 0 || (state?.nextTurn ?? 1) > 1
  if (!hasRecorded) return false
  if (maxKnownUserTurn(messages, state?.turnByUserId ?? {}, false) > 0) return false
  return !hasNativeCompactionCheckpoint(messages)
}

/**
 * Detect whether a host revert has removed tail turns from the current view
 * while distinguishing it from native compaction (which removes head turns
 * and leaves a `<conversation-checkpoint>` / completed `compaction` record).
 *
 * Returns the `keepThroughTurn` bound (>= 0) to roll back to, or `null` when
 * no revert is detected.
 */
export function detectRevertKeepThroughTurn(state, archive, {
  messages = null,
  storedMessages = null,
} = {}) {
  const knownMax = maxTurnInSet(collectKnownTurns(state, archive))
  const hasRecorded = knownMax > 0 || (state?.nextTurn ?? 1) > 1
  if (!hasRecorded) return null

  const hasProvider = Array.isArray(messages)
  const hasStored = Array.isArray(storedMessages)
  if (!hasProvider && !hasStored) return null

  const turnByUserId = state?.turnByUserId ?? {}
  const presentMax = hasProvider
    ? maxKnownUserTurn(messages, turnByUserId, false)
    : maxKnownUserTurn(storedMessages, turnByUserId, true)

  // Tail truncation: an older known turn survives while newer known turn(s)
  // disappeared. Native compaction only drops from the head, never the tail.
  if (presentMax > 0 && presentMax < knownMax) return presentMax
  if (presentMax > 0) return null

  // No known turns survive: guard against native compaction before wiping to 0.
  if (hasProvider && hasNativeCompactionCheckpoint(messages)) return null
  if (hasStored && hasCompletedStoredCompaction(storedMessages)) return null
  if (!hasStored && nonNegativeIntOrZero(state?.nativeCompactThrough) > 0) return null
  return 0
}

/**
 * Roll back Essence state and archive so only turns `<= keepThroughTurn`
 * remain. Pure: never mutates the input state or archive. Preserves
 * gateway-level `generateMode` and `lastShapeRejection`.
 */
export function rollbackSessionSnapshot(state, archive, keepThroughTurn) {
  const bound = nonNegativeIntOrZero(keepThroughTurn)
  const baseState = state && state.schema === 1 ? state : createDefaultState(state?.sessionId ?? '')
  const baseArchive = archive && archive.schema === 1 ? archive : createDefaultArchive(baseState.sessionId)
  const allKnown = collectKnownTurns(baseState, baseArchive)
  const previousMaxTurn = maxTurnInSet(allKnown)

  const summaries = Array.isArray(baseState.summaries) ? baseState.summaries : []
  const parentMemory = baseState.memory && typeof baseState.memory === 'object' ? baseState.memory : null
  const needsWork = previousMaxTurn > bound
    || (baseState.nextTurn ?? 1) > bound + 1
    || nonNegativeIntOrZero(baseState.coversThroughTurn) > bound
    || nonNegativeIntOrZero(baseState.nativeCompactThrough) > bound
    || (parentMemory !== null && (parentMemory.coversThroughTurn ?? 0) > bound)
    || summaries.some((s) => !s || !Number.isInteger(s.endTurn) || s.endTurn > bound)
    || (Number.isInteger(baseState.exhaustedThrough) && baseState.exhaustedThrough > bound)
    || (Number.isInteger(baseState.exhaustedAfterTurn) && baseState.exhaustedAfterTurn > bound)
    || (Number.isInteger(baseState.lastError?.throughTurn) && baseState.lastError.throughTurn > bound)

  if (!needsWork) {
    return { state: baseState, archive: baseArchive, rolledBack: false, previousMaxTurn, keepThroughTurn: bound }
  }

  const nextState = createDefaultState(baseState.sessionId)
  const nextArchive = createDefaultArchive(baseArchive.sessionId)
  const keptTurns = new Set()

  for (const [userId, turn] of Object.entries(baseState.turnByUserId ?? {})) {
    if (Number.isInteger(turn) && turn >= 1 && turn <= bound) {
      nextState.turnByUserId[userId] = turn
      keptTurns.add(turn)
    }
  }
  for (const [key, digest] of Object.entries(baseState.turnDigests ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1 && n <= bound) {
      nextState.turnDigests[n] = digest
      keptTurns.add(n)
    }
  }
  for (const [key, status] of Object.entries(baseState.turnStatus ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1 && n <= bound) {
      nextState.turnStatus[n] = status
      keptTurns.add(n)
    }
  }
  for (const [key, record] of Object.entries(baseArchive.turns ?? {})) {
    const n = Number(key)
    if (Number.isInteger(n) && n >= 1 && n <= bound) {
      nextArchive.turns[n] = deepClone(record)
      keptTurns.add(n)
    }
  }

  nextState.nextTurn = bound + 1

  const keptSummaries = []
  for (const summary of summaries) {
    if (!summary || !Number.isInteger(summary.startTurn) || !Number.isInteger(summary.endTurn)) continue
    if (summary.startTurn < 1 || summary.endTurn > bound || summary.startTurn > summary.endTurn) continue
    keptSummaries.push(deepClone(summary))
  }
  const droppedAnySummary = keptSummaries.length !== summaries.length
  nextState.summaries = keptSummaries

  const nativeCompactThrough = Math.min(nonNegativeIntOrZero(baseState.nativeCompactThrough), bound)
  nextState.nativeCompactThrough = nativeCompactThrough

  const memoryInBounds = parentMemory !== null
    && Number.isInteger(parentMemory.coversThroughTurn)
    && parentMemory.coversThroughTurn >= 1
    && parentMemory.coversThroughTurn <= bound
  nextState.memory = memoryInBounds ? deepClone(parentMemory) : null
  const memoryDropped = parentMemory !== null && nextState.memory === null

  if (memoryDropped) {
    nextState.coversThroughTurn = nativeCompactThrough
  } else if (droppedAnySummary) {
    nextState.coversThroughTurn = nextState.memory
      ? Math.max(nativeCompactThrough, nextState.memory.coversThroughTurn)
      : nativeCompactThrough
  } else {
    nextState.coversThroughTurn = Math.min(nonNegativeIntOrZero(baseState.coversThroughTurn), bound)
  }

  if (
    Number.isInteger(baseState.exhaustedThrough)
    && baseState.exhaustedThrough >= 1
    && baseState.exhaustedThrough <= bound
    && keptTurns.has(baseState.exhaustedThrough)
  ) {
    nextState.exhaustedThrough = baseState.exhaustedThrough
    nextState.exhaustedAfterTurn = Number.isInteger(baseState.exhaustedAfterTurn)
      && baseState.exhaustedAfterTurn <= bound
      ? baseState.exhaustedAfterTurn
      : null
  } else {
    nextState.exhaustedThrough = null
    nextState.exhaustedAfterTurn = null
  }

  const err = baseState.lastError
  if (
    err && typeof err === 'object'
    && Number.isInteger(err.throughTurn)
    && err.throughTurn >= 1
    && err.throughTurn <= bound
    && keptTurns.has(err.throughTurn)
  ) {
    const clonedErr = deepClone(err)
    if (Array.isArray(clonedErr.affectedTurns)) {
      clonedErr.affectedTurns = clonedErr.affectedTurns.filter((t) => keptTurns.has(t))
    }
    nextState.lastError = clonedErr
  } else {
    nextState.lastError = null
  }

  nextState.generateMode = normalizeGenerateMode(baseState.generateMode)
  nextState.lastShapeRejection = baseState.lastShapeRejection
    ? deepClone(baseState.lastShapeRejection)
    : null

  return {
    state: nextState,
    archive: nextArchive,
    rolledBack: true,
    previousMaxTurn,
    keepThroughTurn: bound,
  }
}

/**
 * Verify stored `memory.digest` and `summaries[].digest` against current
 * per-turn digests. Entries without a `digest` field (legacy records) pass
 * through untouched. Mismatched entries are dropped and `coversThroughTurn`
 * is tightened to avoid falsely slimming uncovered turns.
 */
export function reconcileStaleDigests(state, archive) {
  if (!state || typeof state !== 'object') {
    return { state, changed: false, droppedMemory: false, droppedSummaryIds: [] }
  }
  const archiveTurnNums = Object.keys(archive?.turns ?? {})
    .map(Number)
    .filter(Number.isInteger)
    .sort((a, b) => a - b)
  const turnDigests = state.turnDigests ?? {}

  let nextMemory = state.memory
  let droppedMemory = false
  if (nextMemory && typeof nextMemory === 'object' && typeof nextMemory.digest === 'string' && nextMemory.digest.length > 0) {
    const bound = nonNegativeIntOrZero(nextMemory.coversThroughTurn)
    const chainTurns = archiveTurnNums.filter((t) => t <= bound)
    const actual = chainTurns.length > 0 ? rangeDigestOf(turnDigests, chainTurns) : null
    if (actual !== nextMemory.digest) {
      nextMemory = null
      droppedMemory = true
    }
  }

  const existingSummaries = Array.isArray(state.summaries) ? state.summaries : []
  const keptSummaries = []
  const droppedSummaryIds = []
  for (const summary of existingSummaries) {
    if (summary && typeof summary.digest === 'string' && summary.digest.length > 0) {
      const chainTurns = archiveTurnNums.filter((t) => t >= summary.startTurn && t <= summary.endTurn)
      const actual = chainTurns.length > 0 ? rangeDigestOf(turnDigests, chainTurns) : null
      if (actual !== summary.digest) {
        droppedSummaryIds.push(summary.id ?? `${summary.startTurn}-${summary.endTurn}`)
        continue
      }
    }
    keptSummaries.push(summary)
  }

  if (!droppedMemory && droppedSummaryIds.length === 0) {
    return { state, changed: false, droppedMemory: false, droppedSummaryIds: [] }
  }

  const nativeCompactThrough = nonNegativeIntOrZero(state.nativeCompactThrough)
  let coversThroughTurn = nonNegativeIntOrZero(state.coversThroughTurn)
  if (droppedMemory) {
    coversThroughTurn = nativeCompactThrough
  } else if (droppedSummaryIds.length > 0) {
    coversThroughTurn = nextMemory
      ? Math.max(nativeCompactThrough, nonNegativeIntOrZero(nextMemory.coversThroughTurn))
      : nativeCompactThrough
  }

  return {
    state: {
      ...state,
      memory: nextMemory,
      summaries: keptSummaries,
      coversThroughTurn,
    },
    changed: true,
    droppedMemory,
    droppedSummaryIds,
  }
}
