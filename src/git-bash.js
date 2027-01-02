import { execFile as nodeExecFile, execFileSync as nodeExecFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync as nodeMkdirSync,
  readFileSync as nodeReadFileSync,
  realpathSync as nodeRealpathSync,
  rmSync as nodeRmSync,
  statSync as nodeStatSync,
  writeFileSync as nodeWriteFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'

const DEFAULT_SHELL_LIMITS = Object.freeze({
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  maxOutputBytes: 64_000,
  maxSpillBytes: 64 * 1024 * 1024,
  graceMs: 3_000,
  cwd: undefined,
})

const MAX_TIMER_DELAY_MS = 2_147_483_647

const WSL_BASH_PATTERNS = [
  /\\windows\\system32\\bash\.exe$/i,
  /\\windows\\syswow64\\bash\.exe$/i,
  /\\windows\\sysnative\\bash\.exe$/i,
  /\\windowsapps\\bash\.exe$/i,
]

const NON_INTERACTIVE_ENV = Object.freeze({
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
})

const GIT_BASH_UTF8_ENV_DEFAULTS = Object.freeze({
  LANG: 'C.UTF-8',
  MSYS_NO_PATHCONV: '1',
  MSYS2_ARG_CONV_EXCL: '*',
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8:surrogateescape',
})

const TASKKILL_TIMEOUT_MS = 5_000
const PID_FILE_ENV = '__DSH_SLIM_BASH_PID_FILE'
const PREV_BASH_ENV = '__DSH_SLIM_PREV_BASH_ENV'
const BASH_ENV_INIT_SCRIPT = [
  `if [ -n "\${${PID_FILE_ENV}:-}" ]; then`,
  `  printf 'winpid=%s\\nmsysPid=%s\\nmsysPgid=%s\\n' "$(cat /proc/$$/winpid 2>/dev/null)" "$$" "$(cat /proc/$$/pgid 2>/dev/null)" > "$${PID_FILE_ENV}" 2>/dev/null`,
  `  unset ${PID_FILE_ENV}`,
  'fi',
  `if [ -n "\${${PREV_BASH_ENV}+x}" ]; then`,
  `  BASH_ENV="$${PREV_BASH_ENV}"`,
  `  unset ${PREV_BASH_ENV}`,
  '  export BASH_ENV',
  '  [ -n "$BASH_ENV" ] && [ -r "$BASH_ENV" ] && . "$BASH_ENV"',
  'else',
  '  unset BASH_ENV',
  'fi',
  '',
].join('\n')

function parsePositiveInt(token) {
  if (!token || !/^\d+$/.test(token)) return null
  const num = Number(token)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function readValidProcessInfo(pidFile) {
  if (!pidFile) return null
  try {
    const raw = nodeReadFileSync(pidFile, 'utf8')
    if (!raw) return null
    const fields = { winpid: null, msysPid: null, msysPgid: null }
    for (const line of raw.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      const val = line.slice(eq + 1).trim()
      if (key === 'winpid' || key === 'msysPid' || key === 'msysPgid') {
        fields[key] = parsePositiveInt(val)
      }
    }
    if (fields.winpid !== null) return fields
    if (fields.msysPid !== null && fields.msysPgid !== null && fields.msysPid === fields.msysPgid) {
      return { winpid: null, msysPid: fields.msysPid, msysPgid: fields.msysPgid }
    }
    return null
  } catch {
    return null
  }
}

function resolveMsysKillExe(bashInfo, isFile = defaultIsFile) {
  const rootDir = bashInfo?.rootDir
  if (!rootDir) return null
  const candidate = join(rootDir, 'usr', 'bin', 'kill.exe')
  return isFile(candidate) ? candidate : null
}

function runExecFileQuietly(file, args, execFile = nodeExecFile) {
  return new Promise((resolveDone) => {
    try {
      execFile(file, args, {
        timeout: TASKKILL_TIMEOUT_MS,
        windowsHide: true,
      }, () => resolveDone())
    } catch {
      resolveDone()
    }
  })
}

async function defaultKillPidTree(procInfo, { bashInfo = null, execFile = nodeExecFile, isFile = defaultIsFile } = {}) {
  const winpid = typeof procInfo === 'number' ? procInfo : procInfo?.winpid
  if (Number.isSafeInteger(winpid) && winpid > 0) {
    await runExecFileQuietly('taskkill.exe', ['/PID', String(winpid), '/T', '/F'], execFile)
  }
  const msysPid = typeof procInfo === 'object' ? procInfo?.msysPid : null
  const msysPgid = typeof procInfo === 'object' ? procInfo?.msysPgid : null
  if (msysPgid !== null && msysPid !== null && msysPid === msysPgid) {
    const killExe = resolveMsysKillExe(bashInfo, isFile)
    if (killExe) {
      await runExecFileQuietly(killExe, ['-9', '--', `-${msysPgid}`], execFile)
    }
  }
}

function removeFileQuietly(filePath) {
  if (!filePath) return
  try {
    nodeRmSync(filePath, { force: true })
  } catch {}
}

function createTerminationGuard(pidFile, killPidTree) {
  let settled = false
  let treeKilled = false
  let pendingKill = null
  return {
    terminate(onAfterKill) {
      if (settled) return false
      if (treeKilled) {
        if (!pendingKill) onAfterKill()
        return true
      }
      const procInfo = readValidProcessInfo(pidFile)
      if (procInfo === null) {
        onAfterKill()
        return false
      }
      treeKilled = true
      const finish = () => {
        pendingKill = null
        if (!settled) onAfterKill()
      }
      try {
        const result = killPidTree(procInfo)
        if (result && typeof result.then === 'function') {
          pendingKill = result.then(finish, finish)
          return true
        }
      } catch {
        // Proceed to abort/terminate even if killPidTree threw synchronously.
      }
      finish()
      return true
    },
    settle() {
      settled = true
      removeFileQuietly(pidFile)
    },
  }
}

function createPidTracker(platform) {
  let dir = null
  let initScriptPath = null

  function ensureReady() {
    if (platform !== 'win32') return false
    if (dir && initScriptPath && defaultIsFile(initScriptPath)) return true
    try {
      if (!dir) {
        dir = join(tmpdir(), `dsh-slim-bash-${process.pid}-${randomUUID()}`)
      }
      nodeMkdirSync(dir, { recursive: true })
      initScriptPath = join(dir, 'init-winpid.sh')
      nodeWriteFileSync(initScriptPath, BASH_ENV_INIT_SCRIPT, 'utf8')
      return true
    } catch {
      return false
    }
  }

  return {
    attach(spec, baseEnv = process.env) {
      if (!ensureReady()) return { spec, pidFile: null }
      const pidFile = join(dir, `pid-${randomUUID()}.txt`)
      const env = { ...(spec.env ?? {}) }
      const dshBashEnvKey = envEntryKey(env, 'BASH_ENV')
      const baseBashEnvKey = envEntryKey(baseEnv, 'BASH_ENV')
      const prevBashEnv = dshBashEnvKey !== undefined
        ? env[dshBashEnvKey]
        : (baseBashEnvKey !== undefined ? baseEnv[baseBashEnvKey] : undefined)
      const bashEnvKey = dshBashEnvKey ?? baseBashEnvKey ?? 'BASH_ENV'
      env[bashEnvKey] = initScriptPath
      env[PID_FILE_ENV] = pidFile
      if (prevBashEnv !== undefined) {
        env[PREV_BASH_ENV] = prevBashEnv
      }
      return { spec: { ...spec, env }, pidFile }
    },
    dispose() {
      const target = dir
      dir = null
      initScriptPath = null
      if (!target) return
      try {
        nodeRmSync(target, { recursive: true, force: true })
      } catch {}
    },
  }
}

const REGISTRY_KEYS = [
  'HKLM\\SOFTWARE\\GitForWindows',
  'HKCU\\SOFTWARE\\GitForWindows',
  'HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows',
]

const DEFAULT_DETECT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_DETECT_NEGATIVE_TTL_MS = 20 * 1000

function normalizeWinPath(value) {
  return String(value ?? '').trim().replace(/\//g, '\\').replace(/\\+$/, '')
}

function sameWinPath(a, b) {
  return normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase()
}

export function isExcludedWslBashPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false
  const normalized = normalizeWinPath(filePath)
  return WSL_BASH_PATTERNS.some(pattern => pattern.test(normalized))
}

function envEntryKey(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) return targetKey
  const lower = targetKey.toLowerCase()
  return Object.keys(env).find(key => key.toLowerCase() === lower)
}

function envValue(env, targetKey) {
  const key = envEntryKey(env, targetKey)
  return key === undefined ? undefined : env[key]
}

function splitPathEntries(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return []
  return rawPath.split(delimiter).map(item => item.trim()).filter(Boolean)
}

function defaultIsFile(target) {
  try {
    return nodeStatSync(target).isFile()
  } catch {
    return false
  }
}

function defaultIsDir(target) {
  try {
    return nodeStatSync(target).isDirectory()
  } catch {
    return false
  }
}

function defaultRealpath(target) {
  try {
    return nodeRealpathSync(target)
  } catch {
    return target
  }
}

function parseRegistryInstallPath(stdout) {
  const match = /^\s*InstallPath\s+REG_\w+\s+(.+?)\s*$/mi.exec(String(stdout ?? ''))
  return match?.[1]?.trim() || null
}

function defaultQueryRegistryInstallPath(key, execFileSync = nodeExecFileSync) {
  try {
    const out = execFileSync('reg.exe', ['query', key, '/v', 'InstallPath'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      windowsHide: true,
    })
    return parseRegistryInstallPath(out)
  } catch {
    return null
  }
}

function defaultQueryRegistryInstallPathAsync(key, execFile = nodeExecFile) {
  return new Promise(resolvePromise => {
    try {
      execFile('reg.exe', ['query', key, '/v', 'InstallPath'], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
      }, (error, stdout) => {
        if (error) {
          resolvePromise(null)
          return
        }
        resolvePromise(parseRegistryInstallPath(stdout))
      })
    } catch {
      resolvePromise(null)
    }
  })
}

function classifyBashCandidate(candidatePath) {
  const normalized = normalizeWinPath(candidatePath)
  if (/\\usr\\bin\\bash\.exe$/i.test(normalized)) {
    return { kind: 'usr-bin', rootDir: dirname(dirname(dirname(normalized))) }
  }
  if (/\\bin\\bash\.exe$/i.test(normalized)) {
    return { kind: 'bin', rootDir: dirname(dirname(normalized)) }
  }
  return { kind: 'other', rootDir: dirname(normalized) }
}

function hasGitForWindowsMarkers(rootDir, isFile) {
  if (!rootDir) return false
  return isFile(join(rootDir, 'usr', 'bin', 'msys-2.0.dll'))
    || isFile(join(rootDir, 'cmd', 'git.exe'))
    || isFile(join(rootDir, 'bin', 'git.exe'))
}

function deriveRootFromGitExe(gitExePath) {
  const normalized = normalizeWinPath(gitExePath)
  const dir = dirname(normalized)
  const lowerDir = dir.toLowerCase()
  if (lowerDir.endsWith('\\cmd') || lowerDir.endsWith('\\bin')) {
    return dirname(dir)
  }
  if (lowerDir.endsWith('\\usr\\bin') || lowerDir.endsWith('\\mingw64\\bin') || lowerDir.endsWith('\\mingw32\\bin')) {
    return dirname(dirname(dir))
  }
  return null
}

function createCandidateCollector({ env, isFile, realpath }) {
  const seen = new Set()
  const binCandidates = []
  const usrBinCandidates = []

  const addCandidate = (candidatePath, { requireGitMarker = false } = {}) => {
    if (typeof candidatePath !== 'string' || !candidatePath.trim()) return
    const normalized = normalizeWinPath(candidatePath)
    const key = normalized.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const info = classifyBashCandidate(normalized)
    const entry = { path: normalized, kind: info.kind, rootDir: info.rootDir, requireGitMarker }
    if (info.kind === 'usr-bin') usrBinCandidates.push(entry)
    else binCandidates.push(entry)
  }

  const addRoot = (rootDir) => {
    if (typeof rootDir !== 'string' || !rootDir.trim()) return
    const root = normalizeWinPath(rootDir)
    addCandidate(join(root, 'bin', 'bash.exe'))
    addCandidate(join(root, 'usr', 'bin', 'bash.exe'))
  }

  // 1. Standard Git for Windows install directories.
  const standardRoots = []
  for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const dir = envValue(env, key)
    if (dir) standardRoots.push(join(dir, 'Git'))
  }
  const localAppData = envValue(env, 'LocalAppData')
  if (localAppData) standardRoots.push(join(localAppData, 'Programs', 'Git'))
  standardRoots.push('C:\\Git')
  for (const root of standardRoots) addRoot(root)

  // 2. PATH-derived Git install roots and direct bash.exe candidates (with marker check).
  const pathEntries = splitPathEntries(envValue(env, 'PATH'))
  for (const dir of pathEntries) {
    const gitExe = join(dir, 'git.exe')
    if (isFile(gitExe)) {
      const root = deriveRootFromGitExe(gitExe)
      if (root) addRoot(root)
    }
  }
  for (const dir of pathEntries) {
    const bashExe = join(dir, 'bash.exe')
    if (!isExcludedWslBashPath(bashExe)) {
      addCandidate(bashExe, { requireGitMarker: true })
    }
  }

  const findValid = (candidates) => {
    for (const entry of candidates) {
      if (isExcludedWslBashPath(entry.path)) continue
      if (!isFile(entry.path)) continue
      const resolvedPath = realpath(entry.path)
      if (isExcludedWslBashPath(resolvedPath)) continue
      if (entry.requireGitMarker && !hasGitForWindowsMarkers(entry.rootDir, isFile)) continue
      return {
        available: true,
        path: entry.path,
        kind: entry.kind === 'usr-bin' ? 'usr-bin' : 'bin',
        rootDir: entry.rootDir,
        reason: 'detected',
      }
    }
    return null
  }

  return { binCandidates, usrBinCandidates, addRoot, findValid }
}

/**
 * Locate Git for Windows `bash.exe`, preferring `bin\bash.exe` over `usr\bin\bash.exe`
 * and strictly excluding WSL launcher paths (`System32`, `SysWOW64`, `Sysnative`, `WindowsApps`).
 */
export function detectGitBash(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { available: false, path: null, kind: null, rootDir: null, reason: 'non-windows' }
  }
  const env = options.env ?? process.env
  const isFile = options.isFile ?? defaultIsFile
  const realpath = options.realpath ?? defaultRealpath
  const queryRegistry = options.queryRegistry ?? (
    key => defaultQueryRegistryInstallPath(key, options.execFileSync ?? nodeExecFileSync)
  )

  const { binCandidates, usrBinCandidates, addRoot, findValid } = createCandidateCollector({ env, isFile, realpath })

  // Prefer bin\bash.exe across standard locations & PATH before spawning reg.exe.
  const firstBin = findValid(binCandidates)
  if (firstBin) return firstBin

  // 3. Windows Registry fallback (skip only if caller passed true), stopping early on valid bin\bash.exe.
  if (options.skipRegistry !== true) {
    for (const regKey of REGISTRY_KEYS) {
      const installPath = queryRegistry(regKey)
      if (installPath) {
        const prevLen = binCandidates.length
        addRoot(installPath)
        const hit = findValid(binCandidates.slice(prevLen))
        if (hit) return hit
      }
    }
  }

  return findValid(usrBinCandidates) ?? { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
}

/**
 * Asynchronous variant of `detectGitBash` that avoids blocking the main thread
 * on `reg.exe` queries while still stopping early once a valid `bin\bash.exe` is found.
 */
export async function detectGitBashAsync(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { available: false, path: null, kind: null, rootDir: null, reason: 'non-windows' }
  }
  const env = options.env ?? process.env
  const isFile = options.isFile ?? defaultIsFile
  const realpath = options.realpath ?? defaultRealpath
  const queryRegistry = options.queryRegistryAsync ?? options.queryRegistry ?? (
    key => defaultQueryRegistryInstallPathAsync(key, options.execFile ?? nodeExecFile)
  )

  const { binCandidates, usrBinCandidates, addRoot, findValid } = createCandidateCollector({ env, isFile, realpath })

  // Prefer bin\bash.exe across standard locations & PATH before spawning reg.exe.
  const firstBin = findValid(binCandidates)
  if (firstBin) return firstBin

  // 3. Async Windows Registry fallback, stopping early on valid bin\bash.exe.
  if (options.skipRegistry !== true) {
    for (const regKey of REGISTRY_KEYS) {
      const installPath = await queryRegistry(regKey)
      if (installPath) {
        const prevLen = binCandidates.length
        addRoot(installPath)
        const hit = findValid(binCandidates.slice(prevLen))
        if (hit) return hit
      }
    }
  }

  return findValid(usrBinCandidates) ?? { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
}

/**
 * Cached async Git Bash detector with separate TTLs for positive and negative results.
 * Negative results expire quickly so newly installed Git Bash is picked up automatically
 * or immediately when `refresh: true` is passed.
 */
export function createGitBashDetector(options = {}) {
  const platform = options.platform ?? process.platform
  const detect = options.detect ?? (opts => detectGitBashAsync(opts))
  const now = options.now ?? (() => Date.now())
  const positiveTtlMs = options.positiveTtlMs ?? DEFAULT_DETECT_CACHE_TTL_MS
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_DETECT_NEGATIVE_TTL_MS

  let cached = null
  let inflight = null
  let generation = 0

  return {
    async detectInfo({ refresh = false } = {}) {
      if (platform !== 'win32') {
        return { available: false, path: null, kind: null, rootDir: null, reason: 'non-windows' }
      }
      if (!refresh && cached && now() < cached.expiresAt) {
        return { ...cached.value }
      }
      if (!refresh && inflight) {
        return inflight
      }
      const runGen = ++generation
      const task = Promise.resolve()
        .then(() => detect({ platform }))
        .then((result) => {
          const normalized = result && typeof result === 'object'
            ? result
            : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
          if (runGen === generation) {
            cached = {
              value: { ...normalized },
              expiresAt: now() + (normalized.available ? positiveTtlMs : negativeTtlMs),
            }
          }
          return { ...normalized }
        })
        .finally(() => {
          if (inflight === task) inflight = null
        })
      inflight = task
      return task
    },
  }
}

function readPositiveNumber(value, fallback) {
  const raw = value && typeof value.get === 'function' ? value.get() : value
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

function readOptionalString(value) {
  const raw = value && typeof value.get === 'function' ? value.get() : value
  return typeof raw === 'string' && raw.trim() ? raw : undefined
}

/**
 * Sync default timeout, output truncation caps, and grace period from the host's
 * mounted shell executor config when available.
 */
export function readShellLimits(shell) {
  const cfg = shell?.config
  const timeoutMs = readPositiveNumber(cfg?.timeoutMs, DEFAULT_SHELL_LIMITS.timeoutMs)
  const maxTimeoutMs = Math.max(timeoutMs, readPositiveNumber(cfg?.maxTimeoutMs, DEFAULT_SHELL_LIMITS.maxTimeoutMs))
  const maxOutputBytes = readPositiveNumber(cfg?.maxOutputBytes, DEFAULT_SHELL_LIMITS.maxOutputBytes)
  const maxSpillBytes = readPositiveNumber(cfg?.maxSpillBytes, DEFAULT_SHELL_LIMITS.maxSpillBytes)
  const graceMs = Math.min(MAX_TIMER_DELAY_MS, readPositiveNumber(cfg?.graceMs, DEFAULT_SHELL_LIMITS.graceMs))
  const cwd = readOptionalString(cfg?.cwd)
  return { timeoutMs, maxTimeoutMs, maxOutputBytes, maxSpillBytes, graceMs, cwd }
}

/**
 * Build explicit child-process env overrides for Git Bash without copying ambient
 * credentials (so `ctx.subprocess` scrubbing stays intact).
 * Respects caller-explicit MSYS / Python UTF-8 variables when already present.
 */
export function buildGitBashEnv({ baseEnv = process.env, dshEnv = undefined, bashInfo = null, isDir = defaultIsDir } = {}) {
  const env = {}
  for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV)) {
    env[key] = value
  }
  for (const [key, value] of Object.entries(GIT_BASH_UTF8_ENV_DEFAULTS)) {
    if (key === 'LANG' && (envValue(baseEnv, 'LANG') !== undefined || envValue(baseEnv, 'LC_ALL') !== undefined)) {
      continue
    }
    const existing = envValue(baseEnv, key)
    if (existing === undefined) {
      env[key] = value
    }
  }
  // When falling back to usr\bin\bash.exe with --noprofile, Git's wrapper does not
  // prepend Unix tools to PATH, so `find`/`sort` would resolve to System32.
  if (bashInfo?.kind === 'usr-bin' && bashInfo.path) {
    const usrBinDir = dirname(bashInfo.path)
    const rootDir = bashInfo.rootDir || dirname(dirname(dirname(bashInfo.path)))
    const mingwBinDir = join(rootDir, 'mingw64', 'bin')
    const prepend = [usrBinDir]
    if (isDir(mingwBinDir)) prepend.push(mingwBinDir)
    const pathKey = envEntryKey(baseEnv, 'PATH') ?? 'PATH'
    const currentEntries = splitPathEntries(baseEnv?.[pathKey])
    const prependLower = new Set(prepend.map(item => normalizeWinPath(item).toLowerCase()))
    const rest = currentEntries.filter(item => !prependLower.has(normalizeWinPath(item).toLowerCase()))
    env[pathKey] = [...prepend, ...rest].join(delimiter)
  }
  if (dshEnv && typeof dshEnv === 'object') {
    for (const [key, value] of Object.entries(dshEnv)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  return env
}

function streamText(output) {
  if (!output?.truncated) return output?.text ?? ''
  const notice = `[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
  return output.text.length === 0 ? notice : `${output.text}\n${notice}`
}

export function renderBashResult(result) {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)
  const exitCode = result.exitCode ?? null
  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers = []
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.stopped !== undefined) markers.push(`[stopped: ${result.stopped}]`)
  if (result.signal !== null && result.signal !== undefined) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (exitCode !== 0) {
    markers.push(`[exit code: ${exitCode}]`)
  }
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

export function renderBashPromoted(promoted) {
  const body = promoted.output.length > 0
    ? (promoted.output.endsWith('\n') ? promoted.output : `${promoted.output}\n`)
    : ''
  return `${body}[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]`
}

function renderBashJobRead(delta, lossy, spillPaths) {
  if (!lossy) return delta
  const notice = `[some output was dropped from memory; full output: ${spillPaths.length > 0 ? spillPaths.join(', ') : '(unavailable)'}]`
  return `${delta}${delta.length > 0 && !delta.endsWith('\n') ? '\n' : ''}${notice}`
}

function ringDelta(chunks) {
  let out = ''
  let err = ''
  for (const chunk of chunks ?? []) {
    if (chunk.channel === 'stderr') err += chunk.text
    else out += chunk.text
  }
  if (err.length === 0) return out
  if (out.length === 0) return `[stderr]\n${err}`
  return `${out}${out.endsWith('\n') ? '' : '\n'}[stderr]\n${err}`
}

export function parseExitStatus(text) {
  const signal = /(?:^|\n)\[killed by signal: ([^\]\n]+)\]\s*$/.exec(text)
  if (signal?.[1] !== undefined) return { body: text.slice(0, signal.index), signal: signal[1] }
  const exit = /(?:^|\n)\[exit code: (-?\d+|null)\]\s*$/.exec(text)
  if (exit?.[1] !== undefined) {
    return { body: text.slice(0, exit.index), exitCode: exit[1] === 'null' ? null : Number(exit[1]) }
  }
  return { body: text, exitCode: 0 }
}

function toolAborted() {
  const error = new Error('Tool call aborted.')
  error.code = 'TOOL_ABORTED'
  error.name = 'AbortError'
  return error
}

function finalOutput(reader) {
  if (!reader) return { text: '', truncated: false }
  const read = reader.readFrom(0)
  return {
    text: read.text,
    truncated: Boolean(read.lossy),
    ...(read.spillPath !== undefined ? { spillPath: read.spillPath } : {}),
  }
}

function clampTimeout(requested, defaultMs, maxMs) {
  if (requested === undefined) return defaultMs
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(requested)}`)
  }
  return Math.min(Math.floor(requested), maxMs)
}

function resolveWindowsTmpDir(env) {
  const fromTmp = envValue(env, 'TMP')
  if (typeof fromTmp === 'string' && fromTmp.trim()) return fromTmp.trim()
  const fromTemp = envValue(env, 'TEMP')
  if (typeof fromTemp === 'string' && fromTemp.trim()) return fromTemp.trim()
  return tmpdir()
}

export function resolveWorkdir(modelWorkdir, sessionCwd, fallbackCwd, platform = process.platform, env = process.env) {
  if (typeof modelWorkdir === 'string' && modelWorkdir.trim().length > 0) {
    if (platform === 'win32') {
      if (/^[a-zA-Z]:[\\/]/.test(modelWorkdir) || modelWorkdir.startsWith('\\\\') || modelWorkdir.startsWith('//')) {
        return modelWorkdir
      }
      const msysMatch = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(modelWorkdir)
      if (msysMatch) {
        const drive = msysMatch[1].toUpperCase()
        const rest = (msysMatch[2] ?? '').replace(/\//g, '\\')
        return rest ? `${drive}:\\${rest}` : `${drive}:\\`
      }
      const tmpMatch = /^\/tmp(?:\/(.*))?$/.exec(modelWorkdir)
      if (tmpMatch) {
        const winTmp = resolveWindowsTmpDir(env)
        const rest = (tmpMatch[1] ?? '').replace(/\//g, '\\')
        return rest ? join(winTmp, rest) : winTmp
      }
      if (modelWorkdir.startsWith('/')) {
        throw new Error(`unsupported POSIX workdir on Windows: ${modelWorkdir} (use a Windows path, /c/... drive path, or /tmp)`)
      }
      return resolve(sessionCwd ?? fallbackCwd ?? process.cwd(), modelWorkdir)
    }
    if (/^[a-zA-Z]:[\\/]/.test(modelWorkdir) || modelWorkdir.startsWith('\\\\') || modelWorkdir.startsWith('/')) {
      return modelWorkdir
    }
    return resolve(sessionCwd ?? fallbackCwd ?? process.cwd(), modelWorkdir)
  }
  return sessionCwd ?? fallbackCwd ?? process.cwd()
}

function assertValidWorkdir(workdir) {
  let stat
  try {
    stat = nodeStatSync(workdir)
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      throw new Error(`working directory is not a directory: ${workdir}`)
    }
    if (error?.code === 'ENOENT') {
      throw new Error(`working directory does not exist: ${workdir}`)
    }
    throw new Error(`invalid working directory: ${workdir} (${error?.message ?? error})`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`working directory is not a directory: ${workdir}`)
  }
}

function bashDescription(promote) {
  const timeoutClause = promote
    ? 'If a foreground command hits its timeout, it keeps running as a background job whose id is returned; collect output with `job_output` or stop it with `job_kill`.'
    : 'If a foreground command hits its timeout, it is terminated and reported with `[timed out after Nms]`.'
  return 'Execute a Bash command in Windows Git Bash (`bash --noprofile --norc -c`) and return its stdout/stderr. '
    + 'Each call runs in a fresh process; pass `workdir` instead of using `cd`. '
    + 'File read/write tools use native Windows paths (`C:\\...`); Git Bash uses POSIX-style paths where needed (convert with `cygpath -w <path>` when passing paths to native Windows tools). '
    + '`MSYS_NO_PATHCONV=1` and UTF-8 Python settings are injected by default unless overridden. '
    + 'Non-zero exits are reported as `[exit code: N]`; an aborted command with no exit code is reported as `[exit code: null]`. '
    + 'Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. '
    + timeoutClause + ' '
    + 'Pass `run_in_background: true` to start a background job immediately and manage it with `job_output`, `job_kill`, and `job_list`. '
    + 'Provide `description` before `command` in the arguments. '
    + 'Before any delete or move, verify that the resolved absolute target path is the intended one.'
}

function validateBashArgs(args, hasBackground) {
  if (!args || typeof args !== 'object') {
    throw new Error('invalid arguments: expected an object')
  }
  if (typeof args.command !== 'string' || args.command.length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (args.workdir !== undefined && (typeof args.workdir !== 'string' || args.workdir.length === 0)) {
    throw new Error('invalid workdir: expected a non-empty string')
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`)
  }
  if (!hasBackground && args.run_in_background !== undefined) {
    throw new Error('run_in_background is not available because no job registry is mounted')
  }
}

function isMissingExecutableError(error) {
  return error?.code === 'ENOENT' || error?.cause?.code === 'ENOENT'
}

function buildBashToolDefinition({ ctx, getBashInfo, isEnabled, resolveSandboxMode, platform, jobs, pidTracker, killPidTree, invalidateBashInfo = () => {} }) {
  const background = jobs !== undefined
  const promote = background
  const properties = {
    description: {
      type: 'string',
      description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).',
    },
    command: {
      type: 'string',
      description: 'The Bash command to execute in Windows Git Bash.',
    },
    timeoutMs: {
      type: 'number',
      description: promote
        ? 'Timeout in milliseconds. On expiry the command moves to the background as a job instead of being killed.'
        : 'Timeout in milliseconds. The command is killed on expiry.',
    },
    workdir: {
      type: 'string',
      description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it. Accepts native Windows paths (`C:\\...`), UNC paths (`\\\\server\\share`), Git Bash drive paths (`/c/...`), or `/tmp` (mapped to the Windows temp directory). Other POSIX absolute paths such as `/usr/bin` are rejected.',
    },
  }
  if (background) {
    properties.run_in_background = {
      type: 'boolean',
      description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.',
    }
  }

  const outputSchema = {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'background' },
          jobId: { type: 'string' },
          cwd: { type: 'string' },
        },
        required: ['kind', 'jobId', 'cwd'],
      },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'promoted' },
          cwd: { type: 'string' },
          jobId: { type: 'string' },
          timeoutMs: { type: 'number' },
          output: { type: 'string' },
        },
        required: ['kind', 'cwd', 'jobId', 'timeoutMs', 'output'],
      },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'foreground' },
          cwd: { type: 'string' },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          timedOut: { type: 'boolean' },
          aborted: { type: 'boolean' },
          stopped: { type: 'string' },
          timeoutMs: { type: 'number' },
          stdout: {
            type: 'object',
            additionalProperties: false,
            properties: {
              text: { type: 'string' },
              truncated: { type: 'boolean' },
              spillPath: { type: 'string' },
            },
            required: ['text', 'truncated'],
          },
          stderr: {
            type: 'object',
            additionalProperties: false,
            properties: {
              text: { type: 'string' },
              truncated: { type: 'boolean' },
              spillPath: { type: 'string' },
            },
            required: ['text', 'truncated'],
          },
        },
        required: ['kind', 'cwd', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr'],
      },
    ],
  }

  function assertAllowed(exec) {
    if (platform !== 'win32') {
      throw new Error('Git Bash tool is only available on Windows.')
    }
    if (!isEnabled()) {
      throw new Error('Git Bash tool is disabled in Essence settings.')
    }
    const bashInfo = getBashInfo()
    if (!bashInfo?.available || !bashInfo.path) {
      throw new Error('Git Bash executable was not detected on this machine.')
    }
    const mode = resolveSandboxMode(exec?.agent?.session)
    if (mode !== 'danger-full-access') {
      throw new Error(`Git Bash tool requires danger-full-access permission (current mode: ${mode ?? 'unknown'}).`)
    }
    return bashInfo
  }

  function spawnSpecFor({ bashInfo, command, workdir, limits, exec, signal }) {
    const dshEnv = ctx.get?.('shellEnv')?.collect?.(exec)
    const env = buildGitBashEnv({ baseEnv: process.env, dshEnv, bashInfo })
    const collect = maxBytes => ({ maxBytes, spill: { maxBytes: limits.maxSpillBytes } })
    return {
      argv: [bashInfo.path, '--noprofile', '--norc', '-c', command],
      cwd: workdir,
      stdio: {
        stdin: 'ignore',
        stdout: collect(limits.maxOutputBytes),
        stderr: collect(limits.maxOutputBytes),
      },
      graceMs: limits.graceMs,
      ...(signal ? { signal } : {}),
      env,
    }
  }

  function startJob(registry, args, exec, baseSpec, limits, timeoutMs, attached = false) {
    const { spec, pidFile } = pidTracker.attach(baseSpec)
    const guard = createTerminationGuard(pidFile, killPidTree)
    let liveHandle = null
    let stopped
    let killed = false
    let spawnError
    const abortCtl = new AbortController()
    let startedDone

    const source = (channel) => ({
      channel,
      read(fromByte) {
        const reader = liveHandle?.collected?.[channel]
        if (!reader) return { text: '', nextOffset: fromByte, lossy: false }
        return reader.readFrom(fromByte)
      },
    })

    let id
    try {
      id = registry.start({
        kind: 'bash',
        label: args.command,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(attached ? { attached: true } : {}),
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        ...(exec.agent ? { owner: exec.agent.id } : {}),
        output: [source('stdout'), source('stderr')],
        run() {
          startedDone = (async () => {
            try {
              const subprocess = ctx.get?.('subprocess')
              if (!subprocess) throw new Error('ctx.subprocess is unavailable; cannot launch Git Bash.')
              if (abortCtl.signal.aborted) {
                return { status: 'killed', detail: 'killed before start' }
              }
              const handle = subprocess.spawn({ ...spec, signal: abortCtl.signal })
              liveHandle = handle
              const outcome = await handle.done
              try { await handle.waitForExit() } catch {}
              if (killed) {
                return {
                  status: 'killed',
                  detail: outcome.signal !== null ? `signal: ${outcome.signal}` : 'killed before exit',
                }
              }
              if (outcome.signal !== null && outcome.exitCode == null) {
                return {
                  status: 'killed',
                  detail: `signal: ${outcome.signal}`,
                }
              }
              return {
                status: 'completed',
                detail: outcome.exitCode == null ? 'exit code: unknown (aborted)' : `exit code: ${outcome.exitCode}`,
                exitCode: outcome.exitCode ?? null,
              }
            } finally {
              guard.settle()
            }
          })().catch((error) => {
            guard.settle()
            spawnError = error
            if (isMissingExecutableError(error)) invalidateBashInfo()
            if (killed || abortCtl.signal.aborted) {
              return {
                status: 'killed',
                detail: abortCtl.signal.aborted && !liveHandle ? 'killed before start' : 'killed',
              }
            }
            return { status: 'failed', detail: String(error?.message ?? error) }
          })
          return {
            done: startedDone,
            cancel(reason) {
              killed = true
              stopped = reason
              guard.terminate(() => {
                abortCtl.abort()
                try { liveHandle?.terminate?.() } catch {}
              })
            },
          }
        },
      })
    } catch (error) {
      guard.settle()
      throw error
    }

    return {
      id,
      handle: () => liveHandle,
      stopped: () => stopped,
      failure: () => spawnError,
      timeoutMs,
      limits,
      cwd: spec.cwd,
      done: () => startedDone,
    }
  }

  async function waitOnJob(registry, attached, exec) {
    const owner = exec.agent?.id
    const timeoutMs = attached.timeoutMs
    const stop = async (reason) => {
      registry.kill(attached.id, owner, reason)
      const settled = await registry.wait(attached.id, timeoutMs, owner)
      if (settled.status !== 'running' && settled.status !== 'stopping') registry.remove(attached.id, owner)
      else registry.detach(attached.id, owner)
      return settled
    }
    let view
    try {
      view = await registry.wait(attached.id, timeoutMs, owner, exec.signal)
    } catch {
      await stop('tool call aborted')
      throw toolAborted()
    }
    if ((view.status === 'running' || view.status === 'stopping') && attached.handle() === null) {
      await stop('timed out during preparation')
      return {
        kind: 'foreground',
        cwd: attached.cwd,
        exitCode: null,
        signal: null,
        timedOut: true,
        aborted: false,
        timeoutMs,
        stdout: { text: '', truncated: false },
        stderr: { text: '', truncated: false },
      }
    }
    if (view.status === 'running' || view.status === 'stopping') {
      registry.detach(attached.id, owner)
      const read = registry.read(attached.id, owner)
      return {
        kind: 'promoted',
        cwd: attached.cwd,
        jobId: attached.id,
        timeoutMs,
        output: renderBashJobRead(ringDelta(read.chunks), Boolean(read.lossy), read.job?.output?.spillPaths ?? []),
      }
    }
    registry.remove(attached.id, owner)
    const handle = attached.handle()
    if (!handle) {
      const failure = attached.failure()
      throw failure ?? new Error(view.detail || 'Git Bash failed to start')
    }
    const outcome = await handle.done
    const stopped = attached.stopped()
    return {
      kind: 'foreground',
      cwd: attached.cwd,
      exitCode: outcome.exitCode ?? null,
      signal: outcome.signal ?? null,
      timedOut: false,
      aborted: false,
      ...(stopped !== undefined ? { stopped } : {}),
      timeoutMs,
      stdout: finalOutput(handle.collected?.stdout),
      stderr: finalOutput(handle.collected?.stderr),
    }
  }

  async function runForegroundDirect(subprocess, baseSpec, timeoutMs, exec) {
    if (exec.signal?.aborted) throw toolAborted()
    const { spec, pidFile } = pidTracker.attach(baseSpec)
    const guard = createTerminationGuard(pidFile, killPidTree)
    const killCtl = new AbortController()
    let timedOut = false
    const onExecAbort = () => {
      if (!timedOut) {
        guard.terminate(() => killCtl.abort())
      } else {
        killCtl.abort()
      }
    }
    if (exec.signal) {
      exec.signal.addEventListener('abort', onExecAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      guard.terminate(() => killCtl.abort())
    }, timeoutMs)
    let handle
    let exitAbortListener = null
    try {
      handle = subprocess.spawn({ ...spec, signal: killCtl.signal })
      const outcome = await handle.done
      // The main process may exit while a child lingers (done settled but
      // waitForExit still pending). Timeout/exec-abort above kill the pid
      // tree and abort killCtl, but a host waitForExit that never reacts
      // to spec.signal would then hang forever. Always race the exit
      // wait against killCtl.signal (not only when already aborted): a
      // late abort still unblocks us, and an already-aborted signal
      // resolves immediately. The listener is removed in finally.
      try {
        await Promise.race([
          handle.waitForExit(),
          new Promise(resolve => {
            if (killCtl.signal.aborted) resolve()
            else if (typeof killCtl.signal.addEventListener === 'function') {
              exitAbortListener = resolve
              killCtl.signal.addEventListener('abort', exitAbortListener, { once: true })
            }
          }),
        ])
      } catch {}
      if (exec.signal?.aborted && !timedOut) throw toolAborted()
      return {
        kind: 'foreground',
        cwd: spec.cwd,
        exitCode: outcome.exitCode ?? null,
        signal: outcome.signal ?? null,
        timedOut,
        aborted: false,
        timeoutMs,
        stdout: finalOutput(handle.collected?.stdout),
        stderr: finalOutput(handle.collected?.stderr),
      }
    } catch (error) {
      if (exec.signal?.aborted && !timedOut) throw toolAborted()
      if (isMissingExecutableError(error)) invalidateBashInfo()
      throw error
    } finally {
      if (exitAbortListener && typeof killCtl.signal.removeEventListener === 'function') {
        killCtl.signal.removeEventListener('abort', exitAbortListener)
      }
      guard.settle()
      clearTimeout(timer)
      if (exec.signal) exec.signal.removeEventListener('abort', onExecAbort)
    }
  }

  return {
    name: 'bash',
    description: bashDescription(promote),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties,
      required: ['description', 'command'],
    },
    output: {
      schema: outputSchema,
      render(_args, value) {
        if (value.kind === 'background') return [{ type: 'text', text: `started background job ${value.jobId}` }]
        if (value.kind === 'promoted') return [{ type: 'text', text: renderBashPromoted(value) }]
        return [{ type: 'text', text: renderBashResult(value) }]
      },
      presentationMeta: (_args, value) => ({ cwd: value.cwd }),
    },
    host: 'bound',
    async execute(args, exec) {
      const bashInfo = assertAllowed(exec)
      validateBashArgs(args, background)
      const subprocess = ctx.get?.('subprocess')
      if (!subprocess) {
        throw new Error('ctx.subprocess is unavailable; cannot execute Git Bash command.')
      }
      const limits = readShellLimits(ctx.get?.('shell'))
      const timeoutMs = clampTimeout(args.timeoutMs, limits.timeoutMs, limits.maxTimeoutMs)
      const workingDirSvc = ctx.get?.('workingDirectory')
      const sessionCwd = exec.agent && workingDirSvc?.ensure
        ? await workingDirSvc.ensure(exec.agent, exec.signal)
        : undefined
      const workdir = resolveWorkdir(args.workdir, sessionCwd, limits.cwd, platform)
      assertValidWorkdir(workdir)
      const spec = spawnSpecFor({ bashInfo, command: args.command, workdir, limits, exec })

      if (args.run_in_background === true) {
        if (!jobs) throw new Error('Background jobs are unavailable because no job registry is mounted.')
        if (exec.signal?.aborted) throw toolAborted()
        const started = startJob(jobs, args, exec, spec, limits, timeoutMs, false)
        return { kind: 'background', jobId: started.id, cwd: spec.cwd }
      }
      if (jobs && promote) {
        let attached = null
        try {
          attached = startJob(jobs, args, exec, spec, limits, timeoutMs, true)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-slim: Git Bash job registration refused, falling back to foreground deadline: ${String(error)}`)
        }
        if (attached) return waitOnJob(jobs, attached, exec)
      }
      return runForegroundDirect(subprocess, spec, timeoutMs, exec)
    },
    presentCall(args) {
      const input = args && typeof args === 'object' ? args : {}
      if (input.run_in_background === true) {
        return {
          card: 'generic',
          title: input.command ?? '',
          kind: 'execute',
          rawInput: input.command ?? '',
          ...(input.description !== undefined ? { content: [{ type: 'text', text: input.description }] } : {}),
        }
      }
      return {
        card: 'terminal',
        title: input.command ?? '',
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.workdir !== undefined ? { cwd: input.workdir } : {}),
      }
    },
    presentResult(args, result) {
      const block = result?.content?.length === 1 ? result.content[0] : undefined
      if (!block || block.type !== 'text') return undefined
      const raw = block.text
      const isBackground = typeof args === 'object' && args !== null && args.run_in_background === true
      const isPromoted = result?.value?.kind === 'promoted'
      if (isBackground || isPromoted || result?.isError) {
        return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
      }
      const { body, ...exit } = parseExitStatus(raw)
      return { card: 'terminal', output: body, ...exit }
    },
  }
}

/**
 * Manages per-agent dynamic switching between native `pwsh` and Git Bash (`bash`)
 * on Windows when Essence setting `useGitBashInFullAccess` is enabled and the
 * session's effective sandbox mode is `danger-full-access`.
 */
export function createGitBashManager(ctx, options = {}) {
  const platform = options.platform ?? process.platform
  const detect = options.detect ?? (() => detectGitBash({ platform }))
  const now = options.now ?? (() => Date.now())
  const positiveTtlMs = options.positiveTtlMs ?? DEFAULT_DETECT_CACHE_TTL_MS
  const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_DETECT_NEGATIVE_TTL_MS
  const isEnabled = options.isEnabled ?? (() => ctx.get?.('slimSettings')?.get?.()?.useGitBashInFullAccess === true)
  const resolveSandboxMode = options.resolveSandboxMode
    ?? (session => ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode)
  const hasSubprocess = options.hasSubprocess ?? (() => Boolean(ctx.get?.('subprocess')))
  const killPidTree = options.killPidTree ?? (
    procInfo => defaultKillPidTree(procInfo, {
      bashInfo: getBashInfo(),
      execFile: options.execFile ?? nodeExecFile,
      isFile: options.isFile ?? defaultIsFile,
    })
  )
  const pidTracker = createPidTracker(platform)

  let cachedBashInfo = null
  const getBashInfo = ({ refresh = false } = {}) => {
    if (!refresh && cachedBashInfo && now() < cachedBashInfo.expiresAt) {
      return cachedBashInfo.value
    }
    const probed = detect()
    const normalized = probed && typeof probed === 'object'
      ? probed
      : { available: false, path: null, kind: null, rootDir: null, reason: 'not-found' }
    cachedBashInfo = {
      value: normalized,
      expiresAt: now() + (normalized.available ? positiveTtlMs : negativeTtlMs),
    }
    return normalized
  }
  const invalidateBashInfo = () => {
    cachedBashInfo = null
  }

  let activeJobs = options.jobs !== undefined ? options.jobs : ctx.get?.('jobs')
  let toolDef = null
  const getToolDef = () => {
    if (!toolDef) {
      toolDef = buildBashToolDefinition({
        ctx,
        getBashInfo,
        isEnabled,
        resolveSandboxMode,
        platform,
        jobs: activeJobs,
        pidTracker,
        killPidTree,
        invalidateBashInfo,
      })
    }
    return toolDef
  }

  const activeAgents = new WeakSet()
  const denyDisposers = new WeakMap()

  const registry = {
    get(name, scope) {
      if (name !== 'bash') return undefined
      if (scope !== undefined && !activeAgents.has(scope)) return undefined
      return getToolDef()
    },
    getAll(scope) {
      if (scope !== undefined && !activeAgents.has(scope)) return []
      return [getToolDef()]
    },
  }

  function shouldUseGitBash(session) {
    if (platform !== 'win32') return false
    if (!isEnabled()) return false
    if (!hasSubprocess()) return false
    if (resolveSandboxMode(session) !== 'danger-full-access') return false
    return Boolean(getBashInfo()?.available)
  }

  function enableFor(agent) {
    if (activeAgents.has(agent)) return true
    if (!denyDisposers.has(agent)) {
      if (typeof agent?.ctx?.tools?.restrict !== 'function') {
        ctx.logger?.warn?.('dsh-slim: cannot switch to Git Bash because agent.ctx.tools.restrict is unavailable')
        return false
      }
      // Hide pwsh BEFORE exposing bash so the model never sees both tools simultaneously.
      const disposeDeny = agent.ctx.tools.restrict({ deny: ['pwsh'] })
      denyDisposers.set(agent, disposeDeny)
    }
    activeAgents.add(agent)
    return true
  }

  function disableFor(agent) {
    // Hide bash BEFORE restoring pwsh so the model never sees both tools simultaneously.
    activeAgents.delete(agent)
    const disposeDeny = denyDisposers.get(agent)
    if (disposeDeny) {
      try {
        disposeDeny()
        denyDisposers.delete(agent)
      } catch (error) {
        // Retain disposer for future retries and keep bash visible so the session never loses both shells.
        activeAgents.add(agent)
        ctx.logger?.warn?.(`dsh-slim: failed to restore pwsh tool: ${String(error)}`)
      }
    }
  }

  function syncAgent(agent) {
    if (!agent?.session) return false
    if (shouldUseGitBash(agent.session)) {
      return enableFor(agent)
    }
    disableFor(agent)
    return false
  }

  function releaseAgent(agent) {
    if (!agent) return
    disableFor(agent)
  }

  function setJobs(nextJobs) {
    if (activeJobs === nextJobs) return
    activeJobs = nextJobs
    toolDef = null
  }

  return {
    platform,
    registry,
    getBashInfo,
    invalidateBashInfo,
    shouldUseGitBash,
    syncAgent,
    releaseAgent,
    setJobs,
    dispose: () => pidTracker.dispose(),
    isActiveFor: agent => Boolean(agent && activeAgents.has(agent)),
  }
}
