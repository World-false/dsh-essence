import { buildSlimMessages, buildSpill, spillEntriesOf, spillWindowTurns } from './context.js'
import { compactedSeqSet, fullCompactionAnchor } from './controller.js'
import { effectiveDigests } from './store.js'

const CJK = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/

/** Conservative, dependency-free token estimate: CJK counts near one token per character. */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (CJK.test(char)) cjk += 1
    else other += 1
  }
  return cjk + other * 0.32
}

export function estimateContentTokens(content) {
  let total = 4
  for (const block of content ?? []) {
    if (!block) continue
    if (block.type === 'text' || block.type === 'reasoning') total += estimateTextTokens(block.text ?? '')
    else if (block.type === 'tool-call') total += estimateTextTokens(block.name ?? '') + estimateTextTokens(block.arguments ?? '')
    else if (block.type === 'tool-addition') total += 40 + estimateTextTokens(block.toolName ?? '')
    else if (block.type === 'tool-removal') total += 24
    else if (block.type === 'image') total += 1200
    else if (block.type === 'file') total += 200 + estimateTextTokens(block.attachment?.name ?? '')
    else {
      try { total += estimateTextTokens(JSON.stringify(block)) } catch { total += 20 }
    }
  }
  return total
}

export function estimateMessageTokens(message) {
  return 8 + estimateContentTokens(message?.content)
}

export function estimateMessagesTokens(messages) {
  let total = 0
  for (const message of messages ?? []) total += estimateMessageTokens(message)
  return Math.ceil(total)
}

export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0
  try {
    return Math.ceil(estimateTextTokens(JSON.stringify(tools)) + 20)
  } catch {
    return 2000
  }
}

export const MAX_OUTPUT_BUDGET_TOKENS = 128 * 1024

export function capOutputBudgetTokens(value) {
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_OUTPUT_BUDGET_TOKENS) : value
}

/**
 * Prompt-only token budget for pre-emptive protection. The output reservation
 * is subtracted because providers charge it to the same context window.
 */
export function promptBudgetForRoute(info, config, preferredMaxTokens) {
  const window = info?.context?.contextWindow
  if (!Number.isFinite(window) || window <= 0) return null
  const windowInt = Math.floor(window)
  const rawReserve = config.reserveOutputTokens
    ?? (Number.isInteger(preferredMaxTokens) && preferredMaxTokens > 0 ? preferredMaxTokens : undefined)
    ?? info.defaultMaxTokens
    ?? 4096
  let reserve = capOutputBudgetTokens(rawReserve)
  const safety = config.safetyTokens
  const softCap = Math.floor(windowInt * config.thresholdRatio)
  let hard = windowInt - reserve - safety
  let soft = softCap - reserve
  let budget = Math.min(hard, soft)
  if (budget <= 0 && windowInt > safety) {
    const clamped = Math.max(0, Math.min(reserve, Math.floor(windowInt * 0.5), Math.max(0, softCap - 1), Math.max(0, windowInt - safety - 1)))
    if (clamped < reserve) {
      reserve = clamped
      hard = windowInt - reserve - safety
      soft = softCap - reserve
      budget = Math.min(hard, soft)
    }
  }
  if (budget <= 0) return null
  return { window, reserve, budget, safety }
}

// Raw logs keep the names recorded when the call ran. Protect both the current
// tools and the earlier names so an existing session's retrieval results stay
// readable under pressure after this rename.
const HISTORY_TOOL_NAMES = new Set(['read_chat_turn', 'read_tool_call', 'history_turn', 'history_tool'])

function isHistoryQueryRecord(record) {
  if (HISTORY_TOOL_NAMES.has(record?.name)) return true
  return (record?.children ?? []).some(child => isHistoryQueryRecord(child))
}

/**
 * Deterministic pressure reduction. Normal operation never calls this: full
 * Q&A is kept until the projected prompt would exceed the configured budget (or
 * the provider already reported overflow). Raw events are never changed.
 */
export async function reducePromptPressure(ctl, { snapshot, targetSlimTokens, minimalCut = false }) {
  const { transcript, entries } = snapshot
  const projected = new Map(entries.filter(item => item.seq !== undefined).map(item => [item.seq, item.message]))
  const digests = effectiveDigests(transcript)
  const target = Math.max(0, Math.floor(targetSlimTokens))
  const messagesForState = state => buildSlimMessages({ view: snapshot, state, sessionId: ctl.session.id, mode: ctl.config?.mode })
  const tokenCount = state => estimateMessagesTokens(messagesForState(state))

  let knownTokens = null
  const result = await ctl.mutate((original) => {
    const finish = (state, tokens) => { knownTokens = tokens; return state }
    const originalTokens = tokenCount(original)
    if (originalTokens <= target && !minimalCut) return finish(original, originalTokens)
    const open = transcript.openRound
    // Spill entries of other turns (open/deferred window) are preserved and
    // pruned here; only the open turn's entry seeds new candidates.
    const windowTurns = spillWindowTurns(original, transcript)
    const baseEntries = spillEntriesOf(original.spill).filter(entry => windowTurns.has(entry.turn))
    const baseSpill = open ? baseEntries.find(entry => entry.turn === open.turn) ?? null : null

    const resultCandidates = []
    if (open) {
      const existingResults = new Set(baseSpill?.resultSeqs ?? [])
      for (const record of open.operations.records) {
        if (isHistoryQueryRecord(record)) continue
        for (const seq of record.resultEventSeqs ?? []) {
          if (existingResults.has(seq)) continue
          const message = projected.get(seq)
          if (message?.role !== 'tool') continue
          const placeholder = {
            role: 'tool',
            id: message.id,
            toolCallId: message.toolCallId,
            source: message.source,
            content: [{ type: 'text', text: `[Slim 上下文保护] 这次工具调用的返回原文已暂时移出当前轮模型上下文，以腾出空间。原始返回仍完整保存在会话记录中。需要时调用 read_tool_call({turn:${open.turn}, call:"${record.displayId}"}) 查看。` }],
          }
          const savings = estimateMessageTokens(message) - estimateMessageTokens(placeholder)
          if (savings > 0) resultCandidates.push({ seq, savings })
        }
      }
      resultCandidates.sort((a, b) => (b.savings - a.savings) || (a.seq - b.seq))
    }

    const reasoningCandidates = []
    if (open) {
      const existingReasoning = new Set(baseSpill?.reasoningSeqs ?? [])
      for (const event of open.events) {
        if (event.type !== 'assistant/message' || !projected.has(event.seq) || existingReasoning.has(event.seq)) continue
        const message = projected.get(event.seq)
        const reasoningSavings = (message.content ?? [])
          .filter(block => block?.type === 'reasoning')
          .reduce((sum, block) => sum + estimateTextTokens(block.text ?? ''), 0)
        // Clearing every block drops the whole assistant message in the
        // projection, so the true saving is the full message, not just text.
        const dropsWholeMessage = !(message.content ?? []).some(block => block && block.type !== 'reasoning')
        const savings = dropsWholeMessage && reasoningSavings > 0
          ? estimateMessageTokens(message)
          : reasoningSavings
        if (savings > 0) reasoningCandidates.push({ seq: event.seq, savings })
      }
      reasoningCandidates.sort((a, b) => (b.savings - a.savings) || (a.seq - b.seq))
    }

    // Incremental transient spill: pick candidates by estimated savings
    // without rebuilding the whole message table per candidate, then verify
    // with one full token count. If the estimate was off and the verified
    // total is still over target, keep spilling from the verified deficit.
    const orderedCandidates = [
      ...resultCandidates.map(candidate => ({ ...candidate, kind: 'result' })),
      ...reasoningCandidates.map(candidate => ({ ...candidate, kind: 'reasoning' })),
    ]
    const applyTransient = (start, { stopAtTarget = false, maxCandidates = Infinity, initialTokens = null } = {}) => {
      let next = start
      let estimated = initialTokens ?? tokenCount(next)
      let applied = 0
      let entries = open
        ? spillEntriesOf(start.spill).filter(entry => windowTurns.has(entry.turn))
        : []
      const alreadySpilled = (candidate) => {
        const entry = entries.find(item => item.turn === open.turn)
        if (!entry) return false
        return candidate.kind === 'result' ? entry.resultSeqs.includes(candidate.seq) : entry.reasoningSeqs.includes(candidate.seq)
      }
      const spillOne = (candidate) => {
        entries = entries.some(item => item.turn === open.turn)
          ? entries.map(item => item.turn === open.turn
            ? {
              ...item,
              resultSeqs: candidate.kind === 'result' ? [...item.resultSeqs, candidate.seq].sort((a, b) => a - b) : item.resultSeqs,
              reasoningSeqs: candidate.kind === 'reasoning' ? [...item.reasoningSeqs, candidate.seq].sort((a, b) => a - b) : item.reasoningSeqs,
            }
            : item)
          : [...entries, {
            turn: open.turn,
            resultSeqs: candidate.kind === 'result' ? [candidate.seq] : [],
            reasoningSeqs: candidate.kind === 'reasoning' ? [candidate.seq] : [],
          }].sort((a, b) => a.turn - b.turn)
        next = { ...next, spill: buildSpill(entries, open.turn) }
        estimated -= candidate.savings
        applied += 1
      }
      let index = 0
      const takeBatch = () => {
        let took = false
        while (open && index < orderedCandidates.length && applied < maxCandidates) {
          if (stopAtTarget && estimated <= target) break
          const candidate = orderedCandidates[index]
          index += 1
          if (alreadySpilled(candidate)) continue
          spillOne(candidate)
          took = true
        }
        return took
      }
      if (!open || orderedCandidates.length === 0) return { state: start, tokens: estimated }
      takeBatch()
      if (next === start) return { state: start, tokens: estimated }
      let verified = tokenCount(next)
      while (stopAtTarget && verified > target && index < orderedCandidates.length && applied < maxCandidates) {
        estimated = verified
        if (!takeBatch()) break
        verified = tokenCount(next)
      }
      return { state: next, tokens: verified }
    }

    const transientInfo = applyTransient(original)
    const transientSavings = Math.max(0, originalTokens - transientInfo.tokens)

    // Evaluate archive prefixes over remaining uncompacted Q&A rounds.
    const hiddenThrough = Math.max(original.archive?.throughSeq ?? -1, fullCompactionAnchor(original))
    const compactedSeqs = compactedSeqSet(original, transcript.closedRounds)
    const remainingRounds = transcript.closedRounds.filter(
      round => round.endSeq > hiddenThrough && !compactedSeqs.has(round.endSeq),
    )
    const archivedState = (round) => ({
      ...original,
      archive: { throughTurn: round.turn, throughSeq: round.endSeq, historyDigest: digests.get(round.endSeq) },
    })

    if (minimalCut && originalTokens <= target) {
      const oneTransient = applyTransient(original, { maxCandidates: 1 })
      if (oneTransient.state !== original && oneTransient.tokens < originalTokens) {
        return finish(oneTransient.state, oneTransient.tokens)
      }
      for (const round of remainingRounds) {
        const state = archivedState(round)
        if (tokenCount(state) >= originalTokens) continue
        const nextInfo = applyTransient(state)
        return nextInfo.tokens < originalTokens
          ? finish(nextInfo.state, nextInfo.tokens)
          : finish(original, originalTokens)
      }
      return finish(original, originalTokens)
    }

    // Sequential build-and-test, first fit wins. No binary search: archiving
    // one more round can add/change an archive notice or move memory, so the
    // token curve is not monotonic (short/empty rounds can even grow it).
    for (let index = -1; index < remainingRounds.length; index += 1) {
      const state = index < 0 ? original : archivedState(remainingRounds[index])
      const tokens = index < 0 ? originalTokens : tokenCount(state)
      if (tokens - transientSavings > target) continue
      const nextInfo = applyTransient(state, { stopAtTarget: true, initialTokens: tokens })
      if (nextInfo.tokens <= target) return finish(nextInfo.state, nextInfo.tokens)
    }

    if (minimalCut) return finish(original, originalTokens)
    return transientInfo.tokens < originalTokens
      ? finish(transientInfo.state, transientInfo.tokens)
      : finish(original, originalTokens)
  })

  const tokensAfter = knownTokens ?? tokenCount(result.state)
  return {
    ...result,
    tokensAfter,
    fit: tokensAfter <= target,
  }
}
