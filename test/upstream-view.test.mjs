import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost, tempDir } from './helpers/host.mjs'
import * as slim from '../src/index.js'

const txt = x => (x.content ?? []).flatMap(b => b.type === 'text' ? [b.text] : []).join('')

// Not an official extension seam, but composing a preexisting method wrapper
// costs little. More importantly this test checks *the exact Message[]* from
// upstream, not just the per-node projection; runtime changes may be unlogged.
test('earlier full-message projection is authoritative to request, history and compressor', async t => {
  const dir = tempDir(t, 'dsh-upstream-view-')
  const host = await createHost({ slim:false, slimConfig:{ storageDir:dir } })
  let amended = false
  let native
  const side = (id,text) => ({ role:'user', id, source:{kind:'custom-producer'}, content:[{type:'text',text}] })
  host.ctx.on('agent/created', ({agent}) => {
    native = agent.session.deriveMessages.bind(agent.session)
    agent.session.deriveMessages = () => [
      side('pre','PLUGIN_PREFIX'),
      ...native().filter(m => !amended || txt(m) !== 'FORMER_SENT_REPLY').map(m =>
        txt(m) === 'ORIGINAL_PRIVATE_REQUEST' ? {...m,content:[{type:'text',text: amended ? 'EDITED_TWO' : 'EDITED_ONE'}]} : m),
      side('post','PLUGIN_TAIL'),
    ]
  })
  await host.ctx.plugin(slim, {storageDir:dir,compressionRetries:0})
  const handle = await host.ctx.agents.create({sessionId:'upstream-test',agentOptions:{provider:'fake',model:'fake-1'}})
  t.after(async () => { await handle.dispose(); await host.dispose() })
  host.adapter.compressionHandler = options => ({kind:'text',text:'## 记忆\n' +
    ['EDITED_ONE','EDITED_TWO','FORMER_SENT_REPLY'].filter(s=>options.messages.some(m=>txt(m).includes(s))).join(' ')})
  host.adapter.pending.push({kind:'text',text:'FORMER_SENT_REPLY'})
  host.followup(handle.agent,'ORIGINAL_PRIVATE_REQUEST')
  await handle.agent.whenIdle()
  await host.waitMemory('upstream-test',1)
  const main = () => host.adapter.calls.filter(c=>c.purpose!=='compaction')
  const body = messages => messages.map(txt).join('\n')
  assert.ok(body(main()[0].messages).includes('EDITED_ONE'))
  assert.ok(!body(main()[0].messages).includes('ORIGINAL_PRIVATE_REQUEST'))
  assert.ok(native().some(m=>txt(m)==='ORIGINAL_PRIVATE_REQUEST'))
  amended = true  // no surface replacement or other DSH mutation at this point
  const now = body(handle.agent.session.deriveMessages())
  assert.ok(now.includes('EDITED_TWO'))
  assert.doesNotMatch(now,/ORIGINAL_PRIVATE_REQUEST|EDITED_ONE|FORMER_SENT_REPLY/)
  host.adapter.pending.push({kind:'tool-call',calls:[{name:'read_chat_turn',args:{turn:1},id:'lookup'}]},{kind:'text',text:'DONE'})
  host.followup(handle.agent,'QUERY_NOW')
  await handle.agent.whenIdle()
  await host.waitMemory('upstream-test',2)
  const lookup = main().at(-1).messages.find(m=>m.role==='tool' && m.toolCallId==='lookup')
  assert.ok(lookup && !lookup.isError)
  assert.match(txt(lookup),/EDITED_TWO/)
  for (const c of main().slice(1)) {
    assert.ok(c.messages.some(m => txt(m) === 'PLUGIN_TAIL'))
    assert.ok(c.messages.some(m => txt(m) === 'PLUGIN_PREFIX'))
    assert.doesNotMatch(body(c.messages),/ORIGINAL_PRIVATE_REQUEST|EDITED_ONE|FORMER_SENT_REPLY/)
  }
  const material = host.adapter.calls.filter(c=>c.purpose==='compaction').at(-1)
  assert.match(body(material.messages),/EDITED_TWO/)
  assert.doesNotMatch(body(material.messages),/ORIGINAL_PRIVATE_REQUEST|EDITED_ONE|FORMER_SENT_REPLY/)
})

test('request view falls back to native messages and warns when projection throws', async () => {
  const { installRequestView } = await import('../src/request-view.js')
  const warnings = []
  const nativeMessages = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'NATIVE_OK' }] }]
  const session = {
    id: 'rv-fallback',
    deriveMessages() { return nativeMessages },
    deriveEventMessage() { return null },
    snapshotEvents() { return [] },
    surface: {
      nodes: [],
      contentGeneration: 1,
      view() { return [] },
    },
  }
  const ctl = {
    session,
    disposed: false,
    config: { programToolName: 'run_code', mode: 'ptc' },
    ctx: { logger: { warn(msg) { warnings.push(msg) } } },
    refresh() { throw new Error('boom refresh') },
  }
  const restore = installRequestView(ctl)
  try {
    const out = session.deriveMessages()
    assert.strictEqual(out, nativeMessages)
    assert.ok(warnings.some(w => /request view projection failed/.test(w) && /boom refresh/.test(w)), `got warnings: ${JSON.stringify(warnings)}`)
  } finally {
    restore()
  }
})
