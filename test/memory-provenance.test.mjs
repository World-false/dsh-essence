import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import { CompressionHistoryRecorder, SlimHistoryService, SlimHistoryStore } from '../src/compression-history.js'
import { makeController } from '../src/controller.js'
import { buildSlimMessages } from '../src/context.js'
import { captureEffective } from '../src/effective.js'
import { enqueueTurnCompression, maybeStartCatchup, runActiveCompaction } from '../src/compression.js'
import { normalizeConfig } from '../src/index.js'
import { effectiveDigests, emptyState, SlimStore } from '../src/store.js'
import { appendOnlySession } from './helpers/memory-fixture.mjs'
import { createHost, tempDir } from './helpers/host.mjs'

function turns(...questions) {
  const events = []
  for (const [i,q] of questions.entries()) {
    const turn = i + 1, add = (type,data) => events.push({type,data,seq:events.length})
    add('turn/start', {turn})
    add('user/message', {role:'user', id:'u'+turn, source:{kind:'user'}, content:[{type:'text',text:q}]})
    add('assistant/message', {turn,step:1,message:{role:'assistant',id:'a'+turn,source:{kind:'model',provider:'fake',model:'f'},content:[{type:'text',text:'reply '+turn}]}})
    add('turn/end', {turn,reason:{kind:'completed'}})
  }
  return events
}

function replaceProjection(session, events) {
  let projection
  const native = session.deriveEventMessage
  session.deriveEventMessage = event => event.seq === 1 && projection ? projection : native(event)
  return text => { projection = {...events[1].data, content: [{type:'text', text}]} }
}

function harness(session, store, onStream, cfg = {}) {
  const ctl = makeController({session, store, state:emptyState(session.id), logger:{}, config:normalizeConfig({compressionRetries:0, ...cfg})})
  ctl.ctx = {llm:{ resolveModelInfo:async () => ({context:{contextWindow:128000}}),
    async *stream(options) {
      const summary = await onStream(options)
      if (options.tools?.some(t => t.name === 'finish_memory')) {
        const args = JSON.stringify({ content: summary })
        const wid = 'mp-w-' + Math.random().toString(36).slice(2, 10)
        const fid = 'mp-f-' + Math.random().toString(36).slice(2, 10)
        yield {type:'tool-call-delta',index:0,id:wid,name:'write',argumentsDelta:args}
        yield {type:'block-end',index:0,block:{type:'tool-call',id:wid,name:'write',arguments:args}}
        yield {type:'tool-call-delta',index:1,id:fid,name:'finish_memory',argumentsDelta:'{}'}
        yield {type:'block-end',index:1,block:{type:'tool-call',id:fid,name:'finish_memory',arguments:'{}'}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      yield {type:'text-delta',index:0,text:summary}
      yield {type:'finish',reason:{kind:'stop'}}
    } }}
  return ctl
}

test('active takeover closes the old automatic row and includes every uncovered turn once', async t => {
  const session = appendOnlySession(turns('ONE_USER','TWO_USER'))
  const started = Promise.withResolvers()
  let input
  const ctl = harness(session, {save: async () => true}, async opts => {
    if (opts.messages[1].source.kind === 'slim-active-compaction') {
      input = opts.messages[1].content[0].text
      return '## 历史摘要\n两轮'
    }
    started.resolve()
    await new Promise(resolve => opts.signal.addEventListener('abort', resolve, {once:true}))
    return 'cancelled output'
  })
  ctl.detached = new AbortController()
  const storage = new SlimHistoryStore(tempDir(t, 'slim-takeover-'))
  const rec = ctl.history = new CompressionHistoryRecorder(storage,session.id,{},
    () => ctl.state.memory, () => ctl.digests(), () => ctl.state.compaction)
  t.after(() => rec.dispose())
  const pending = maybeStartCatchup(ctl)
  await started.promise
  await runActiveCompaction(ctl)
  await pending
  await rec.chain
  assert.doesNotMatch(input, /<previous-memory>|cancelled output/)
  for (const line of ['ONE_USER','TWO_USER','reply 1','reply 2']) assert.equal(input.split(line).length, 2)
  assert.equal(ctl.state.compaction.coversThroughTurn, 2)
  assert.equal(ctl.state.memory, null)
  const rows = storage.load(session.id).records
  assert.equal(rows.find(row => row.kind === 'auto').status, 'cancelled')
  assert.equal(rows.find(row => row.kind === 'active').status, 'success')
})

test('cancelling active compaction during save keeps the last committed automatic memory', async () => {
  const session = appendOnlySession(turns('question'))
  const abort = new AbortController()
  let persisted
  const ctl = harness(session, {async save(_, state, canPublish) {
    if (state.compaction) abort.abort()
    if (!canPublish()) return false
    persisted = state
    return true
  }}, () => '## Memory\nsummary')
  ctl.detached = new AbortController()
  await maybeStartCatchup(ctl)
  const before = persisted
  assert.equal(before.memory.coversThroughTurn, 1)
  await assert.rejects(runActiveCompaction(ctl, abort.signal), { name:'AbortError' })
  assert.equal(persisted, before)
  assert.equal(ctl.state, before)
})

test('failed state publication releases its queue without an unhandled rejection', async t => {
  const store = new SlimStore(tempDir(t,'slim-write-error-'))
  const state = emptyState('test-write')
  await assert.rejects(store.save(state.sessionId, state, () => { throw Error('publish failed') }), /publish failed/)
  await store.save(state.sessionId, state)
  assert.deepEqual(store.load(state.sessionId), state)
})

test('an empty memory checkpoint counts as covered; placeholder stays out of the main-model render', async () => {
  const events = turns('你好','开始工作')
  const session = appendOnlySession(events)
  const empty = '## 记忆\n\n暂无需要保留的信息。'
  const inputs = []
  const ctl = harness(session, {save:async()=>{}}, opts => {
    inputs.push(opts.messages[1].content[0].text)
    return empty
  })
  await maybeStartCatchup(ctl)
  assert.equal(inputs.length,2)
  assert.equal(ctl.state.memory.coversThroughTurn,2)
  assert.equal(ctl.state.memory.summary,empty)
  assert.match(inputs[1],/<current-memory>\n1 ## 记忆\n2 \n3 暂无需要保留的信息。/)
  const render = summary => buildSlimMessages({view:captureEffective(session),sessionId:session.id,
    state:{memory:{...ctl.state.memory,summary}}}).some(m=>m.source?.kind==='slim-memory')
  assert.equal(render(empty),false)
  assert.equal(render(empty + '\n还有一项工作。'),true)
})

test('a long complete memory survives unchanged and the compressor sees only earlier effective dialogue', async () => {
  const session = appendOnlySession(turns('Q1','Q2','Q3'))
  const large = '## 记忆\n' + '证据A'.repeat(22000) + '末尾标识'
  const inputs = []
  const ctl = harness(session, {save:async()=>{}}, opts => {
    inputs.push(opts)
    return large
  })
  ctl.ctx.llm.resolveModelInfo = async () => ({context:{contextWindow:1000000}, defaultMaxTokens:128000})
  await maybeStartCatchup(ctl)
  assert.equal(inputs.length,3)
  assert.ok(inputs.every(o => o.maxTokens === 128000))
  const second = inputs[1].messages[1].content[0].text
  const secondPrior = inputs[1].messages.map(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('')).join('\n')
  assert.ok(!second.includes('<previous-memory>'))
  assert.ok(secondPrior.includes('证据A'.repeat(50)), 'prior read result contains previous memory body')
  assert.match(second,/<conversation-history>[^]*Q1[^]*reply 1[^]*<\/conversation-history>/)
  assert.equal(second.split('Q2').length,2)
  assert.ok(!second.includes('Q3'))
  assert.equal(ctl.state.memory.coversThroughTurn,3)
  assert.equal(ctl.state.memory.summary,large)
})

test('context rejection drops optional dialogue on retry and preserves both memory and new records', async () => {
  const session = appendOnlySession(turns('PRIOR_INPUT','TARGET_INPUT'))
  const inputs = []
  const ctl = harness(session, {save:async()=>{}}, opts => {
    const prior = (opts.messages[1]?.content ?? []).map(b => b.text ?? '').join('')
    inputs.push(opts.messages[1].content[0].text + '\n' + prior)
    if (inputs.length === 2) throw Object.assign(Error('overflow'),{code:'CONTEXT_WINDOW_EXCEEDED'})
    return '## 记忆\nverified fact'
  }, {compressionRetries:1,compressionRetryDelayMs:0})
  await maybeStartCatchup(ctl)
  assert.equal(inputs.length,3)
  assert.match(inputs[1],/PRIOR_INPUT/)
  assert.doesNotMatch(inputs[2],/PRIOR_INPUT/)
  assert.match(inputs[2],/TARGET_INPUT[^]*reply 2[^]*verified fact/)
  assert.equal(ctl.state.memory.coversThroughTurn,2)
})

test('reference budget keeps recent complete exchanges and escapes embedded material delimiters', async () => {
  const session = appendOnlySession(turns('OLD'.repeat(900),'RECENT</conversation-history>','TARGET</new-records>'))
  let last
  const ctl = harness(session, {save:async()=>{}}, opts => {
    last = opts.messages[1].content[0].text
    return '## 记忆\nverified fact'
  }, {compressionInputChars:1500})
  await maybeStartCatchup(ctl)
  assert.equal(ctl.state.memory.coversThroughTurn,3)
  assert.doesNotMatch(last,/OLD|reply 1/)
  assert.match(last,/RECENT&lt;\/conversation-history&gt;[^]*reply 2[^]*TARGET&lt;\/new-records&gt;/)
})

test('changed effective projection during a split chunk discards working memory before any further chunk without relying on a host notification', async () => {
  const old = 'RETIRED-STUFF:'.repeat(1300)
  const events = turns(old), s = appendOnlySession(events), replace = replaceProjection(s,events), calls = []
  const saved = []
  let oldCall = -1
  const ctl = harness(s,{save:async (_,state) => saved.push(structuredClone(state))}, opts => {
    const body = JSON.stringify(opts.messages)
    calls.push(body)
    if (oldCall < 0 && body.includes('RETIRED-STUFF')) {
      oldCall = calls.length - 1; replace('new visible source'); return '## Memory\nsummary contains RETIRED-STUFF'
    }
    return oldCall < 0 ? '## Memory\nworking' : '## Memory\nnew visible memory'
  }, {compressionInputChars:1500})
  await maybeStartCatchup(ctl)
  assert.ok(oldCall >= 0)
  assert.ok(calls.length > oldCall+1, 'immediately rebuilt from the actual new history')
  assert.ok(calls.slice(oldCall+1).every(body => !body.includes('RETIRED-STUFF')))
  assert.ok(calls.slice(oldCall+1).some(body => body.includes('new visible source')))
  assert.equal(ctl.state.memory.summary,'## Memory\nnew visible memory')
  assert.ok(saved.every(s => !s.memory?.summary.includes('RETIRED-STUFF')))
  assert.equal(events[1].data.content[0].text,old)
})

test('retraction during asynchronous sidecar save fences both rename and publishing into controller memory', async () => {
  const events = turns('OLD-FS'), s = appendOnlySession(events), replace = replaceProjection(s,events)
  const writing = Promise.withResolvers(), release = Promise.withResolvers()
  let first = true, rejected = 0
  const published = []
  const store = {async save(_id, state, canPublish) {
    if (state.memory && first) { first = false; writing.resolve(); await release.promise }
    if (!canPublish()) { rejected++; return false }
    published.push(structuredClone(state)); return true
  }}
  const ctl = harness(s,store,opts => JSON.stringify(opts.messages).includes('OLD-FS') ? '## Memory\nOLD-FS-summary' : '## Memory\nfresh summary')
  const worker = maybeStartCatchup(ctl)
  await writing.promise
  replace('fresh source')
  assert.equal(ctl.refresh().memory, null)
  release.resolve()
  await worker
  assert.ok(rejected > 0, 'old pending write was fenced')
  assert.equal(ctl.state.memory.summary, '## Memory\nfresh summary')
  assert.ok(published.every(st => !st.memory?.summary.includes('OLD-FS')))
})

test('immutable source seals survive append but revoke a cumulative suffix, its failed diagnostics and current/panel bodies', async t => {
  const events = turns('kept','old second'), session = appendOnlySession(events,'provenance-panel')
  const derive = session.deriveEventMessage
  let hideSecond = false
  session.deriveEventMessage = e => e.seq === 5 && hideSecond
    ? {...e.data,content:[{type:'text',text:'edited second'}]} : derive(e)
  const proofs = () => effectiveDigests(captureEffective(session))
  const dir = tempDir(t,'slim-native-panel-'), storage = new SlimStore(dir), history = new SlimHistoryStore(dir)
  const rec = new CompressionHistoryRecorder(history,session.id,{},undefined,proofs)
  for (const [i,seq] of [3,7].entries()) {
    rec.beginAttempt(i+1,seq,'turn')
    rec.failAttempt(i+1,seq,Error('provider echoed old error ' + i),false)
    rec.succeed(i+1,seq,i ? 'PANEL_OLD' : 'PANEL_KEEP')
  }
  await rec.chain
  const writeCurrent = async summary => storage.save(session.id,{...emptyState(session.id),
    memory:{coversThroughSeq:7,coversThroughTurn:2,historyDigest:proofs().get(7),updatedAt:1000,summary}})
  await writeCurrent('PANEL_OLD')
  const ui = new SlimHistoryService(dir,proofs)
  const before = ui.overview(session.id)
  assert.equal(ui.summary(session.id,3),'PANEL_KEEP')
  assert.equal(ui.current(session.id).memory.summary,'PANEL_OLD')
  await writeCurrent('alternate same ms')
  assert.notEqual(ui.overview(session.id).currentRevision,before.currentRevision)
  events.push({type:'turn/start',seq:8,data:{turn:3}})
  assert.equal(ui.overview(session.id).revision,before.revision)
  hideSecond = true
  assert.notEqual(ui.overview(session.id).revision,before.revision,'native changes update even an otherwise unwritten index')
  assert.equal(ui.current(session.id).memory,null)
  assert.equal(ui.summary(session.id,7),null)
  const rows = ui.records(session.id).records
  assert.deepEqual(rows.map(x=>x.seq),[3])
  assert.ok(!JSON.stringify(rows).includes('provider echoed old error 1'))
  rec.reconcile(proofs()); await rec.chain
  assert.equal(history.readSummary(session.id,7),null,'withdrawn body purged from Slim storage')
  assert.equal(history.readSummary(session.id,3),'PANEL_KEEP','unchanged prefix retained')
  assert.equal(events[5].data.content[0].text,'old second','native audit file unaffected')
})

test('official Session: edit round 2 only recompresses 2 onward, last-round withdrawal needs no request, tampered/missing checkpoint falls back', async t => {
  const id = 'effective-prefix-repair', dir = tempDir(t, 'slim-prefix-repair-')
  const host = await createHost({slimConfig:{storageDir:dir, compressionRetries:0}})
  t.after(() => host.dispose())
  const store = new SlimStore(dir), hist = new SlimHistoryStore(dir)
  const handle = await host.ctx.agents.create({sessionId:id,agentOptions:{provider:'fake',model:'fake-1'}})
  t.after(() => handle.dispose())
  const session = handle.agent.session, inputs = [], rounds = []
  host.adapter.compressionHandler = async opts => {
    const input = opts.messages[1].content[0].text
    const turn = Number(input.match(/^## Turn (\d+)$/m)?.[1])
    const prior = (opts.messages[1]?.content ?? []).map(b => b.text ?? '').join('')
    inputs.push(input + '\n' + prior); rounds.push(turn)
    return {kind:'text',text:'## memory\nverified-' + turn + '/' + inputs.length}
  }
  const ends = []
  async function durable(turn) {
    const seq = ends[turn], digest = effectiveDigests(captureEffective(session)).get(seq)
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const memory = store.load(id)?.memory, row = hist.load(id).records.find(r=>r.seq===seq)
      if (memory?.coversThroughSeq===seq && memory.historyDigest===digest && row?.status==='success' &&
          row.historyDigest===digest && row.summaryDigest && hist.readSummary(id,seq,digest,row.summaryDigest)) return
      await sleep(10)
    }
    throw Error('missing signed checkpoint for turn '+turn+'; persisted coverage='+store.load(id)?.memory?.coversThroughTurn+'; model targets='+rounds.join(','))
  }
  for (let n=1;n<=3;n++) {
    host.adapter.pending.push({kind:'text',text:'answer '+n})
    host.followup(handle.agent,'question '+n)
    await handle.agent.whenIdle()
    ends[n] = session.snapshotEvents().findLast(e=>e.type==='turn/end').seq
    await durable(n)
  }
  const qSeq = text => session.surface.nodes.find(seq => {
    const e=session.snapshotEvents()[seq]
    return e.type==='user/message' && e.data.content[0]?.text===text
  })
  function replace(start,end,text,kind='user') {
    const nodes=[...session.surface.nodes], first=nodes.indexOf(start), last=nodes.indexOf(end)
    assert.ok(first>=0 && last>=first)
    session.append('user/message',host.createUserMessage({source:{kind},content:text === null ? [] : [{type:'text',text}]}),
      {surfaceOp:{op:'replace',startSeq:start,endSeq:end},sourceEventSeqs:nodes.slice(first,last+1)})
  }
  assert.deepEqual(rounds,[1,2,3])
  const s2=qSeq('question 2')
  replace(s2,s2,'edited turn two')
  await durable(3)
  assert.deepEqual(rounds.slice(3),[2,3],'the unchanged first turn did not cost another model call')
  assert.match(inputs[3],/## memory[\s\S]*verified-1\/1/)
  assert.match(inputs[3],/edited turn two/)
  assert.doesNotMatch(inputs[3],/question 3|answer 3/)
  assert.match(inputs[4],/edited turn two/)
  assert.doesNotMatch(inputs[4],/question 2/)
  const s3=qSeq('question 3'), end3=session.snapshotEvents().findLast(e=>e.type==='assistant/message' && e.data.turn===3).seq
  const now=rounds.length
  replace(s3,end3,null,'test-retraction')
  await durable(2)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(rounds.slice(now),[], 'removing last round must reuse its predecessor; targets ' + rounds.join(',') +
    '; effective ' + captureEffective(session).transcript.closedRounds.map(r=>r.turn).join(',') +
    '; extras ' + inputs.slice(now).map(s=>s.length).join('; '))

  let prior='edited turn two'
  for (const defect of ['tampered','truncated','missing']) {
    const path = hist.summaryPath(id,ends[1])
    if (defect === 'missing') await rm(path)
    else if (defect === 'truncated') await writeFile(path,'{"summary":"BROKEN')
    else {
      const envelope=JSON.parse(await readFile(path,'utf8'))
      envelope.summary='FORGED_SIDECAR_BODY'
      // Keep even the correct input digest and seq; index-bound output digest
      // must still reject these altered bytes.
      await writeFile(path,JSON.stringify(envelope))
    }
    const before=rounds.length, at=qSeq(prior)
    prior='edited after '+defect
    replace(at,at,prior)
    await durable(2)
    assert.deepEqual(rounds.slice(before),[1,2],defect+' checkpoint must restart at the first safe source')
    assert.ok(inputs.slice(before).every(input=>!input.includes('FORGED_SIDECAR_BODY')))
  }
})

test('pending auto-compression queued during active compaction drains automatically on completion', async () => {
  const events = turns('ONE_USER')
  const session = appendOnlySession(events)
  const activeStarted = Promise.withResolvers()
  const activeGate = Promise.withResolvers()
  const autoDone = Promise.withResolvers()
  const ctl = harness(session, { save: async () => true }, async opts => {
    if (opts.messages[1].source.kind === 'slim-active-compaction') {
      activeStarted.resolve()
      await activeGate.promise
      return '## 历史摘要\n第一轮摘要'
    }
    autoDone.resolve()
    return '## 记忆\n第二轮自动记忆'
  })
  ctl.detached = new AbortController()

  const activePromise = runActiveCompaction(ctl)
  await activeStarted.promise

  // Simulate a new closed round arriving and queueing while active compaction is in flight
  const base = events.length
  events.push(
    { type: 'turn/start', data: { turn: 2 }, seq: base },
    { type: 'user/message', data: { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'TWO_USER' }] }, seq: base + 1 },
    { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', id: 'a2', source: { kind: 'model', provider: 'fake', model: 'f' }, content: [{ type: 'text', text: 'reply 2' }] } }, seq: base + 2 },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } }, seq: base + 3 },
  )
  assert.equal(enqueueTurnCompression(ctl, 2, base + 3), null)
  assert.equal(ctl.worker.queue.length, 1)

  activeGate.resolve()
  await activePromise
  await autoDone.promise
  await ctl.worker.running
  assert.equal(ctl.state.compaction?.coversThroughTurn, 1)
  assert.equal(ctl.state.memory?.coversThroughTurn, 2)
})

test('active takeover failure respects retry exhaustion and catchup backoff without infinite retries', async () => {
  const events = turns('ONE_USER')
  const session = appendOnlySession(events)
  const autoStarted = Promise.withResolvers()
  let autoCalls = 0
  const ctl = harness(session, { save: async () => true }, async opts => {
    if (opts.messages[1].source.kind === 'slim-active-compaction') {
      const err = new Error('active boom')
      err.code = 'PROVIDER_ERROR'
      throw err
    }
    autoCalls += 1
    autoStarted.resolve()
    await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true }))
    return 'aborted'
  }, { catchupBackoffMs: 60000 })
  ctl.detached = new AbortController()

  const pending = maybeStartCatchup(ctl, { ignoreThrottle: true })
  await autoStarted.promise
  // Simulate an exhausted retry state already recorded for turn 1 before active compaction fails
  const endSeq = events.at(-1).seq
  ctl.state.compression.retry = {
    targetTurn: 1,
    targetSeq: endSeq,
    historyDigest: ctl.digests().get(endSeq),
    provider: 'fake',
    model: 'f',
    exhausted: true,
    plan: { level: 6 },
  }
  ctl.worker.lastFailureAt = Date.now()

  await assert.rejects(runActiveCompaction(ctl), /active boom/)
  await pending
  await sleep(40)
  assert.equal(autoCalls, 1, 'exhausted/backed-off catch-up task must not be re-enqueued after active failure')
  assert.equal(ctl.worker.queue.length, 0)
})


test('retracting the last turn after earlier history lookups reuses valid memory with zero recompression calls, including after /compact and restart', async t => {
  const id = 'retract-tail-with-lookups'
  const dir = tempDir(t, 'slim-retract-lookups-')
  const sessionRoot = tempDir(t, 'slim-retract-sessions-')
  const host = await createHost({ sessionRoot, slimConfig: { storageDir: dir, compressionRetries: 0 } })
  const store = new SlimStore(dir), hist = new SlimHistoryStore(dir)
  const handle = await host.ctx.agents.create({ sessionId: id, agentOptions: { provider: 'fake', model: 'fake-1' } })
  const session = handle.agent.session
  const compressedTargets = []
  host.adapter.compressionHandler = async opts => {
    const text = opts.messages[1].content[0].text
    if (opts.messages[1].source?.kind === 'slim-active-compaction') {
      return { kind: 'text', text: '## Historical Summary\nCompacted through turn 2.' }
    }
    const turn = Number(text.match(/^## Turn (\d+)$/m)?.[1])
    compressedTargets.push(turn)
    return { kind: 'text', text: '## Memory\nverified-turn-' + turn + '-call-' + compressedTargets.length }
  }

  const ends = []
  async function durable(turn, targetSession = session) {
    const seq = ends[turn], digest = effectiveDigests(captureEffective(targetSession)).get(seq)
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const memory = store.load(id)?.memory, row = hist.load(id).records.find(r => r.seq === seq && r.kind === 'auto')
      if (memory?.coversThroughSeq === seq && memory.historyDigest === digest && row?.status === 'success' &&
          row.historyDigest === digest && row.summaryDigest && hist.readSummary(id, seq, digest, row.summaryDigest)) return
      await sleep(10)
    }
    throw Error('missing checkpoint for turn ' + turn + '; targets=' + compressedTargets.join(','))
  }

  // Turns 1-2: plain + content with bilingual keyword
  host.adapter.pending.push({ kind: 'text', text: 'Answer 1 about handlebar geometry.' })
  host.followup(handle.agent, 'Turn 1: check handlebar 车把.')
  await handle.agent.whenIdle(); ends[1] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(1)

  host.adapter.pending.push({ kind: 'text', text: 'Answer 2.' })
  host.followup(handle.agent, 'Turn 2 question.')
  await handle.agent.whenIdle(); ends[2] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(2)

  // Verify main-model request prompt and tool definitions exposed to the model
  const mainReq = host.adapter.calls.find(c => c.purpose !== 'compaction')
  const mainSys = mainReq.messages.filter(m => m.role === 'system').map(m => (Array.isArray(m.content) ? m.content.map(p => p.text || '').join('\n') : String(m.content || ''))).join('\n')
  assert.match(mainSys, /Proactively check original history/)
  assert.match(mainSys, /mode:"search"/)
  const readTurnDef = mainReq.tools.find(tool => tool.name === 'read_chat_turn')
  assert.ok(readTurnDef, 'read_chat_turn must be registered for the main model')
  assert.deepEqual(readTurnDef.parameters.properties.mode.enum, ['full', 'tools', 'list', 'search'])
  assert.ok(readTurnDef.parameters.properties.keywords, 'keywords parameter must be exposed')

  // Active /compact through turn 2
  const compactRes = await host.ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(compactRes.result.kind, 'success')
  assert.equal(store.load(id).compaction.coversThroughTurn, 2)

  // Turn 3: direct read_chat_turn lookup
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { turn: 1 }, id: 'lk-3' }] },
    { kind: 'text', text: 'Checked turn 1.' },
  )
  host.followup(handle.agent, 'Turn 3: inspect turn 1.')
  await handle.agent.whenIdle(); ends[3] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(3)

  // Turn 4: keyword search lookup
  host.adapter.pending.push(
    { kind: 'tool-call', calls: [{ name: 'read_chat_turn', args: { mode: 'search', keywords: ['handlebar', '车把'] }, id: 'lk-4' }] },
    { kind: 'text', text: 'Found handlebar in turn 1.' },
  )
  host.followup(handle.agent, 'Turn 4: search handlebar.')
  await handle.agent.whenIdle(); ends[4] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(4)

  // Turn 5: normal turn
  host.adapter.pending.push({ kind: 'text', text: 'Turn 5 done.' })
  host.followup(handle.agent, 'Turn 5 work.')
  await handle.agent.whenIdle(); ends[5] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(5)

  // Turn 6: tail turn that we will retract
  host.adapter.pending.push({ kind: 'text', text: 'Turn 6 tail reply.' })
  host.followup(handle.agent, 'Turn 6 tail question.')
  await handle.agent.whenIdle(); ends[6] = session.snapshotEvents().findLast(e => e.type === 'turn/end').seq; await durable(6)

  assert.deepEqual(compressedTargets, [1, 2, 3, 4, 5, 6])

  const retractTurn = (turnNum) => {
    const nodes = [...session.surface.nodes]
    const round = captureEffective(session).transcript.byTurn.get(turnNum)
    const seqs = round.events.filter(e => nodes.includes(e.seq)).map(e => e.seq)
    const first = nodes.indexOf(seqs[0]), last = nodes.indexOf(seqs.at(-1))
    assert.ok(first >= 0 && last >= first)
    session.append('user/message', host.createUserMessage({ source: { kind: 'test-retraction' }, content: [] }),
      { surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1) }, sourceEventSeqs: nodes.slice(first, last + 1) })
  }

  // Retract Turn 6 -> MUST restore Turn 5 memory with ZERO compression calls
  const beforeRetract6 = compressedTargets.length
  retractTurn(6)
  await durable(5)
  await sleep(60)
  assert.deepEqual(compressedTargets.slice(beforeRetract6), [], 'retracting last turn must not recompress earlier lookup turns')
  assert.equal(store.load(id).memory.coversThroughTurn, 5)
  assert.equal(store.load(id).compaction.coversThroughTurn, 2)

  // Consecutive retraction: retract Turn 5 -> MUST restore Turn 4 memory with ZERO compression calls
  const beforeRetract5 = compressedTargets.length
  retractTurn(5)
  await durable(4)
  await sleep(60)
  assert.deepEqual(compressedTargets.slice(beforeRetract5), [], 'consecutive tail retraction must reuse turn 4 memory')
  assert.equal(store.load(id).memory.coversThroughTurn, 4)

  // Cold restart with persisted session -> MUST NOT trigger any recompression of turns 3-4
  await handle.dispose()
  await host.dispose()

  const host2 = await createHost({ sessionRoot, slimConfig: { storageDir: dir, compressionRetries: 0 } })
  t.after(() => host2.dispose())
  const postRestartTargets = []
  host2.adapter.compressionHandler = async opts => {
    const text = opts.messages[1].content[0].text
    const turn = Number(text.match(/^## Turn (\d+)$/m)?.[1])
    postRestartTargets.push(turn)
    return { kind: 'text', text: '## Memory\npost-restart-turn-' + turn }
  }
  const h2 = await host2.ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'fake', model: 'fake-1' } })
  t.after(() => h2.dispose())
  await sleep(60)
  assert.deepEqual(postRestartTargets, [], 'cold restart after tail retraction must not recompress valid lookup turns')
  assert.equal(store.load(id).memory.coversThroughTurn, 4)
  assert.equal(store.load(id).compaction.coversThroughTurn, 2)

  // Normal follow-up turn after restart continues cleanly from Turn 4 memory with exactly 1 compression call
  host2.adapter.pending.push({ kind: 'text', text: 'Turn 5 after restart.' })
  host2.followup(h2.agent, 'Continue after restart.')
  await h2.agent.whenIdle()
  ends[7] = h2.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end').seq
  await durable(7, h2.agent.session)
  assert.deepEqual(postRestartTargets, [7])
})
