import { captureEffective } from './effective.js'
import { collapseDuplicatedSummary, MAX_RECOVERY_LEVELS } from './compression.js'
import { emptyState, effectiveDigests, historyChangedError, matchesDigest } from './store.js'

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

/**
 * Keep only bounded, content-free compression diagnostics. Coverage is
 * re-derived from the memory/compaction that survived validation above, never
 * trusted from the raw sidecar. A retry hint is useful only while its anchor
 * still exists after the committed coverage.
 */
function normalizeCompression(raw, events, state, digests) {
  const result = { last: null, retry: null }
  if (!raw || typeof raw !== 'object') return result
  const coveredSeq = Math.max(state.compaction?.coversThroughSeq ?? -1, state.memory?.coversThroughSeq ?? -1)
  const coveredTurn = state.memory?.coversThroughTurn ?? state.compaction?.coversThroughTurn ?? null
  const retry = raw.retry
  if (retry && typeof retry === 'object'
    && Number.isInteger(retry.targetSeq) && Number.isInteger(retry.targetTurn)
    && isTurnEndFor(events, retry.targetSeq, retry.targetTurn)
    && retry.targetSeq > coveredSeq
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
export function normalizeState(raw, sessionId, events, openRound = null, digests) {
  const state = emptyState(sessionId)
  if (!raw || typeof raw !== 'object' || raw.schema !== 1) return state

  state.compaction = normalizeSummaryRecord(raw.compaction, events, digests)
  const compactionThrough = state.compaction?.coversThroughSeq ?? -1

  const memory = normalizeSummaryRecord(raw.memory, events, digests)
  if (memory && memory.coversThroughSeq > compactionThrough) {
    state.memory = memory
  }

  const archive = raw.archive
  if (archive && typeof archive === 'object'
    && Number.isInteger(archive.throughSeq) && Number.isInteger(archive.throughTurn)
    && archive.throughSeq > compactionThrough
    && typeof archive.historyDigest === 'string'
    && matchesDigest(digests, archive.throughSeq, archive.historyDigest)
    && isTurnEndFor(events, archive.throughSeq, archive.throughTurn)) {
    state.archive = { throughTurn: archive.throughTurn, throughSeq: archive.throughSeq, historyDigest: archive.historyDigest }
  }

  const spill = raw.spill
  if (openRound && spill && typeof spill === 'object' && spill.turn === openRound.turn) {
    const resultSeqs = Array.isArray(spill.resultSeqs)
      ? [...new Set(spill.resultSeqs.filter(seq => Number.isInteger(seq) && seq >= 0 && seq < events.length))].sort((a, b) => a - b)
      : []
    const reasoningSeqs = Array.isArray(spill.reasoningSeqs)
      ? [...new Set(spill.reasoningSeqs.filter(seq => Number.isInteger(seq) && seq >= 0 && seq < events.length))].sort((a, b) => a - b)
      : []
    if (resultSeqs.length > 0 || reasoningSeqs.length > 0) {
      state.spill = { turn: openRound.turn, resultSeqs, reasoningSeqs }
    }
  }
  state.compression = normalizeCompression(raw.compression, events, state, digests)
  return state
}

// Preserve object identity when possible: a mutation can be fenced before
// publishing the temporary file AND checked after the asynchronous rename.
function validState(state, digests) {
  const valid = (item, seq) => !item || matchesDigest(digests, seq, item.historyDigest)
  const compaction = valid(state.compaction, state.compaction?.coversThroughSeq) ? state.compaction : null
  const compactionThrough = compaction?.coversThroughSeq ?? -1
  const rawMemory = valid(state.memory, state.memory?.coversThroughSeq) ? state.memory : null
  const memory = rawMemory && rawMemory.coversThroughSeq > compactionThrough ? rawMemory : null
  const rawArchive = valid(state.archive, state.archive?.throughSeq) ? state.archive : null
  const archive = rawArchive && rawArchive.throughSeq > compactionThrough ? rawArchive : null
  const coveredSeq = Math.max(compactionThrough, memory?.coversThroughSeq ?? -1)
  const last = valid(state.compression.last, state.compression.last?.targetSeq) ? state.compression.last : null
  const rawRetry = valid(state.compression.retry, state.compression.retry?.targetSeq) ? state.compression.retry : null
  const retry = rawRetry && rawRetry.targetSeq > coveredSeq ? rawRetry : null
  if (compaction === state.compaction && memory === state.memory && archive === state.archive &&
      last === state.compression.last && retry === state.compression.retry) return state
  return { ...state, compaction, memory, archive, compression: { last, retry } }
}

export function makeController({ agent, session, store, config, logger, state, rejectedMemorySeq }) {
  const ctl = {
    agent, session, store, config, logger, state,
    disposed: false,
    lock: Promise.resolve(),
    compacting: null,
    activeAbort: null,
    worker: {
      running: null, queue: [], current: null, input: null, abort: null,
      lastError: null, lastFailureAt: 0,
    },
    view() { return captureEffective(session, config.programToolName) },
    digests(view = ctl.view()) { return effectiveDigests(view) },

    rebase(candidate, digests, coldThrough) {
      const checked = validState(candidate, digests)
      const through = candidate.memory?.coversThroughSeq ?? coldThrough
      const compactionThrough = checked.compaction?.coversThroughSeq ?? -1
      if (checked.memory || !Number.isSafeInteger(through) || through <= compactionThrough) return checked
      const checkpoint = ctl.history?.checkpoint(digests, through)
      if (!checkpoint || checkpoint.coversThroughSeq <= compactionThrough) return checked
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
      ctl.history?.reconcile(digests)
      const next = ctl.rebase(ctl.state, digests, rejectedMemorySeq)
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

    async mutate(fn, signal) {
      const run = ctl.lock.catch(() => {}).then(async () => {
        const skipped = () => ({ changed: false, state: ctl.state, skipped: 'disposed' })
        if (ctl.disposed) return skipped()
        const proposed = await fn(ctl.state)
        if (proposed === ctl.state) return { changed: false, state: ctl.state }
        let current = ctl.rebase(proposed, ctl.digests())
        for (;;) {
          // save(false) means the atomic write was fenced immediately before
          // rename; an invalid input must never be made visible in memory.
          const published = await store.save(session.id, current,
            () => !ctl.disposed && !signal?.aborted && validState(current, ctl.digests()) === current)
          if (ctl.disposed) return skipped()
          if (published === false) signal?.throwIfAborted()
          const checked = ctl.rebase(current, ctl.digests())
          if (checked === current) {
            if (published === false) throw historyChangedError()
            ctl.state = checked
            return { changed: true, state: checked }
          }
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
