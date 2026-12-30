import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const executable = process.env.DSH_NODE_EXECUTABLE
  || 'I:\\DeepSeek Harness Desktop\\DeepSeek Harness.exe'
if (!existsSync(executable)) {
  console.error(`Test executable not found: ${executable}\nSet DSH_NODE_EXECUTABLE to a valid Node/Electron executable path.`)
  process.exit(1)
}
const testDir = join(process.cwd(), 'test')
const defaultTests = readdirSync(testDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => join(testDir, name))
const args = process.argv.length > 2 ? process.argv.slice(2) : ['--test', ...defaultTests]
// Always isolate the test run in a fresh temp dir, even when the outer
// environment already sets DSH_HOME, so tests never touch the real home.
const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-slim-test-home-'))
const userHome = join(tempRoot, 'user'), tmp = join(tempRoot, 'tmp')
for (const dir of [userHome, tmp, join(tempRoot, 'dsh-home'), join(tempRoot, 'agents-home')]) mkdirSync(dir, { recursive: true })
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  DSH_HOME: join(tempRoot, 'dsh-home'),
  DSH_AGENTS_HOME: join(tempRoot, 'agents-home'),
  HOME: userHome,
  USERPROFILE: userHome,
  TMPDIR: tmp, TEMP: tmp, TMP: tmp,
}
for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL', 'DEEPSEEK_API_KEY']) delete env[key]
try {
  const result = spawnSync(executable, args, { stdio: 'inherit', env })
  if (result.error) {
    console.error(result.error)
    process.exitCode = 1
  } else {
    process.exitCode = result.status ?? 1
  }
} finally {
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch {}
}
