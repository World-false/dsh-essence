import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: [] })
let releaseErrors; const errorGate = new Promise(r => { releaseErrors = r })
const compressions = []
host.adapter.compressionHandler = async (options) => {
  const rounds = [...options.messages[1].content.map(b => b.text).join('').matchAll(/^## 第 (\d+) 轮$/gm)].map(m => Number(m[1]))
  compressions.push(rounds)
  console.log('CALL', compressions.length, rounds, 'maxTokens', options.maxTokens)
  if (compressions.length <= 2) { await errorGate; return { kind: 'error', failure: { code: 'NETWORK', message: 'simulated' } } }
  return { kind: 'text', text: '## 记忆\nROUND-' + rounds.join('-') }
}
const handle = await host.ctx.agents.create({ sessionId: 'session-queue-debug', agentOptions: { provider: 'fake', model: 'fake-1' } })
for (let turn = 1; turn <= 3; turn += 1) {
  host.adapter.pending.push({ kind: 'text', text: 'ANSWER-' + turn })
  host.followup(handle.agent, 'QUESTION-' + turn)
  await handle.agent.whenIdle()
  console.log('turn', turn, 'done, compressions', compressions.length)
}
releaseErrors()
await new Promise(r => setTimeout(r, 400))
console.log('final compressions', JSON.stringify(compressions))
const store = (await import('../src/store.js')).SlimStore
const s = new store(dir).load('session-queue-debug')
console.log('memory', s?.memory?.coversThroughTurn, 'compression', JSON.stringify(s?.compression))
await handle.dispose(); await host.dispose()