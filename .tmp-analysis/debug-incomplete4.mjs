import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const echoTools = [{ name: 'echo', description: 'Echo.', parameters: { text: { type: 'string', required: true } }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, execute: async args => 'echo:' + args.text }]
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools })
const compressions = []
host.adapter.compressionHandler = async (options) => {
  compressions.push(options)
  const input = options.messages[1].content.map(b => b.text).join('')
  console.log(Date.now() % 100000, 'COMPRESSION', compressions.length, 'has1', input.includes('## 第 1 轮'), 'has2', input.includes('## 第 2 轮'))
  if (compressions.length === 1) return { chunks: [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '## 记忆\nPARTIAL-MEMORY-MUST-NOT-COMMIT' }] }
  return { kind: 'text', text: '## 记忆\nCOMPLETE-MEMORY-AFTER-INCOMPLETE' }
}
const handle = await host.ctx.agents.create({ sessionId: 'session-incomplete-debug4', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-1' }); host.followup(handle.agent, 'QUESTION-1'); await handle.agent.whenIdle()
console.log('after t1 idle compressions', compressions.length)
await new Promise(r => setTimeout(r, 100))
console.log('after 100ms compressions', compressions.length)
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-2' }); host.followup(handle.agent, 'QUESTION-2'); await handle.agent.whenIdle()
console.log(Date.now() % 100000, 'after t2 idle compressions', compressions.length, 'main', host.adapter.calls.filter(c => c.purpose !== 'compaction').length)
for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 100)); console.log(Date.now() % 100000, 't', i, 'compressions', compressions.length) }
await handle.dispose(); await host.dispose()