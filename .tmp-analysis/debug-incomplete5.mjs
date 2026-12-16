import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const echoTools = [{ name: 'echo', description: 'Echo.', parameters: { text: { type: 'string', required: true } }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, execute: async args => 'echo:' + args.text }]
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1, catchupBackoffMs: 60000 }, extraTools: echoTools })
const compressions = []
host.adapter.compressionHandler = async (options) => {
  compressions.push(options)
  const input = options.messages[1].content.map(b => b.text).join('')
  console.log('COMPRESSION', compressions.length, 'has1', input.includes('## 第 1 轮'), 'has2', input.includes('## 第 2 轮'))
  if (compressions.length === 1) return { chunks: [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '## 记忆\nPARTIAL-MEMORY-MUST-NOT-COMMIT' }] }
  return { kind: 'text', text: '## 记忆\nCOMPLETE-MEMORY-AFTER-INCOMPLETE' }
}
const handle = await host.ctx.agents.create({ sessionId: 'session-incomplete-debug5', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-1' }); host.followup(handle.agent, 'QUESTION-1'); await handle.agent.whenIdle()
const started = Date.now(); while (compressions.length < 1 && Date.now() - started < 2500) await new Promise(r => setTimeout(r, 10))
console.log('compressions after wait', compressions.length, 'ms', Date.now() - started)
await new Promise(r => setTimeout(r, 40))
console.log('main calls', host.adapter.calls.filter(c => c.purpose !== 'compaction').length)
host.adapter.pending.push({ kind: 'text', text: 'ANSWER-2' }); host.followup(handle.agent, 'QUESTION-2'); await handle.agent.whenIdle()
console.log('after t2 idle compressions', compressions.length, 'main', host.adapter.calls.filter(c => c.purpose !== 'compaction').length)
const secondRequest = host.adapter.calls.filter(c => c.purpose !== 'compaction').at(-1).messages.map(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('')).join('\n')
console.log('second request has PARTIAL?', secondRequest.includes('PARTIAL-MEMORY-MUST-NOT-COMMIT'), 'has memory?', secondRequest.includes('[Slim 压缩记忆'))
await new Promise(r => setTimeout(r, 200))
console.log('compressions at end', compressions.length)
await handle.dispose(); await host.dispose()