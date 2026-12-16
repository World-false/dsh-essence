import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: [] })
const compressions = []
host.adapter.compressionHandler = async (options) => {
  compressions.push(options)
  console.log('COMPRESSION', compressions.length, 'maxTokens', options.maxTokens)
  if (compressions.length === 1) return { chunks: [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '## 记忆\nPARTIAL-MEMORY-MUST-NOT-COMMIT' }] }
  return { kind: 'text', text: '## 记忆\nCOMPLETE-MEMORY-AFTER-INCOMPLETE' }
}
const handle = await host.ctx.agents.create({ sessionId: 'session-incomplete-debug', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-1' })
host.followup(handle.agent, 'QUESTION-1')
await handle.agent.whenIdle()
await new Promise(r => setTimeout(r, 100))
console.log('after turn1 compressions', compressions.length)
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-2' })
host.followup(handle.agent, 'QUESTION-2')
await handle.agent.whenIdle()
console.log('after turn2 idle compressions', compressions.length)
await new Promise(r => setTimeout(r, 500))
console.log('after wait compressions', compressions.length)
console.log('main calls', host.adapter.calls.filter(c => c.purpose !== 'compaction').length)
await handle.dispose(); await host.dispose()