import { buildSlimMessages } from './context.js'
import { collapseDuplicatedSummary, MAX_RECOVERY_LEVELS } from './compression.js'
import { emptyState, historyDigestFor } from './store.js'

function isTurnEndFor(events, seq, turn) {
  if (!Number.isInteger(seq) || seq < 0 || seq >= events.length) return false
  const event = events[seq]
  return event?.type === 'turn/end' && event.data?.turn === turn
}

const COMPRESSION_REASONS = new Set(['turn', 'catch-up', 'manual'])
const COMPRESSION_STATUSES = new Set(['committed', 'failed'])

function countOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function errorCodeOrNull(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : null
}

/**
 * Keep only bounded, content-free compression diagnostics. Coverage is
 * re-derived from the memory that survived validation above, never trusted
 * from the raw sidecar. A retry hint is useful only while its anchor still
 * exists after the committed memory.
 */
function normalizeCompression(raw, events, state) {
  const result = { last: null, retry: null }
  if (!raw || typeof raw !== 'object') return result
  const coveredSeq = state.memory?.coversThroughSeq ?? -1
  const retry = raw.retry
  if (retry && typeof retry === 'object'
    && Number.isInteger(retry.targetSeq) && Number.isInteger(retry.targetTurn)
    && isTurnEndFor(events, retry.targetSeq, retry.targetTurn)
    && retry.targetSeq > coveredSeq
    && retry.historyDigest === historyDigestFor(events, retry.targetSeq)
    && typeof retry.provider === 'string' && retry.provider.length > 0
    && typeof retry.model === 'string' && retry.model.length > 0
    && Number.isInteger(retry.plan?.level) && retry.plan.level >= 1 && retry.plan.level <= MAX_RECOVERY_LEVELS
    && Number.isSafeInteger(retry.plan.maxTokens) && retry.plan.maxTokens > 0
    && (retry.plan.chunkBudget === null || (Number.isSafeInteger(retry.plan.chunkBudget) && retry.plan.chunkBudget > 0))) {
    result.retry = {
      targetTurn: retry.targetTurn,
      targetSeq: retry.targetSeq,
      historyDigest: retry.historyDigest,
      plan: { level: retry.plan.level, maxTokens: retry.plan.maxTokens, chunkBudget: retry.plan.chunkBudget },
      exhausted: retry.exhausted === true,
      provider: retry.provider,
      model: retry.model,
    }
  }
  const last = raw.last
  if (last && typeof last === 'object'
    && Number.isInteger(last.targetSeq) && Number.isInteger(last.targetTurn)
    && isTurnEndFor(events, last.targetSeq, last.targetTurn)
    && COMPRESSION_STATUSES.has(last.status)) {
    result.last = {
      targetTurn: last.targetTurn,
      targetSeq: last.targetSeq,
      reason: COMPRESSION_REASONS.has(last.reason) ? last.reason : null,
      status: last.status,
      errorCode: last.status === 'failed' ? errorCodeOrNull(last.errorCode) : null,
      attempts: countOrNull(last.attempts),
      maxTokens: countOrNull(last.maxTokens),
      inputChars: countOrNull(last.inputChars),
      chunkCount: countOrNull(last.chunkCount),
      level: countOrNull(last.level),
      coveredThroughTurn: state.memory?.coversThroughTurn ?? null,
      coveredThroughSeq: state.memory?.coversThroughSeq ?? null,
      updatedAt: Number.isFinite(last.updatedAt) ? last.updatedAt : Date.now(),
    }
  }
  return result
}

/**
 * Keep only sidecar fields whose anchor still exists in the current raw log.
 * This is what makes local rewind and stale files safe: a memory anchored past
 * the current log (or on a different event) is ignored rather than replayed.
 */
export function normalizeState(raw, sessionId, events, openRound = null) {
  const state = emptyState(sessionId)
  if (!raw || typeof raw !== 'object' || raw.schema !== 1) return state

  const memory = raw.memory
  if (memory && typeof memory === 'object'
    && typeof memory.summary === 'string' && memory.summary.trim().length > 0
    && Number.isInteger(memory.coversThroughSeq) && Number.isInteger(memory.coversThroughTurn)
    && typeof memory.historyDigest === 'string'
    && memory.historyDigest === historyDigestFor(events, memory.coversThroughSeq)
    && isTurnEndFor(events, memory.coversThroughSeq, memory.coversThroughTurn)) {
    state.memory = {
      coversThroughTurn: memory.coversThroughTurn,
      coversThroughSeq: memory.coversThroughSeq,
      summary: collapseDuplicatedSummary(memory.summary),
      historyDigest: memory.historyDigest,
      updatedAt: Number.isFinite(memory.updatedAt) ? memory.updatedAt : Date.now(),
      generator: memory.generator && typeof memory.generator === 'object'
        ? { provider: String(memory.generator.provider ?? ''), model: String(memory.generator.model ?? '') }
        : { provider: '', model: '' },
    }
  }

  const archive = raw.archive
  if (archive && typeof archive === 'object'
    && Number.isInteger(archive.throughSeq) && Number.isInteger(archive.throughTurn)
    && typeof archive.historyDigest === 'string'
    && archive.historyDigest === historyDigestFor(events, archive.throughSeq)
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
  state.compression = normalizeCompression(raw.compression, events, state)
  return state
}

export function makeController({ agent, session, store, config, logger, state }) {
  const ctl = {
    agent,
    session,
    store,
    config,
    logger,
    state,
    disposed: false,
    lock: Promise.resolve(),
    originalDerive: null,
    hadOwnDerive: false,
    originalOwnDerive: undefined,
    patchedDerive: null,
    worker: {
      running: null,
      queue: [],
      current: null,
      abort: null,
      lastError: null,
      lastFailureAt: 0,
    },
    async mutate(fn) {
      const run = ctl.lock.catch(() => {}).then(async () => {
        if (ctl.disposed) return { changed: false, state: ctl.state, skipped: 'disposed' }
        const proposed = await fn(ctl.state)
        if (proposed === ctl.state) return { changed: false, state: ctl.state }
        await store.save(session.id, proposed)
        ctl.state = proposed
        return { changed: true, state: proposed }
      })
      ctl.lock = run.catch(() => {})
      return run
    },
    patchDeriveMessages() {
      ctl.hadOwnDerive = Object.hasOwn(session, 'deriveMessages')
      ctl.originalOwnDerive = ctl.hadOwnDerive ? Object.getOwnPropertyDescriptor(session, 'deriveMessages') : undefined
      ctl.originalDerive = session.deriveMessages.bind(session)
      ctl.patchedDerive = function slimDeriveMessages() {
        // Another plugin may have wrapped this method after us. If it kept a
        // reference to the Slim wrapper, a later preset switch must still make
        // that stale reference fall back to the native derivation.
        if (ctl.disposed) return ctl.originalDerive()
        try {
          const events = session.snapshotEvents()
          const projectedBySeq = new Map()
          for (const seq of session.surface.nodes) {
            const event = events[seq]
            if (!event) continue
            if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') continue
            const message = session.deriveEventMessage(event)
            if (message) projectedBySeq.set(seq, message)
          }
          return buildSlimMessages({
            events,
            state: ctl.state,
            surfaceNodes: session.surface.nodes,
            projectedBySeq,
            sessionId: session.id,
            programToolName: config.programToolName,
          })
        } catch (error) {
          ctl.logger.warn(`dsh-slim: context derivation failed for ${session.id}; using native context for this request: ${String(error)}`)
          return ctl.originalDerive().filter(message => message.source?.kind !== 'time-context')
        }
      }
      Object.defineProperty(session, 'deriveMessages', {
        configurable: true,
        writable: true,
        value: ctl.patchedDerive,
      })
    },
    unpatchDeriveMessages() {
      if (session.deriveMessages === ctl.patchedDerive) {
        if (ctl.hadOwnDerive && ctl.originalOwnDerive) {
          Object.defineProperty(session, 'deriveMessages', ctl.originalOwnDerive)
        } else {
          delete session.deriveMessages
        }
      }
    },
  }
  return ctl
}
