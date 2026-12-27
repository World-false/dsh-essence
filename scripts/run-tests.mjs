import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const executable = process.env.DSH_NODE_EXECUTABLE
  || 'I:\\DeepSeek Harness Desktop\\DeepSeek Harness.exe'
const testDir = join(process.cwd(), 'test')
const defaultTests = readdirSync(testDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => join(testDir, name))
const args = process.argv.length > 2 ? process.argv.slice(2) : ['--test', ...defaultTests]
const ownsHome = !process.env.DSH_HOME?.trim()
const tempHome = ownsHome ? mkdtempSync(join(tmpdir(), 'dsh-slim-test-home-')) : null
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...(tempHome ? { DSH_HOME: tempHome } : {}) }
try {
  const result = spawnSync(executable, args, { stdio: 'inherit', env })
  if (result.error) {
    console.error(result.error)
    process.exitCode = 1
  } else {
    process.exitCode = result.status ?? 1
  }
} finally {
  if (tempHome) {
    try { rmSync(tempHome, { recursive: true, force: true }) } catch {}
  }
}
