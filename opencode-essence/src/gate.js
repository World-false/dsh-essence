import { realpathSync } from 'node:fs'
import path from 'node:path'

// Pure switch-gate logic for the agentless Essence enable model (no
// OpenCode imports, unit-tested with node alone).
//
// Session classification (measured on OpenCode v2.7.0, HOST-NOTES.md §3):
//   - top-level session:    no parentID, no fork        -> Essence default on
//   - ordinary subagent:    parentID present, no fork   -> always skipped
//   - fork child session:   fork present (no parentID)  -> treated as top-level
// The per-session on/off switch lives in ctx.storage; absent means on.

export const ESSENCE_USAGE = '用法：/essence on | /essence off | /essence（查看当前状态）'
export const COMPACT_USAGE = '用法：/essence-compact [list | <轮号> | <起-止>[, <起-止>...] | all]'

/** 'top' | 'subagent' | null (info unusable) from a Session.Info shape. */
export function classifySession(info) {
  if (!info || typeof info !== 'object') return null
  if (info.parentID && !info.fork) return 'subagent'
  return 'top'
}

/** Stored switch value -> enabled flag. Absent/unrecognised means on. */
export function switchEnabledFromStored(value) {
  if (value === null || value === undefined) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'object' && typeof value.enabled === 'boolean') return value.enabled
  return true
}

/**
 * Resolve the gate for one session from its Session.Info and stored switch.
 * Returns null when the info is unusable (caller must not cache that).
 */
export function resolveGateState(info, storedSwitch) {
  const kind = classifySession(info)
  if (kind === null) return null
  return { kind, enabled: kind === 'top' && switchEnabledFromStored(storedSwitch) }
}

/**
 * Parse the raw /essence argument string (everything after the command
 * name). Returns {action:'status'} | {action:'on',enabled:true} |
 * {action:'off',enabled:false}; throws an Error with usage otherwise.
 */
export function parseEssenceSwitchArg(text) {
  const arg = String(text ?? '').trim().toLowerCase()
  if (arg === '') return { action: 'status' }
  if (arg === 'on') return { action: 'on', enabled: true }
  if (arg === 'off') return { action: 'off', enabled: false }
  const shown = arg.length > 40 ? arg.slice(0, 40) + '…' : arg
  throw new Error(`Essence 开关参数无效："${shown}"。${ESSENCE_USAGE}`)
}

/**
 * Parse the raw /essence-compact argument string.
 *
 * Returns:
 *   - { action: 'list' } (also when empty/whitespace, to avoid accidental full compaction)
 *   - { action: 'all' }
 *   - { action: 'ranges', ranges: [{ startTurn, endTurn }] } (sorted ascending, disjoint)
 *
 * Validates syntax, positive integer turn numbers, reversed ranges,
 * out-of-bounds turns (against totalTurns), duplicate ranges, and overlaps.
 * Throws a clear Error including usage and the current turn count on failure.
 */
export function parseEssenceCompactArg(text, totalTurns = 0) {
  const raw = String(text ?? '').trim()
  const count = Number.isInteger(totalTurns) && totalTurns >= 0 ? totalTurns : 0
  const fail = (reason) => {
    throw new Error(`参数无效：${reason}（当前共 ${count} 轮）。${COMPACT_USAGE}`)
  }
  const lower = raw.toLowerCase()
  if (lower === '' || lower === 'list') return { action: 'list' }
  if (lower === 'all') return { action: 'all' }

  const parts = raw.split(/[,，]/)
  const parsed = []
  for (const part of parts) {
    const token = part.trim()
    if (!token) fail(`存在空区间（"${raw.length > 40 ? raw.slice(0, 40) + '…' : raw}"）`)
    const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(token)
    if (!m) fail(`无法识别区间 "${token}"`)
    const startTurn = Number(m[1])
    const endTurn = m[2] !== undefined ? Number(m[2]) : startTurn
    if (!Number.isInteger(startTurn) || !Number.isInteger(endTurn) || startTurn < 1 || endTurn < 1) {
      fail(`轮号必须从 1 开始（"${token}"）`)
    }
    if (startTurn > endTurn) fail(`区间倒序（"${token}"）`)
    if (count === 0) fail(`当前没有可压缩轮次（"${token}"）`)
    if (endTurn > count) fail(`区间越界（"${token}" 超出当前总轮数 ${count}）`)
    parsed.push({ startTurn, endTurn })
  }

  parsed.sort((a, b) => a.startTurn - b.startTurn || a.endTurn - b.endTurn)
  for (let i = 1; i < parsed.length; i += 1) {
    const prev = parsed[i - 1]
    const curr = parsed[i]
    if (curr.startTurn === prev.startTurn && curr.endTurn === prev.endTurn) {
      const label = prev.startTurn === prev.endTurn ? `${prev.startTurn}` : `${prev.startTurn}-${prev.endTurn}`
      fail(`存在重复区间 "${label}"`)
    }
    if (curr.startTurn <= prev.endTurn) {
      const a = prev.startTurn === prev.endTurn ? `${prev.startTurn}` : `${prev.startTurn}-${prev.endTurn}`
      const b = curr.startTurn === curr.endTurn ? `${curr.startTurn}` : `${curr.startTurn}-${curr.endTurn}`
      fail(`区间重叠（"${a}" 与 "${b}"）`)
    }
  }
  return { action: 'ranges', ranges: parsed }
}

/**
 * Normalize a directory path for cross-instance ownership comparisons.
 * Prefers `realpathSync.native` so Windows 8.3 short paths (`DEV-CA~1`)
 * resolve to the same canonical long path as full paths; falls back to
 * `path.resolve` when the path does not exist or cannot be resolved.
 */
export function normalizeDirectory(dir, {
  realpath = realpathSync.native,
  platform = process.platform,
} = {}) {
  if (typeof dir !== 'string') return null
  const trimmed = dir.trim()
  if (!trimmed) return null
  const isWin = platform === 'win32'
  let resolved
  try {
    resolved = realpath(trimmed)
  } catch {
    resolved = isWin ? path.win32.resolve(trimmed) : path.resolve(trimmed)
  }
  let normalized = isWin ? resolved.replace(/\\/g, '/') : resolved
  // Strip trailing slashes except for filesystem root (`/` or Windows `c:/`).
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (isWin && /^[a-z]:\/$/i.test(normalized)) break
    normalized = normalized.slice(0, -1)
  }
  return isWin ? normalized.toLowerCase() : normalized
}

/** True when both directories resolve to the same canonical location. */
export function isSameDirectory(a, b, opts) {
  const left = normalizeDirectory(a, opts)
  const right = normalizeDirectory(b, opts)
  return left !== null && right !== null && left === right
}
