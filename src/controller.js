import { captureEffective } from './effective.js'
import { collapseDuplicatedSummary, MAX_RECOVERY_LEVELS } from './compression.js'
import { compressionUnitForEnd, unitHasUncoveredRounds } from './events.js'
import { buildSpill, pruneSpillToWindow, spillEntriesOf } from './context.js'
import { computeRangeDigest, emptyState, effectiveDigests, historyChangedError, matchesDigest, matchesRangeDigest } from './store.js'

function isTurnEndFor(events, seq, turn) {
  if (!Number.isInteger(seq) || seq < 0 || seq >= events.length) return false
  const event = events[seq]
  return event?.type === 'turn/end' && event.data?.turn === turn
}

const COMPRESSION_REASONS = new Set(['turn', 'catch-up', 'manual', 'active'])
const COMPRESSION_STATUSES = new Set(['committed', 'failed'])

function countOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function errorCodeOrNull(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : null
}

function normalizeSummaryRecord(raw, events, digests) {
  if (!raw || typeof raw !== 'object'
    || typeof raw.summary !== 'string' || raw.summary.trim().length === 0
    || !Number.isInteger(raw.coversThroughSeq) || !Number.isInteger(raw.coversThroughTurn)
    || typeof raw.historyDigest !== 'string'
    || !matchesDigest(digests, raw.coversThroughSeq, raw.historyDigest)
    || !isTurnEndFor(events, raw.coversThroughSeq, raw.coversThroughTurn)) {
    return null
  }
  return {
    coversThroughTurn: raw.coversThroughTurn,
    coversThroughSeq: raw.coversThroughSeq,
    summary: collapseDuplicatedSummary(raw.summary),
    historyDigest: raw.historyDigest,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    generator: raw.generator && typeof raw.generator === 'object'
      ? { provider: String(raw.generator.provider ?? ''), model: String(raw.generator.model ?? '') }
      : { provider: '', model: '' },
  }
}

export function legacyCompactionFromSegments(compactions, closedRounds = null) {
  if (!Array.isArray(compactions) || compactions.length !== 1) return null
  const seg = compactions[0]
  if (!seg || seg.mode !== 'full') return null
  if (Array.isArray(closedRounds) && closedRounds.length > 0 && seg.roundEndSeqs?.[0] !== closedRounds[0].endSeq) {
    return null
  }
  if (typeof seg.historyDigest !== 'string' || !seg.historyDigest.startsWith('effective-v1:')) return null
  return {
    coversThroughTurn: seg.endTurn,
    coversThroughSeq: seg.endSeq,
    summary: seg.summary,
    historyDigest: seg.historyDigest,
    updatedAt: seg.updatedAt,
    generator: seg.generator,
  }
}

export function segmentFromLegacyCompaction(legacy, transcript) {
  if (!legacy) return null
  const closed = transcript?.closedRounds ?? []
  const covered = closed.filter(round => round.endSeq <= legacy.coversThroughSeq)
  const roundEndSeqs = covered.length > 0 ? covered.map(round => round.endSeq) : [legacy.coversThroughSeq]
  const turnNumbers = covered.length > 0 ? covered.map(round => round.turn) : [legacy.coversThroughTurn]
  const rangeDigest = covered.length > 0 ? computeRangeDigest(transcript, roundEndSeqs) : null
  return {
    id: `legacy:${legacy.coversThroughSeq}`,
    startTurn: turnNumbers[0],
    endTurn: legacy.coversThroughTurn,
    startSeq: roundEndSeqs[0],
    endSeq: legacy.coversThroughSeq,
    turnNumbers,
    roundEndSeqs,
    rangeDigest,
    historyDigest: legacy.historyDigest,
    coversThroughTurn: legacy.coversThroughTurn,
    coversThroughSeq: legacy.coversThroughSeq,
    summary: legacy.summary,
    mode: 'full',
    generation: 1,
    updatedAt: legacy.updatedAt,
    generator: legacy.generator,
  }
}

export function getCompactionSegments(state, transcript = null) {
  if (Array.isArray(state?.compactions) && state.compactions.length > 0) {
    return state.compactions
  }
  if (state?.compaction?.summary?.trim()) {
    return [segmentFromLegacyCompaction(state.compaction, transcript)]
  }
  return []
}

export function fullCompactionAnchor(state) {
  let anchor = -1
  if (Array.isArray(state?.compactions) && state.compactions.length > 0) {
    for (const seg of state.compactions) {
      if (seg?.mode === 'full' && Number.isInteger(seg.endSeq) && seg.endSeq > anchor) {
        anchor = seg.endSeq
      }
    }
    return anchor
  }
  return Number.isInteger(state?.compaction?.coversThroughSeq) ? state.compaction.coversThroughSeq : -1
}

export function isRoundCompacted(state, endSeq, transcript = null) {
  if (!Number.isInteger(endSeq)) return false
  if (Array.isArray(state?.compactions) && state.compactions.length > 0) {
    for (const seg of state.compactions) {
      if (Array.isArray(seg.roundEndSeqs) && seg.roundEndSeqs.includes(endSeq)) return true
    }
    return false
  }
  if (state?.compaction?.summary?.trim() && Number.isInteger(state.compaction.coversThroughSeq)) {
    return endSeq <= state.compaction.coversThroughSeq
  }
  return false
}

export function compactedSeqSet(state, closedRounds = []) {
  const set = new Set()
  if (Array.isArray(state?.compactions) && state.compactions.length > 0) {
    for (const seg of state.compactions) {
      for (const seq of seg.roundEndSeqs ?? []) set.add(seq)
    }
    return set
  }
  if (state?.compaction?.summary?.trim() && Number.isInteger(state.compaction.coversThroughSeq)) {
    for (const round of closedRounds) {
      if (round.endSeq <= state.compaction.coversThroughSeq) set.add(round.endSeq)
    }
  }
  return set
}

// A retry/failure anchor is still relevant while any effective round of its
// compression unit remains uncovered by memory or active summaries. Checking
// only the unit's ending round would discard it when active compaction covered
// that end but left earlier abnormal rounds pending.
function unitHasUncoveredMaterial(state, transcript, targetSeq) {
  const closedRounds = transcript?.closedRounds
  if (!Array.isArray(closedRounds)) return null
  const unit = compressionUnitForEnd(closedRounds, targetSeq)
  if (!unit) return false
  const coveredSeq = Math.max(fullCompactionAnchor(state), state?.memory?.coversThroughSeq ?? -1)
  return unitHasUncoveredRounds(unit, coveredSeq, compactedSeqSet(state, closedRounds))
}

function isSegmentValid(seg, digests, view) {
  if (!seg || typeof seg !== 'object' || typeof seg.summary !== 'string' || seg.summary.trim().length === 0) {
    return false
  }
  if (!Array.isArray(seg.roundEndSeqs) || seg.roundEndSeqs.length === 0) return false
  const transcript = view?.transcript ?? view
  if (transcript && Array.isArray(transcript.closedRounds)) {
    if (typeof seg.rangeDigest === 'string' && seg.rangeDigest.startsWith('range-v1:')) {
      if (!matchesRangeDigest(transcript, seg.roundEndSeqs, seg.rangeDigest)) return false
      if (seg.mode === 'full' && typeof seg.historyDigest === 'string' && seg.historyDigest.startsWith('effective-v1:')) {
        if (!matchesDigest(digests, seg.endSeq, seg.historyDigest)) return false
      }
      return true
    }
    if (typeof seg.historyDigest === 'string' && seg.historyDigest.startsWith('effective-v1:')) {
      return matchesDigest(digests, seg.endSeq, seg.historyDigest)
    }
    return false
  }
  if (typeof seg.historyDigest === 'string' && seg.historyDigest.startsWith('effective-v1:')) {
    return matchesDigest(digests, seg.endSeq, seg.historyDigest)
  }
  return typeof seg.rangeDigest === 'string' && seg.rangeDigest.startsWith('range-v1:')
    && seg.roundEndSeqs.every(seq => digests?.has(seq))
}

function normalizeSegmentRecord(raw, events, digests, transcript) {
  if (!raw || typeof raw !== 'object' || typeof raw.summary !== 'string' || raw.summary.trim().length === 0) {
    return null
  }
  const roundEndSeqs = Array.isArray(raw.roundEndSeqs)
    ? raw.roundEndSeqs.filter(seq => Number.isInteger(seq) && seq >= 0)
    : []
  const turnNumbers = Array.isArray(raw.turnNumbers)
    ? raw.turnNumbers.filter(turn => Number.isInteger(turn) && turn >= 1)
    : []
  if (roundEndSeqs.length === 0 || roundEndSeqs.length !== turnNumbers.length) return null
  for (let i = 0; i < roundEndSeqs.length; i += 1) {
    if (i > 0 && roundEndSeqs[i] <= roundEndSeqs[i - 1]) return null
    if (!isTurnEndFor(events, roundEndSeqs[i], turnNumbers[i])) return null
  }
  const startTurn = turnNumbers[0]
  const endTurn = turnNumbers.at(-1)
  const startSeq = roundEndSeqs[0]
  const endSeq = roundEndSeqs.at(-1)
  const mode = raw.mode === 'full' ? 'full' : 'partial'
  const rangeDigest = typeof raw.rangeDigest === 'string' && raw.rangeDigest.startsWith('range-v1:')
    ? raw.rangeDigest
    : null
  const historyDigest = typeof raw.historyDigest === 'string' && raw.historyDigest.startsWith('effective-v1:')
    ? raw.historyDigest
    : null
  const candidate = {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `seg:${startSeq}-${endSeq}`,
    startTurn,
    endTurn,
    startSeq,
    endSeq,
    turnNumbers,
    roundEndSeqs,
    rangeDigest,
    historyDigest,
    coversThroughTurn: endTurn,
    coversThroughSeq: endSeq,
    summary: collapseDuplicatedSummary(raw.summary),
    mode,
    generation: Number.isInteger(raw.generation) && raw.generation >= 1 ? raw.generation : 1,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    generator: raw.generator && typeof raw.generator === 'object'
      ? { provider: String(raw.generator.provider ?? ''), model: String(raw.generator.model ?? '') }
      : { provider: '', model: '' },
  }
  if (!isSegmentValid(candidate, digests, transcript)) return null
  return candidate
}

function normalizeCompactions(raw, events, digests, transcript) {
  if (Array.isArray(raw.compactions) && raw.compactions.length > 0) {
    const valid = []
    for (const item of raw.compactions) {
      const seg = normalizeSegmentRecord(item, events, digests, transcript)
      if (seg) valid.push(seg)
    }
    valid.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
    const nonOverlapping = []
    let lastEnd = -1
    for (const seg of valid) {
      if (seg.startSeq <= lastEnd) continue
      nonOverlapping.push(seg)
      lastEnd = seg.endSeq
    }
    return nonOverlapping
  }
  const legacy = normalizeSummaryRecord(raw.compaction, events, digests)
  if (legacy) {
    return [segmentFromLegacyCompaction(legacy, transcript)]
  }
  return []
}

/**
 * Keep only bounded, content-free compression diagnostics. Coverage is
 * re-derived from the memory/compaction that survived validation above, never
 * trusted from the raw sidecar. A retry hint is useful only while its anchor
 * still exists after the committed coverage.
 */
function normalizeCompression(raw, events, state, digests, transcript = null) {
  const result = { last: null, retry: null }
  if (!raw || typeof raw !== 'object') return result
  const fullThrough = fullCompactionAnchor(state)
  const coveredSeq = Math.max(fullThrough, state.memory?.coversThroughSeq ?? -1)
  const coveredTurn = state.memory?.coversThroughTurn
    ?? (fullThrough >= 0 ? getCompactionSegments(state).find(s => s.mode === 'full' && s.endSeq === fullThrough)?.endTurn ?? state.compaction?.coversThroughTurn ?? null : null)
  const retry = raw.retry
  const retryUncovered = retry ? unitHasUncoveredMaterial(state, transcript, retry.targetSeq) : null
  if (retry && typeof retry === 'object'
    && Number.isInteger(retry.targetSeq) && Number.isInteger(retry.targetTurn)
    && isTurnEndFor(events, retry.targetSeq, retry.targetTurn)
    && retry.targetSeq > coveredSeq
    && (retryUncovered ?? !isRoundCompacted(state, retry.targetSeq))
    && matchesDigest(digests, retry.targetSeq, retry.historyDigest)
    && typeof retry.provider === 'string' && retry.provider.length > 0
    && typeof retry.model === 'string' && retry.model.length > 0
    && Number.isInteger(retry.plan?.level) && retry.plan.level >= 1 && retry.plan.level <= MAX_RECOVERY_LEVELS
    && (retry.plan.maxTokens === null || retry.plan.maxTokens === undefined
      || (Number.isSafeInteger(retry.plan.maxTokens) && retry.plan.maxTokens > 0))
    && (retry.plan.chunkBudget === null || (Number.isSafeInteger(retry.plan.chunkBudget) && retry.plan.chunkBudget > 0))) {
    result.retry = {
      targetTurn: retry.targetTurn,
      targetSeq: retry.targetSeq,
      historyDigest: retry.historyDigest,
      plan: {
        level: retry.plan.level,
        maxTokens: Number.isSafeInteger(retry.plan.maxTokens) && retry.plan.maxTokens > 0 ? retry.plan.maxTokens : null,
        chunkBudget: retry.plan.chunkBudget,
        omitHistory: retry.plan.omitHistory === true,
      },
      exhausted: retry.exhausted === true,
      provider: retry.provider,
      model: retry.model,
      // Pause identity includes the requested effort normalized from the
      // setting (before model-info matching), the same口径 comparisons
      // recompute live. Legacy records without the field keep
      // reasoningEffortKnown === false so matchesRetry can treat them as
      // paused only under the default setting (see compression.js).
      reasoningEffort: typeof retry.reasoningEffort === 'string' && retry.reasoningEffort.length > 0
        ? retry.reasoningEffort
        : null,
      reasoningEffortKnown: retry.reasoningEffortKnown === true || typeof retry.reasoningEffort === 'string',
    }
  }
  const last = raw.last
  if (last && typeof last === 'object'
    && Number.isInteger(last.targetSeq) && Number.isInteger(last.targetTurn)
    && isTurnEndFor(events, last.targetSeq, last.targetTurn)
    && COMPRESSION_STATUSES.has(last.status) && matchesDigest(digests, last.targetSeq, last.historyDigest)) {
    result.last = {
      targetTurn: last.targetTurn, historyDigest: last.historyDigest,
      targetSeq: last.targetSeq,
      reason: COMPRESSION_REASONS.has(last.reason) ? last.reason : null,
      status: last.status,
      errorCode: last.status === 'failed' ? errorCodeOrNull(last.errorCode) : null,
      attempts: countOrNull(last.attempts),
      maxTokens: countOrNull(last.maxTokens),
      inputChars: countOrNull(last.inputChars),
      chunkCount: countOrNull(last.chunkCount),
      level: countOrNull(last.level),
      coveredThroughTurn: coveredTurn,
      coveredThroughSeq: coveredSeq >= 0 ? coveredSeq : null,
      updatedAt: Number.isFinite(last.updatedAt) ? last.updatedAt : Date.now(),
    }
  }
  return result
}

/**
 * Only a trusted effective input prefix may carry content across restore,
 * rewind or fork. A v1 raw-event digest cannot prove native visibility.
 */
export function normalizeState(raw, sessionId, events, openRound = null, digests, transcript = null) {
  const state = emptyState(sessionId)
  if (!raw || typeof raw !== 'object' || raw.schema !== 1) return state

  state.compactions = normalizeCompactions(raw, events, digests, transcript)
  state.compaction = legacyCompactionFromSegments(state.compactions, transcript?.closedRounds ?? null)
  const fullThrough = fullCompactionAnchor(state)

  const memory = normalizeSummaryRecord(raw.memory, events, digests)
  if (memory && memory.coversThroughSeq > fullThrough) {
    state.memory = memory
  }

  const archive = raw.archive
  if (archive && typeof archive === 'object'
    && Number.isInteger(archive.throughSeq) && Number.isInteger(archive.throughTurn)
    && archive.throughSeq > fullThrough
    && typeof archive.historyDigest === 'string'
    && matchesDigest(digests, archive.throughSeq, archive.historyDigest)
    && isTurnEndFor(events, archive.throughSeq, archive.throughTurn)) {
    state.archive = { throughTurn: archive.throughTurn, throughSeq: archive.throughSeq, historyDigest: archive.historyDigest }
  }

  // Spill may span the open turn plus deferred turns. Legacy single-turn
  // files migrate losslessly via spillEntriesOf. Range-validate every seq,
  // then drop only provably dead entries: turns absent from the transcript
  // (rewind/fork), or closed rounds already compacted/archived/covered.
  // Delay-window membership itself is enforced live by pruneSpillToWindow in
  // validState, because the configured delay may not be known at load time.
  {
    let entries = spillEntriesOf(raw.spill).map(entry => ({
      turn: entry.turn,
      resultSeqs: entry.resultSeqs.filter(seq => seq < events.length),
      reasoningSeqs: entry.reasoningSeqs.filter(seq => seq < events.length),
    })).filter(entry => entry.resultSeqs.length > 0 || entry.reasoningSeqs.length > 0)
    if (transcript?.byTurn) {
      const coveredSeq = Math.max(fullThrough, state.memory?.coversThroughSeq ?? -1)
      const archiveThrough = state.archive?.throughSeq ?? -1
      entries = entries.filter((entry) => {
        const round = transcript.byTurn.get(entry.turn)
        if (!round) return false
        if (!round.closed) return true
        return round.endSeq > coveredSeq && round.endSeq > archiveThrough && !isRoundCompacted(state, round.endSeq)
      })
    } else {
      entries = openRound ? entries.filter(entry => entry.turn === openRound.turn) : []
    }
    if (entries.length > 0) state.spill = buildSpill(entries, openRound?.turn ?? null)
  }
  state.compression = normalizeCompression(raw.compression, events, state, digests, transcript)
  return state
}

// Preserve object identity when possible: a mutation can be fenced before
// publishing the temporary file AND checked after the asynchronous rename.
function validState(state, digests, view = null) {
  const valid = (item, seq) => !item || matchesDigest(digests, seq, item.historyDigest)
  const rawCompactions = Array.isArray(state.compactions) ? state.compactions : []
  let compactionsChanged = false
  const compactions = []
  for (const seg of rawCompactions) {
    if (isSegmentValid(seg, digests, view)) compactions.push(seg)
    else compactionsChanged = true
  }
  const finalCompactions = compactionsChanged ? compactions : rawCompactions
  const transcript = view?.transcript ?? view
  const legacyCandidate = finalCompactions.length > 0
    ? legacyCompactionFromSegments(finalCompactions, transcript?.closedRounds ?? null)
    : (valid(state.compaction, state.compaction?.coversThroughSeq) ? state.compaction : null)
  const compaction = legacyCandidate && state.compaction
    && legacyCandidate.coversThroughSeq === state.compaction.coversThroughSeq
    && legacyCandidate.historyDigest === state.compaction.historyDigest
    && legacyCandidate.summary === state.compaction.summary
    ? state.compaction
    : legacyCandidate

  const fullThrough = finalCompactions.length > 0
    ? finalCompactions.reduce((max, s) => s.mode === 'full' ? Math.max(max, s.endSeq) : max, -1)
    : (compaction?.coversThroughSeq ?? -1)
  const rawMemory = valid(state.memory, state.memory?.coversThroughSeq) ? state.memory : null
  const memory = rawMemory && rawMemory.coversThroughSeq > fullThrough ? rawMemory : null
  const rawArchive = valid(state.archive, state.archive?.throughSeq) ? state.archive : null
  const archive = rawArchive && rawArchive.throughSeq > fullThrough ? rawArchive : null
  const coveredSeq = Math.max(fullThrough, memory?.coversThroughSeq ?? -1)
  const compactedSeqs = new Set()
  for (const seg of finalCompactions) for (const seq of seg.roundEndSeqs ?? []) compactedSeqs.add(seq)
  const last = valid(state.compression.last, state.compression.last?.targetSeq) ? state.compression.last : null
  const rawRetry = valid(state.compression.retry, state.compression.retry?.targetSeq) ? state.compression.retry : null
  const retryUncovered = rawRetry
    ? unitHasUncoveredMaterial({ compactions: finalCompactions, compaction, memory }, transcript, rawRetry.targetSeq)
    : null
  const retry = rawRetry && rawRetry.targetSeq > coveredSeq
    && (retryUncovered ?? !compactedSeqs.has(rawRetry.targetSeq))
    ? rawRetry
    : null
  // Spill entries expire as soon as their turn leaves the open/deferred
  // window (compressed, archived, covered, or delay window moved past it).
  const spill = pruneSpillToWindow(state.spill, {
    ...state, compactions: finalCompactions, compaction, memory, archive,
  }, transcript)
  if (!compactionsChanged && compaction === state.compaction && memory === state.memory && archive === state.archive &&
      spill === state.spill &&
      last === state.compression.last && retry === state.compression.retry) return state
  return { ...state, compactions: finalCompactions, compaction, memory, archive, spill, compression: { last, retry } }
}

export function makeController({ agent, session, store, config, logger, state, rejectedMemorySeq }) {
  const ctl = {
    agent, session, store, config, logger, state,
    disposed: false,
    lock: Promise.resolve(),
    compacting: null,
    activeAbort: null,
    pendingPreviews: new Map(),
    activePreviewJobs: new Map(),
    worker: {
      running: null, queue: [], current: null, input: null, abort: null,
      lastError: null, lastFailureAt: 0,
    },
    view() { return captureEffective(session, config.programToolName) },
    digests(view = ctl.view()) { return effectiveDigests(view) },

    rebase(candidate, digests, coldThrough, view = null) {
      const checked = validState(candidate, digests, view)
      const through = candidate.memory?.coversThroughSeq ?? coldThrough
      const fullThrough = fullCompactionAnchor(checked)
      if (checked.memory || !Number.isSafeInteger(through) || through <= fullThrough) return checked
      const checkpoint = ctl.history?.checkpoint(digests, through)
      if (!checkpoint || checkpoint.coversThroughSeq <= fullThrough) return checked
      return { ...checked, memory: checkpoint }
    },

    // Revoke synchronously. Disk cleanup is serialized after any outstanding
    // write; neither model readers nor the compression tab wait for the disk.
    refresh(view = ctl.view()) {
      const digests = ctl.digests(view)
      const input = ctl.worker.input
      if (input && !matchesDigest(digests, input.targetSeq, input.historyDigest)) {
        ctl.worker.abort?.abort(historyChangedError())
      }
      ctl.history?.reconcile(digests, view)
      const next = ctl.rebase(ctl.state, digests, rejectedMemorySeq, view)
      if (ctl.history) rejectedMemorySeq = undefined
      if (next !== ctl.state) {
        ctl.state = next
        ctl.worker.lastError = null
        ctl.worker.lastFailureAt = 0
        void ctl.mutate(current => ({ ...current })).catch(error => {
          ctl.logger.warn?.('dsh-slim: could not persist invalidated memory: ' + String(error?.code ?? 'WRITE_FAILED'))
        })
      }
      return ctl.state
    },

    async mutate(fn, signal, options = {}) {
      const atomicGuard = typeof options?.atomicGuard === 'function' ? options.atomicGuard : null
      const staleError = () => {
        if (typeof options?.staleError === 'function') return options.staleError()
        return options?.staleError ?? historyChangedError()
      }
      const run = ctl.lock.catch(() => {}).then(async () => {
        const skipped = () => ({ changed: false, state: ctl.state, skipped: 'disposed' })
        if (ctl.disposed) return skipped()
        const proposed = await fn(ctl.state)
        if (proposed === ctl.state) return { changed: false, state: ctl.state }
        const view0 = ctl.view()
        if (atomicGuard && !atomicGuard(view0, proposed)) throw staleError()
        let current = ctl.rebase(proposed, ctl.digests(view0), undefined, view0)
        if (atomicGuard && current !== proposed) throw staleError()
        for (;;) {
          // save(false) means the atomic write was fenced immediately before
          // rename; an invalid input must never be made visible in memory.
          const published = await store.save(session.id, current, () => {
            if (ctl.disposed || signal?.aborted) return false
            const liveView = ctl.view()
            if (validState(current, ctl.digests(liveView), liveView) !== current) return false
            if (atomicGuard && !atomicGuard(liveView, current)) return false
            return true
          })
          // Only an unpublished write may be reported as skipped on dispose.
          // If save() already returned true the bytes are on disk; a dispose
          // racing in right after the rename must not rewrite that real
          // commit into a false "nothing changed".
          if (ctl.disposed && published !== true) return skipped()
          if (published === false) signal?.throwIfAborted()
          const liveView = ctl.view()
          if (atomicGuard && !atomicGuard(liveView, current)) throw staleError()
          const checked = ctl.rebase(current, ctl.digests(liveView), undefined, liveView)
          if (checked === current) {
            if (published === false) throw atomicGuard ? staleError() : historyChangedError()
            ctl.state = checked
            return { changed: true, state: checked }
          }
          if (ctl.disposed && published === true) {
            // The cleaned-up fields could not be re-persisted after dispose,
            // but the version already on disk is `current`; report that
            // truth instead of a skipped/no-change result.
            ctl.state = current
            return { changed: true, state: current, disposedAfterPublish: true }
          }
          if (atomicGuard) throw staleError()
          // Effective history changed across I/O. Remove invalid fields and
          // persist the clean value before releasing the writer lock. Each pass
          // only drops fields, so this cannot cycle.
          current = checked
        }
      })
      ctl.lock = run.catch(() => {})
      return run
    },
  }
  return ctl
}
