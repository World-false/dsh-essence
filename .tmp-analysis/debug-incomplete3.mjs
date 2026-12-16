import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: [] })
const compressions = []
host.adapter.compressionHandler = async (options) => {
  compressions.push(options)
  const input = options.messages[1].content.map(b => b.text).join('')
  console.log('COMPRESSION', compressions.length, 'maxTokens', options.maxTokens, 'hasTurn1', input.includes('## 第 1 轮'), 'hasTurn2', input.includes('## 第 2 轮'))
  if (compressions.length === 1) return { chunks: [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '## 记忆\nPARTIAL' }] }
  return { kind: 'text', text: '## 记忆\nCOMPLETE-' + compressions.length }
}
const handle = await host.ctx.agents.create({ sessionId: 'session-incomplete-debug3', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-1' }); host.followup(handle.agent, 'QUESTION-1'); await handle.agent.whenIdle(); await new Promise(r => setTimeout(r, 100))
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-2' }); host.followup(handle.agent, 'QUESTION-2'); await handle.agent.whenIdle()
await new Promise(r => setTimeout(r, 300))
const store = (await import('../src/store.js')).SlimStore
console.log('sidecar', JSON.stringify(new store(dir).load('session-incomplete-debug3'), null, 1).slice(0, 2000))
await handle.dispose(); await host.dispose()