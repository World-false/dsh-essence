import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, includeRuntimeContext: true, extraTools: [] })
const handle = await host.ctx.agents.create({ sessionId: 'session-layers-debug', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: '第一轮最终回答。' })
host.followup(handle.agent, '第一轮问题。')
await handle.agent.whenIdle()
const main = host.adapter.calls.filter(c => c.purpose !== 'compaction')
for (const [i, call] of main.entries()) {
  console.log('CALL', i)
  for (const [j, m] of call.messages.entries()) {
    const t = (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('')
    console.log(j, m.role, JSON.stringify(m.source), 'len', t.length, JSON.stringify(t.slice(0, 220)))
  }
}
await handle.dispose(); await host.dispose()