import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, includeRuntimeContext: true, extraTools: [] })
const handle = await host.ctx.agents.create({ sessionId: 'session-layers-debug2', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'text', text: '第一轮最终回答。' })
host.followup(handle.agent, '第一轮问题。')
await handle.agent.whenIdle()
for (const e of handle.agent.session.snapshotEvents()) {
  console.log(e.seq, e.type, JSON.stringify(e.data?.source ?? e.data?.message?.source ?? e.data?.message?.role ?? e.data?.turn ?? e.data?.name ?? '').slice(0,300), 'contentlen', (JSON.stringify(e.data ?? {}).length))
}
console.log('surface', [...handle.agent.session.surface.nodes])
await handle.dispose(); await host.dispose()