// opencode-essence: Essence (Slim) for OpenCode V2 — agentless switch mode.
//
// Port of the dsh-essence plugin for DeepSeek Harness. Mapping:
//   DSH presets                       -> no OpenCode agents: a per-session
//                                          on/off switch gate (default on for
//                                          top-level sessions, ordinary
//                                          subagents always skipped); the
//                                          policy text is pushed in the
//                                          "context" hook while enabled
//   DSH request-view buildSlimMessages -> session "context" hook rewriting
//                                          event.messages (provider format)
//   DSH turn/end events               -> session.execution.* events +
//                                          stored idle outcomes (binary:
//                                          completed vs abnormal)
//   DSH ctx.llm.stream compression    -> ctx.session.generate (transient,
//                                          system prompt set via "generate" hook;
//                                          model + thinking variant follow the
//                                          session, never overridden here)
//   DSH sidecar JSON store            -> ctx.storage per-session keys
//   DSH read_chat_turn/read_tool_call -> ctx.tool.transform tools backed by
//                                          an archive observed in the context hook
//   DSH /compact desktop ruler        -> plugin commands `/essence on|off`
//                                          and `/essence-compact`
//                                          (`list`, `2-5`, `1-3, 6-8`, `all`)
//                                          + native compaction hook takeover.

import { appendFileSync } from 'node:fs'
import { Plugin } from '@opencode/plugin'
import {
  buildActiveCompactionSystemPrompt,
  buildCompressionSystemPrompt,
  buildCompressionUserPrompt,
  buildEssencePolicyText,
  buildFullCompactionUserPrompt,
  buildRangeCompactionUserPrompt,
  extractSection,
} from './prompts.js'
import {
  applyCompactionCommit,
  applyGenerateShape,
  autoEligibleUnits,
  buildCompressionMaterial,
  captureRangeSegmentSnapshot,
  classifyCompressionFailure,
  contiguousTurnRanges,
  DEFAULT_HISTORY_MAX_CHARS,
  DEFAULT_HISTORY_MAX_TURNS,
  deferredTurnSet,
  detectRevertKeepThroughTurn,
  dialogueForTurns,
  ESSENCE_NOTIFICATION_PREFIX,
  findDriftingSegment,
  forkSessionSnapshot,
  generateModeOrder,
  hasDigestDrift,
  isContextOverflowError,
  isNonTurnUserMessage,
  isRuntimeActive,
  isToolFormatOnlyDiff,
  isTransientGenerateError,
  keepOnlyPromptMessage,
  latestClosedTurn,
  lruGet,
  lruSet,
  matchGenerateToken,
  maxCompletedTurn,
  needsStoredRevertCheck,
  normalizeGenerateMode,
  parseGeneratePurpose,
  providerTurnRecord,
  rangeDigestOf,
  reconcileStaleDigests,
  rollbackSessionSnapshot,
  segmentProviderTurns,
  segmentStoredTurns,
  shouldClearExhausted,
  slimProviderMessages,
  storedTurnRecord,
  trimHistoryTurns,
  turnMessagesSignature,
  turnRecordDigest,
  turnRecordsEqual,
  validateStoredArchive,
  validateStoredState,
} from './turns.js'
import {
  isSameDirectory,
  parseEssenceCompactArg,
  parseEssenceSwitchArg,
  resolveGateState,
} from './gate.js'
import {
  formatCompactTurnList,
  formatSearchResults,
  formatToolCall,
  formatTurnList,
  formatTurnOverview,
  formatTurnToolCatalog,
} from './history.js'

const OWN_TOOL_NAMES = ['read_chat_turn', 'read_tool_call']
const MAX_RUNTIMES = 64
const MAX_GATE_CACHE = 256
const MAX_SESSION_DIR_CACHE = 256
const MAX_STAGED_REVERTS = 256

function unwrap(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object' && 'data' in value) return value.data
  return value
}

function nonNegativeInt(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export default Plugin.define({
  id: 'opencode-essence',
  async setup(ctx) {
    const options = ctx.options ?? {}
    const debugLogPath = typeof options.debugLog === 'string' && options.debugLog ? options.debugLog : null

    const log = (message, extra) => {
      const line = `[opencode-essence] ${message}${extra ? ' ' + (typeof extra === 'string' ? extra : safeStringify(extra)) : ''}`
      console.error(line)
      if (debugLogPath) {
        try { appendFileSync(debugLogPath, line + '\n') } catch { /* ignore */ }
      }
    }
    function safeStringify(value) {
      try { return JSON.stringify(value)?.slice(0, 500) ?? '' } catch { return String(value) }
    }

    function positiveIntOption(name, value, fallback) {
      if (value === undefined) return fallback
      if (Number.isInteger(value) && value >= 1) return value
      log(`invalid option ${name}; falling back to default`, `got=${safeStringify(value)} default=${fallback}`)
      return fallback
    }

    const autoCompress = options.autoCompress !== false
    // Despite the historical option name, the delay counts closed
    // compression units (DSH semantics), not individual turns.
    const delayUnits = nonNegativeInt(options.compressionDelayTurns, 0)
    const waitMs = Math.min(nonNegativeInt(options.compressionWaitMs, 300000), 2147483647)
    const retries = nonNegativeInt(options.compressionRetries, 1)
    const historyMaxChars = positiveIntOption('compressionHistoryMaxChars', options.compressionHistoryMaxChars, DEFAULT_HISTORY_MAX_CHARS)
    const historyMaxTurns = positiveIntOption('compressionHistoryMaxTurns', options.compressionHistoryMaxTurns, DEFAULT_HISTORY_MAX_TURNS)
    // NOTE: compression model and thinking strength always follow the
    // session's current model/variant (measured on v2.7.0: `generate`
    // resolves the session model+variant by itself). The former
    // `compressionReasoningEffort` option is deliberately ignored.

    const stateKey = (sessionId) => `essence:v1:${sessionId}:state`
    const archiveKey = (sessionId) => `essence:v1:${sessionId}:archive`
    const switchKey = (sessionId) => `essence:v1:${sessionId}:switch`

    const ownDirectory = ctx.location?.directory ?? ctx.location?.project?.directory ?? null
    const runtimes = new Map()
    const loadingRuntimes = new Map()
    const gateCache = new Map()
    const sessionDirCache = new Map()
    const stagedReverts = new Map()

    async function storageGet(key) {
      return await ctx.storage.get(key)
    }
    async function storageSet(key, value) {
      // Write failures must propagate: callers either roll back their
      // in-memory commit or (background paths) isolate the error, so a
      // failed persist never leaves memory claiming state storage lacks.
      try {
        await ctx.storage.set(key, value)
      } catch (error) {
        log('storage set failed', `${key}: ${error?.message ?? error}`)
        throw error
      }
    }

    async function loadRuntime(sessionId) {
      const cached = lruGet(runtimes, sessionId)
      if (cached) return cached
      // Dedupe concurrent loads: without this, two parallel callers would
      // each build a runtime from the same stored snapshot and the later
      // writer would silently overwrite the other's state.
      const inflight = loadingRuntimes.get(sessionId)
      if (inflight) return inflight
      const promise = (async () => {
        const [savedState, savedArchive] = await Promise.all([storageGet(stateKey(sessionId)), storageGet(archiveKey(sessionId))])
        const state = validateStoredState(savedState, sessionId)
        const archive = validateStoredArchive(savedArchive, sessionId)
        const runtime = {
          sessionId,
          state,
          archive,
          generateMode: normalizeGenerateMode(state.generateMode),
          queue: Promise.resolve(),
          pendingTasks: 0,
          nextTaskId: 0,
          activeTaskId: null,
          stalledTaskId: null,
          queuedEvaluate: null,
          waitedUserId: null,
          purposes: [],
          turnObsCache: new Map(),
        }
        lruSet(runtimes, sessionId, runtime, MAX_RUNTIMES, isRuntimeActive)
        return runtime
      })()
      loadingRuntimes.set(sessionId, promise)
      try {
        return await promise
      } finally {
        loadingRuntimes.delete(sessionId)
      }
    }

    const saveState = (runtime) => storageSet(stateKey(runtime.sessionId), runtime.state)
    const saveArchive = (runtime) => storageSet(archiveKey(runtime.sessionId), runtime.archive)

    function applyRollback(runtime, keepThroughTurn, reason) {
      const res = rollbackSessionSnapshot(runtime.state, runtime.archive, keepThroughTurn)
      if (!res.rolledBack) return false
      runtime.state = res.state
      runtime.archive = res.archive
      for (const turn of [...runtime.turnObsCache.keys()]) {
        if (turn > res.keepThroughTurn) runtime.turnObsCache.delete(turn)
      }
      runtime.waitedUserId = null
      log('revert rollback', `${runtime.sessionId} reason=${reason} from=${res.previousMaxTurn} to=${res.keepThroughTurn} nextTurn=${runtime.state.nextTurn}`)
      return true
    }

    function runReconcileDigests(runtime) {
      const res = reconcileStaleDigests(runtime.state, runtime.archive)
      if (!res.changed) return false
      runtime.state = res.state
      log('stale digest reconciled', `${runtime.sessionId} droppedMemory=${res.droppedMemory} droppedSummaries=[${res.droppedSummaryIds.join(',')}] coversThrough=${runtime.state.coversThroughTurn}`)
      return true
    }

    async function detectAndApplyRevert(runtime, messages, reason) {
      let storedMessages = null
      if (needsStoredRevertCheck(runtime.state, runtime.archive, messages)) {
        try {
          const raw = unwrap(await ctx.session.context({ sessionID: runtime.sessionId }))
          if (!Array.isArray(raw)) return false
          storedMessages = raw
        } catch {
          return false
        }
      }
      const keepThrough = detectRevertKeepThroughTurn(runtime.state, runtime.archive, { messages, storedMessages })
      if (keepThrough === null) return false
      const rolled = applyRollback(runtime, keepThrough, reason)
      if (rolled) stagedReverts.delete(runtime.sessionId)
      return rolled
    }

    async function refreshStagedRevert(sessionId) {
      try {
        const info = unwrap(await ctx.session.get({ sessionID: sessionId }))
        if (info?.revert?.messageID) {
          lruSet(stagedReverts, sessionId, info.revert, MAX_STAGED_REVERTS)
          return true
        }
        if (info && typeof info === 'object') {
          stagedReverts.delete(sessionId)
          return false
        }
      } catch {
        // Fall back to the cached staged-revert map when session lookup fails.
      }
      return stagedReverts.has(sessionId)
    }

    function assignTurn(runtime, userId) {
      if (!userId) return null
      const existing = runtime.state.turnByUserId[userId]
      if (existing) return existing
      const turn = runtime.state.nextTurn
      runtime.state.nextTurn += 1
      runtime.state.turnByUserId[userId] = turn
      return turn
    }

    const statusOf = (runtime, turn) => runtime.state.turnStatus[turn]

    function sortedArchiveTurns(runtime) {
      return Object.keys(runtime.archive.turns)
        .map(Number)
        .filter(Number.isInteger)
        .sort((a, b) => a - b)
        .map((turn) => ({ turn, record: runtime.archive.turns[turn] }))
    }

    function summaryCovering(runtime, turn) {
      return runtime.state.summaries.find((s) => turn >= s.startTurn && turn <= s.endTurn) ?? null
    }

    /**
     * Observe a provider-message snapshot: rebuild archive records for the
     * turns present and refresh per-turn digests. Turns already compacted
     * away by OpenCode stay in the archive (that is how history lookup keeps
     * working after native compaction).
     */
    function observe(runtime, messages) {
      let archiveChanged = false
      let stateChanged = false
      const trackAssign = (userId) => {
        if (!userId) return null
        const existed = Object.prototype.hasOwnProperty.call(runtime.state.turnByUserId, userId)
        const turn = assignTurn(runtime, userId)
        if (!existed && turn !== null) stateChanged = true
        return turn
      }
      for (const local of segmentProviderTurns(messages)) {
        let global = local.firstUserId ? trackAssign(local.firstUserId) : null
        for (const message of local.messages) {
          // Synthetic notices (Essence command confirmations, host fork
          // notices) never consume a turn number or enter the archive.
          if (message?.role === 'user' && message.id && !isNonTurnUserMessage(message)) {
            const assigned = trackAssign(message.id)
            if (global === null) global = assigned
            else if (assigned !== global) {
              runtime.state.turnByUserId[message.id] = global
              stateChanged = true
            }
          }
        }
        if (global === null) continue
        const sig = turnMessagesSignature(local.messages)
        const previous = runtime.archive.turns[global]
        const cached = runtime.turnObsCache.get(global)
        if (cached && cached.sig === sig && cached.recordRef === previous && cached.digest === runtime.state.turnDigests[global]) {
          continue
        }
        const record = providerTurnRecord(local.messages)
        // Closed turns already archived from stored history must not be
        // overwritten by provider/stored tool-result formatting drift, which
        // would ping-pong `reconcileStaleDigests()` and wipe memory. Real
        // structural changes (e.g. new subagent `<background-result>`, extra
        // assistant replies, new tool calls, or text/input edits) still apply.
        const isClosed = Boolean(runtime.state.turnStatus[global])
        if (isClosed && previous && runtime.state.turnDigests[global] && isToolFormatOnlyDiff(previous, record)) {
          runtime.turnObsCache.set(global, {
            sig,
            recordRef: previous,
            digest: runtime.state.turnDigests[global],
          })
          continue
        }
        if (!previous || !turnRecordsEqual(previous, record)) {
          runtime.archive.turns[global] = record
          archiveChanged = true
        }
        const digest = turnRecordDigest(record)
        if (runtime.state.turnDigests[global] !== digest) {
          runtime.state.turnDigests[global] = digest
          stateChanged = true
        }
        runtime.turnObsCache.set(global, {
          sig,
          recordRef: runtime.archive.turns[global],
          digest,
        })
      }
      return { archiveChanged, stateChanged }
    }

    async function refineStatuses(runtime) {
      let stored
      try {
        stored = unwrap(await ctx.session.context({ sessionID: runtime.sessionId }))
      } catch {
        return
      }
      if (!Array.isArray(stored)) return
      // Snapshot before any mutation (rollback replaces state/archive,
      // the loop below mutates them in place): if the persist at the end
      // fails, restore both so memory never diverges from storage.
      const prevState = structuredClone(runtime.state)
      const prevArchive = structuredClone(runtime.archive)
      let stateChanged = false
      let archiveChanged = false
      const revertTarget = detectRevertKeepThroughTurn(runtime.state, runtime.archive, { storedMessages: stored })
      if (revertTarget !== null && applyRollback(runtime, revertTarget, 'refineStatuses')) {
        archiveChanged = true
        stateChanged = true
      }
      const trackAssign = (userId) => {
        if (!userId) return null
        const existed = Object.prototype.hasOwnProperty.call(runtime.state.turnByUserId, userId)
        const turn = assignTurn(runtime, userId)
        if (!existed && turn !== null) stateChanged = true
        return turn
      }
      for (const turn of segmentStoredTurns(stored, trackAssign)) {
        if (turn.closed && turn.status && runtime.state.turnStatus[turn.turn] !== turn.status) {
          runtime.state.turnStatus[turn.turn] = turn.status
          stateChanged = true
        }
        if (turn.closed && Number.isInteger(turn.turn)) {
          const record = storedTurnRecord(turn.infos)
          const hasContent = record.userTexts.length > 0
            || record.assistantTexts.length > 0
            || record.toolCalls.length > 0
          if (!hasContent) continue
          const previous = runtime.archive.turns[turn.turn]
          if (!previous || !turnRecordsEqual(previous, record)) {
            runtime.archive.turns[turn.turn] = record
            archiveChanged = true
            runtime.turnObsCache.delete(turn.turn)
          }
          const digest = turnRecordDigest(record)
          if (runtime.state.turnDigests[turn.turn] !== digest) {
            runtime.state.turnDigests[turn.turn] = digest
            stateChanged = true
            runtime.turnObsCache.delete(turn.turn)
          }
        }
      }
      if (runReconcileDigests(runtime)) stateChanged = true
      const writes = []
      if (archiveChanged) writes.push(saveArchive(runtime))
      if (stateChanged) writes.push(saveState(runtime))
      if (writes.length > 0) {
        try {
          await Promise.all(writes)
        } catch (error) {
          runtime.state = prevState
          runtime.archive = prevArchive
          throw error
        }
      }
    }

    // --- switch gate ---------------------------------------------------------
    // Classification (parentID/fork) plus the stored per-session switch,
    // cached per session. Invalidated on /essence toggles and on
    // session.agent.selected / session.model.selected events. A failed
    // lookup is never cached: callers treat null as "not enabled this
    // once" and the next request retries the lookup.
    async function resolveGate(sessionId) {
      const cached = lruGet(gateCache, sessionId)
      if (cached) return cached
      try {
        const [info, storedSwitch] = await Promise.all([
          ctx.session.get({ sessionID: sessionId }).then(unwrap),
          storageGet(switchKey(sessionId)),
        ])
        const gate = resolveGateState(info, storedSwitch)
        if (!gate) return null // transient failure: do not cache
        const dir = info?.location?.directory ?? info?.directory ?? null
        if (dir) lruSet(sessionDirCache, sessionId, dir, MAX_SESSION_DIR_CACHE)
        lruSet(gateCache, sessionId, gate, MAX_GATE_CACHE)
        return gate
      } catch (error) {
        log('resolveGate failed; skipping without caching', `${sessionId}: ${error?.message ?? error}`)
        return null // do not cache failures, or one transient error disables the session forever
      }
    }

    function invalidateGate(sessionId) {
      if (sessionId) {
        gateCache.delete(sessionId)
        sessionDirCache.delete(sessionId)
      }
    }

    const isEnabledGate = (gate) => gate !== null && gate.kind === 'top' && gate.enabled

    // Command confirmations: synthetic message queued for the next turn
    // (resume:false). Failures go through `throw` instead (see commands).
    async function notify(sessionId, text) {
      try {
        await ctx.session.synthetic({
          sessionID: sessionId,
          text: `${ESSENCE_NOTIFICATION_PREFIX} ${text}`,
          description: 'Essence',
          resume: false,
        })
      } catch (error) {
        log('synthetic notify failed', `${sessionId}: ${error?.message ?? error}`)
      }
    }

    // --- compression model calls -------------------------------------------
    // ctx.session.generate is transient and tool-free by default config;
    // the generate hook below swaps in the compression system prompt and
    // removes tools when a purpose token is queued for the session.

    // NOTE (verified against OpenCode v2.7.0 with forced truncation): the
    // generate result is exactly { text, tokens, cost } — the host exposes
    // no finish/finishReason field, so an output cut off at the token cap
    // cannot be detected here. Only the format check in the callers
    // applies; see the README limitations.
    async function generateWithPurpose(runtime, basePurpose, prompt) {
      // Three request shapes, learned per runtime (strict -> minimal -> append):
      //  - strict:  compression system prompt replaces the session system,
      //             no tools (DSH-faithful shape for ordinary providers).
      //  - minimal: multi-line `<env>` header + compression system prompt,
      //             single empty-schema `read` stub tool. Passes OpenCode's
      //             free gateway validation without the 27K host system prompt.
      //  - append:  compression prompt appended to the normal system prompt,
      //             all tools kept (final fallback).
      const order = generateModeOrder(basePurpose, runtime.generateMode)
      let lastError = null
      let shapeRejected = false
      for (const purpose of order) {
        const { mode } = parseGeneratePurpose(purpose)
        const token = { purpose, prompt }
        runtime.purposes.push(token)
        try {
          const result = await ctx.session.generate({ sessionID: runtime.sessionId, prompt })
          if (runtime.generateMode !== mode) {
            const prevRuntimeMode = runtime.generateMode
            const prevStateMode = runtime.state.generateMode
            runtime.generateMode = mode
            runtime.state.generateMode = mode
            try {
              await saveState(runtime)
            } catch (error) {
              // Persisting the learned shape is best-effort: the generated
              // text is still usable. Restore the old mode and continue
              // instead of misclassifying this as a shape rejection.
              runtime.generateMode = prevRuntimeMode
              runtime.state.generateMode = prevStateMode
              log('generate mode save failed; keeping previous mode', `${runtime.sessionId}: ${error?.message ?? error}`)
            }
          }
          return result?.text ?? ''
        } catch (error) {
          if (isContextOverflowError(error)) {
            if (error && typeof error === 'object' && !error.category) {
              error.category = 'context_overflow'
            }
            throw error
          }
          if (isTransientGenerateError(error)) {
            if (debugLogPath) {
              log('generate transient failure; skipping shape fallback', `${runtime.sessionId} ${purpose}: ${error?.message ?? error}`)
            }
            throw error
          }
          lastError = error
          if (mode !== 'append') {
            shapeRejected = true
            runtime.state.lastShapeRejection = {
              message: String(error?.message ?? error),
              purpose,
              category: 'shape_rejected',
              at: Date.now(),
            }
            const nextMode = mode === 'strict' ? 'minimal' : 'append'
            log(`compression shape_rejected; trying ${nextMode} fallback`, `${runtime.sessionId} ${purpose}: ${error?.message ?? error}`)
          } else if (debugLogPath) {
            log('generate failed', `${purpose}: ${error?.message ?? error}`)
          }
        } finally {
          const index = runtime.purposes.indexOf(token)
          if (index >= 0) runtime.purposes.splice(index, 1)
        }
      }
      if (shapeRejected && lastError && typeof lastError === 'object' && !lastError.category) {
        lastError.category = 'shape_rejected'
      }
      throw lastError ?? new Error('generate failed')
    }

    async function compressUnit(runtime, uncoveredTurns) {
      const records = uncoveredTurns.map((turn) => ({ turn, record: runtime.archive.turns[turn] })).filter((r) => r.record)
      if (records.length === 0) throw new Error('no archived records to compress')
      const throughTurn = records.at(-1).turn
      // Snapshot the whole digest chain the commit will vouch for, so the
      // post-generation check compares against the *current* state (a
      // concurrent observe() may have refreshed digests meanwhile).
      const digestsAtBuild = {}
      for (const [key, digest] of Object.entries(runtime.state.turnDigests)) {
        if (Number(key) <= throughTurn) digestsAtBuild[key] = digest
      }
      // Members of a closed unit necessarily ended; an unknown end status
      // inside one is abnormal, never "in progress".
      const statusFn = (turn) => statusOf(runtime, turn) ?? 'abnormal'
      const material = buildCompressionMaterial(records, statusFn, { delimited: true }).join('\n')
      const startTurn = records[0].turn
      const historyTurns = sortedArchiveTurns(runtime).filter(
        ({ turn }) => turn < throughTurn && !uncoveredTurns.includes(turn) && !summaryCovering(runtime, turn),
      )
      const trimmed = trimHistoryTurns(historyTurns, {
        maxChars: historyMaxChars,
        maxTurns: historyMaxTurns,
      })
      if (debugLogPath || trimmed.droppedTurns.length > 0) {
        log('compression history budget', `${runtime.sessionId} kept=${trimmed.keptTurns.length}/${trimmed.totalTurns} dropped=[${trimmed.droppedTurns.join(',')}] chars=${trimmed.chars}/${trimmed.totalChars} budget=${historyMaxChars}/${historyMaxTurns}`)
      }
      const userPrompt = buildCompressionUserPrompt({
        historySummaries: runtime.state.summaries.filter((s) => s.endTurn < throughTurn),
        history: trimmed.text,
        previousMemory: runtime.state.memory?.summary ?? null,
        records: material,
        startTurn,
        endTurn: throughTurn,
      })
      if (debugLogPath) log('compression generate start', `${runtime.sessionId} turns=${records.map((r) => r.turn).join(',')} promptChars=${userPrompt.length}`)
      const text = await generateWithPurpose(runtime, 'compression', userPrompt)
      if (debugLogPath) log('compression generate done', `${runtime.sessionId} chars=${text.length}`)
      const summary = extractSection(text, '## Memory')
      if (!summary) {
        throw Object.assign(new Error('compression output did not start with ## Memory'), { code: 'BAD_FORMAT' })
      }
      if (hasDigestDrift(digestsAtBuild, runtime.state.turnDigests, throughTurn)) {
        throw Object.assign(new Error('history changed during compression'), { code: 'HISTORY_CHANGED' })
      }
      const chainTurns = sortedArchiveTurns(runtime).map(({ turn }) => turn).filter((t) => t <= throughTurn)
      const prevState = structuredClone(runtime.state)
      runtime.state.memory = {
        summary,
        coversThroughTurn: throughTurn,
        digest: rangeDigestOf(runtime.state.turnDigests, chainTurns),
        updatedAt: Date.now(),
      }
      runtime.state.coversThroughTurn = Math.max(runtime.state.coversThroughTurn, throughTurn)
      runtime.state.lastError = null
      runtime.state.exhaustedThrough = null
      runtime.state.exhaustedAfterTurn = null
      try {
        await saveState(runtime)
      } catch (error) {
        runtime.state = prevState
        throw error
      }
    }

    async function evaluate(runtime) {
      if (!autoCompress) return
      if (await refreshStagedRevert(runtime.sessionId)) {
        if (debugLogPath) log('evaluate skipped (staged revert)', runtime.sessionId)
        return
      }
      if (debugLogPath) log('evaluate start', runtime.sessionId)
      await refineStatuses(runtime)
      if (debugLogPath) {
        log('evaluate statuses', sortedArchiveTurns(runtime).map(({ turn }) => `${turn}:${statusOf(runtime, turn) ?? 'open'}`).join(' '))
      }
      const turns = sortedArchiveTurns(runtime).map(({ turn }) => ({ turn, status: statusOf(runtime, turn) }))
      const snapshotBackoff = () => ({
        lastError: structuredClone(runtime.state.lastError),
        exhaustedThrough: runtime.state.exhaustedThrough,
        exhaustedAfterTurn: runtime.state.exhaustedAfterTurn,
      })
      let committedBackoff = snapshotBackoff()
      if (shouldClearExhausted(runtime.state, turns)) {
        log('compression backoff cleared on new completed turn', `${runtime.sessionId} prevUnitEnd=${runtime.state.exhaustedThrough} afterTurn=${runtime.state.exhaustedAfterTurn} maxCompleted=${maxCompletedTurn(turns)}`)
        runtime.state.exhaustedThrough = null
        runtime.state.exhaustedAfterTurn = null
      }
      const due = autoEligibleUnits(turns, delayUnits)
      for (const unit of due) {
        const uncovered = unit.turns.filter((turn) => turn > runtime.state.coversThroughTurn && !summaryCovering(runtime, turn))
        if (uncovered.length === 0) continue
        if (runtime.state.exhaustedThrough === unit.endTurn) break
        let lastError = null
        let ok = false
        let attempts = 0
        for (let attempt = 0; attempt <= retries && !ok; attempt += 1) {
          attempts += 1
          try {
            await compressUnit(runtime, uncovered)
            ok = true
          } catch (error) {
            lastError = error
            const category = classifyCompressionFailure(error)
            log('compression attempt failed', `${runtime.sessionId} category=${category} turns=${uncovered.join(',')} attempt=${attempts}: ${error?.message ?? error}`)
            if (isContextOverflowError(error)) break
          }
        }
        if (ok) {
          committedBackoff = snapshotBackoff()
          continue
        }
        const category = classifyCompressionFailure(lastError)
        // compressUnit may have replaced runtime.state when rolling back
        // a failed commit, so mark backoff on the current object.
        const curState = runtime.state
        const prevAttempts = curState.lastError && curState.lastError.throughTurn === unit.endTurn
          ? (curState.lastError.attempts ?? 0)
          : 0
        curState.lastError = {
          message: String(lastError?.message ?? lastError),
          category,
          throughTurn: unit.endTurn,
          affectedTurns: [...uncovered],
          attempts: prevAttempts + attempts,
          at: Date.now(),
        }
        curState.exhaustedThrough = unit.endTurn
        curState.exhaustedAfterTurn = maxCompletedTurn(turns)
        try {
          await saveState(runtime)
        } catch (error) {
          // Backoff marking is in-memory only until persisted; revert only
          // the uncommitted backoff fields so earlier persisted units,
          // learned generateMode, and concurrent observe() writes stay intact.
          runtime.state.lastError = committedBackoff.lastError
          runtime.state.exhaustedThrough = committedBackoff.exhaustedThrough
          runtime.state.exhaustedAfterTurn = committedBackoff.exhaustedAfterTurn
          throw error
        }
        log('compression exhausted', `${runtime.sessionId} category=${category} unitEnd=${unit.endTurn} turns=${uncovered.join(',')} attempts=${curState.lastError.attempts} afterTurn=${curState.exhaustedAfterTurn} kept=old_memory_and_originals err=${curState.lastError.message}`)
        break
      }
    }

    // All state-mutating work for a session (auto compression, the
    // essence-compact command, native compaction takeover) runs through
    // this per-session queue, so concurrent triggers cannot interleave
    // state writes or the generate-purpose token queue.
    function isQueueStalled(runtime) {
      return runtime.stalledTaskId !== null && runtime.stalledTaskId === runtime.activeTaskId
    }

    function enqueueTask(runtime, task) {
      const taskId = ++runtime.nextTaskId
      runtime.pendingTasks += 1
      const result = runtime.queue.then(async () => {
        runtime.activeTaskId = taskId
        try {
          return await task()
        } finally {
          if (runtime.activeTaskId === taskId) runtime.activeTaskId = null
          if (runtime.stalledTaskId === taskId) runtime.stalledTaskId = null
          runtime.pendingTasks = Math.max(0, runtime.pendingTasks - 1)
        }
      })
      runtime.queue = result.catch(() => {})
      return result
    }

    function scheduleEvaluate(runtime) {
      if (runtime.queuedEvaluate) return runtime.queuedEvaluate
      if (isQueueStalled(runtime)) return runtime.queue
      const task = enqueueTask(runtime, async () => {
        if (runtime.queuedEvaluate === task) runtime.queuedEvaluate = null
        try {
          await evaluate(runtime)
        } catch (error) {
          log('evaluate failed', `${runtime.sessionId}: ${error?.message ?? error}`)
        }
      })
      runtime.queuedEvaluate = task
      return task
    }

    async function waitForPending(runtime) {
      if (waitMs <= 0) return
      if (isQueueStalled(runtime)) return
      const pending = runtime.queue
      let settled = false
      let timer = null
      await Promise.race([
        pending.catch(() => {}).then(() => { settled = true }),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            if (!settled && runtime.activeTaskId !== null) {
              runtime.stalledTaskId = runtime.activeTaskId
            }
            resolve()
          }, waitMs)
        }),
      ])
      if (timer !== null) clearTimeout(timer)
    }

    // --- active compaction (full & partial ranges) --------------------------

    async function generateFullSummary(runtime) {
      const digestsAtBuild = { ...runtime.state.turnDigests }
      const turns = sortedArchiveTurns(runtime)
      const throughTurn = latestClosedTurn(turns, (turn) => statusOf(runtime, turn))
      if (!throughTurn) {
        throw Object.assign(new Error('no closed turns to compact'), { code: 'NO_CLOSED_TURNS' })
      }
      const byTurn = new Map(turns.map(({ turn, record }) => [turn, record]))
      const statusFn = (turn) => statusOf(runtime, turn) ?? 'abnormal'
      const items = []
      for (const summary of runtime.state.summaries) {
        items.push({ kind: 'summary', startTurn: summary.startTurn, endTurn: summary.endTurn, summary: summary.summary, text: summary.summary, generation: summary.generation })
      }
      const dialogueTurns = turns.filter(({ turn }) => turn <= runtime.state.coversThroughTurn && turn <= throughTurn && !summaryCovering(runtime, turn)).map(({ turn }) => turn)
      for (const range of contiguousTurnRanges(dialogueTurns)) {
        const records = []
        for (let t = range.startTurn; t <= range.endTurn; t += 1) if (byTurn.has(t)) records.push({ turn: t, record: byTurn.get(t) })
        items.push({ kind: 'dialogue', ...range, text: dialogueForTurns(records) })
      }
      const recordTurns = turns.filter(({ turn }) => turn > runtime.state.coversThroughTurn && turn <= throughTurn && !summaryCovering(runtime, turn)).map(({ turn }) => turn)
      for (const range of contiguousTurnRanges(recordTurns)) {
        const records = []
        for (let t = range.startTurn; t <= range.endTurn; t += 1) if (byTurn.has(t)) records.push({ turn: t, record: byTurn.get(t) })
        items.push({ kind: 'records', ...range, text: buildCompressionMaterial(records, statusFn, { delimited: true }).join('\n') })
      }
      items.sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)
      const userPrompt = buildFullCompactionUserPrompt({
        items,
        previousMemory: runtime.state.memory ? { summary: runtime.state.memory.summary, coversThroughTurn: runtime.state.memory.coversThroughTurn } : null,
        throughTurn,
      })
      const text = await generateWithPurpose(runtime, 'active-full', userPrompt)
      const summary = extractSection(text, '## Historical Summary')
      if (!summary) {
        throw Object.assign(new Error('active compaction output did not start with ## Historical Summary'), { code: 'BAD_FORMAT' })
      }
      return { summary, throughTurn, digestsAtBuild }
    }

    async function runFullCompaction(runtime) {
      const startedAt = Date.now()
      await refineStatuses(runtime)
      const availableThrough = latestClosedTurn(sortedArchiveTurns(runtime), (turn) => statusOf(runtime, turn))
      if (!availableThrough) {
        throw Object.assign(new Error('no closed turns to compact'), { code: 'NO_CLOSED_TURNS' })
      }
      const { summary, throughTurn, digestsAtBuild } = await generateFullSummary(runtime)
      if (hasDigestDrift(digestsAtBuild, runtime.state.turnDigests, throughTurn)) {
        throw Object.assign(new Error('history changed during active compaction'), { code: 'HISTORY_CHANGED' })
      }
      const chainTurns = sortedArchiveTurns(runtime).map(({ turn }) => turn).filter((t) => t <= throughTurn)
      const segment = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        startTurn: 1,
        endTurn: throughTurn,
        summary,
        generation: 1,
        digest: rangeDigestOf(runtime.state.turnDigests, chainTurns),
      }
      const prevState = runtime.state
      runtime.state = applyCompactionCommit(runtime.state, [segment], { mode: 'all', throughTurn })
      try {
        await saveState(runtime)
      } catch (error) {
        runtime.state = prevState
        throw error
      }
      return { throughTurn, summaryChars: summary.length, elapsedMs: Date.now() - startedAt }
    }

    async function runRangeCompaction(runtime, ranges) {
      const startedAt = Date.now()
      await refineStatuses(runtime)
      // Align with full compaction: only closed turns may be compressed.
      // An open tail turn has no recorded end status; compressing it would
      // bake a guessed 'abnormal' status into the summary material.
      const availableThrough = latestClosedTurn(sortedArchiveTurns(runtime), (turn) => statusOf(runtime, turn))
      if (!availableThrough) {
        throw Object.assign(new Error('当前没有已结束的可压缩轮次（尚无已关闭轮次）'), { code: 'NO_CLOSED_TURNS' })
      }
      const unclosedRanges = ranges.filter((range) => range.endTurn > availableThrough)
      if (unclosedRanges.length > 0) {
        const labels = unclosedRanges
          .map((range) => (range.startTurn === range.endTurn ? `${range.startTurn}` : `${range.startTurn}-${range.endTurn}`))
          .join('、')
        throw Object.assign(
          new Error(`区间 ${labels} 包含未结束的轮次，无法压缩。当前最多可压缩至第 ${availableThrough} 轮。`),
          { code: 'UNCLOSED_TURNS' },
        )
      }

      const newSegments = []
      const snapshots = []
      const replacedIds = new Set()

      for (const range of ranges) {
        const { startTurn, endTurn } = range
        // Capture one consistent synchronous snapshot of archive records and
        // digests per segment before awaiting generation so prompt material,
        // digestsAtBuild, and the committed segment digest always match.
        const snap = captureRangeSegmentSnapshot(runtime.archive.turns, runtime.state, range)
        if (!snap) {
          throw new Error(`区间 ${startTurn}-${endTurn} 内没有已归档轮次`)
        }
        for (const old of snap.overlapping) replacedIds.add(old.id)
        const isRecompact = snap.overlapping.length === 1 && snap.overlapping[0].startTurn === startTurn && snap.overlapping[0].endTurn === endTurn
        const scopeKind = isRecompact ? 'recompact-summary' : 'range'

        // Target material: overlapping summaries quoted directly; uncovered-by-summary turns
        // use dialogue if already covered by memory, or full work records otherwise.
        const items = []
        for (const s of snap.overlapping) {
          items.push({ kind: 'summary', startTurn: s.startTurn, endTurn: s.endTurn, text: s.summary, generation: s.generation })
        }
        const inOverlap = (turn) => snap.overlapping.some((s) => turn >= s.startTurn && turn <= s.endTurn)
        const dialogueNums = snap.turnsInRange.filter(({ turn }) => !inOverlap(turn) && turn <= snap.coversThroughTurn).map(({ turn }) => turn)
        for (const span of contiguousTurnRanges(dialogueNums)) {
          const recs = []
          for (let t = span.startTurn; t <= span.endTurn; t += 1) if (snap.byTurn.has(t)) recs.push({ turn: t, record: snap.byTurn.get(t) })
          items.push({ kind: 'dialogue', ...span, text: dialogueForTurns(recs) })
        }
        const recordNums = snap.turnsInRange.filter(({ turn }) => !inOverlap(turn) && turn > snap.coversThroughTurn).map(({ turn }) => turn)
        for (const span of contiguousTurnRanges(recordNums)) {
          const recs = []
          for (let t = span.startTurn; t <= span.endTurn; t += 1) if (snap.byTurn.has(t)) recs.push({ turn: t, record: snap.byTurn.get(t) })
          items.push({ kind: 'records', ...span, text: buildCompressionMaterial(recs, snap.statusOf, { delimited: true }).join('\n') })
        }
        items.sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)

        // Read-only background context: non-overlapping summaries + trimmed outside dialogue.
        const contextItems = []
        for (const s of snap.summaries) {
          if (snap.overlapping.includes(s)) continue
          contextItems.push({ kind: 'summary', startTurn: s.startTurn, endTurn: s.endTurn, text: s.summary })
        }
        const outsideTurns = snap.turns.filter(({ turn }) => {
          if (turn >= startTurn && turn <= endTurn) return false
          if (snap.summaryCovering(turn)) return false
          return true
        })
        const trimmedOutside = trimHistoryTurns(outsideTurns, {
          maxChars: historyMaxChars,
          maxTurns: historyMaxTurns,
        })
        if (trimmedOutside.keptTurns.length > 0) {
          for (const span of contiguousTurnRanges(trimmedOutside.keptTurns)) {
            const recs = []
            for (let t = span.startTurn; t <= span.endTurn; t += 1) if (snap.byTurn.has(t)) recs.push({ turn: t, record: snap.byTurn.get(t) })
            contextItems.push({ kind: 'dialogue', ...span, text: dialogueForTurns(recs) })
          }
        }
        contextItems.sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)
        if (debugLogPath || trimmedOutside.droppedTurns.length > 0) {
          log('range context budget', `${runtime.sessionId} target=${startTurn}-${endTurn} kept=${trimmedOutside.keptTurns.length}/${trimmedOutside.totalTurns} dropped=[${trimmedOutside.droppedTurns.join(',')}] chars=${trimmedOutside.chars}/${trimmedOutside.totalChars}`)
        }

        const userPrompt = buildRangeCompactionUserPrompt({
          contextItems,
          items,
          previousMemory: snap.memory ? { summary: snap.memory.summary, coversThroughTurn: snap.memory.coversThroughTurn } : null,
          startTurn,
          endTurn,
          scopeKind,
        })
        const purpose = scopeKind === 'recompact-summary' ? 'active-recompact-summary' : 'active-range'
        const text = await generateWithPurpose(runtime, purpose, userPrompt)
        const summary = extractSection(text, '## Historical Summary')
        if (!summary) {
          throw Object.assign(new Error(`range compaction output (${startTurn}-${endTurn}) did not start with ## Historical Summary`), { code: 'BAD_FORMAT' })
        }
        const generation = snap.overlapping.length > 0
          ? Math.max(...snap.overlapping.map((s) => s.generation ?? 1)) + 1
          : 1
        newSegments.push({
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          startTurn,
          endTurn,
          summary,
          generation,
          digest: rangeDigestOf(snap.digestsAtBuild, snap.chainTurns),
        })
        snapshots.push({ startTurn: snap.snapStart, endTurn: snap.snapEnd, digests: snap.digestsAtBuild })
      }

      // Atomic pre-commit verification: any segment drift rejects the entire batch.
      const drift = findDriftingSegment(snapshots, runtime.state.turnDigests)
      if (drift) {
        throw Object.assign(
          new Error(`history changed during range compaction (${drift.startTurn}-${drift.endTurn})`),
          { code: 'HISTORY_CHANGED' },
        )
      }
      const prevState = runtime.state
      runtime.state = applyCompactionCommit(runtime.state, newSegments, { mode: 'range' })
      try {
        await saveState(runtime)
      } catch (error) {
        runtime.state = prevState
        throw error
      }
      return {
        ranges: newSegments.map((s) => ({ startTurn: s.startTurn, endTurn: s.endTurn, chars: s.summary.length })),
        replacedCount: replacedIds.size,
        summaryChars: newSegments.reduce((sum, s) => sum + s.summary.length, 0),
        elapsedMs: Date.now() - startedAt,
      }
    }

    function pendingFromTurn(runtime) {
      const entries = sortedArchiveTurns(runtime)
      const lastTurn = entries.at(-1)?.turn ?? 0
      // A turn with a successor in the archive has ended somehow even when
      // its status was never refined; only the trailing turn may still be
      // in progress, and it is never "pending" for due evaluation.
      const closedish = entries
        .map(({ turn }) => turn)
        .filter((turn) => statusOf(runtime, turn) !== undefined || turn < lastTurn)
      const isCovered = (turn) => turn <= runtime.state.coversThroughTurn || summaryCovering(runtime, turn) !== null
      const deferred = deferredTurnSet(
        entries.map(({ turn }) => ({ turn, status: statusOf(runtime, turn) })),
        delayUnits,
        isCovered,
      )
      for (const turn of closedish) {
        if (isCovered(turn)) continue
        if (deferred.has(turn)) continue
        return turn
      }
      return null
    }

    // --- tools --------------------------------------------------------------
    try {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: 'read_chat_turn',
          description: 'Read archived Essence history for this session. Modes: search (keywords), list (turn directory), tools (one turn\'s call catalog), or omit mode with a turn number for the full Q&A and work overview. Returns full selected views (search snippets are bounded).',
          input: {
            type: 'object',
            properties: {
              turn: { type: 'number' },
              mode: { type: 'string', enum: ['search', 'list', 'tools', 'full'] },
              keywords: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const runtime = await loadRuntime(context.sessionID)
            const turns = sortedArchiveTurns(runtime)
            const statusFn = (turn) => statusOf(runtime, turn)
            if (input.mode === 'search') {
              return { content: formatSearchResults(turns, input.keywords ?? [], Number.isInteger(input.turn) ? input.turn : undefined) }
            }
            if (input.mode === 'list') {
              return { content: formatTurnList(turns, statusFn) }
            }
            if (!Number.isInteger(input.turn)) {
              return { content: 'read_chat_turn 需要 turn（轮号）或 mode:"list"/"search"。不知道轮号时先用 read_chat_turn({mode:"list"})。\n' }
            }
            const record = runtime.archive.turns[input.turn]
            if (!record) {
              return { content: `第 ${input.turn} 轮不存在或不在已归档记录中。先用 read_chat_turn({mode:"list"}) 查看轮次目录。\n` }
            }
            return {
              content: input.mode === 'tools'
                ? formatTurnToolCatalog(input.turn, record, statusFn)
                : formatTurnOverview(input.turn, record, statusFn),
            }
          },
        })
        editor.add({
          name: 'read_tool_call',
          description: 'Read one archived tool call from a past turn: name, status, arguments and recorded result. Use mode:"result" to read only the result.',
          input: {
            type: 'object',
            properties: {
              turn: { type: 'number' },
              call: { type: 'string' },
              mode: { type: 'string', enum: ['result', 'full'] },
            },
            required: ['turn', 'call'],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const runtime = await loadRuntime(context.sessionID)
            const record = runtime.archive.turns[input.turn]
            if (!record) return { content: `第 ${input.turn} 轮不存在或不在已归档记录中。\n` }
            const wanted = String(input.call).replace(/^\[/, '').replace(/\]$/, '').trim()
            const call = (record.toolCalls ?? []).find(
              (c) => c.seq === wanted || c.callId === wanted || String(Number(wanted)) === String(Number(c.seq)),
            )
            if (!call) return { content: `第 ${input.turn} 轮没有调用 ${wanted}。先用 read_chat_turn({turn:${input.turn}, mode:"tools"}) 查看目录。\n` }
            return { content: formatToolCall(input.turn, call, input.mode === 'result' ? 'result' : 'full') }
          },
        })
      })
    } catch (error) {
      log('tool registration failed', String(error))
    }

    // --- commands ------------------------------------------------------------
    // Output channels (measured on v2.7.0, HOST-NOTES.md §5): the executor's
    // return value is discarded by the host, so failures `throw` (the caller
    // receives a CommandExecutionError message) and confirmations go
    // through `notify()` (synthetic, resume:false, delivered next turn).
    try {
      await ctx.command.transform((editor) => {
        editor.add({
          name: 'essence',
          description: 'Essence 开关：/essence on 开启，/essence off 关闭，/essence 查看当前状态（按会话生效）',
          execute: async ({ sessionID, prompt }) => {
            const parsed = parseEssenceSwitchArg(prompt?.text ?? '')
            const gate = await resolveGate(sessionID)
            if (!gate) {
              throw new Error('Essence 状态读取失败，已跳过本次操作，请稍后重试。')
            }
            if (gate.kind !== 'top') {
              throw new Error('Essence 不在普通子代理会话中启用（子代理会话直接跳过）。')
            }
            if (parsed.action === 'status') {
              await notify(sessionID, `当前状态：${gate.enabled ? '已开启' : '已关闭'}（本会话）。`)
              return
            }
            try {
              await storageSet(switchKey(sessionID), { enabled: parsed.enabled, updatedAt: Date.now() })
            } catch (error) {
              log('essence switch save failed', `${sessionID}: ${error?.message ?? error}`)
              throw new Error('Essence 开关保存失败，未生效，请稍后重试。')
            }
            invalidateGate(sessionID)
            log('essence switch', `${sessionID} enabled=${parsed.enabled}`)
            await notify(sessionID, parsed.enabled
              ? '已开启 Essence（本会话）。后续请求将精简历史并自动维护补充记忆。'
              : '已关闭 Essence（本会话）。后续请求恢复原生上下文，不再精简或注入补充记忆。')
          },
        })
        editor.add({
          name: 'essence-compact',
          description: 'Essence 主动压缩：list 查看轮次目录（默认）、2-5 / 1-3, 6-8 分段原位替换、all 全量压缩。',
          execute: async ({ sessionID, prompt }) => {
            const gate = await resolveGate(sessionID)
            if (!gate) {
              throw new Error('essence-compact skipped: Essence 状态读取失败，请稍后重试。')
            }
            if (!isEnabledGate(gate)) {
              if (gate.kind === 'subagent') {
                throw new Error('essence-compact skipped: 普通子代理会话不启用 Essence。')
              }
              throw new Error('essence-compact skipped: Essence 在本会话未开启。请先执行 /essence on。')
            }
            const runtime = await loadRuntime(sessionID)
            try {
              await refineStatuses(runtime)
            } catch (error) {
              log('essence-compact failed', `${sessionID} refresh: ${error?.message ?? error}`)
              throw new Error('Essence 状态刷新保存失败，已取消本次操作，请稍后重试。已有历史与记忆未变更。')
            }
            const turns = sortedArchiveTurns(runtime)
            const maxTurn = turns.at(-1)?.turn ?? 0
            const availableThrough = latestClosedTurn(turns, (turn) => statusOf(runtime, turn))
            const parsed = parseEssenceCompactArg(prompt?.text ?? '', maxTurn)

            if (parsed.action === 'ranges') {
              // Reject ranges covering an unclosed tail at the entry too
              // (aligned with runRangeCompaction's own check), before any
              // generation or commit happens.
              if (!availableThrough) {
                throw new Error('当前没有已结束的可压缩轮次（尚无已关闭轮次），无法分段压缩。')
              }
              const unclosedRanges = parsed.ranges.filter((range) => range.endTurn > availableThrough)
              if (unclosedRanges.length > 0) {
                const labels = unclosedRanges
                  .map((range) => (range.startTurn === range.endTurn ? `${range.startTurn}` : `${range.startTurn}-${range.endTurn}`))
                  .join('、')
                throw new Error(`区间 ${labels} 包含未结束的轮次，无法压缩。当前最多可压缩至第 ${availableThrough} 轮。`)
              }
            }

            if (parsed.action === 'list') {
              // Immediate multi-line channel measured on v2.7.0 (HOST-NOTES.md §12):
              // throwing returns the exact verbatim directory to the caller without
              // waiting for a next turn or creating a user/model round.
              const listing = formatCompactTurnList(turns, (t) => statusOf(runtime, t), {
                summaries: runtime.state.summaries,
                memoryCoversThroughTurn: runtime.state.memory?.coversThroughTurn ?? 0,
              })
              const hint = !availableThrough
                ? '当前尚无已结束的轮次，暂不可压缩。'
                : maxTurn > availableThrough
                  ? `未结束轮次（第 ${availableThrough + 1}-${maxTurn} 轮）进行中，暂不可压缩；当前最多可压缩至第 ${availableThrough} 轮。`
                  : null
              throw new Error(hint ? `${listing.trimEnd()}\n${hint}` : listing.trimEnd())
            }

            if (parsed.action === 'all') {
              let result
              try {
                result = await enqueueTask(runtime, () => runFullCompaction(runtime))
              } catch (error) {
                log('essence-compact failed', `${sessionID} all: ${error?.message ?? error}`)
                throw new Error(`Essence 全量压缩失败（${error?.message ?? error}）。已有历史与记忆未变更，详情见插件日志。`)
              }
              log('essence-compact done', `${sessionID} all through=${result.throughTurn} chars=${result.summaryChars} ms=${result.elapsedMs}`)
              await notify(sessionID, `已全量压缩至第 ${result.throughTurn} 轮（摘要 ${result.summaryChars} 字，耗时 ${result.elapsedMs}ms；原文仍可经历史工具回查）。`)
              return
            }

            let result
            try {
              result = await enqueueTask(runtime, () => runRangeCompaction(runtime, parsed.ranges))
            } catch (error) {
              log('essence-compact failed', `${sessionID} ranges=${parsed.ranges.map((r) => `${r.startTurn}-${r.endTurn}`).join(',')}: ${error?.message ?? error}`)
              throw new Error(`Essence 分段压缩失败（${error?.message ?? error}）。已有摘要与记忆未变更，详情见插件日志。`)
            }
            const label = result.ranges
              .map((r) => (r.startTurn === r.endTurn ? `${r.startTurn}` : `${r.startTurn}-${r.endTurn}`))
              .join('、')
            const replaceNote = result.replacedCount > 0 ? `，替换旧摘要 ${result.replacedCount} 段` : ''
            log('essence-compact done', `${sessionID} ranges=[${label}] replaced=${result.replacedCount} chars=${result.summaryChars} ms=${result.elapsedMs}`)
            await notify(sessionID, `已分段压缩第 ${label} 轮${replaceNote}（摘要共 ${result.summaryChars} 字，耗时 ${result.elapsedMs}ms；自动记忆保留，原文仍可回查）。`)
          },
        })
      })
    } catch (error) {
      log('command registration failed', String(error))
    }

    // --- hooks ---------------------------------------------------------------
    await ctx.session.hook('generate', async (event) => {
      const runtime = lruGet(runtimes, event.sessionID)
      if (!runtime || runtime.purposes.length === 0) {
        if (debugLogPath) log('generate hook ignored (no pending token)', `${event.sessionID}`)
        return
      }
      const matchIndex = matchGenerateToken(runtime.purposes, event.messages)
      if (matchIndex < 0) {
        if (debugLogPath) log('generate hook ignored (prompt mismatch)', `${event.sessionID} pending=${runtime.purposes.length}`)
        return
      }
      const [token] = runtime.purposes.splice(matchIndex, 1)
      const { base, mode } = parseGeneratePurpose(token?.purpose)
      if (base !== 'compression' && base !== 'active-full' && base !== 'active-range' && base !== 'active-recompact-summary') return
      // OpenCode v2.7.0 attaches the entire unslimmed session history to
      // `ctx.session.generate` requests before appending our prompt as the
      // final user message. Keep only that prompt message so the model sees
      // solely the budget-trimmed material we built (and no orphaned tool blocks).
      const beforeLen = Array.isArray(event.messages) ? event.messages.length : 0
      event.messages = keepOnlyPromptMessage(event.messages)
      if (debugLogPath) log('generate hook matched', `${event.sessionID} purpose=${token?.purpose} mode=${mode} messages ${beforeLen}->${Array.isArray(event.messages) ? event.messages.length : 0}`)
      const systemText = base === 'compression'
        ? buildCompressionSystemPrompt()
        : base === 'active-full'
          ? buildActiveCompactionSystemPrompt('full')
          : base === 'active-recompact-summary'
            ? buildActiveCompactionSystemPrompt('recompact-summary')
            : buildActiveCompactionSystemPrompt('range')
      applyGenerateShape(event, mode, systemText)
      // Deliberately no options.reasoningEffort write: generate resolves
      // the session model+variant by itself (HOST-NOTES.md §1).
    })

    await ctx.session.hook('context', async (event) => {
      const gate = await resolveGate(event.sessionID)
      const enabled = isEnabledGate(gate)
      if (event.tools && !enabled) {
        for (const name of OWN_TOOL_NAMES) delete event.tools[name]
      }
      if (!enabled) return

      let runtime
      let nextMessages
      let state
      let effectiveMemory
      let beforeCount
      try {
        runtime = await loadRuntime(event.sessionID)

        // Snapshot before revert/observe mutations: a failed persist below
        // restores both, and the outer catch passes the request through
        // untouched instead of slimming from unpersisted memory.
        const prevState = structuredClone(runtime.state)
        const prevArchive = structuredClone(runtime.archive)
        const rolledBack = await detectAndApplyRevert(runtime, event.messages, 'context')
        const { archiveChanged, stateChanged } = observe(runtime, event.messages)
        const reconciled = runReconcileDigests(runtime)
        const writes = []
        if (rolledBack || archiveChanged) writes.push(saveArchive(runtime))
        if (rolledBack || stateChanged || reconciled) writes.push(saveState(runtime))
        if (writes.length > 0) {
          try {
            await Promise.all(writes)
          } catch (error) {
            runtime.state = prevState
            runtime.archive = prevArchive
            throw error
          }
        }

        const localTurns = segmentProviderTurns(event.messages)
        const lastLocal = localTurns.at(-1)
        const firstUserId = lastLocal?.firstUserId
        if (firstUserId && runtime.waitedUserId !== firstUserId) {
          runtime.waitedUserId = firstUserId
          // Re-evaluate here as well as on execution events: a short-lived
          // client (e.g. `opencode run`) may exit before the background
          // compression fires, and the next process must not miss due units.
          scheduleEvaluate(runtime)
          await waitForPending(runtime)
        }

        state = runtime.state
        effectiveMemory = state.memory && state.memory.coversThroughTurn > state.nativeCompactThrough
          ? state.memory
          : null
        const archivedTurns = sortedArchiveTurns(runtime).map(({ turn }) => ({ turn, status: statusOf(runtime, turn) }))
        const deferred = deferredTurnSet(archivedTurns, delayUnits, (turn) =>
          turn <= state.coversThroughTurn || summaryCovering(runtime, turn) !== null)
        beforeCount = event.messages.length
        nextMessages = slimProviderMessages(event.messages, {
          sessionId: event.sessionID,
          turnNumberOf: (local) => (local.firstUserId ? state.turnByUserId[local.firstUserId] ?? null : null),
          coversThroughTurn: state.coversThroughTurn,
          memory: effectiveMemory,
          summaries: state.summaries,
          deferredTurns: deferred,
          turnStatusOf: (turn) => statusOf(runtime, turn),
          pendingFromTurn: effectiveMemory ? pendingFromTurn(runtime) : null,
        })
      } catch (error) {
        log('context hook aborted; passing outbound request through untouched', `${event.sessionID}: ${error?.message ?? error}`)
        return
      }

      // Agentless policy injection: pushed per request while the switch is
      // on, so switching the session between native agents (build/plan/…)
      // never drops Essence, and switching off removes it cleanly next turn.
      if (Array.isArray(event.system)) {
        event.system.push({ type: 'text', text: buildEssencePolicyText() })
      }
      event.messages = nextMessages
      if (debugLogPath) {
        log('context slim', `${event.sessionID} agent=${event.agent} policy=pushed messages ${beforeCount}->${event.messages.length} coversThrough=${state.coversThroughTurn} memory=${effectiveMemory ? effectiveMemory.coversThroughTurn : 'none'}`)
      }
    })

    await ctx.session.hook('compaction', async (event) => {
      if (!isEnabledGate(await resolveGate(event.sessionID))) return
      try {
        const runtime = await loadRuntime(event.sessionID)
        await enqueueTask(runtime, async () => {
          const prevState = structuredClone(runtime.state)
          const prevArchive = structuredClone(runtime.archive)
          const rolledBack = await detectAndApplyRevert(runtime, event.messages, 'compaction')
          const { archiveChanged, stateChanged } = observe(runtime, event.messages)
          const reconciled = runReconcileDigests(runtime)
          const writes = []
          if (rolledBack || archiveChanged) writes.push(saveArchive(runtime))
          if (rolledBack || stateChanged || reconciled) writes.push(saveState(runtime))
          if (writes.length > 0) {
            try {
              await Promise.all(writes)
            } catch (error) {
              runtime.state = prevState
              runtime.archive = prevArchive
              throw error
            }
          }
          await refineStatuses(runtime)
          const availableThrough = latestClosedTurn(sortedArchiveTurns(runtime), (turn) => statusOf(runtime, turn))
          if (!availableThrough) {
            log('compaction hook skipped (no closed turns)', `${event.sessionID}`)
            return
          }
          const { summary, throughTurn, digestsAtBuild } = await generateFullSummary(runtime)
          if (hasDigestDrift(digestsAtBuild, runtime.state.turnDigests, throughTurn)) {
            throw Object.assign(new Error('history changed during compaction'), { code: 'HISTORY_CHANGED' })
          }
          const prevCommitState = runtime.state
          runtime.state = applyCompactionCommit(runtime.state, [], { mode: 'all', throughTurn })
          runtime.state.nativeCompactThrough = Math.max(runtime.state.nativeCompactThrough, throughTurn)
          try {
            await saveState(runtime)
          } catch (error) {
            runtime.state = prevCommitState
            throw error
          }
          // Publish the summary only after it is persisted; on failure the
          // outer catch falls back to the native summary.
          event.result = { summary }
        })
      } catch (error) {
        log('compaction hook failed; native summary will be used', `${event.sessionID}: ${error?.message ?? error}`)
      }
    })

    // M4: Inherit parent Essence state, archive, and switch on fork.
    // Hook payload only carries { sessionID: childSessionID }; parent and
    // boundary come from child Info.fork (HOST-NOTES.md §6).
    try {
      await ctx.session.hook('fork', async (event) => {
        const childId = event?.sessionID
        if (!childId) return
        let childInfo
        try {
          childInfo = unwrap(await ctx.session.get({ sessionID: childId }))
        } catch (error) {
          log('fork hook failed to load child info', `${childId}: ${error?.message ?? error}`)
          return
        }
        if (!childInfo || (childInfo.parentID && !childInfo.fork)) return
        const parentId = childInfo.fork?.sessionID
        const boundary = childInfo.fork?.boundary ?? null
        if (!parentId) return

        // Prefer live in-memory runtime for the parent if present; clone
        // synchronously before any await so concurrent parent mutations cannot
        // race with child snapshot creation.
        const parentRuntime = lruGet(runtimes, parentId)
        const liveParentState = parentRuntime ? structuredClone(parentRuntime.state) : undefined
        const liveParentArchive = parentRuntime ? structuredClone(parentRuntime.archive) : undefined
        let parentState
        let parentArchive
        let parentSwitch
        try {
          const [rawState, rawArchive, rawSwitch] = await Promise.all([
            liveParentState !== undefined ? liveParentState : storageGet(stateKey(parentId)),
            liveParentArchive !== undefined ? liveParentArchive : storageGet(archiveKey(parentId)),
            storageGet(switchKey(parentId)),
          ])
          parentState = liveParentState !== undefined ? liveParentState : validateStoredState(rawState, parentId)
          parentArchive = liveParentArchive !== undefined ? liveParentArchive : validateStoredArchive(rawArchive, parentId)
          parentSwitch = rawSwitch
        } catch (error) {
          log('fork hook aborted; failed to read or validate parent storage', `${parentId}->${childId}: ${error?.message ?? error}`)
          return
        }

        // Fetch both parent and child chronological stored messages:
        //  - parent messages resolve `before` boundaries accurately;
        //  - both together let us remap parent user IDs -> newly minted child
        //    user IDs on OpenCode v2.7.0 forks.
        const loadStored = async (sid) => {
          try {
            const raw = unwrap(await ctx.session.context({ sessionID: sid }))
            return Array.isArray(raw) ? raw : null
          } catch (error) {
            log('fork hook failed to load stored messages', `${sid}: ${error?.message ?? error}`)
            return null
          }
        }
        const [storedMessages, childStoredMessages] = await Promise.all([
          loadStored(parentId),
          loadStored(childId),
        ])

        const cloned = forkSessionSnapshot(parentState, parentArchive, {
          childSessionId: childId,
          boundary,
          storedMessages,
          childStoredMessages,
        })

        const writes = [
          storageSet(stateKey(childId), cloned.state),
          storageSet(archiveKey(childId), cloned.archive),
        ]
        if (parentSwitch !== undefined && parentSwitch !== null) {
          writes.push(storageSet(switchKey(childId), structuredClone(parentSwitch)))
        }
        try {
          await Promise.all(writes)
        } catch (error) {
          log('fork hook aborted; failed to write child storage', `${parentId}->${childId}: ${error?.message ?? error}`)
          return
        }

        // Ensure the child's first request reads the inherited state & switch fresh.
        invalidateGate(childId)
        runtimes.delete(childId)
        loadingRuntimes.delete(childId)

        log(
          'fork inherited',
          `${parentId}->${childId} mode=${cloned.mode} boundary=${boundary?.messageID ?? 'none'} found=${cloned.boundaryFound} idRemap=${cloned.idRemapStatus} keptTurns=${cloned.keptTurnCount} maxTurn=${cloned.maxKeptTurn} nextTurn=${cloned.state.nextTurn} memory=${cloned.state.memory ? cloned.state.memory.coversThroughTurn : 'none'} coversThrough=${cloned.state.coversThroughTurn} nativeCompact=${cloned.state.nativeCompactThrough} summaries=${cloned.state.summaries.length} switchCopied=${parentSwitch !== undefined && parentSwitch !== null}`,
        )
      })
    } catch (error) {
      log('fork hook registration failed', String(error))
    }

    // --- turn-end events ------------------------------------------------------
    const controller = new AbortController()
    ;(async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const type = event?.type ?? ''
          const sessionID = event.data?.sessionID
          if (!sessionID) continue
          if (ownDirectory && event.location?.directory && !isSameDirectory(event.location.directory, ownDirectory)) continue
          // Native agent/model switches refresh the cached gate next turn
          // (the gate itself does not depend on the agent name).
          if (type === 'session.agent.selected' || type === 'session.model.selected') {
            invalidateGate(sessionID)
            continue
          }
          const isRevertEvent = type === 'session.revert.staged'
            || type === 'session.revert.cleared'
            || type === 'session.revert.committed'
          if (!isRevertEvent && (!type.startsWith('session.execution.') || type.endsWith('.started'))) continue
          const gate = await resolveGate(sessionID)
          const sessionDir = event.location?.directory ?? lruGet(sessionDirCache, sessionID) ?? null
          if (ownDirectory && (!sessionDir || !isSameDirectory(sessionDir, ownDirectory))) {
            if (debugLogPath) log('event skipped (other directory)', `${type} ${sessionID} own=${ownDirectory} session=${sessionDir ?? 'none'}`)
            continue
          }
          if (type === 'session.revert.staged') {
            lruSet(stagedReverts, sessionID, event.data?.revert ?? { messageID: null }, MAX_STAGED_REVERTS)
            if (debugLogPath) log('revert staged', `${sessionID} to=${event.data?.revert?.messageID ?? 'unknown'}`)
            continue
          }
          if (type === 'session.revert.cleared') {
            stagedReverts.delete(sessionID)
            if (debugLogPath) log('revert cleared', sessionID)
            continue
          }
          if (!isEnabledGate(gate)) continue
          let runtime
          try {
            runtime = await loadRuntime(sessionID)
          } catch (error) {
            log('event skipped; failed to load runtime', `${type} ${sessionID}: ${error?.message ?? error}`)
            continue
          }
          if (type === 'session.revert.committed') {
            stagedReverts.delete(sessionID)
            enqueueTask(runtime, async () => {
              let stored
              try {
                stored = unwrap(await ctx.session.context({ sessionID }))
              } catch (error) {
                log('revert commit skipped; failed to read context', `${sessionID}: ${error?.message ?? error}`)
                return
              }
              if (!Array.isArray(stored)) return
              const keepThrough = detectRevertKeepThroughTurn(runtime.state, runtime.archive, { storedMessages: stored })
              if (keepThrough === null) return
              const prevState = structuredClone(runtime.state)
              const prevArchive = structuredClone(runtime.archive)
              if (applyRollback(runtime, keepThrough, `event:${event.data?.to ?? 'unknown'}`)) {
                try {
                  await Promise.all([saveArchive(runtime), saveState(runtime)])
                } catch (error) {
                  runtime.state = prevState
                  runtime.archive = prevArchive
                  throw error
                }
              }
            }).catch((error) => log('revert commit task failed', `${sessionID}: ${error?.message ?? error}`))
            continue
          }
          const outcome = type.includes('succeed') ? 'completed' : 'abnormal'
          const turns = sortedArchiveTurns(runtime)
          const open = [...turns].reverse().find(({ turn }) => !statusOf(runtime, turn))
          if (open) {
            runtime.state.turnStatus[open.turn] = outcome
            try {
              await saveState(runtime)
            } catch (error) {
              // Isolate persist failures per event: restore the open turn
              // and keep the subscription alive for the next event.
              delete runtime.state.turnStatus[open.turn]
              log('event turn status save failed', `${type} ${sessionID} turn=${open.turn}: ${error?.message ?? error}`)
            }
          }
          scheduleEvaluate(runtime)
        }
      } catch (error) {
        if (!controller.signal.aborted) log('event subscription ended', String(error))
      }
    })()

    log('setup complete', `agentless switch mode autoCompress=${autoCompress} delayUnits=${delayUnits} historyBudget=${historyMaxChars}c/${historyMaxTurns}t`)
    return () => { controller.abort() }
  },
})
