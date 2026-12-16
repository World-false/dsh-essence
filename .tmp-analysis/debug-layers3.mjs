import { createHost, tempDir } from '../test/helpers/host.mjs'
const dir = tempDir(null, 'dsh-slim-debug-')
const host = await createHost({ slimConfig: { storageDir: dir, compressionRetries: 0, compressionRetryDelayMs: 1 }, includeRuntimeContext: true, extraTools: [{ name: 'skill', description: 'Load a skill for this test.', parameters: { name: { type: 'string', required: true } }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }, async execute(args) { return '<skill_content name="' + args.name + '">\nUNIQUE-SKILL-BODY-ALPHA\n</skill_content>' } }] })
host.adapter.compressionHandler = async () => ({ kind: 'text', text: '## 记忆\nLAYER-MEMORY' })
const message = (text, source) => host.createUserMessage({ content: [{ type: 'text', text }], source })
const runtimeValue = { text: 'RUNTIME-OLD-V1' }
host.ctx.systemPrompt.context({ name: 'test-runtime', order: 100, text: () => runtimeValue.text, interpolate: false })
host.ctx.on('agent/pre-step', async (payload, next) => {
  const decision = await next()
  if (decision.kind !== 'enter' || payload.step !== 1) return decision
  if (payload.turn === 1) return { ...decision, messages: [...decision.messages, message('<system-reminder>\nRULE-BASELINE-V1\n</system-reminder>', { kind: 'agent-instructions', form: 'instructions', baseline: true, baselineIdentity: 'b1', changes: [] }), message('<system-reminder>\nCATALOG-OLD-V1\n</system-reminder>', { kind: 'skill-catalog', form: 'catalog', update: true, entries: [] })] }
  if (payload.turn === 2) return { ...decision, messages: [...decision.messages, message('<system-reminder>\nRULE-UPDATE-V2\n</system-reminder>', { kind: 'agent-instructions', form: 'instructions', changes: [] }), message('<system-reminder>\nCATALOG-NEW-V2\n</system-reminder>', { kind: 'skill-catalog', form: 'catalog', update: true, entries: [] })] }
  return decision
})
const handle = await host.ctx.agents.create({ sessionId: 'session-layers-debug3', agentOptions: { provider: 'fake', model: 'fake-1' } })
host.adapter.pending.push({ kind: 'tool-call', calls: [{ name: 'skill', args: { name: 'alpha' }, id: 'load-alpha' }] }, { kind: 'text', text: '第一轮最终回答。' })
host.followup(handle.agent, '第一轮问题。')
await handle.agent.whenIdle(); await new Promise(r => setTimeout(r, 200))
runtimeValue.text = 'RUNTIME-NEW-V2'
host.adapter.pending.push({ kind: 'text', text: '第二轮最终回答。' })
host.followup(handle.agent, '第二轮问题。')
await handle.agent.whenIdle(); await new Promise(r => setTimeout(r, 200))
const main = host.adapter.calls.filter(c => c.purpose !== 'compaction')
console.log('main calls', main.length)
for (const [i, call] of main.entries()) { console.log('CALL', i); for (const [j, m] of call.messages.entries()) { const t = (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join(''); console.log(j, m.role, JSON.stringify(m.source), JSON.stringify(t.slice(0, 160))) } }
await handle.dispose(); await host.dispose()