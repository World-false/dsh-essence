#!/usr/bin/env node
// Strictly read-only offline auditor for real DSH Essence (dsh-slim) sessions.
// Never modifies, repairs, cleans, or deletes any session, log, or sidecar file.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

import { collapseDuplicatedSummary, coverageAnchor } from '../src/compression.js'
import { normalizeHistory, SlimHistoryStore, summaryDigestFor } from '../src/compression-history.js'
import {
  buildSlimMessages,
  compactionDialogue,
  compressionHistory,
  deferredRoundSeqs,
  uncoveredRoundsInUnit,
} from '../src/context.js'
import {
  compactedSeqSet,
  fullCompactionAnchor,
  getCompactionSegments,
  normalizeState,
} from '../src/controller.js'
import { captureEffective } from '../src/effective.js'
import {
  autoEligibleUnits,
  compressionUnitForEnd,
  isRealUserMessage,
  isTimeContext,
  textOf,
} from '../src/events.js'
import { isEmptyMemory, MEMORY_OPEN_TAG } from '../src/prompts.js'
import { isValidDelay, MAX_COMPRESSION_DELAY_TURNS, normalizeLoadedDelay } from '../src/settings.js'
import {
  effectiveDigests,
  matchesDigest,
  matchesRangeDigest,
} from '../src/store.js'
import { billedInputTokens, summarizeCompressionUsage } from '../src/usage.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SHA256_HEX = /^[0-9a-f]{64}$/
const TRANSIENT_STATUSES = new Set(['waiting', 'compressing', 'retrying'])
const ESSENCE_PRESETS = new Set(['slim', 'slim-standard'])
const SURFACE_APPEND_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])
const PROJECTION_EVENT_TYPES = new Set(['image/offload'])
const ACTIVE_GRACE_MS = 2 * 60 * 1000
const MEMORY_BLOAT_CHARS = 35_000
const REDUNDANT_REWRITE_NOOP_MAX_CHARS = 300
const REDUNDANT_REWRITE_MIN_CHARS = 1500
const CACHE_DROP_PREV_INPUT_MIN = 50_000
const CACHE_DROP_HIT_RATE_MAX = 0.3
const HIGH_LATENCY_MS = 60_000
const HIGH_COST_RATIO_THRESHOLD = 0.4
const HIGH_COST_MIN_MAIN_INPUT = 50_000
const HIGH_COST_MIN_COMP_TOKENS = 20_000
const DEFAULT_RECENT = 30

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

// ---------------------------------------------------------------------------
// Helpers: hashing, strict UTF-8 JSON, sanitization, CLI parsing
// ---------------------------------------------------------------------------

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function sanitizeErrorMessage(error, maxLen = 80) {
  const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(error.code) ? error.code : null
  const name = typeof error?.name === 'string' && error.name !== 'Error' ? error.name : null
  let msg = String(error?.message ?? error ?? 'unknown error')
    .replace(/\s+/g, ' ')
    .replace(/(["'`])[^"'`]{12,}\1/g, '$1[redacted]$1')
    .trim()
  if (msg.length > maxLen) msg = `${msg.slice(0, maxLen - 1)}…`
  const prefix = [name, code].filter(Boolean).join('/')
  return prefix && !msg.startsWith(prefix) ? `${prefix}: ${msg}` : msg
}

export function readStrictUtf8Json(filePath) {
  let buf
  try {
    buf = readFileSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, kind: 'missing', error }
    return { ok: false, kind: 'io', error }
  }
  let text
  try {
    text = utf8Fatal.decode(buf)
  } catch (error) {
    return { ok: false, kind: 'utf8', error }
  }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, kind: 'structure', error: new Error('top-level JSON must be an object') }
    }
    return { ok: true, data, text, size: buf.length }
  } catch (error) {
    return { ok: false, kind: 'json', error }
  }
}

export function parseDurationMs(raw) {
  const m = /^(\d+)\s*([mhd])$/i.exec(String(raw ?? '').trim())
  if (!m) return null
  const amount = Number(m[1])
  if (!Number.isSafeInteger(amount) || amount <= 0) return null
  const unit = m[2].toLowerCase()
  if (unit === 'm') return amount * 60 * 1000
  if (unit === 'h') return amount * 60 * 60 * 1000
  if (unit === 'd') return amount * 24 * 60 * 60 * 1000
  return null
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    all: false,
    recent: null,
    sinceMs: null,
    sinceRaw: null,
    sessions: [],
    dshHome: null,
    json: false,
    verbose: false,
    strict: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--all') {
      opts.all = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--verbose' || arg === '-v') {
      opts.verbose = true
    } else if (arg === '--strict') {
      opts.strict = true
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--recent') {
      const next = argv[++i]
      const n = Number(next)
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的 --recent 参数: ${next ?? ''}`)
      opts.recent = n
    } else if (arg.startsWith('--recent=')) {
      const val = arg.slice('--recent='.length)
      const n = Number(val)
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的 --recent 参数: ${val}`)
      opts.recent = n
    } else if (arg === '--since') {
      const next = argv[++i]
      const ms = parseDurationMs(next)
      if (ms === null) throw new Error(`无效的 --since 参数（示例 24h / 7d）: ${next ?? ''}`)
      opts.sinceMs = ms
      opts.sinceRaw = next
    } else if (arg.startsWith('--since=')) {
      const val = arg.slice('--since='.length)
      const ms = parseDurationMs(val)
      if (ms === null) throw new Error(`无效的 --since 参数（示例 24h / 7d）: ${val}`)
      opts.sinceMs = ms
      opts.sinceRaw = val
    } else if (arg === '--session') {
      const next = argv[++i]
      if (!next || next.startsWith('-')) throw new Error('缺少 --session 参数值')
      opts.sessions.push(next)
    } else if (arg.startsWith('--session=')) {
      const val = arg.slice('--session='.length)
      if (!val) throw new Error('缺少 --session 参数值')
      opts.sessions.push(val)
    } else if (arg === '--dsh-home') {
      const next = argv[++i]
      if (!next) throw new Error('缺少 --dsh-home 参数值')
      opts.dshHome = resolve(next)
    } else if (arg.startsWith('--dsh-home=')) {
      const val = arg.slice('--dsh-home='.length)
      if (!val) throw new Error('缺少 --dsh-home 参数值')
      opts.dshHome = resolve(val)
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }
  if (!opts.all && opts.recent === null && opts.sinceMs === null && opts.sessions.length === 0) {
    opts.recent = DEFAULT_RECENT
  }
  return opts
}

export function resolveDshHome(override) {
  if (typeof override === 'string' && override.trim()) return resolve(override.trim())
  const envHome = process.env.DSH_HOME?.trim()
  return envHome ? resolve(envHome) : join(os.homedir(), '.dsh')
}

// ---------------------------------------------------------------------------
// Multi-frame Zstandard decompression with strict mid-frame vs EOF-tail distinction
// ---------------------------------------------------------------------------

export function decompressMultiFrameZstd(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: false, kind: 'corrupt_zstd', text: '', frames: 0, truncatedTail: false, error: new Error('empty zstd buffer') }
  }
  const offsets = []
  let pos = 0
  while ((pos = buf.indexOf(ZSTD_MAGIC, pos)) !== -1) {
    offsets.push(pos)
    pos += 4
  }
  if (offsets.length === 0 || offsets[0] !== 0) {
    return { ok: false, kind: 'corrupt_zstd', text: '', frames: 0, truncatedTail: false, error: new Error('missing zstd frame magic at offset 0') }
  }

  const chunks = []
  let truncatedTail = false
  let tailError = null
  let i = 0
  while (i < offsets.length) {
    const start = offsets[i]
    let decoded = null
    let nextIndex = i + 1
    // If a 4-byte magic sequence occurs accidentally inside compressed payload,
    // extending to a later magic offset recovers the real frame boundary.
    while (nextIndex <= offsets.length) {
      const end = nextIndex < offsets.length ? offsets[nextIndex] : buf.length
      try {
        decoded = zstdDecompressSync(buf.subarray(start, end))
        break
      } catch (err) {
        tailError = err
        nextIndex += 1
      }
    }
    if (decoded !== null) {
      chunks.push(decoded)
      i = nextIndex
    } else {
      // Only degrade to truncatedTail warning when the VERY LAST magic frame (adjacent to EOF) fails
      // and earlier frames decoded cleanly. A corrupt mid-stream frame (with later magic frames
      // remaining) must fail hard as store.corrupt_zstd instead of silently dropping later turns.
      const isFinalFrameAtEof = i === offsets.length - 1
      if (chunks.length > 0 && isFinalFrameAtEof) {
        truncatedTail = true
        break
      }
      return {
        ok: false,
        kind: 'corrupt_zstd',
        text: '',
        frames: chunks.length,
        corruptFrameIndex: i,
        totalMagicFrames: offsets.length,
        truncatedTail: false,
        error: tailError,
      }
    }
  }

  const combined = Buffer.concat(chunks)
  let text
  try {
    text = utf8Fatal.decode(combined)
  } catch (error) {
    return { ok: false, text: '', frames: chunks.length, truncatedTail, kind: 'utf8', error }
  }
  return { ok: true, text, frames: chunks.length, truncatedTail, tailError }
}

export function parseSessionLogBuffer(buf) {
  const decompressed = decompressMultiFrameZstd(buf)
  if (!decompressed.ok) {
    return {
      ok: false,
      kind: decompressed.kind ?? 'corrupt_zstd',
      error: decompressed.error,
      frames: decompressed.frames,
      corruptFrameIndex: decompressed.corruptFrameIndex ?? null,
      totalMagicFrames: decompressed.totalMagicFrames ?? null,
      truncatedTail: decompressed.truncatedTail,
      header: null,
      events: [],
    }
  }
  const rawLines = decompressed.text.split(/\r?\n/)
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.length === 0) {
    return {
      ok: false,
      kind: 'empty',
      error: new Error('empty session log'),
      frames: decompressed.frames,
      truncatedTail: decompressed.truncatedTail,
      header: null,
      events: [],
    }
  }

  let header
  try {
    header = JSON.parse(rawLines[0])
  } catch (error) {
    return {
      ok: false,
      kind: 'json',
      error,
      frames: decompressed.frames,
      truncatedTail: decompressed.truncatedTail,
      header: null,
      events: [],
    }
  }

  const events = []
  let truncatedTail = decompressed.truncatedTail
  const midLineErrors = []
  for (let idx = 1; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx]
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch (error) {
      if (idx === rawLines.length - 1) {
        truncatedTail = true
      } else {
        midLineErrors.push({ line: idx + 1, error })
      }
    }
  }
  return {
    ok: midLineErrors.length === 0,
    kind: midLineErrors.length > 0 ? 'json' : 'ok',
    midLineErrors,
    frames: decompressed.frames,
    truncatedTail,
    header,
    events,
  }
}

export function readSessionLogFile(logPath) {
  let buf
  try {
    buf = readFileSync(logPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, kind: 'missing', error, header: null, events: [] }
    return { ok: false, kind: 'io', error, header: null, events: [] }
  }
  return parseSessionLogBuffer(buf)
}

// ---------------------------------------------------------------------------
// Native DSH SDK discovery & readonly replay (with transparent error reporting)
// ---------------------------------------------------------------------------

function findDesktopInstall() {
  const envExe = process.env.DSH_NODE_EXECUTABLE?.trim()
  const envInstall = process.env.DSH_INSTALL_DIR?.trim()
  if (envInstall) {
    return {
      installDir: resolve(envInstall),
      executable: envExe || null,
    }
  }
  try {
    const req = createRequire(import.meta.url)
    const pkgPath = req.resolve('@deepseek-ai/dsh/package.json')
    return { installDir: dirname(pkgPath), executable: envExe || null }
  } catch {
    // fall through
  }
  if (process.platform === 'win32') {
    const candidateRoots = []
    if (envExe && existsSync(envExe)) candidateRoots.push(dirname(envExe))
    for (const drive of ['I:\\', 'C:\\Program Files\\', 'D:\\']) {
      try {
        const match = readdirSync(drive).find(name => /^DeepSeek/.test(name) && /Desktop$/i.test(name))
        if (match) candidateRoots.push(join(drive, match))
      } catch {
        // drive not accessible
      }
    }
    for (const dir of candidateRoots) {
      let exe = envExe && existsSync(envExe) ? envExe : null
      if (!exe) {
        try {
          const found = readdirSync(dir).find(name => /^DeepSeek.*\.exe$/i.test(name))
          if (found) exe = join(dir, found)
        } catch {
          // ignore
        }
      }
      const installDir = join(dir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
      if (exe && existsSync(exe)) {
        return { installDir, executable: exe }
      }
    }
  }
  return { installDir: null, executable: envExe || null }
}

let cachedSdkResultPromise = null

export async function loadNativeDshSdkDetailed({ disableSdk = false } = {}) {
  if (disableSdk || process.env.DSH_AUDIT_DISABLE_SDK === '1') {
    return { sdk: null, loadError: null }
  }
  if (cachedSdkResultPromise) return cachedSdkResultPromise
  cachedSdkResultPromise = (async () => {
    const { installDir } = findDesktopInstall()
    if (!installDir) return { sdk: null, loadError: null }
    if (installDir.includes('.asar') && !process.versions.electron) {
      return { sdk: null, loadError: 'plain Node cannot load app.asar SDK without Electron-as-Node' }
    }
    try {
      const pkgJson = join(installDir, 'package.json')
      if (!existsSync(pkgJson)) {
        return { sdk: null, loadError: `SDK package.json missing under ${basename(installDir)}` }
      }
      const sdkRequire = createRequire(pkgJson)
      const sessionStoreUrl = pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-session-store')).href
      const { Session } = await import(sessionStoreUrl)
      let decodeSeqRanges = null
      try {
        const dshSessionUrl = pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-session')).href
        const dshSessionMod = await import(dshSessionUrl)
        if (typeof dshSessionMod.decodeSeqRanges === 'function') decodeSeqRanges = dshSessionMod.decodeSeqRanges
      } catch {
        // fallback decoder below handles compact seq ranges
      }
      const projections = []
      try {
        const offloadUrl = pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-compaction-image-offload')).href
        const offloadMod = await import(offloadUrl)
        if (typeof offloadMod.apply === 'function') {
          offloadMod.apply({
            sessions: { registerMessageProjection(p) { projections.push(p) } },
            on() {},
          })
        }
      } catch {
        // optional projection plugin
      }
      const version = JSON.parse(readFileSync(pkgJson, 'utf8')).version ?? 'unknown'
      return { sdk: { Session, decodeSeqRanges, projections, version, installDir }, loadError: null }
    } catch (error) {
      return { sdk: null, loadError: sanitizeErrorMessage(error) }
    }
  })()
  return cachedSdkResultPromise
}

export async function loadNativeDshSdk(options = {}) {
  const { sdk } = await loadNativeDshSdkDetailed(options)
  return sdk
}

export function resetSdkCacheForTest() {
  cachedSdkResultPromise = null
}

export function logNeedsNativeSdk(events) {
  let hasReplacement = false
  let hasProjection = false
  for (const ev of events) {
    if (ev?.surfaceOp && ev.surfaceOp !== 'append') hasReplacement = true
    if (PROJECTION_EVENT_TYPES.has(ev?.type)) hasProjection = true
    if (hasReplacement && hasProjection) break
  }
  return { hasReplacement, hasProjection, needed: hasReplacement || hasProjection }
}

function buildAppendOnlySession(header, events, sessionId) {
  const normalized = events.map((ev) => (
    SURFACE_APPEND_TYPES.has(ev?.type) && ev.surfaceOp === undefined
      ? { surfaceOp: 'append', ...ev }
      : ev
  ))
  const bySeq = new Map()
  for (const ev of normalized) {
    if (Number.isSafeInteger(ev?.seq)) bySeq.set(ev.seq, ev)
  }
  const nodes = normalized
    .filter(ev => SURFACE_APPEND_TYPES.has(ev?.type) && ev.surfaceOp === 'append')
    .map(ev => ev.seq)
  return {
    id: sessionId ?? header?.id ?? 'unknown',
    header,
    inheritedEventCount: header?.inheritedEventCount ?? 0,
    snapshotEvents: () => normalized,
    eventAt: seq => bySeq.get(seq),
    get surface() { return { nodes, contentGeneration: 0 } },
    deriveEventMessage: (ev) => (ev?.type === 'user/message' ? ev.data : ev?.data?.message ?? null),
    deriveMessages() {
      const out = []
      for (const seq of nodes) {
        const raw = bySeq.get(seq)
        const msg = raw ? this.deriveEventMessage(raw) : null
        if (msg) out.push(msg)
      }
      return out
    },
  }
}

function decodeEventSeqRanges(raw, sdkDecode) {
  if (!Array.isArray(raw)) return raw
  if (raw.every(item => Number.isSafeInteger(item) && item >= 0)) return raw
  if (typeof sdkDecode === 'function') {
    try { return sdkDecode(raw) } catch {}
  }
  const out = []
  for (const item of raw) {
    if (Number.isSafeInteger(item) && item >= 0) {
      out.push(item)
    } else if (Array.isArray(item) && item.length === 2
      && Number.isSafeInteger(item[0]) && Number.isSafeInteger(item[1]) && item[0] <= item[1]) {
      for (let s = item[0]; s <= item[1]; s += 1) out.push(s)
    }
  }
  return out
}

function normalizePersistedEvents(events, sdkDecode) {
  let changed = false
  const out = events.map((ev) => {
    if (!ev || typeof ev !== 'object' || !Array.isArray(ev.sourceEventSeqs)) return ev
    const decoded = decodeEventSeqRanges(ev.sourceEventSeqs, sdkDecode)
    if (decoded === ev.sourceEventSeqs) return ev
    changed = true
    return { ...ev, sourceEventSeqs: decoded }
  })
  return changed ? out : events
}

export function replaySessionHistory(header, events, { sessionId, programToolName = 'run_code', sdk = null } = {}) {
  const surfaceFlags = logNeedsNativeSdk(events)
  const decodedEvents = normalizePersistedEvents(events, sdk?.decodeSeqRanges)
  if (sdk?.Session) {
    try {
      const bySeq = new Map()
      for (const ev of decodedEvents) {
        if (Number.isSafeInteger(ev?.seq)) bySeq.set(ev.seq, ev)
      }
      const data = {
        header: header && typeof header === 'object' ? header : { id: sessionId ?? 'unknown', isSeeded: false },
        inheritedEventCount: Number.isSafeInteger(header?.inheritedEventCount) ? header.inheritedEventCount : 0,
        isEmpty: true,
        snapshotEvents: () => decodedEvents,
        eventAt: seq => bySeq.get(seq),
        readEvents: (from = 0, to = decodedEvents.length) => decodedEvents.slice(from, to),
      }
      const session = sdk.Session.fromData(data, { mode: 'readonly', projections: sdk.projections ?? [] })
      const derivedMessages = session.deriveMessages()
      const view = captureEffective(session, programToolName, derivedMessages)
      return {
        replayMode: 'native-sdk',
        incomplete: false,
        surfaceFlags,
        session,
        derivedMessages,
        view,
        sdkError: null,
      }
    } catch (error) {
      const fallbackSession = buildAppendOnlySession(header, decodedEvents, sessionId)
      const derivedMessages = fallbackSession.deriveMessages()
      const view = captureEffective(fallbackSession, programToolName, derivedMessages)
      return {
        replayMode: surfaceFlags.needed ? 'incomplete-no-sdk' : 'fallback-append-only',
        incomplete: surfaceFlags.needed,
        surfaceFlags,
        session: fallbackSession,
        derivedMessages,
        view,
        sdkError: error,
      }
    }
  }
  const fallbackSession = buildAppendOnlySession(header, decodedEvents, sessionId)
  const derivedMessages = fallbackSession.deriveMessages()
  const view = captureEffective(fallbackSession, programToolName, derivedMessages)
  return {
    replayMode: surfaceFlags.needed ? 'incomplete-no-sdk' : 'fallback-append-only',
    incomplete: surfaceFlags.needed,
    surfaceFlags,
    session: fallbackSession,
    derivedMessages,
    view,
    sdkError: null,
  }
}

// ---------------------------------------------------------------------------
// Outbound context replay assertions (A5)
// ---------------------------------------------------------------------------

function isRewindPlaceholderMsg(message) {
  return message?.role === 'user'
    && message.source?.kind === 'dsh-rewind'
    && textOf(message).trim() === '(empty message)'
}

function parseSlimRoundTurn(message) {
  if (!isRealUserMessage(message)) return null
  const text = textOf(message)
  const m = /^\[第 (\d+) 轮(?:\s|·|\])/.exec(text)
  return m ? Number(m[1]) : null
}

function parseSlimStatusTurn(message) {
  if (message?.source?.kind !== 'slim-context' || message.source?.slot !== 'turn-status') return null
  const m = /^slim:status:(\d+):/.exec(String(message.id ?? ''))
  return m ? Number(m[1]) : null
}

function headerRank(message) {
  if (message?.role === 'system') return 0
  if (message?.role === 'user' && message.source?.kind === 'agent-instructions') return 1
  if (message?.role === 'user' && message.source?.kind === 'skill-catalog') return 2
  if (message?.role === 'user' && message.source?.kind === 'runtime-context') return 3
  return -1
}

function isHistoryOrDialogueBoundary(message) {
  if (!message) return false
  if (message.role === 'assistant' || message.role === 'tool') return true
  if (isRealUserMessage(message)) return true
  const kind = message.source?.kind
  return kind === 'slim-compaction' || kind === 'slim-memory' || kind === 'slim-context'
}

function buildMessageTurnResolver(view) {
  const byRef = new Map()
  const byId = new Map()
  const ambiguousIds = new Set()
  for (const entry of view?.entries ?? []) {
    if (!Number.isInteger(entry.turn) || !entry.message) continue
    byRef.set(entry.message, entry.turn)
    const id = entry.message.id
    if (typeof id === 'string' && id.length > 0) {
      if (byId.has(id) && byId.get(id) !== entry.turn) ambiguousIds.add(id)
      else byId.set(id, entry.turn)
    }
  }
  return (message) => {
    const slimTurn = parseSlimRoundTurn(message)
    if (slimTurn !== null) return { startTurn: slimTurn, endTurn: slimTurn, isDialogue: true }
    const statusTurn = parseSlimStatusTurn(message)
    if (statusTurn !== null) return { startTurn: statusTurn, endTurn: statusTurn, isDialogue: true }
    if (message?.source?.kind === 'slim-compaction' && Number.isInteger(message.source.endTurn)) {
      const startTurn = Number.isInteger(message.source.startTurn) ? message.source.startTurn : message.source.endTurn
      return { startTurn, endTurn: message.source.endTurn, isDialogue: true }
    }
    const refTurn = byRef.get(message)
    if (Number.isInteger(refTurn)) {
      const isDialogue = isRealUserMessage(message) || message.role === 'assistant' || message.role === 'tool'
      return { startTurn: refTurn, endTurn: refTurn, isDialogue }
    }
    const id = message?.id
    if (typeof id === 'string' && id.length > 0 && !ambiguousIds.has(id) && byId.has(id)) {
      const t = byId.get(id)
      const isDialogue = isRealUserMessage(message) || message.role === 'assistant' || message.role === 'tool'
      return { startTurn: t, endTurn: t, isDialogue }
    }
    return null
  }
}

export function assertContextInvariants({ view, state, messages, sessionId, mode = 'ptc' }) {
  const findings = []
  const closed = view?.transcript?.closedRounds ?? []
  const openRound = view?.transcript?.openRound ?? null
  const resolveTurn = buildMessageTurnResolver(view)

  // 1. Zero dsh-rewind (empty message) placeholders in main request.
  const leakedRewinds = []
  for (let i = 0; i < messages.length; i += 1) {
    if (isRewindPlaceholderMsg(messages[i])) leakedRewinds.push(i)
  }
  if (leakedRewinds.length > 0) {
    findings.push({
      severity: 'error',
      ruleId: 'context.rewind_placeholder_leaked',
      summary: `主请求混入 ${leakedRewinds.length} 条 dsh-rewind 的 (empty message) 占位`,
      clue: `msgIdx=${leakedRewinds.slice(0, 5).join(',')}`,
    })
  }

  // 2. Zero time-context in main request or compression inputs.
  const leakedTimeMain = []
  for (let i = 0; i < messages.length; i += 1) {
    if (isTimeContext(messages[i])) leakedTimeMain.push(i)
  }
  if (leakedTimeMain.length > 0) {
    findings.push({
      severity: 'error',
      ruleId: 'context.time_context_leaked',
      summary: `主请求混入 ${leakedTimeMain.length} 条 time-context 消息`,
      clue: `msgIdx=${leakedTimeMain.slice(0, 5).join(',')}`,
    })
  }
  if (view?.entries?.some(e => isTimeContext(e.message))) {
    const timeTexts = new Set(
      view.entries
        .filter(e => isTimeContext(e.message))
        .map(e => textOf(e.message).trim())
        .filter(t => t.length >= 16),
    )
    if (timeTexts.size > 0 && closed.length > 0) {
      const compLines = compressionHistory(view, Infinity).map(l => l.text).join('\n')
      const activeText = compactionDialogue(view)
      const leakedInComp = [...timeTexts].some(t => compLines.includes(t) || activeText.includes(t))
      if (leakedInComp) {
        findings.push({
          severity: 'error',
          ruleId: 'context.time_context_leaked',
          summary: '压缩输入中混入 time-context 快照文本',
          clue: `closedRounds=${closed.length}`,
        })
      }
    }
  }

  // 3. Strict header order: system -> initial agent-instructions -> initial skill-catalog -> latest runtime-context -> history.
  let firstBoundary = messages.length
  for (let i = 0; i < messages.length; i += 1) {
    if (isHistoryOrDialogueBoundary(messages[i])) {
      firstBoundary = i
      break
    }
  }
  let maxHeaderRank = -1
  let headerRuntimeCount = 0
  let headerViolation = null
  for (let i = 0; i < firstBoundary; i += 1) {
    const r = headerRank(messages[i])
    if (r < 0) {
      maxHeaderRank = Math.max(maxHeaderRank, 4)
      continue
    }
    if (r === 3) headerRuntimeCount += 1
    if (r < maxHeaderRank) {
      headerViolation = { index: i, role: messages[i].role, kind: messages[i].source?.kind ?? messages[i].role }
      break
    }
    maxHeaderRank = r
  }
  if (headerViolation) {
    findings.push({
      severity: 'error',
      ruleId: 'context.header_order',
      summary: '出站头部顺序错乱（未满足 system → 初始规则 → 初始技能目录 → 最新运行环境 → 历史区）',
      clue: `msgIdx=${headerViolation.index} (${headerViolation.role}/${headerViolation.kind})`,
    })
  } else if (headerRuntimeCount > 1) {
    findings.push({
      severity: 'error',
      ruleId: 'context.header_order',
      summary: `头部出现 ${headerRuntimeCount} 条 runtime-context（应最多 1 条最新快照）`,
      clue: `headerEnd=${firstBoundary}`,
    })
  }

  // 4. At most 1 <slim-memory>, positioned after header and coversThroughSeq, before later uncovered/deferred/open rounds,
  //    and without the deprecated delay "尚未纳入" notice.
  const memIndices = []
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.source?.kind === 'slim-memory') memIndices.push(i)
  }
  if (memIndices.length > 1) {
    findings.push({
      severity: 'error',
      ruleId: 'context.multiple_memories',
      summary: `主请求注入了 ${memIndices.length} 份 <slim-memory>（应最多 1 份）`,
      clue: `msgIdx=${memIndices.join(',')}`,
    })
  } else if (memIndices.length === 1) {
    const memIdx = memIndices[0]
    const memMsg = messages[memIdx]
    const memText = textOf(memMsg)
    const coversThroughTurn = state?.memory?.coversThroughTurn ?? null
    const coversThroughSeq = state?.memory?.coversThroughSeq ?? null

    // Find start of open turn (if any) so mid-step runtime-context inside an open turn is allowed,
    // while any header runtime-context or baseline instruction/system appearing after <slim-memory> is caught.
    let openTurnStartIdx = messages.length
    if (openRound) {
      for (let j = 0; j < messages.length; j += 1) {
        const info = resolveTurn(messages[j])
        if (info && info.startTurn === openRound.turn && info.isDialogue) {
          openTurnStartIdx = j
          break
        }
      }
    }

    let misplacedClue = null
    for (let j = memIdx + 1; j < openTurnStartIdx; j += 1) {
      const m = messages[j]
      const k = m?.source?.kind
      if (k === 'runtime-context') {
        misplacedClue = `<slim-memory> 出现在头部 runtime-context 之前 (memIdx=${memIdx} < runtimeIdx=${j})`
        break
      }
      if (k === 'agent-instructions' && m.source?.baseline === true) {
        misplacedClue = `<slim-memory> 出现在基线 agent-instructions 之前 (memIdx=${memIdx} < idx=${j})`
        break
      }
      if (m?.role === 'system' && j === firstBoundary + 1 && headerRank(messages[0]) < 0) {
        misplacedClue = `<slim-memory> 出现在 system 消息之前 (memIdx=${memIdx} < idx=${j})`
        break
      }
    }

    if (!misplacedClue && Number.isInteger(coversThroughTurn)) {
      // Check messages BEFORE memIdx: no dialogue (including slimmed, compacted, deferred, or open rounds)
      // from a turn strictly after coversThroughTurn may precede <slim-memory>.
      for (let i = 0; i < memIdx; i += 1) {
        const info = resolveTurn(messages[i])
        if (!info || !info.isDialogue) continue
        if (info.endTurn > coversThroughTurn) {
          misplacedClue = `第 ${info.endTurn} 轮（含延迟/主动摘要/未覆盖轮）出现在覆盖至第 ${coversThroughTurn} 轮的记忆之前 (msgIdx=${i} < ${memIdx})`
          break
        }
      }
      // Check messages AFTER memIdx: no covered closed-round dialogue (turn <= coversThroughTurn)
      // may appear after <slim-memory>.
      if (!misplacedClue) {
        for (let i = memIdx + 1; i < messages.length; i += 1) {
          const info = resolveTurn(messages[i])
          if (!info || !info.isDialogue) continue
          if (info.startTurn <= coversThroughTurn) {
            misplacedClue = `已覆盖的第 ${info.startTurn} 轮出现在记忆之后 (msgIdx=${i} > ${memIdx})`
            break
          }
        }
      }
    }
    if (misplacedClue) {
      findings.push({
        severity: 'error',
        ruleId: 'context.memory_misplaced',
        summary: '<slim-memory> 位置与头部或 coversThroughSeq 不符',
        clue: misplacedClue,
      })
    }

    const deferred = deferredRoundSeqs(closed, state)
    const eligibleClosed = deferred.size ? closed.filter(r => !deferred.has(r.endSeq)) : closed
    const fullAnchor = fullCompactionAnchor(state)
    const compacted = compactedSeqSet(state, closed)
    const coveredThrough = Math.max(fullAnchor, coversThroughSeq ?? -1)
    const hasUncoveredEligible = eligibleClosed.some(r => r.endSeq > coveredThrough && !compacted.has(r.endSeq))
    const noticeMatch = /（注意：从第\s*(\d+)\s*轮起有尚未纳入这份记忆/.exec(memText)
    if (noticeMatch) {
      const citedTurn = Number(noticeMatch[1])
      const citedRound = closed.find(r => r.turn === citedTurn)
      const citedIsDeferred = citedRound ? deferred.has(citedRound.endSeq) : false
      if (!hasUncoveredEligible || citedIsDeferred) {
        findings.push({
          severity: 'error',
          ruleId: 'context.memory_delay_notice',
          summary: '<slim-memory> 包含针对延迟轮的已废弃“尚未纳入”提示',
          clue: `coversThroughTurn=${coversThroughTurn}, citedTurn=${citedTurn}`,
        })
      }
    } else if (typeof state?.memory?.summary === 'string' && state.memory.summary.includes('尚未纳入这份记忆')) {
      findings.push({
        severity: 'error',
        ruleId: 'context.memory_delay_notice',
        summary: '记忆正文中残留“尚未纳入这份记忆”提示文本',
        clue: `coversThroughTurn=${coversThroughTurn}`,
      })
    }
    if (!memText.includes(MEMORY_OPEN_TAG)) {
      findings.push({
        severity: 'error',
        ruleId: 'context.memory_malformed',
        summary: '补充记忆消息缺少 <slim-memory> 标签包裹',
        clue: `msgIdx=${memIdx}`,
      })
    }
  }

  // 5. Zero orphan tool results without a preceding paired tool-call.
  const seenToolCalls = new Set()
  const orphanTools = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (m?.role === 'assistant') {
      for (const block of m.content ?? []) {
        if (block?.type === 'tool-call' && typeof block.id === 'string' && block.id.length > 0) {
          seenToolCalls.add(block.id)
        }
      }
    } else if (m?.role === 'tool') {
      const cid = m.toolCallId ?? m.source?.callId
      if (!cid || !seenToolCalls.has(cid)) {
        orphanTools.push({ index: i, callId: cid ?? '(missing)' })
      }
    }
  }
  if (orphanTools.length > 0) {
    findings.push({
      severity: 'error',
      ruleId: 'context.orphan_tool_result',
      summary: `主请求存在 ${orphanTools.length} 条缺少配对 tool-call 的孤立 tool 结果消息`,
      clue: `msgIdx=${orphanTools.slice(0, 5).map(x => x.index).join(',')}`,
    })
  }

  return findings
}

// ---------------------------------------------------------------------------
// High-confidence garbled / cross-script scanner (B3)
// ---------------------------------------------------------------------------

const EXOTIC_SCRIPT_RE = /[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Sinhala}\p{Script=Georgian}\p{Script=Armenian}\p{Script=Ethiopic}]/u
const BASE_SCRIPT_RE = /[\p{Script=Latin}\p{Script=Han}0-9]/u

const SCRIPT_NAMES = [
  ['Arabic', /\p{Script=Arabic}/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
  ['Hebrew', /\p{Script=Hebrew}/u],
  ['Thai', /\p{Script=Thai}/u],
  ['Bengali', /\p{Script=Bengali}/u],
  ['Tamil', /\p{Script=Tamil}/u],
  ['Telugu', /\p{Script=Telugu}/u],
  ['Kannada', /\p{Script=Kannada}/u],
  ['Malayalam', /\p{Script=Malayalam}/u],
  ['Myanmar', /\p{Script=Myanmar}/u],
  ['Khmer', /\p{Script=Khmer}/u],
  ['Sinhala', /\p{Script=Sinhala}/u],
  ['Georgian', /\p{Script=Georgian}/u],
  ['Armenian', /\p{Script=Armenian}/u],
  ['Ethiopic', /\p{Script=Ethiopic}/u],
]

function detectExoticScriptName(token) {
  for (const [name, re] of SCRIPT_NAMES) {
    if (re.test(token)) return name
  }
  return 'Other'
}

function stripNonProse(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, ' ')
    .replace(/(?<![\w])\/[\w@.+:/-]+/g, ' ')
}

export function maskToken(token) {
  const len = token.length
  if (len <= 6) return `${token.slice(0, 1)}***(len=${len})`
  if (len <= 10) return `${token.slice(0, 2)}…${token.slice(-1)}(len=${len})`
  return `${token.slice(0, 3)}…${token.slice(-2)}(len=${len})`
}

export function detectGarbledTokens(summaryText, sourceCorpus, previousSummary = '') {
  if (typeof summaryText !== 'string' || summaryText.length === 0) return []
  const cleaned = stripNonProse(summaryText)
  const hits = []
  const seen = new Set()

  const tokens = cleaned.split(/[\s,;:!?()[\]{}<>"'“”‘’、，。；：！？（）【】《》]+/).filter(Boolean)
  for (const rawTok of tokens) {
    const token = rawTok.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')
    if (token.length < 3) continue
    if (seen.has(token)) continue
    const hasExotic = EXOTIC_SCRIPT_RE.test(token)
    const hasBase = BASE_SCRIPT_RE.test(token)
    if (!hasExotic || !hasBase) continue
    const glued = /[\p{Script=Latin}\p{Script=Han}0-9]\.?[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Sinhala}\p{Script=Georgian}\p{Script=Armenian}\p{Script=Ethiopic}]|[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Sinhala}\p{Script=Georgian}\p{Script=Armenian}\p{Script=Ethiopic}]\.?[\p{Script=Latin}\p{Script=Han}0-9]/u.test(token)
    if (!glued) continue
    if (sourceCorpus && sourceCorpus.includes(token)) continue
    if (previousSummary && previousSummary.includes(token)) continue
    seen.add(token)
    hits.push({
      script: detectExoticScriptName(token),
      masked: maskToken(token),
    })
  }

  if (summaryText.includes('\uFFFD') && !sourceCorpus?.includes('\uFFFD') && !previousSummary?.includes('\uFFFD')) {
    hits.push({ script: 'U+FFFD', masked: 'U+FFFD' })
  }

  return hits
}

function buildSourceCorpus(view) {
  const parts = []
  for (const entry of view?.entries ?? []) {
    const t = textOf(entry.message)
    if (t) parts.push(t)
  }
  for (const round of view?.transcript?.rounds ?? []) {
    for (const ev of round.events ?? []) {
      if (ev.type === 'tool/call' && typeof ev.data?.arguments === 'string') {
        parts.push(ev.data.arguments)
      } else if (ev.type === 'tool/ptc-dispatch' && Array.isArray(ev.data?.content)) {
        for (const b of ev.data.content) {
          if (b?.type === 'text' && b.text) parts.push(b.text)
        }
      }
    }
  }
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// Prefix cache drop analysis & 4-way attribution (B1)
// ---------------------------------------------------------------------------

function extractTurnStepUsages(events) {
  const byTurn = new Map()
  let currentTurn = null
  for (const ev of events) {
    if (ev?.type === 'turn/start' && Number.isSafeInteger(ev.data?.turn)) {
      currentTurn = ev.data.turn
      continue
    }
    if (ev?.type !== 'assistant/message') continue
    const turn = Number.isSafeInteger(ev.data?.turn) ? ev.data.turn : currentTurn
    if (!Number.isSafeInteger(turn)) continue
    const usage = ev.data?.usage
    if (!usage || typeof usage !== 'object') continue
    const hasCacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens)
    const uncached = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
    const cacheRead = hasCacheRead ? usage.cacheReadTokens : null
    const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
    const output = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
    const billedInput = uncached + (cacheRead ?? 0) + cacheWrite
    const hitRate = hasCacheRead && billedInput > 0 ? cacheRead / billedInput : null
    const step = Number.isSafeInteger(ev.data?.step) ? ev.data.step : 0
    const source = ev.data?.message?.source
    const route = source?.provider && source?.model ? `${source.provider}/${source.model}` : null
    const entry = {
      turn,
      step,
      seq: ev.seq,
      ts: eventTimestampMs(ev),
      uncached,
      cacheRead,
      cacheWrite,
      output,
      billedInput,
      hitRate,
      route,
    }
    if (!byTurn.has(turn)) byTurn.set(turn, [])
    byTurn.get(turn).push(entry)
  }
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, steps]) => {
      steps.sort((a, b) => a.step - b.step || a.seq - b.seq)
      const maxBilledInput = steps.reduce((m, s) => Math.max(m, s.billedInput), 0)
      const totalBilledInput = steps.reduce((sum, s) => sum + s.billedInput, 0)
      return { turn, steps, maxBilledInput, totalBilledInput }
    })
}

function messageSignature(msg) {
  return JSON.stringify([msg?.role ?? null, msg?.source?.kind ?? null, msg?.content ?? null])
}

function messageCharsCount(msg) {
  let n = 0
  for (const b of msg?.content ?? []) {
    if (!b) continue
    if (typeof b.text === 'string') n += b.text.length
    else if (typeof b.arguments === 'string') n += b.arguments.length + (b.name?.length ?? 0)
  }
  return n
}

function eventTimestampMs(ev) {
  const raw = ev?.time ?? ev?.ts ?? ev?.timestamp
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function resolveEffectiveDelay(rawState, defaultDelayTurns = 0) {
  const rawDelay = rawState?.compressionDelayTurns
  if (isValidDelay(rawDelay)) return rawDelay
  if (Number.isSafeInteger(rawDelay) && rawDelay > MAX_COMPRESSION_DELAY_TURNS) return MAX_COMPRESSION_DELAY_TURNS
  return normalizeLoadedDelay(defaultDelayTurns)
}

function stateAsOfCutoff({ cutoffSeq, cutoffTs, rawState, defaultDelayTurns, historyRecords, historyStore, sessionId, prefixView, prefixDigests }) {
  const delay = resolveEffectiveDelay(rawState, defaultDelayTurns)
  const allSegments = getCompactionSegments(rawState, prefixView.transcript)
  const compactions = allSegments.filter((seg) => {
    const endSeq = seg.endSeq ?? seg.coversThroughSeq
    if (!Number.isInteger(endSeq) || endSeq >= cutoffSeq) return false
    if (cutoffTs !== null && Number.isFinite(seg.updatedAt) && seg.updatedAt > cutoffTs) return false
    if (seg.rangeDigest && Array.isArray(seg.roundEndSeqs)) {
      return matchesRangeDigest(prefixView.transcript, seg.roundEndSeqs, seg.rangeDigest)
    }
    return matchesDigest(prefixDigests, endSeq, seg.historyDigest)
  })
  const fullThrough = compactions.reduce((max, seg) => (seg.mode === 'full' && seg.endSeq > max ? seg.endSeq : max), -1)

  let memory = null
  const eligibleAuto = (historyRecords ?? [])
    .filter((r) => (r.kind ?? 'auto') !== 'active' && r.status === 'success'
      && Number.isInteger(r.seq) && r.seq < cutoffSeq && r.seq > fullThrough
      && matchesDigest(prefixDigests, r.seq, r.historyDigest))
    .filter((r) => {
      if (cutoffTs === null) return true
      const doneAt = r.finishedAt ?? r.updatedAt
      return !Number.isFinite(doneAt) || doneAt <= cutoffTs
    })
    .sort((a, b) => b.seq - a.seq)

  for (const rec of eligibleAuto) {
    let summaryText = null
    if (rawState?.memory?.coversThroughSeq === rec.seq && rawState.memory.historyDigest === rec.historyDigest) {
      summaryText = rawState.memory.summary
    } else if (historyStore && rec.summaryDigest) {
      summaryText = historyStore.readSummary(sessionId, rec.seq, rec.historyDigest, rec.summaryDigest, 'auto')
    }
    if (typeof summaryText === 'string' && summaryText.length > 0) {
      memory = {
        coversThroughTurn: rec.coversThroughTurn ?? rec.turn,
        coversThroughSeq: rec.seq,
        summary: collapseDuplicatedSummary(summaryText),
        historyDigest: rec.historyDigest,
        updatedAt: rec.finishedAt ?? rec.updatedAt ?? 0,
      }
      break
    }
  }
  if (!memory && rawState?.memory && rawState.memory.coversThroughSeq < cutoffSeq
    && rawState.memory.coversThroughSeq > fullThrough
    && matchesDigest(prefixDigests, rawState.memory.coversThroughSeq, rawState.memory.historyDigest)
    && (cutoffTs === null || !Number.isFinite(rawState.memory.updatedAt) || rawState.memory.updatedAt <= cutoffTs)) {
    memory = rawState.memory
  }

  return {
    schema: 1,
    sessionId,
    compressionDelayTurns: delay,
    compactions,
    compaction: compactions.length === 1 && compactions[0].mode === 'full' ? rawState?.compaction ?? null : null,
    memory,
    archive: null,
    spill: null,
    compression: { last: null, retry: null },
  }
}

function replayMessagesAtSeq({ header, events, cutoffSeq, rawState, defaultDelayTurns, historyRecords, historyStore, sessionId, mode, sdk, programToolName, buildMessages }) {
  const sliceIndex = events.findIndex(ev => ev.seq >= cutoffSeq)
  const prefixEvents = sliceIndex >= 0 ? events.slice(0, sliceIndex) : events
  const cutoffEv = sliceIndex >= 0 ? events[sliceIndex] : null
  const cutoffTs = eventTimestampMs(cutoffEv)
  const replayed = replaySessionHistory(header, prefixEvents, { sessionId, programToolName, sdk })
  const prefixDigests = effectiveDigests(replayed.view)
  const stateAt = stateAsOfCutoff({
    cutoffSeq,
    cutoffTs,
    rawState,
    defaultDelayTurns,
    historyRecords,
    historyStore,
    sessionId,
    prefixView: replayed.view,
    prefixDigests,
  })
  return buildMessages({ view: replayed.view, state: stateAt, sessionId, mode })
}

function headerEndIndex(messages) {
  for (let i = 0; i < messages.length; i += 1) {
    if (isHistoryOrDialogueBoundary(messages[i])) return i
  }
  return messages.length
}

function isExpectedEssenceTransitionMsg(pMsg, cMsg) {
  const expectedKinds = new Set(['slim-memory', 'slim-compaction', 'slim-context'])
  if (expectedKinds.has(pMsg?.source?.kind) || expectedKinds.has(cMsg?.source?.kind)) return true
  if (parseSlimRoundTurn(cMsg) !== null) return true
  if (pMsg && (pMsg.role === 'assistant' || pMsg.role === 'tool' || isRealUserMessage(pMsg)) && !cMsg) return true
  return false
}

function analyzeCacheDrops({
  header,
  events,
  rawState,
  defaultDelayTurns,
  historyRecords,
  historyStore,
  sessionId,
  mode,
  sdk,
  programToolName,
  buildMessages,
  verbose,
}) {
  const turns = extractTurnStepUsages(events)
  const findings = []
  let expectedPrefixShifts = 0
  let totalMainBilledInput = 0
  for (const t of turns) totalMainBilledInput += t.totalBilledInput

  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1]
    const curr = turns[i]
    const currFirst = curr.steps[0]
    if (!currFirst) continue
    if (prev.maxBilledInput <= CACHE_DROP_PREV_INPUT_MIN) continue
    if (currFirst.hitRate === null) continue
    if (currFirst.hitRate >= CACHE_DROP_HIT_RATE_MAX) continue

    const prevLast = prev.steps.at(-1)
    let attribution = '前缀对比不可用'
    let firstDiff = null
    let sharedPrefixRatio = null
    let cause = 'unknown'
    let suppressExpected = false
    try {
      const prevMsgs = replayMessagesAtSeq({
        header,
        events,
        cutoffSeq: prevLast.seq,
        rawState,
        defaultDelayTurns,
        historyRecords,
        historyStore,
        sessionId,
        mode,
        sdk,
        programToolName,
        buildMessages,
      })
      const currMsgs = replayMessagesAtSeq({
        header,
        events,
        cutoffSeq: currFirst.seq,
        rawState,
        defaultDelayTurns,
        historyRecords,
        historyStore,
        sessionId,
        mode,
        sdk,
        programToolName,
        buildMessages,
      })
      const minLen = Math.min(prevMsgs.length, currMsgs.length)
      let diffIdx = minLen
      for (let k = 0; k < minLen; k += 1) {
        if (messageSignature(prevMsgs[k]) !== messageSignature(currMsgs[k])) {
          diffIdx = k
          break
        }
      }
      const prevTotalChars = prevMsgs.reduce((s, m) => s + messageCharsCount(m), 0)
      const sharedChars = prevMsgs.slice(0, diffIdx).reduce((s, m) => s + messageCharsCount(m), 0)
      sharedPrefixRatio = prevTotalChars > 0 ? sharedChars / prevTotalChars : 1
      const prevHeaderEnd = headerEndIndex(prevMsgs)
      const currHeaderEnd = headerEndIndex(currMsgs)
      const headerEnd = Math.max(prevHeaderEnd, currHeaderEnd)
      const pMsg = prevMsgs[diffIdx]
      const cMsg = currMsgs[diffIdx]
      const pKind = pMsg ? `${pMsg.role}/${pMsg.source?.kind ?? pMsg.role}` : '(none)'
      const cKind = cMsg ? `${cMsg.role}/${cMsg.source?.kind ?? cMsg.role}` : '(none)'
      const pRank = headerRank(pMsg)
      const cRank = headerRank(cMsg)
      const routeChanged = prevLast.route && currFirst.route && prevLast.route !== currFirst.route

      if (diffIdx < headerEnd && ((pRank >= 0 && pRank <= 2) || (cRank >= 0 && cRank <= 2))) {
        // Category 1: Abnormal baseline header change (system / initial agent-instructions / initial skill-catalog).
        cause = 'baseline_header_change'
        firstDiff = { index: diffIdx, prevKind: pKind, currKind: cKind }
        attribution = `异常基线头部变动（首个差异 idx=${diffIdx}: ${pKind} -> ${cKind}，共享前缀 ${(sharedPrefixRatio * 100).toFixed(1)}%）`
      } else if (diffIdx < headerEnd && (pRank === 3 || cRank === 3)) {
        // Category 2: Runtime environment refresh (runtime-context changed in header).
        cause = 'runtime_context_change'
        firstDiff = { index: diffIdx, prevKind: pKind, currKind: cKind }
        attribution = `运行环境刷新导致前缀变动（idx=${diffIdx} runtime-context 变化，共享前缀 ${(sharedPrefixRatio * 100).toFixed(1)}%）`
      } else if (diffIdx >= prevMsgs.length || sharedPrefixRatio >= 0.85) {
        // Category 4: Prefix matches (~100% or >=85%), likely upstream cache expiry/routing switch.
        cause = 'upstream_cache_miss'
        attribution = `消息前缀一致（共享前缀 ${(sharedPrefixRatio * 100).toFixed(1)}%），疑似上游缓存过期/切换${routeChanged ? '（且模型路由切换）' : ''}`
      } else if (diffIdx >= headerEnd && isExpectedEssenceTransitionMsg(pMsg, cMsg)) {
        // Category 3: Expected Essence turn slimming / <slim-memory> advancement / /compact (headers identical).
        cause = 'expected_essence_advancement'
        suppressExpected = true
        expectedPrefixShifts += 1
      } else {
        cause = 'plugin_prefix_change'
        firstDiff = { index: diffIdx, prevKind: pKind, currKind: cKind }
        attribution = `历史区非预期前缀变动（首个差异 idx=${diffIdx}: ${pKind} -> ${cKind}，共享前缀 ${(sharedPrefixRatio * 100).toFixed(1)}%）`
      }
    } catch {
      attribution = '消息前缀重放失败，无法完成归因'
    }

    if (suppressExpected) continue
    const hitPct = (currFirst.hitRate * 100).toFixed(1)
    const prevK = (prev.maxBilledInput / 1000).toFixed(1)
    findings.push({
      severity: 'warn',
      ruleId: 'cache.prefix_drop',
      summary: `第 ${prev.turn}→${curr.turn} 轮首步缓存命中率骤降至 ${hitPct}%（上轮输入 ${prevK}K）：${attribution}`,
      clue: `turn=${prev.turn}->${curr.turn}, seq=${currFirst.seq}`,
      meta: {
        prevTurn: prev.turn,
        turn: curr.turn,
        prevBilledInput: prev.maxBilledInput,
        hitRate: currFirst.hitRate,
        cause,
        sharedPrefixRatio,
        ...(verbose && firstDiff ? { firstDiff } : {}),
      },
    })
  }

  return { findings, totalMainBilledInput, expectedPrefixShifts }
}

// ---------------------------------------------------------------------------
// Preset timeline & metadata helpers
// ---------------------------------------------------------------------------

function detectPresetTimeline(header, events) {
  const initialPreset = typeof header?.agentPreset === 'string' && header.agentPreset.trim()
    ? header.agentPreset.trim()
    : null
  const changes = []
  let hasSlimPolicy = false
  let hasRunCodePolicy = false
  for (const ev of events) {
    if (ev?.type === 'agent-preset/selected') {
      const selected = typeof ev.data?.agentPreset === 'string' && ev.data.agentPreset.trim()
        ? ev.data.agentPreset.trim()
        : (typeof ev.data?.preset === 'string' && ev.data.preset.trim() ? ev.data.preset.trim() : null)
      if (selected) changes.push({ seq: ev.seq ?? 0, preset: selected })
    } else if (ev?.type === 'system/message') {
      const t = textOf(ev.data?.message)
      if (t.includes('Slim context policy')) {
        hasSlimPolicy = true
        if (t.includes('run_code')) hasRunCodePolicy = true
      }
    }
  }
  const presetAtSeq = (seq) => {
    let current = initialPreset
    for (const ch of changes) {
      if (ch.seq <= seq) current = ch.preset
      else break
    }
    return current
  }
  const finalPreset = changes.length > 0 ? changes.at(-1).preset : initialPreset
  let mode = 'ptc'
  if (finalPreset === 'slim-standard') mode = 'standard'
  else if (finalPreset === 'slim') mode = 'ptc'
  else if (hasSlimPolicy) mode = hasRunCodePolicy ? 'ptc' : 'standard'

  const isPresetNonEssence = (p) => Boolean(p && !ESSENCE_PRESETS.has(p))
  return {
    initialPreset,
    finalPreset,
    changes,
    presetAtSeq,
    isPresetNonEssence,
    mode,
    hasSlimPolicy,
    isNonSlimFinalPreset: isPresetNonEssence(finalPreset),
  }
}

function findForkBoundarySeq(header, events) {
  if (Number.isSafeInteger(header?.inheritedEventCount) && header.inheritedEventCount > 0) {
    return header.inheritedEventCount
  }
  for (const ev of events) {
    if (ev?.type === 'session/end-seed' && ev.data?.inherited === true && Number.isSafeInteger(ev.seq)) {
      return ev.seq
    }
  }
  return null
}

function recordKindOf(raw) {
  return raw?.kind === 'active' || raw?.reason === 'active' ? 'active' : 'auto'
}

function isRecordProvenanceValid(record, digests, transcript) {
  if (!record) return false
  if (recordKindOf(record) === 'active'
    && typeof record.rangeDigest === 'string' && record.rangeDigest.length > 0
    && Array.isArray(record.roundEndSeqs) && record.roundEndSeqs.length > 0
    && transcript) {
    return matchesRangeDigest(transcript, record.roundEndSeqs, record.rangeDigest)
  }
  return matchesDigest(digests, record.seq, record.historyDigest)
}

function isSegmentProvenanceValid(seg, digests, transcript) {
  if (!seg || typeof seg !== 'object') return false
  const endSeq = seg.endSeq ?? seg.coversThroughSeq
  if (typeof seg.rangeDigest === 'string' && seg.rangeDigest.startsWith('range-v1:') && Array.isArray(seg.roundEndSeqs)) {
    if (!matchesRangeDigest(transcript, seg.roundEndSeqs, seg.rangeDigest)) return false
    if (seg.mode === 'full' && typeof seg.historyDigest === 'string' && seg.historyDigest.startsWith('effective-v1:')) {
      if (!matchesDigest(digests, endSeq, seg.historyDigest)) return false
    }
    return true
  }
  return matchesDigest(digests, endSeq, seg.historyDigest)
}

function latestMtimeMs(paths) {
  let max = 0
  for (const p of paths) {
    if (!p) continue
    try {
      const st = statSync(p)
      if (st.mtimeMs > max) max = st.mtimeMs
    } catch {
      // missing
    }
  }
  return max
}

// ---------------------------------------------------------------------------
// Core single-session audit
// ---------------------------------------------------------------------------

export function auditSession({
  sessionId,
  key,
  sessionsDir,
  logPath = null,
  corruptBackups = [],
  sdk = null,
  defaultDelayTurns = 0,
  now = Date.now(),
  verbose = false,
  programToolName = 'run_code',
  buildMessages = buildSlimMessages,
}) {
  const findings = []
  const resolvedKey = key ?? (sessionId ? sha256Hex(sessionId) : null)
  const statePath = resolvedKey ? join(sessionsDir, `${resolvedKey}.json`) : null
  const indexPath = resolvedKey ? join(sessionsDir, 'compression', `${resolvedKey}.json`) : null
  const summaryDir = resolvedKey ? join(sessionsDir, 'compression', resolvedKey) : null
  const historyStore = new SlimHistoryStore(sessionsDir)

  const sessionMtime = latestMtimeMs([statePath, indexPath, logPath])
  const isRecentlyActive = sessionMtime > 0 && (now - sessionMtime) < ACTIVE_GRACE_MS

  // --- A1: Corrupt backups ---
  for (const backupName of corruptBackups) {
    findings.push({
      severity: 'error',
      ruleId: 'store.corrupt_backup',
      summary: '存在损坏备份文件（.corrupt*）',
      clue: backupName,
    })
  }

  // --- A1: Read state sidecar strictly ---
  let rawState = null
  let effectiveSessionId = sessionId ?? null
  if (statePath && existsSync(statePath)) {
    const stateRead = readStrictUtf8Json(statePath)
    if (!stateRead.ok) {
      findings.push({
        severity: 'error',
        ruleId: stateRead.kind === 'utf8' ? 'store.invalid_utf8' : 'store.invalid_json',
        summary: stateRead.kind === 'utf8' ? '会话状态文件非严格 UTF-8 编码' : '会话状态文件 JSON 解析或结构失败',
        clue: basename(statePath),
      })
    } else {
      rawState = stateRead.data
      if (rawState.schema !== 1) {
        findings.push({
          severity: 'error',
          ruleId: 'store.invalid_schema',
          summary: `会话状态文件 schema 版本无效（期望 1，实际 ${String(rawState.schema)}）`,
          clue: basename(statePath),
        })
      }
      if (typeof rawState.sessionId === 'string' && rawState.sessionId.length > 0) {
        if (!effectiveSessionId) effectiveSessionId = rawState.sessionId
        if (resolvedKey && sha256Hex(rawState.sessionId) !== resolvedKey) {
          findings.push({
            severity: 'error',
            ruleId: 'store.key_mismatch',
            summary: '状态文件名 SHA-256 键与内部 sessionId 不一致',
            clue: basename(statePath),
          })
        }
      } else {
        findings.push({
          severity: 'error',
          ruleId: 'store.key_mismatch',
          summary: '状态文件缺少有效 sessionId 字段',
          clue: basename(statePath),
        })
      }
    }
  }

  // --- A1: Read compression index strictly ---
  let rawIndex = null
  let normalizedHistory = null
  if (indexPath && existsSync(indexPath)) {
    const idxRead = readStrictUtf8Json(indexPath)
    if (!idxRead.ok) {
      findings.push({
        severity: 'error',
        ruleId: idxRead.kind === 'utf8' ? 'store.invalid_utf8' : 'store.invalid_json',
        summary: idxRead.kind === 'utf8' ? '压缩索引文件非严格 UTF-8 编码' : '压缩索引文件 JSON 解析或结构失败',
        clue: `compression/${basename(indexPath)}`,
      })
    } else {
      rawIndex = idxRead.data
      if (rawIndex.schema !== 1) {
        findings.push({
          severity: 'error',
          ruleId: 'store.invalid_schema',
          summary: `压缩索引文件 schema 版本无效（期望 1，实际 ${String(rawIndex.schema)}）`,
          clue: `compression/${basename(indexPath)}`,
        })
      }
      if (typeof rawIndex.sessionId === 'string' && rawIndex.sessionId.length > 0) {
        if (!effectiveSessionId) effectiveSessionId = rawIndex.sessionId
        if (resolvedKey && sha256Hex(rawIndex.sessionId) !== resolvedKey) {
          findings.push({
            severity: 'error',
            ruleId: 'store.key_mismatch',
            summary: '压缩索引文件名 SHA-256 键与内部 sessionId 不一致',
            clue: `compression/${basename(indexPath)}`,
          })
        }
      } else {
        findings.push({
          severity: 'error',
          ruleId: 'store.key_mismatch',
          summary: '压缩索引文件缺少有效 sessionId 字段',
          clue: `compression/${basename(indexPath)}`,
        })
      }
      if (effectiveSessionId) {
        normalizedHistory = normalizeHistory(rawIndex, effectiveSessionId)
      }
    }
  }

  // --- A1: Scan all summary files in compression/<key>/ ---
  const summaryFilesByName = new Map()
  if (summaryDir && existsSync(summaryDir)) {
    let entries = []
    try {
      entries = readdirSync(summaryDir)
    } catch {
      entries = []
    }
    for (const fname of entries) {
      if (fname.includes('.corrupt')) {
        findings.push({
          severity: 'error',
          ruleId: 'store.corrupt_backup',
          summary: '摘要目录存在损坏备份文件（.corrupt*）',
          clue: `compression/${resolvedKey.slice(0, 8)}/${fname}`,
        })
        continue
      }
      if (!fname.endsWith('.json')) continue
      const fpath = join(summaryDir, fname)
      const res = readStrictUtf8Json(fpath)
      if (!res.ok) {
        findings.push({
          severity: 'error',
          ruleId: res.kind === 'utf8' ? 'store.invalid_utf8' : 'store.invalid_json',
          summary: res.kind === 'utf8' ? '摘要正文文件非严格 UTF-8 编码' : '摘要正文文件 JSON 解析或结构失败',
          clue: fname,
        })
        continue
      }
      const doc = res.data
      if (doc.schema !== 1) {
        findings.push({
          severity: 'error',
          ruleId: 'store.invalid_schema',
          summary: `摘要正文文件 schema 版本无效（期望 1，实际 ${String(doc.schema)}）`,
          clue: fname,
        })
      }
      if (effectiveSessionId && doc.sessionId !== effectiveSessionId) {
        findings.push({
          severity: 'error',
          ruleId: 'store.key_mismatch',
          summary: '摘要正文文件内部 sessionId 与当前会话不一致',
          clue: fname,
        })
      }
      summaryFilesByName.set(fname, doc)
      if (typeof doc.summary === 'string' && collapseDuplicatedSummary(doc.summary) !== doc.summary) {
        findings.push({
          severity: 'error',
          ruleId: 'summary.duplicated',
          summary: '独立摘要正文文件存在整份双倍重复',
          clue: `${fname} (seq=${doc.seq ?? '?'})`,
        })
      }
    }
  }

  // --- A2: Whole-summary duplication check on state fields ---
  if (typeof rawState?.memory?.summary === 'string'
    && collapseDuplicatedSummary(rawState.memory.summary) !== rawState.memory.summary) {
    findings.push({
      severity: 'error',
      ruleId: 'summary.duplicated',
      summary: 'state.memory.summary 存在整份双倍重复',
      clue: `turn=${rawState.memory.coversThroughTurn ?? '?'}, seq=${rawState.memory.coversThroughSeq ?? '?'}`,
    })
  }
  if (typeof rawState?.compaction?.summary === 'string'
    && collapseDuplicatedSummary(rawState.compaction.summary) !== rawState.compaction.summary) {
    findings.push({
      severity: 'error',
      ruleId: 'summary.duplicated',
      summary: 'state.compaction.summary 存在整份双倍重复',
      clue: `turn=${rawState.compaction.coversThroughTurn ?? '?'}, seq=${rawState.compaction.coversThroughSeq ?? '?'}`,
    })
  }
  for (const seg of Array.isArray(rawState?.compactions) ? rawState.compactions : []) {
    if (typeof seg?.summary === 'string' && collapseDuplicatedSummary(seg.summary) !== seg.summary) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.duplicated',
        summary: 'state.compactions[] 分段摘要存在整份双倍重复',
        clue: `seg=${seg.id ?? '?'}, turns=${seg.startTurn ?? '?'}–${seg.endTurn ?? '?'}`,
      })
    }
  }

  // --- A6: Accounting anomalies (checked on raw index records + usageEvents) ---
  const rawRecords = Array.isArray(rawIndex?.records) ? rawIndex.records : []
  const rawUsageEvents = Array.isArray(rawIndex?.usageEvents) ? rawIndex.usageEvents : []
  const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'uncachedInputTokens']
  for (const rec of rawRecords) {
    if (!rec || typeof rec !== 'object') continue
    const neg = tokenFields.filter(f => typeof rec[f] === 'number' && rec[f] < 0)
    if (neg.length > 0) {
      findings.push({
        severity: 'error',
        ruleId: 'accounting.negative_tokens',
        summary: `压缩记录出现负值 Token（${neg.join(', ')}）`,
        clue: `turn=${rec.turn ?? '?'}, seq=${rec.seq ?? '?'}, kind=${recordKindOf(rec)}`,
      })
    }
    if (recordKindOf(rec) === 'active'
      && (rec.status === 'success' || rec.status === 'failed')
      && rec.finishedAt != null
      && rec.durationMs === 0) {
      findings.push({
        severity: 'error',
        ruleId: 'accounting.zero_duration_active',
        summary: '已结束的主动压缩记录 durationMs 为 0',
        clue: `turn=${rec.turn ?? '?'}, seq=${rec.seq ?? '?'}, id=${rec.recordId ?? 'legacy'}`,
      })
    }
    if (rec.status === 'success'
      && Object.prototype.hasOwnProperty.call(rec, 'totalInputChars')
      && rec.totalInputChars === 0) {
      findings.push({
        severity: 'error',
        ruleId: 'accounting.zero_input_chars',
        summary: '新格式已完成压缩记录的 totalInputChars 为 0',
        clue: `turn=${rec.turn ?? '?'}, seq=${rec.seq ?? '?'}, kind=${recordKindOf(rec)}`,
      })
    }
  }
  for (let i = 0; i < rawUsageEvents.length; i += 1) {
    const ev = rawUsageEvents[i]
    if (!ev || typeof ev !== 'object') continue
    const neg = tokenFields.filter(f => typeof ev[f] === 'number' && ev[f] < 0)
    if (neg.length > 0) {
      findings.push({
        severity: 'error',
        ruleId: 'accounting.negative_tokens',
        summary: `压缩用量账本 usageEvents 出现负值 Token（${neg.join(', ')}）`,
        clue: `usageEvents[${i}]`,
      })
    }
  }

  // --- A2: Summary file existence, header alignment, SHA-256, and orphan files ---
  const records = normalizedHistory?.records ?? []
  const loadedSummaryTextByRec = new Map()
  const matchedSummaryFiles = new Set()
  for (const rec of records) {
    if (rec.status !== 'success') continue
    const expectedPath = effectiveSessionId
      ? historyStore.summaryPath(effectiveSessionId, rec.seq, rec.kind, rec.recordId)
      : null
    const fname = expectedPath ? basename(expectedPath) : null
    if (fname) matchedSummaryFiles.add(fname)

    if (!rec.summaryDigest) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.missing_digest',
        summary: '成功压缩记录缺少 summaryDigest 校验摘要',
        clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}${rec.recordId ? `, id=${rec.recordId}` : ''}`,
      })
      continue
    }
    const doc = fname ? summaryFilesByName.get(fname) : null
    if (!doc) {
      if (rec.summarySaved !== false) {
        findings.push({
          severity: 'error',
          ruleId: 'summary.missing_file',
          summary: '成功压缩记录缺少对应的独立摘要正文文件',
          clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}${rec.recordId ? `, id=${rec.recordId}` : ''}`,
        })
      }
      continue
    }
    // Mirror SlimHistoryStore.readSummary header checks strictly: schema, seq, kind, recordId, historyDigest.
    const headerMismatches = []
    if (doc.seq !== rec.seq) headerMismatches.push(`seq:${doc.seq}!=${rec.seq}`)
    if (recordKindOf(doc) !== rec.kind) headerMismatches.push(`kind:${recordKindOf(doc)}!=${rec.kind}`)
    if ((doc.recordId ?? null) !== (rec.recordId ?? null)) headerMismatches.push('recordId mismatch')
    if (rec.historyDigest && doc.historyDigest !== rec.historyDigest) headerMismatches.push('historyDigest mismatch')
    if (headerMismatches.length > 0) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.header_mismatch',
        summary: `独立摘要文件头字段与压缩索引记录不一致（${headerMismatches.join(', ')}）`,
        clue: `${fname} (turn=${rec.turn}, seq=${rec.seq})`,
      })
    }
    if (typeof doc.summary !== 'string' || summaryDigestFor(doc.summary) !== rec.summaryDigest) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.digest_mismatch',
        summary: '摘要正文文件 SHA-256 与索引记录 summaryDigest 不一致',
        clue: `${fname} (turn=${rec.turn}, seq=${rec.seq})`,
      })
    } else {
      loadedSummaryTextByRec.set(rec, doc.summary)
    }
  }

  // Flag orphan summary files (warn: SlimHistoryStore.readSummary only reads indexed paths by digest,
  // so orphans cannot pollute runtime context, and may arise from interrupted reconcile cleanup or legacy migration).
  for (const fname of summaryFilesByName.keys()) {
    if (!matchedSummaryFiles.has(fname)) {
      findings.push({
        severity: 'warn',
        ruleId: 'summary.orphan_file',
        summary: '摘要目录存在未被任何成功压缩记录引用的孤立文件（不污染运行时上下文，可能为清理残留）',
        clue: fname,
      })
    }
  }

  // --- A4: Hanging transient records (excluding active sessions written within 2 minutes) ---
  const hangingSeqs = new Set()
  for (const rec of records) {
    if (!TRANSIENT_STATUSES.has(rec.status)) continue
    if (isRecentlyActive) continue
    hangingSeqs.add(rec.seq)
    findings.push({
      severity: 'error',
      ruleId: 'history.hanging_record',
      summary: `压缩记录卡在 ${rec.status} 状态（超过 2 分钟无写入）`,
      clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}`,
    })
  }

  // --- B2: Memory bloat & redundant rewrite ---
  const memLen = typeof rawState?.memory?.summary === 'string' ? rawState.memory.summary.length : 0
  const maxRecMemChars = records.reduce((m, r) => Math.max(m, r.memoryChars ?? 0), 0)
  if (memLen > MEMORY_BLOAT_CHARS || maxRecMemChars > MEMORY_BLOAT_CHARS) {
    const worst = Math.max(memLen, maxRecMemChars)
    findings.push({
      severity: 'warn',
      ruleId: 'memory.bloat',
      summary: `补充记忆体积偏大（${worst} 字符 > ${MEMORY_BLOAT_CHARS}）`,
      clue: `memoryChars=${worst}`,
    })
  }
  const autoSuccessAsc = records
    .filter(r => r.kind !== 'active' && r.status === 'success' && r.summaryDigest)
    .sort((a, b) => a.seq - b.seq || a.turn - b.turn)
  for (let i = 1; i < autoSuccessAsc.length; i += 1) {
    const prev = autoSuccessAsc[i - 1]
    const curr = autoSuccessAsc[i]
    if (prev.summaryDigest !== curr.summaryDigest) continue
    const summaryText = loadedSummaryTextByRec.get(curr)
    if (typeof summaryText === 'string' && isEmptyMemory(summaryText)) continue
    const memChars = curr.memoryChars ?? (typeof summaryText === 'string' ? summaryText.length : 0)
    const billed = billedInputTokens(curr)
    const outTok = curr.outputTokens ?? 0
    const inChars = curr.totalInputChars ?? curr.inputChars ?? 0
    const hasStreamedOutputChars = Number.isSafeInteger(curr.totalOutputChars)
    let substantial = false
    let outLabel = ''
    if (hasStreamedOutputChars) {
      const streamedChars = curr.totalOutputChars
      // Small streamed output (e.g. tools-mode finish_memory({}) with high hidden reasoning tokens)
      // or output far smaller than memory is a clean no-op / lightweight check, not a redundant rewrite.
      const tinyComparedToMemory = memChars > 0
        && streamedChars < Math.min(REDUNDANT_REWRITE_MIN_CHARS, Math.floor(memChars * 0.5))
      if (streamedChars > REDUNDANT_REWRITE_NOOP_MAX_CHARS && !tinyComparedToMemory) {
        substantial = streamedChars >= REDUNDANT_REWRITE_MIN_CHARS
          || (memChars >= 500 && streamedChars >= Math.floor(memChars * 0.8))
      }
      outLabel = `${streamedChars} chars${outTok > 0 ? ` / ${outTok} tok` : ''}`
    } else {
      // Legacy records predate totalOutputChars (always full text-mode output).
      const legacyOutChars = curr.outputChars ?? 0
      substantial = legacyOutChars >= REDUNDANT_REWRITE_MIN_CHARS
        || outTok >= 500
        || (billed >= 30_000 && outTok >= 200)
        || (billed === 0 && legacyOutChars >= REDUNDANT_REWRITE_MIN_CHARS && inChars >= 20_000)
      outLabel = outTok > 0 ? `${outTok} tok` : `${legacyOutChars} chars`
    }
    if (substantial) {
      findings.push({
        severity: 'warn',
        ruleId: 'memory.redundant_rewrite',
        summary: `连续自动压缩摘要 SHA-256 完全一致却生成了大量重写输出（in=${billed || inChars}, out=${outLabel}）`,
        clue: `turn=${prev.turn}->${curr.turn}, seq=${curr.seq}${curr.compressionMode ? `, mode=${curr.compressionMode}` : ''}`,
      })
    }
  }

  // --- B4: Latency & transport retries ---
  const TRANSPORT_ERROR_RE = /TIMEOUT|NETWORK|STREAM|ECONN|ETIMEDOUT|ENOTFOUND|SOCKET|FETCH|ABORT|50\d|RATE_LIMIT|OVERLOADED/i
  for (const rec of records) {
    if (rec.durationMs > HIGH_LATENCY_MS) {
      findings.push({
        severity: 'warn',
        ruleId: 'perf.high_cost_or_latency',
        summary: `单次压缩耗时偏高（${(rec.durationMs / 1000).toFixed(1)}s > 60s）`,
        clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}`,
      })
    }
    if (rec.attempts >= 3 || (rec.attempts >= 2 && rec.errorCode && TRANSPORT_ERROR_RE.test(rec.errorCode))) {
      findings.push({
        severity: 'warn',
        ruleId: 'perf.high_cost_or_latency',
        summary: `单次压缩发生多次重试（attempts=${rec.attempts}${rec.errorCode ? `, code=${rec.errorCode}` : ''}）`,
        clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}`,
      })
    }
  }

  // --- Native log reading & replay ---
  if (!logPath || !existsSync(logPath)) {
    return {
      sessionId: effectiveSessionId ?? resolvedKey ?? 'unknown',
      key: resolvedKey,
      status: 'no-log',
      replayMode: 'none',
      incomplete: false,
      closedRounds: 0,
      findings,
      stats: {
        hasState: Boolean(rawState),
        hasIndex: Boolean(rawIndex),
        recordCount: records.length,
      },
    }
  }

  const parsedLog = readSessionLogFile(logPath)
  if (parsedLog.truncatedTail) {
    findings.push({
      severity: 'warn',
      ruleId: 'log.truncated_tail',
      summary: '原生 zstd 日志尾帧或末尾行被截断，已跳过坏尾并校验前序完整事件',
      clue: `frames=${parsedLog.frames}, events=${parsedLog.events.length}`,
    })
  }
  if (!parsedLog.ok) {
    const isCorruptZstd = parsedLog.kind === 'corrupt_zstd'
    findings.push({
      severity: 'error',
      ruleId: isCorruptZstd
        ? 'store.corrupt_zstd'
        : (parsedLog.kind === 'utf8' ? 'store.invalid_utf8' : 'store.invalid_json'),
      summary: isCorruptZstd
        ? `原生 zstd 日志存在不可恢复的损坏帧（frame=${parsedLog.corruptFrameIndex ?? 0}/${parsedLog.totalMagicFrames ?? '?'}）`
        : `原生会话日志解析失败（${parsedLog.kind}）`,
      clue: basename(logPath),
    })
    return {
      sessionId: effectiveSessionId ?? resolvedKey ?? 'unknown',
      key: resolvedKey,
      status: 'log-error',
      replayMode: 'none',
      incomplete: true,
      closedRounds: 0,
      findings,
      stats: {
        hasState: Boolean(rawState),
        hasIndex: Boolean(rawIndex),
        recordCount: records.length,
      },
    }
  }

  const { header, events } = parsedLog
  if (!effectiveSessionId && typeof header?.id === 'string') effectiveSessionId = header.id

  const replayed = replaySessionHistory(header, events, {
    sessionId: effectiveSessionId,
    programToolName,
    sdk,
  })
  const { view, replayMode, incomplete } = replayed
  const { transcript } = view
  const digests = effectiveDigests(view)
  const presetInfo = detectPresetTimeline(header, events)
  const sdkErrorText = replayed.sdkError ? sanitizeErrorMessage(replayed.sdkError) : null

  if (incomplete) {
    findings.push({
      severity: 'warn',
      ruleId: 'replay.incomplete_without_sdk',
      summary: `会话含 surfaceOp 替换或投影事件，但无法用原生 SDK 还原，已标为未完整校验${sdkErrorText ? `（SDK 异常：${sdkErrorText}）` : ''}`,
      clue: `replacement=${replayed.surfaceFlags.hasReplacement}, projection=${replayed.surfaceFlags.hasProjection}`,
    })
    return {
      sessionId: effectiveSessionId ?? resolvedKey ?? 'unknown',
      key: resolvedKey,
      status: 'incomplete',
      replayMode,
      incomplete: true,
      closedRounds: transcript.closedRounds.length,
      findings,
      stats: {
        hasState: Boolean(rawState),
        hasIndex: Boolean(rawIndex),
        recordCount: records.length,
        preset: presetInfo.finalPreset,
        mode: presetInfo.mode,
        ...(sdkErrorText ? { sdkError: sdkErrorText } : {}),
      },
    }
  }

  if (sdkErrorText) {
    findings.push({
      severity: 'warn',
      ruleId: 'replay.sdk_fallback_error',
      summary: `原生 SDK 重放抛错，已降级为本地回退还原（${sdkErrorText}）`,
      clue: `events=${events.length}`,
    })
  }

  // Detect sessions switched to a non-Essence preset before the first effective closed round
  // (never ran under Essence in any closed round, and no Slim context policy).
  const allClosedNonEssence = transcript.closedRounds.length > 0
    && !presetInfo.hasSlimPolicy
    && transcript.closedRounds.every(r => presetInfo.isPresetNonEssence(presetInfo.presetAtSeq(r.startSeq))
      && presetInfo.isPresetNonEssence(presetInfo.presetAtSeq(r.endSeq)))
  const noRoundsNonEssence = transcript.closedRounds.length === 0 && presetInfo.isNonSlimFinalPreset && !presetInfo.hasSlimPolicy
  if (allClosedNonEssence || noRoundsNonEssence) {
    return {
      sessionId: effectiveSessionId ?? resolvedKey ?? 'unknown',
      key: resolvedKey,
      status: 'non-essence',
      replayMode,
      incomplete: false,
      closedRounds: transcript.closedRounds.length,
      findings,
      stats: {
        hasState: Boolean(rawState),
        hasIndex: Boolean(rawIndex),
        recordCount: records.length,
        preset: presetInfo.finalPreset,
        mode: presetInfo.mode,
      },
    }
  }

  // --- A3: Provenance & retraction / fork pollution ---
  const rawFullAnchor = fullCompactionAnchor(rawState)
  if (rawState?.memory && typeof rawState.memory === 'object') {
    const m = rawState.memory
    if (!matchesDigest(digests, m.coversThroughSeq, m.historyDigest)) {
      findings.push({
        severity: 'error',
        ruleId: 'provenance.stale_memory',
        summary: 'state.memory 的 historyDigest 与当前有效历史不符（可能撤回/替换后残留过时记忆）',
        clue: `turn=${m.coversThroughTurn ?? '?'}, seq=${m.coversThroughSeq ?? '?'}`,
      })
    } else if (Number.isInteger(m.coversThroughSeq) && m.coversThroughSeq <= rawFullAnchor) {
      findings.push({
        severity: 'error',
        ruleId: 'provenance.stale_memory',
        summary: 'state.memory 未高于全量主动压缩锚点，属于过时残留',
        clue: `memorySeq=${m.coversThroughSeq} <= fullAnchor=${rawFullAnchor}`,
      })
    }
  }

  if (Array.isArray(rawState?.compactions) && rawState.compactions.length > 0) {
    for (const seg of rawState.compactions) {
      if (!seg || typeof seg !== 'object') continue
      const endSeq = seg.endSeq ?? seg.coversThroughSeq
      if (!isSegmentProvenanceValid(seg, digests, transcript)) {
        findings.push({
          severity: 'error',
          ruleId: 'provenance.stale_compaction',
          summary: 'state.compactions[] 分段摘要的 rangeDigest/historyDigest 与有效历史不符',
          clue: `seg=${seg.id ?? '?'}, turns=${seg.startTurn ?? '?'}–${seg.endTurn ?? '?'}, endSeq=${endSeq ?? '?'}`,
        })
      }
    }
  } else if (rawState?.compaction && typeof rawState.compaction === 'object') {
    if (!matchesDigest(digests, rawState.compaction.coversThroughSeq, rawState.compaction.historyDigest)) {
      findings.push({
        severity: 'error',
        ruleId: 'provenance.stale_compaction',
        summary: 'state.compaction 的 historyDigest 与当前有效历史不符',
        clue: `turn=${rawState.compaction.coversThroughTurn ?? '?'}, seq=${rawState.compaction.coversThroughSeq ?? '?'}`,
      })
    }
  }

  if (rawState?.archive && typeof rawState.archive === 'object') {
    if (!matchesDigest(digests, rawState.archive.throughSeq, rawState.archive.historyDigest)) {
      findings.push({
        severity: 'error',
        ruleId: 'provenance.stale_archive',
        summary: 'state.archive 的 historyDigest 与当前有效历史不符',
        clue: `turn=${rawState.archive.throughTurn ?? '?'}, seq=${rawState.archive.throughSeq ?? '?'}`,
      })
    }
  }

  const rawRetry = rawState?.compression?.retry
  if (rawRetry && typeof rawRetry === 'object') {
    if (!matchesDigest(digests, rawRetry.targetSeq, rawRetry.historyDigest)) {
      findings.push({
        severity: 'error',
        ruleId: rawRetry.exhausted === true ? 'history.stale_retry_exhausted' : 'provenance.stale_retry',
        summary: rawRetry.exhausted === true
          ? 'compression.retry.exhausted 为 true 但对应 historyDigest 已失效'
          : 'compression.retry 的 historyDigest 与当前有效历史不符',
        clue: `turn=${rawRetry.targetTurn ?? '?'}, seq=${rawRetry.targetSeq ?? '?'}`,
      })
    }
  }

  for (const rec of records) {
    if (rec.status !== 'success' && !TRANSIENT_STATUSES.has(rec.status)) continue
    if (!isRecordProvenanceValid(rec, digests, transcript)) {
      findings.push({
        severity: 'error',
        ruleId: 'provenance.stale_record',
        summary: '压缩索引中残留与当前有效历史不符的过时生效记录',
        clue: `turn=${rec.turn}, seq=${rec.seq}, kind=${rec.kind}, status=${rec.status}`,
      })
    }
  }

  // Subagent & seeded fork provenance checks (covering memory, compaction, AND compactions[]).
  const parentId = typeof header?.parentSession === 'string' && header.parentSession.length > 0
    ? header.parentSession
    : null
  let parentState = null
  if (parentId) {
    const parentRead = readStrictUtf8Json(join(sessionsDir, `${sha256Hex(parentId)}.json`))
    if (parentRead.ok) parentState = parentRead.data
  }
  const parentItems = []
  if (parentState?.memory) parentItems.push(parentState.memory)
  if (parentState?.compaction) parentItems.push(parentState.compaction)
  for (const seg of Array.isArray(parentState?.compactions) ? parentState.compactions : []) {
    if (seg && typeof seg === 'object') parentItems.push(seg)
  }
  const parentHistoryDigests = new Set(parentItems.map(x => x.historyDigest).filter(v => typeof v === 'string' && v.length > 0))
  const parentRangeDigests = new Set(parentItems.map(x => x.rangeDigest).filter(v => typeof v === 'string' && v.length > 0))
  const parentSummaryDigests = new Set(
    parentItems
      .map(x => (typeof x.summary === 'string' && x.summary.trim() && !isEmptyMemory(x.summary) ? summaryDigestFor(x.summary) : null))
      .filter(Boolean),
  )
  const createdMs = typeof header?.createdAt === 'number' ? header.createdAt : Date.parse(header?.createdAt ?? '')

  if (parentId && header?.isSeeded !== true) {
    const childEntries = []
    if (rawState?.memory) childEntries.push({ label: 'memory', item: rawState.memory })
    if (rawState?.compaction) childEntries.push({ label: 'compaction', item: rawState.compaction })
    for (const seg of Array.isArray(rawState?.compactions) ? rawState.compactions : []) {
      if (seg && typeof seg === 'object') childEntries.push({ label: `compactions[${seg.id ?? '?'}]`, item: seg })
    }
    for (const { label, item } of childEntries) {
      const leakedByDigest = Boolean(
        (typeof item.historyDigest === 'string' && parentHistoryDigests.has(item.historyDigest))
        || (typeof item.rangeDigest === 'string' && parentRangeDigests.has(item.rangeDigest)),
      )
      const leakedBySummary = Boolean(
        typeof item.summary === 'string' && item.summary.trim() && !isEmptyMemory(item.summary)
        && parentSummaryDigests.has(summaryDigestFor(item.summary)),
      )
      const leakedByTimestamp = Boolean(
        Number.isFinite(createdMs) && Number.isFinite(item.updatedAt) && item.updatedAt < createdMs,
      )
      if (leakedByDigest || leakedBySummary || leakedByTimestamp) {
        findings.push({
          severity: 'error',
          ruleId: 'provenance.subagent_memory_leak',
          summary: `非 seeded 普通子代理的 ${label} 携带了父会话记忆或摘要`,
          clue: `parent=${parentId.slice(0, 16)}, seq=${item.coversThroughSeq ?? item.endSeq ?? '?'}`,
        })
      }
    }
  } else if (header?.isSeeded === true) {
    const forkBoundarySeq = findForkBoundarySeq(header, events)
    if (Number.isSafeInteger(forkBoundarySeq)) {
      const checkInheritedBoundary = (label, item, isSegment = false) => {
        if (!item || typeof item !== 'object') return
        const seq = item.coversThroughSeq ?? item.endSeq
        if (!Number.isInteger(seq) || seq < forkBoundarySeq) return
        const ownValid = isSegment
          ? isSegmentProvenanceValid(item, digests, transcript)
          : matchesDigest(digests, seq, item.historyDigest)
        const sameAsParent = Boolean(
          (typeof item.historyDigest === 'string' && parentHistoryDigests.has(item.historyDigest))
          || (typeof item.rangeDigest === 'string' && parentRangeDigests.has(item.rangeDigest)),
        )
        const predatesFork = Number.isFinite(createdMs) && Number.isFinite(item.updatedAt) && item.updatedAt < createdMs
        if (!ownValid || sameAsParent || predatesFork) {
          findings.push({
            severity: 'error',
            ruleId: 'provenance.fork_boundary_exceeded',
            summary: `seeded 分叉会话的 ${label} coversThroughSeq 越过分叉边界`,
            clue: `coversThroughSeq=${seq} >= forkBoundary=${forkBoundarySeq}`,
          })
        }
      }
      checkInheritedBoundary('memory', rawState?.memory, false)
      checkInheritedBoundary('compaction', rawState?.compaction, false)
      for (const seg of Array.isArray(rawState?.compactions) ? rawState.compactions : []) {
        checkInheritedBoundary(`compactions[${seg?.id ?? '?'}]`, seg, true)
      }
    }
  }

  // --- A2: State alignment with compression index & summary files ---
  const validAutoSuccess = records
    .filter(r => r.kind !== 'active' && r.status === 'success'
      && r.seq === r.coversThroughSeq
      && r.seq > rawFullAnchor
      && isRecordProvenanceValid(r, digests, transcript))
    .sort((a, b) => b.seq - a.seq)

  if (validAutoSuccess.length > 0) {
    const latestAuto = validAutoSuccess[0]
    if (!rawState?.memory || typeof rawState.memory.summary !== 'string') {
      findings.push({
        severity: 'error',
        ruleId: 'summary.state_mismatch',
        summary: '压缩索引存在有效自动成功记录，但 state.memory 缺失',
        clue: `latestAuto turn=${latestAuto.turn}, seq=${latestAuto.seq}`,
      })
    } else {
      const stateMemDigest = summaryDigestFor(rawState.memory.summary)
      const collapsedStateMemDigest = summaryDigestFor(collapseDuplicatedSummary(rawState.memory.summary))
      const seqMismatch = rawState.memory.coversThroughSeq !== latestAuto.seq
      const digestMismatch = Boolean(
        latestAuto.summaryDigest
        && stateMemDigest !== latestAuto.summaryDigest
        && collapsedStateMemDigest !== latestAuto.summaryDigest,
      )
      if (seqMismatch || digestMismatch) {
        findings.push({
          severity: 'error',
          ruleId: 'summary.state_mismatch',
          summary: 'state.memory 与最新有效自动压缩成功记录不一致',
          clue: `stateSeq=${rawState.memory.coversThroughSeq ?? '?'}, latestAutoSeq=${latestAuto.seq}`,
        })
      }
    }
  }

  // Compare active compactions[] segments with their corresponding index records, digests, and summary files.
  for (const seg of Array.isArray(rawState?.compactions) ? rawState.compactions : []) {
    if (!seg || typeof seg.summary !== 'string') continue
    const endSeq = seg.endSeq ?? seg.coversThroughSeq
    const matchingRec = records.find(r => r.kind === 'active' && r.status === 'success'
      && (seg.id && r.recordId ? r.recordId === seg.id : (!r.recordId && r.seq === endSeq)))
    if (!matchingRec) {
      if (rawIndex) {
        findings.push({
          severity: 'error',
          ruleId: 'summary.compaction_unmatched',
          summary: '生效 compactions[] 分段在压缩索引中找不到对应的主动压缩成功记录',
          clue: `seg=${seg.id ?? '?'}, endSeq=${endSeq ?? '?'}`,
        })
      }
      continue
    }
    if (seg.rangeDigest && matchingRec.rangeDigest && seg.rangeDigest !== matchingRec.rangeDigest) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.compaction_mismatch',
        summary: '生效 compactions[] 分段 rangeDigest 与压缩索引记录不一致',
        clue: `seg=${seg.id ?? '?'}, endSeq=${endSeq ?? '?'}`,
      })
    }
    if (seg.historyDigest && matchingRec.historyDigest && seg.historyDigest !== matchingRec.historyDigest) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.compaction_mismatch',
        summary: '生效 compactions[] 分段 historyDigest 与压缩索引记录不一致',
        clue: `seg=${seg.id ?? '?'}, endSeq=${endSeq ?? '?'}`,
      })
    }
    const segDigest = summaryDigestFor(seg.summary)
    const collapsedSegDigest = summaryDigestFor(collapseDuplicatedSummary(seg.summary))
    if (matchingRec.summaryDigest && segDigest !== matchingRec.summaryDigest && collapsedSegDigest !== matchingRec.summaryDigest) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.compaction_mismatch',
        summary: '生效 compactions[] 分段正文与压缩索引记录 summaryDigest 不一致',
        clue: `seg=${seg.id ?? '?'}, endSeq=${endSeq ?? '?'}`,
      })
    }
    const fileText = loadedSummaryTextByRec.get(matchingRec)
    if (typeof fileText === 'string' && collapseDuplicatedSummary(fileText) !== collapseDuplicatedSummary(seg.summary)) {
      findings.push({
        severity: 'error',
        ruleId: 'summary.compaction_mismatch',
        summary: '生效 compactions[] 分段正文与独立摘要文件内容不一致',
        clue: `seg=${seg.id ?? '?'}, endSeq=${endSeq ?? '?'}`,
      })
    }
  }

  // --- A4: Compression coverage (serial queue aware + preset phase aware + settings delay fallback) ---
  const normalized = normalizeState(rawState, effectiveSessionId ?? 'unknown', events, transcript.openRound, digests, transcript)
  const delay = resolveEffectiveDelay(rawState, defaultDelayTurns)
  normalized.compressionDelayTurns = delay

  if (rawRetry?.exhausted === true && matchesDigest(digests, rawRetry.targetSeq, rawRetry.historyDigest)) {
    const unit = compressionUnitForEnd(transcript.closedRounds, rawRetry.targetSeq)
    const uncovered = unit ? uncoveredRoundsInUnit(unit, normalized, transcript.closedRounds) : []
    if (!unit || uncovered.length === 0) {
      findings.push({
        severity: 'error',
        ruleId: 'history.stale_retry_exhausted',
        summary: 'retry.exhausted 为 true，但对应压缩单位已被覆盖或不存在',
        clue: `targetTurn=${rawRetry.targetTurn ?? '?'}, targetSeq=${rawRetry.targetSeq ?? '?'}`,
      })
    }
  }

  if (!isRecentlyActive) {
    const eligible = autoEligibleUnits(transcript.closedRounds, delay)
    const failedAutoSeqs = new Set(
      records
        .filter(r => r.kind !== 'active' && r.status === 'failed' && isRecordProvenanceValid(r, digests, transcript))
        .map(r => r.seq),
    )
    const exhaustedValidSeq = rawRetry?.exhausted === true && matchesDigest(digests, rawRetry.targetSeq, rawRetry.historyDigest)
      ? rawRetry.targetSeq
      : null

    // Only consider units that completed during an Essence preset phase.
    const essenceEligibleUncovered = []
    for (const unit of eligible) {
      if (presetInfo.isPresetNonEssence(presetInfo.presetAtSeq(unit.endSeq))) continue
      const uncovered = uncoveredRoundsInUnit(unit, normalized, transcript.closedRounds)
      if (uncovered.length > 0) essenceEligibleUncovered.push(unit)
    }

    // Automatic compression runs strictly serially from the earliest uncovered due unit.
    // If the earliest unit is already explained by a valid failure, retry.exhausted, or hanging record,
    // all later uncovered units are legitimately blocked in the queue and must NOT be flagged.
    if (essenceEligibleUncovered.length > 0) {
      const earliest = essenceEligibleUncovered[0]
      const earliestBlocked = earliest.endSeq === exhaustedValidSeq
        || failedAutoSeqs.has(earliest.endSeq)
        || hangingSeqs.has(earliest.endSeq)
      if (!earliestBlocked) {
        const last = essenceEligibleUncovered.at(-1)
        findings.push({
          severity: 'error',
          ruleId: 'history.uncovered_unit',
          summary: `存在 ${essenceEligibleUncovered.length} 个已到期未覆盖的压缩单位且最早单位无有效失败/耗尽记录（疑似漏压）`,
          clue: `turns=${earliest.startTurn}–${last.endTurn}, firstEndSeq=${earliest.endSeq}, delay=${delay}`,
        })
      }
    }
  }

  // --- A5: Outbound context replay assertions ---
  try {
    const replayedMessages = buildMessages({
      view,
      state: normalized,
      sessionId: effectiveSessionId ?? 'unknown',
      mode: presetInfo.mode,
    })
    const ctxFindings = assertContextInvariants({
      view,
      state: normalized,
      messages: replayedMessages,
      sessionId: effectiveSessionId ?? 'unknown',
      mode: presetInfo.mode,
    })
    findings.push(...ctxFindings)
  } catch (error) {
    findings.push({
      severity: 'error',
      ruleId: 'context.replay_error',
      summary: `出站上下文重放抛错：${sanitizeErrorMessage(error)}`,
      clue: `closedRounds=${transcript.closedRounds.length}`,
    })
  }

  // --- B3: High-confidence garbled / cross-script signal ---
  const summariesToScan = []
  let prevAutoSummary = ''
  for (const rec of autoSuccessAsc) {
    const text = loadedSummaryTextByRec.get(rec)
    if (typeof text === 'string' && text.length > 0) {
      summariesToScan.push({
        label: `auto turn=${rec.turn} seq=${rec.seq}`,
        text,
        prev: prevAutoSummary,
      })
      prevAutoSummary = text
    }
  }
  if (typeof rawState?.memory?.summary === 'string' && rawState.memory.summary.length > 0
    && !summariesToScan.some(s => s.text === rawState.memory.summary)) {
    summariesToScan.push({
      label: `state.memory turn=${rawState.memory.coversThroughTurn ?? '?'}`,
      text: rawState.memory.summary,
      prev: prevAutoSummary,
    })
  }
  for (const seg of Array.isArray(rawState?.compactions) ? rawState.compactions : []) {
    if (typeof seg?.summary === 'string' && seg.summary.length > 0) {
      summariesToScan.push({
        label: `compaction turns=${seg.startTurn ?? '?'}–${seg.endTurn ?? '?'}`,
        text: seg.summary,
        prev: prevAutoSummary,
      })
    }
  }
  if (summariesToScan.length > 0) {
    const sourceCorpus = buildSourceCorpus(view)
    for (const item of summariesToScan) {
      const hits = detectGarbledTokens(item.text, sourceCorpus, item.prev)
      if (hits.length > 0) {
        const scripts = [...new Set(hits.map(h => h.script))].join('/')
        const verboseSample = verbose ? ` [脱敏样本: ${hits.slice(0, 3).map(h => h.masked).join(', ')}]` : ''
        findings.push({
          severity: 'warn',
          ruleId: 'summary.garbled_signal',
          summary: `摘要正文出现未在源事件与前份摘要中出现的异常跨脚本混拼词（${scripts}，${hits.length} 处）${verboseSample}`,
          clue: item.label,
        })
      }
    }
  }

  // --- B1: Prefix cache drop attribution + B4: Compression token ratio ---
  const { findings: cacheFindings, totalMainBilledInput, expectedPrefixShifts } = analyzeCacheDrops({
    header,
    events,
    rawState,
    defaultDelayTurns,
    historyRecords: records,
    historyStore,
    sessionId: effectiveSessionId ?? 'unknown',
    mode: presetInfo.mode,
    sdk,
    programToolName,
    buildMessages,
    verbose,
  })
  findings.push(...cacheFindings)

  const compUsage = summarizeCompressionUsage(records, normalizedHistory?.usageEvents ?? [])
  if (totalMainBilledInput >= HIGH_COST_MIN_MAIN_INPUT
    && compUsage.totalTokens >= HIGH_COST_MIN_COMP_TOKENS
    && compUsage.totalTokens / totalMainBilledInput > HIGH_COST_RATIO_THRESHOLD) {
    const pct = ((compUsage.totalTokens / totalMainBilledInput) * 100).toFixed(1)
    findings.push({
      severity: 'warn',
      ruleId: 'perf.high_cost_or_latency',
      summary: `压缩总 Token 占主对话计费输入比例偏高（${pct}%，comp=${compUsage.totalTokens} / mainIn=${totalMainBilledInput}）`,
      clue: `records=${records.length}`,
    })
  }

  return {
    sessionId: effectiveSessionId ?? resolvedKey ?? 'unknown',
    key: resolvedKey,
    status: 'audited',
    replayMode,
    incomplete: false,
    closedRounds: transcript.closedRounds.length,
    findings,
    stats: {
      hasState: Boolean(rawState),
      hasIndex: Boolean(rawIndex),
      recordCount: records.length,
      preset: presetInfo.finalPreset,
      mode: presetInfo.mode,
      delay,
      coveredSeq: coverageAnchor(normalized),
      mainBilledInput: totalMainBilledInput,
      compressionTotalTokens: compUsage.totalTokens,
      expectedPrefixShifts,
    },
  }
}

// ---------------------------------------------------------------------------
// Workspace discovery & multi-session orchestration
// ---------------------------------------------------------------------------

function buildNativeLogIndex(dshHome) {
  const index = new Map()
  const root = join(dshHome, 'sessions')
  if (!existsSync(root)) return index
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return index
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = join(root, ws.name)
    let sessionDirs
    try {
      sessionDirs = readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessionDirs) {
      if (!entry.isDirectory()) continue
      const candidate = join(wsDir, entry.name, 'session.v4.jsonl.zstd')
      if (existsSync(candidate)) {
        index.set(entry.name, candidate)
      }
    }
  }
  return index
}

function discoverSidecarTargets(sessionsDir, { all, recent, sinceMs, sessions, now }) {
  const targets = new Map()
  const corruptByKey = new Map()
  const orphanCorrupt = []

  const registerCorrupt = (fname, prefixLabel = '') => {
    const m = /^([0-9a-f]{64})\.json\.corrupt/.exec(fname)
    if (m) {
      const k = m[1]
      if (!corruptByKey.has(k)) corruptByKey.set(k, [])
      corruptByKey.get(k).push(`${prefixLabel}${fname}`)
    } else {
      orphanCorrupt.push(`${prefixLabel}${fname}`)
    }
  }

  if (existsSync(sessionsDir)) {
    for (const fname of readdirSync(sessionsDir)) {
      if (fname.includes('.corrupt')) {
        registerCorrupt(fname)
        continue
      }
      if (!fname.endsWith('.json')) continue
      const key = fname.slice(0, -5)
      if (!SHA256_HEX.test(key)) continue
      const statePath = join(sessionsDir, fname)
      const idxPath = join(sessionsDir, 'compression', fname)
      const mtimeMs = latestMtimeMs([statePath, idxPath])
      targets.set(key, { key, sessionId: null, mtimeMs, corruptBackups: [] })
    }
    const compDir = join(sessionsDir, 'compression')
    if (existsSync(compDir)) {
      for (const fname of readdirSync(compDir)) {
        if (fname.includes('.corrupt')) {
          registerCorrupt(fname, 'compression/')
          continue
        }
        if (!fname.endsWith('.json')) continue
        const key = fname.slice(0, -5)
        if (!SHA256_HEX.test(key) || targets.has(key)) continue
        const mtimeMs = latestMtimeMs([join(compDir, fname)])
        targets.set(key, { key, sessionId: null, mtimeMs, corruptBackups: [] })
      }
    }
  }

  for (const [k, list] of corruptByKey.entries()) {
    if (!targets.has(k)) {
      const mtimeMs = latestMtimeMs(list.map(n => join(sessionsDir, n)))
      targets.set(k, { key: k, sessionId: null, mtimeMs, corruptBackups: list })
    } else {
      targets.get(k).corruptBackups.push(...list)
    }
  }

  let selected
  if (sessions.length > 0) {
    selected = sessions.map((sid) => {
      const key = sha256Hex(sid)
      const existing = targets.get(key)
      return existing
        ? { ...existing, sessionId: sid }
        : { key, sessionId: sid, mtimeMs: 0, corruptBackups: corruptByKey.get(key) ?? [] }
    })
  } else {
    selected = [...targets.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || a.key.localeCompare(b.key))
    if (sinceMs !== null) {
      const cutoff = now - sinceMs
      selected = selected.filter(item => item.mtimeMs >= cutoff)
    }
    if (!all && recent !== null) {
      selected = selected.slice(0, recent)
    }
  }

  return { selected, totalDiscovered: targets.size, orphanCorrupt }
}

export async function auditDshHome(options = {}) {
  const now = options.now ?? Date.now()
  const dshHome = resolveDshHome(options.dshHome)
  const slimRoot = join(dshHome, 'storages', 'dsh-slim')
  const sessionsDir = join(slimRoot, 'sessions')
  let sdk
  let sdkLoadError = null
  if (options.sdk !== undefined) {
    sdk = options.sdk
  } else {
    const loaded = await loadNativeDshSdkDetailed({ disableSdk: options.disableSdk })
    sdk = loaded.sdk
    sdkLoadError = loaded.loadError
  }
  const logIndex = buildNativeLogIndex(dshHome)

  const globalFindings = []
  let defaultDelayTurns = 0
  if (existsSync(slimRoot)) {
    try {
      for (const fname of readdirSync(slimRoot)) {
        if (fname.includes('.corrupt')) {
          globalFindings.push({
            severity: 'error',
            ruleId: 'store.corrupt_backup',
            summary: '插件配置目录存在损坏备份文件（.corrupt*）',
            clue: fname,
          })
        }
      }
    } catch {
      // ignore
    }
    const settingsPath = join(slimRoot, 'settings.json')
    if (existsSync(settingsPath)) {
      const sRead = readStrictUtf8Json(settingsPath)
      if (!sRead.ok) {
        globalFindings.push({
          severity: 'error',
          ruleId: sRead.kind === 'utf8' ? 'store.invalid_utf8' : 'store.invalid_json',
          summary: '全局 settings.json 解析失败或非严格 UTF-8',
          clue: 'settings.json',
        })
      } else {
        defaultDelayTurns = normalizeLoadedDelay(sRead.data.compressionDelayTurns)
      }
    }
  }

  const { selected, totalDiscovered, orphanCorrupt } = discoverSidecarTargets(sessionsDir, {
    all: Boolean(options.all),
    recent: options.recent ?? null,
    sinceMs: options.sinceMs ?? null,
    sessions: options.sessions ?? [],
    now,
  })
  for (const name of orphanCorrupt) {
    globalFindings.push({
      severity: 'error',
      ruleId: 'store.corrupt_backup',
      summary: '会话存储目录存在孤立损坏备份文件（.corrupt*）',
      clue: name,
    })
  }

  const results = []
  for (const target of selected) {
    let sid = target.sessionId
    if (!sid) {
      const statePath = join(sessionsDir, `${target.key}.json`)
      const statePeek = readStrictUtf8Json(statePath)
      if (statePeek.ok && typeof statePeek.data.sessionId === 'string') {
        sid = statePeek.data.sessionId
      } else {
        const idxPeek = readStrictUtf8Json(join(sessionsDir, 'compression', `${target.key}.json`))
        if (idxPeek.ok && typeof idxPeek.data.sessionId === 'string') {
          sid = idxPeek.data.sessionId
        }
      }
    }
    const logPath = sid ? (logIndex.get(sid) ?? null) : null
    const res = auditSession({
      sessionId: sid,
      key: target.key,
      sessionsDir,
      logPath,
      corruptBackups: target.corruptBackups,
      sdk,
      defaultDelayTurns,
      now,
      verbose: Boolean(options.verbose),
      buildMessages: options.buildMessages ?? buildSlimMessages,
    })
    results.push(res)
  }

  const replayCounts = { 'native-sdk': 0, 'fallback-append-only': 0, 'incomplete-no-sdk': 0, none: 0 }
  const ruleCounts = new Map()
  let errorCount = 0
  let warnCount = 0
  let auditedCount = 0
  let nonEssenceCount = 0
  let skippedCount = 0

  const countFinding = (f) => {
    if (f.severity === 'error') errorCount += 1
    else if (f.severity === 'warn') warnCount += 1
    const key = `${f.severity}:${f.ruleId}`
    ruleCounts.set(key, (ruleCounts.get(key) ?? 0) + 1)
  }

  for (const gf of globalFindings) countFinding(gf)
  for (const r of results) {
    replayCounts[r.replayMode] = (replayCounts[r.replayMode] ?? 0) + 1
    if (r.status === 'audited') auditedCount += 1
    else if (r.status === 'non-essence') nonEssenceCount += 1
    else skippedCount += 1
    for (const f of r.findings) countFinding(f)
  }

  const topRules = [...ruleCounts.entries()]
    .map(([k, count]) => {
      const [severity, ruleId] = k.split(':')
      return { severity, ruleId, count }
    })
    .sort((a, b) => (a.severity === b.severity ? b.count - a.count : (a.severity === 'error' ? -1 : 1)) || a.ruleId.localeCompare(b.ruleId))
    .slice(0, 10)

  const scopeDesc = options.sessions?.length > 0
    ? `指定会话 (${options.sessions.length})`
    : options.all
      ? `全量 (${selected.length}/${totalDiscovered})`
      : options.sinceRaw
        ? `最近 ${options.sinceRaw} (${selected.length}/${totalDiscovered})`
        : `最近修改 ${options.recent ?? DEFAULT_RECENT} 个 (${selected.length}/${totalDiscovered})`

  return {
    dshHome,
    scope: scopeDesc,
    sdkAvailable: Boolean(sdk),
    sdkVersion: sdk?.version ?? null,
    sdkLoadError,
    defaultDelayTurns,
    summary: {
      totalDiscovered,
      scanned: results.length,
      audited: auditedCount,
      nonEssence: nonEssenceCount,
      skipped: skippedCount,
      replayCounts,
      errors: errorCount,
      warnings: warnCount,
      topRules,
    },
    globalFindings,
    sessions: results,
  }
}

// ---------------------------------------------------------------------------
// Sanitized Chinese terminal report formatting
// ---------------------------------------------------------------------------

export function formatReport(report) {
  const { summary, globalFindings, sessions } = report
  const lines = []
  lines.push('=== DSH Essence 真实会话离线体检报告（严格只读） ===')
  const nonEssPart = summary.nonEssence > 0 ? ` | 非 Essence 预设跳过：${summary.nonEssence}` : ''
  lines.push(`扫描范围：${report.scope} | 完成校验：${summary.audited}${nonEssPart} | 跳过/缺日志/未完整：${summary.skipped}`)
  const rc = summary.replayCounts
  const sdkTag = report.sdkAvailable
    ? `可用 (v${report.sdkVersion})`
    : `不可用${report.sdkLoadError ? `（${report.sdkLoadError}）` : ''}`
  lines.push(`历史还原方式：native SDK 还原 ${rc['native-sdk']} | 本地回退还原 ${rc['fallback-append-only']} | 未完整校验(缺SDK) ${rc['incomplete-no-sdk']} | 无原生日志 ${rc.none}（SDK 状态：${sdkTag}）`)
  lines.push(`异常统计：error ${summary.errors} | warn ${summary.warnings}`)

  if (summary.topRules.length > 0) {
    const topStr = summary.topRules
      .map(item => `${item.ruleId}[${item.severity}]×${item.count}`)
      .join('，')
    lines.push(`常见异常 Top：${topStr}`)
  }

  const errorEntries = []
  const warnEntries = []
  for (const gf of globalFindings) {
    const entry = { sessionId: '(global)', ...gf }
    if (gf.severity === 'error') errorEntries.push(entry)
    else warnEntries.push(entry)
  }
  for (const s of sessions) {
    for (const f of s.findings) {
      const entry = { sessionId: s.sessionId, replayMode: s.replayMode, ...f }
      if (f.severity === 'error') errorEntries.push(entry)
      else warnEntries.push(entry)
    }
  }

  if (errorEntries.length > 0) {
    lines.push('')
    lines.push(`--- 硬错误 error (${errorEntries.length}) ---`)
    for (const item of errorEntries) {
      lines.push(`  [ERROR] ${item.sessionId} | ${item.ruleId} | ${item.summary} (${item.clue})`)
    }
  }

  if (warnEntries.length > 0) {
    lines.push('')
    lines.push(`--- 预警项 warn (${warnEntries.length}) ---`)
    for (const item of warnEntries) {
      lines.push(`  [WARN]  ${item.sessionId} | ${item.ruleId} | ${item.summary} (${item.clue})`)
    }
  }

  lines.push('')
  if (summary.errors === 0 && summary.warnings === 0 && rc['incomplete-no-sdk'] === 0) {
    lines.push('结论：全绿通过，未发现错误或预警项。')
  } else if (summary.errors === 0) {
    lines.push(`结论：无硬错误（error=0），存在 ${summary.warnings} 条预警项供排查观察。`)
  } else {
    lines.push(`结论：未通过，检出 ${summary.errors} 条硬错误与 ${summary.warnings} 条预警项。`)
  }
  return lines.join('\n')
}

function usageText() {
  return [
    '用法：node ./scripts/audit-sessions.mjs [选项]',
    '  --recent <N>          扫描最近修改的 N 个会话（默认 30）',
    '  --all                 扫描全部会话',
    '  --since <24h|7d>      扫描指定时间窗口内修改的会话',
    '  --session <id>        指定会话 ID（可重复）',
    '  --dsh-home <path>     指定 DSH_HOME 路径',
    '  --json                以 JSON 格式输出脱敏报告',
    '  --verbose             输出额外短脱敏诊断线索',
    '  --strict              存在 warn 也返回退出码 1',
    '  -h, --help            显示帮助',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// CLI entry point (with transparent Electron-as-Node re-exec for app.asar SDK)
// ---------------------------------------------------------------------------

function maybeReexecUnderElectron() {
  if (process.versions.electron) return false
  if (process.env.DSH_AUDIT_DISABLE_SDK === '1' || process.env.DSH_AUDIT_REEXEC === '1') return false
  const { installDir, executable } = findDesktopInstall()
  if (!installDir || !installDir.includes('.asar') || !executable || !existsSync(executable)) return false
  const scriptPath = fileURLToPath(import.meta.url)
  const result = spawnSync(executable, [scriptPath, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_AUDIT_REEXEC: '1',
    },
  })
  if (result.error) return false
  process.exit(result.status ?? 1)
}

async function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`参数错误：${error.message}\n\n${usageText()}`)
    process.exit(2)
  }
  if (opts.help) {
    console.log(usageText())
    process.exit(0)
  }

  maybeReexecUnderElectron()

  const report = await auditDshHome(opts)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatReport(report))
  }
  const hasFail = report.summary.errors > 0 || (opts.strict && report.summary.warnings > 0)
  process.exit(hasFail ? 1 : 0)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  await main()
}
