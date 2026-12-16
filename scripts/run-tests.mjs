import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const executable = process.env.DSH_NODE_EXECUTABLE
  || 'I:\\DeepSeek Harness Desktop\\DeepSeek Harness.exe'
const testDir = join(process.cwd(), 'test')
const defaultTests = readdirSync(testDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => join(testDir, name))
const args = process.argv.length > 2 ? process.argv.slice(2) : ['--test', ...defaultTests]
const result = spawnSync(executable, args, {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status ?? 1)
