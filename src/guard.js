import { buildSlimMessages } from './context.js'
import { parseTranscript } from './events.js'
import { historyDigestFor } from './store.js'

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

/**
 * Prompt-only token budget for pre-emptive protection. The output reservation
 * is subtracted because providers charge it to the same context window.
 */
export function promptBudgetForRoute(info, config, preferredMaxTokens) {
  const window = info?.context?.contextWindow
  if (!Number.isFinite(window) || window <= 0) return null
  const reserve = config.reserveOutputTokens
    ?? (Number.isInteger(preferredMaxTokens) && preferredMaxTokens > 0 ? preferredMaxTokens : undefined)
    ?? info.defaultMaxTokens
    ?? 4096
  const safety = config.safetyTokens
  const hard = window - reserve - safety
  const soft = Math.floor(window * config.thresholdRatio) - reserve
  const budget = Math.min(hard, soft)
  if (budget <= 0) return null
  return { window, reserve, budget, safety }
}

/**
 * Capture one coherent projection snapshot for synchronous planning and for
 * the actual request that follows the pre-step hook.
 */
export function captureProjection(session, originalDeriveEventMessage) {
  const events = session.snapshotEvents()
  const surfaceNodes = [...session.surface.nodes]
  const projectedBySeq = new Map()
  for (const seq of surfaceNodes) {
    const event = events[seq]
    if (!event) continue
    if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') continue
    const message = originalDeriveEventMessage.call(session, event)
    if (message) projectedBySeq.set(seq, message)
  }
  return { events, surfaceNodes, projectedBySeq }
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
 *
 * Only reductions that actually lower the estimated token count are retained.
 * Archived Q&A is irreversible, so a pre-emptive cut or an overflow cut only
 * commits new archival when the resulting projected prompt fits the target.
 * If a non-cuttable item (a single huge user input, tool definitions, or a
 * history-query result) still exceeds the target after every safe reduction,
 * the original Q&A stays visible and only transient live-turn reductions are
 * kept when they actually help. A retry is requested by the caller only when
 * `fit` is true.
 *
 * Order within the live turn: largest old tool results first (retrieval results
 * and their PTC wrappers are protected), then reasoning blocks in older
 * assistant messages. Visible text and tool-call pairing stay intact.
 */
export async function reducePromptPressure(ctl, { snapshot, targetSlimTokens, minimalCut = false }) {
  const { events, surfaceNodes, projectedBySeq } = snapshot
  const transcript = parseTranscript(events, ctl.config.programToolName)
  const surfaceSet = new Set(surfaceNodes)
  const target = Math.max(0, Math.floor(targetSlimTokens))
  const messagesForState = state => buildSlimMessages({
    events,
    state,
    surfaceNodes,
    projectedBySeq,
    sessionId: ctl.session.id,
    programToolName: ctl.config.programToolName,
  })
  const tokenCount = state => estimateMessagesTokens(messagesForState(state))

  const result = await ctl.mutate((original) => {
    const originalTokens = tokenCount(original)
    if (originalTokens <= target && !minimalCut) return original
    const open = transcript.openRound
    const baseSpill = open && original.spill?.turn === open.turn ? original.spill : null

    // 1. Collect live-turn tool results that may be replaced by a retrieval
    //    pointer. A history result is the answer the model just requested; in
    //    PTC its text is part of the outer run_code wrapper, so protect every
    //    wrapper containing a history call as well. Trimming that wrapper would
    //    hide the answer behind another pointer to the same history call.
    const resultCandidates = []
    if (open) {
      const existingResults = new Set(baseSpill?.resultSeqs ?? [])
      for (const record of open.operations.records) {
        if (isHistoryQueryRecord(record)) continue
        for (const seq of record.resultEventSeqs ?? []) {
          if (existingResults.has(seq) || !surfaceSet.has(seq)) continue
          const event = events[seq]
          if (event?.type !== 'tool/result') continue
          const message = projectedBySeq.get(seq) ?? event.data.message
          if (!message) continue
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
        if (event.type !== 'assistant/message' || !surfaceSet.has(event.seq) || existingReasoning.has(event.seq)) continue
        if (event.seq <= open.startSeq) continue
        const message = projectedBySeq.get(event.seq) ?? event.data.message
        const savings = (message.content ?? [])
          .filter(block => block?.type === 'reasoning')
          .reduce((sum, block) => sum + estimateTextTokens(block.text ?? ''), 0)
        if (savings > 0) reasoningCandidates.push({ seq: event.seq, savings })
      }
      reasoningCandidates.sort((a, b) => (b.savings - a.savings) || (a.seq - b.seq))
    }

    const applyTransient = (start, stopAtTarget, maxCandidates = Infinity) => {
      let next = start
      let changed = false
      let tokens = tokenCount(next)
      let applied = 0
      const ensureSpill = () => {
        if (open && next.spill?.turn === open.turn) return next.spill
        return { turn: open?.turn ?? 0, resultSeqs: [], reasoningSeqs: [] }
      }
      for (const candidate of resultCandidates) {
        if (applied >= maxCandidates) break
        if (!open || (stopAtTarget && tokens <= target)) break
        const spill = ensureSpill()
        if (spill.resultSeqs.includes(candidate.seq)) continue
        next = {
          ...next,
          spill: { ...spill, resultSeqs: [...spill.resultSeqs, candidate.seq].sort((a, b) => a - b) },
        }
        changed = true
        applied += 1
        tokens = tokenCount(next)
      }
      for (const candidate of reasoningCandidates) {
        if (applied >= maxCandidates) break
        if (!open || (stopAtTarget && tokens <= target)) break
        const spill = ensureSpill()
        if (spill.reasoningSeqs.includes(candidate.seq)) continue
        next = {
          ...next,
          spill: { ...spill, reasoningSeqs: [...spill.reasoningSeqs, candidate.seq].sort((a, b) => a - b) },
        }
        changed = true
        applied += 1
        tokens = tokenCount(next)
      }
      return changed ? next : start
    }

    // Maximum savings available without touching permanent Q&A. When no
    // candidate exists this is exactly originalTokens.
    const transientOnly = applyTransient(original, false)
    const transientSavings = Math.max(0, originalTokens - tokenCount(transientOnly))

    // 2. Evaluate every possible archive prefix. Each prefix removes the oldest
    //    remaining Q&A rounds from the ordinary region (plus one archive notice).
    //    Only keep archive variants whose combined archive+transient result can
    //    actually reach the target; otherwise a notice can even be larger than
    //    the removed Q&A and would increase pressure.
    const remainingRounds = transcript.closedRounds.filter(round => round.endSeq > (original.archive?.throughSeq ?? -1))
    const variants = [{ state: original, tokens: originalTokens, k: 0 }]
    for (let index = 0; index < remainingRounds.length; index += 1) {
      const round = remainingRounds[index]
      const state = {
        ...original,
        archive: { throughTurn: round.turn, throughSeq: round.endSeq, historyDigest: historyDigestFor(events, round.endSeq) },
      }
      variants.push({ state, tokens: tokenCount(state), k: index + 1 })
    }

    if (minimalCut && originalTokens <= target) {
      // Provider-confirmed overflow even though our estimate says the request
      // fits. Start with the smallest single safe cut: first one live-turn
      // tool-result/reasoning spill; only when none exists, archive just the
      // smallest oldest-round prefix that strictly reduces the estimate. The
      // caller keeps this attempt tentative and rolls it back if the retry also
      // overflows, so no permanent history loss is accepted speculatively.
      const oneTransient = applyTransient(original, false, 1)
      if (oneTransient !== original && tokenCount(oneTransient) < originalTokens) return oneTransient
      const smallestBeneficialArchive = variants.find(variant => variant.k > 0 && variant.tokens < originalTokens)
      if (smallestBeneficialArchive) {
        const next = applyTransient(smallestBeneficialArchive.state, false)
        return tokenCount(next) < originalTokens ? next : original
      }
      return original
    }

    const chosen = variants.find(variant => variant.tokens - transientSavings <= target)
    if (chosen) {
      const next = applyTransient(chosen.state, true)
      return tokenCount(next) <= target ? next : original
    }

    // 3. No combination of archive and transient cuts reaches the target. Do
    //    not commit any new archive. Keep only a transient live-turn reduction
    //    if it genuinely reduces the estimate.
    const next = transientOnly
    return next !== original && tokenCount(next) < originalTokens ? next : original
  })

  const tokensAfter = tokenCount(result.state)
  return {
    ...result,
    tokensAfter,
    fit: tokensAfter <= target,
  }
}
