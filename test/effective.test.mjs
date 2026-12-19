// Focused contract tests with the actual rc.3 Cordis Session implementation.
// Synthetic events only: no model backend, user logs, credentials or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { captureEffective, registerNativeSource } from '../src/effective.js'
import { buildSlimMessages, compressionHistory } from '../src/context.js'
import { buildCompressionMaterial, formatCallDetail, formatTurnOverview } from '../src/history.js'
import { createHost } from './helpers/host.mjs'

async function openSession(t) {
  const h = await createHost({slim:false})
  const handle=await h.ctx.agents.create({sessionId:'effective-fixture',agentOptions:{provider:'fake',model:'fixture'}})
  t.after(async()=>{await handle.dispose(); await h.dispose()})
  const s=handle.agent.session
  let next=0
  const text = s=>[{type:'text',text:s}]
  const model=content=>({role:'assistant',id:'a-'+(++next),source:{kind:'model',provider:'fake',model:'fixture'},content})
  const user=(s,kind='user')=>h.createUserMessage({source:{kind},content:text(s)})
  const opts={surfaceOp:'append'}
  const addUser=(s1,kind)=>s.append('user/message',user(s1,kind),opts)
  const assistant=(turn,step,content,extra={})=>s.append('assistant/message',{turn,step,stream:[],message:model(content),...extra},opts)
  const start=turn=>s.append('turn/start',{turn})
  const end=(turn,kind='completed')=>s.append('turn/end',{turn,reason:kind==='aborted'?{kind,reason:{kind:'user'}}:{kind}})
  const replace=(first,last,type,data,extra=[])=>{
    const slots=[...s.surface.nodes], a=slots.indexOf(first.seq), b=slots.indexOf(last.seq)
    assert.ok(a>=0 && b>=a)
    return s.append(type,data,{surfaceOp:{op:'replace',startSeq:first.seq,endSeq:last.seq},sourceEventSeqs:[...new Set([...extra,...slots.slice(a,b+1)])]})
  }
  const take=()=>captureEffective(s,'run_code',s.deriveMessages())
  return {s,text,user,addUser,assistant,start,end,replace,take}
}

test('nested positional replacements after turn/end and across turns belong to their surface slot, never to a cited or later turn', async t=>{
  const {s,user,addUser,assistant,start,end,replace,take,text}=await openSession(t)
  const context=addUser('ENV_ORIGINAL','fixture-env')
  const boundary=start(1), old=addUser('OLD_A'), a=assistant(1,1,text('OLD_B'))
  addUser('STILL_PRESENT'); assistant(1,2,text('STILL_ANSWERED')); end(1)
  start(2); const other=addUser('Q2'); assistant(2,1,text('A2')); end(2)
  const checkpoint=replace(context,a,'user/message',user('FIRST_REPLACEMENT','extension-checkpoint'),[other.seq])
  let view=take()
  assert.deepEqual(view.transcript.rounds.map(r=>r.turn),[1,2])
  assert.match(formatTurnOverview(view.transcript.byTurn.get(1)),/原生替换上下文（不是用户原话）：\nFIRST_REPLACEMENT/)
  assert.doesNotMatch(buildCompressionMaterial(view.transcript.rounds).join(''),/ENV_ORIGINAL|OLD_A|OLD_B/)
  // Replace the already-replaced interval plus Q2, but deliberately cite a
  // trace event too. Neither the cited event nor its payload grants access.
  replace(checkpoint,other,'user/message',user('SECOND_CHECKPOINT','unrelated-context'),[boundary.seq,old.seq])
  view=take()
  assert.deepEqual(view.entries.filter(x=>x.message.role==='user').map(x=>[x.turn,x.message.content[0].text]),[[1,'SECOND_CHECKPOINT']])
  assert.equal(view.transcript.byTurn.get(2).events.find(e=>e.type==='user/message'),undefined)
  assert.doesNotMatch(buildCompressionMaterial(view.transcript.rounds).join(''),/FIRST_REPLACEMENT|OLD_A|OLD_B|Q2/)
  assert.equal(s.snapshotEvents().find(e=>e.seq===old.seq).data.content[0].text,'OLD_A')
})

test('a plugin-only replacement of completed turns stays native without creating a false chat or summary',async t=>{
  const {s,user,addUser,assistant,start,end,replace,take,text}=await openSession(t)
  start(1); const q=addUser('RETIRED_1'); assistant(1,1,text('REPLY_1')); end(1)
  start(2); addUser('RETIRED_2'); const answer=assistant(2,1,text('REPLY_2')); end(2)
  replace(q,answer,'user/message',user('PLUGIN_MARKER','any-extension'))
  start(3); addUser('VISIBLE'); assistant(3,1,text('VISIBLE_ANSWER')); end(3)
  const view=take()
  assert.deepEqual(view.transcript.closedRounds.map(r=>r.turn),[3])
  const main=JSON.stringify(buildSlimMessages({view,state:{},sessionId:s.id}))
  assert.match(main,/PLUGIN_MARKER/)
  assert.doesNotMatch(main,/RETIRED_|REPLY_|第 [12] 轮/)
  assert.doesNotMatch(buildCompressionMaterial(view.transcript.closedRounds).join(''),/PLUGIN_MARKER|RETIRED_|REPLY_/)
})

test('reference mirrors effective Q&A before the target only, excluding archive, base context, interim work and live input',async t=>{
  const {user,addUser,assistant,start,end,replace,take,text}=await openSession(t)
  start(1); addUser('ARCHIVED'); assistant(1,1,text('PAST')); const archive=end(1)
  start(2)
  for (const source of ['agent-instructions','skill-catalog','skill-invocation','runtime-context','extension']) addUser('HIDDEN_'+source,source)
  const q=addUser('OLD')
  assistant(2,1,[...text('PROGRESS'),{type:'tool-call',name:'echo',id:'c1',arguments:'{}'}])
  assistant(2,2,text('EARLY'))
  addUser('STEER')
  assistant(2,3,[{type:'reasoning',text:'PRIVATE'},...text('FINAL')]);end(2)
  start(3); addUser('TARGET'); const target=end(3)
  start(4); addUser('FUTURE');end(4)
  replace(q,q,'user/message',user('UPDATED'))
  start(5);addUser('LIVE')
  const lines=compressionHistory(take(),target.seq,archive.seq)
  assert.deepEqual(lines.map(x=>x.turn),[2,2,2,2])
  assert.deepEqual(lines.map(x=>x.text.split('\n').at(-1)),['UPDATED','EARLY','STEER','FINAL'])
})

test('latest upstream same-ID content, reordering and removal drive every index; unknown inserted messages are not fabricated user turns', async t=>{
  const {s,addUser,assistant,start,end,text}=await openSession(t)
  start(1);const first=addUser('FIRST_OLD'); const second=addUser('SECOND'); assistant(1,1,text('FINAL')); end(1)
  const native=s.deriveMessages(), [a,b,final]=native
  const extra={role:'user',id:'detached-foreign',source:{kind:'third-party'},content:text('INJECTED')}
  let incoming=[extra,b,{...a,content:text('FIRST_NEW')},final]
  let reads=0
  const clear=registerNativeSource(s,()=>{reads++;return [...incoming]})
  try {
    let v=captureEffective(s)
    assert.deepEqual(v.entries.map(e=>e.seq),[undefined,second.seq,first.seq,v.entries.at(-1).seq])
    assert.deepEqual(v.transcript.byTurn.get(1).events.map(e=>e.type==='user/message'?e.data.content[0].text:e.data.message.content[0].text),['SECOND','FIRST_NEW','FINAL'])
    let overview=formatTurnOverview(v.transcript.byTurn.get(1))
    assert.ok(overview.indexOf('SECOND')<overview.indexOf('FIRST_NEW'))
    assert.doesNotMatch(overview,/INJECTED|FIRST_OLD/)
    const unchanged=s.seq; incoming=[final,b]
    v=captureEffective(s)
    assert.equal(s.seq,unchanged); assert.equal(reads,2)
    overview=formatTurnOverview(v.transcript.byTurn.get(1))
    assert.doesNotMatch(overview,/FIRST_OLD|FIRST_NEW/)
    assert.ok(overview.indexOf('FINAL')<overview.indexOf('SECOND'))
    incoming=[...native]
    const firstCapture=captureEffective(s), secondCapture=captureEffective(s)
    assert.equal(reads,4,'upstream is consulted even on a cache hit')
    assert.equal(firstCapture,secondCapture,'same frozen rc.3 session prefix and same native identities can be reused')
    incoming=[{...a,content:text('CHANGING')},b,final]
    const x=captureEffective(s); incoming[0].content[0].text='CHANGED_IN_PLACE'
    const y=captureEffective(s)
    assert.notEqual(x,y,'never cache unknown mutable wrapper output')
    assert.match(formatTurnOverview(y.transcript.byTurn.get(1)),/CHANGED_IN_PLACE/)
  } finally { clear() }
})

test('changed root args/results and hidden parents cannot authorize log-only PTC children or expose retired raw error reasons',async t=>{
  const {s,addUser,assistant,start,end,replace,take,text}=await openSession(t)
  start(1);addUser('run')
  const mk=(id,code,step)=>{
    const args=JSON.stringify({code}), root=assistant(1,step,[{type:'tool-call',id,name:'run_code',arguments:args}])
    const begin=s.append('tool/call',{turn:1,step,callId:id,name:'run_code',arguments:args})
    const nested={rootCallId:id,parentCallId:id,subCallId:id+'-n',name:'echo',arguments:{value:'PRIVATE_NESTED_'+step}}
    s.append('tool/ptc-dispatch-start',nested); s.append('tool/ptc-dispatch',{...nested,isError:false,content:text('PRIVATE_CHILD_'+step)})
    const message={role:'tool',id:'r'+step,toolCallId:id,source:{kind:'tool',callId:id},isError:true,content:text('OLD_RESULT_'+step)}
    const result=s.append('tool/result',{turn:1,step,message,error:{name:'Test',code:'FAIL',reason:'PRIVATE_ERROR_'+step}},{surfaceOp:'append',sourceEventSeqs:[begin.seq]})
    return {root,result}
  }
  const p1=mk('same-id','ORIGINAL_ARGS',1),p2=mk('same-id','SURVIVING_ARGS',2); end(1)
  const before=take().transcript.byTurn.get(1)
  assert.deepEqual(before.operations.records.map(op=>op.displayId),['P1','001','P2','002'])
  assert.match(formatCallDetail(before,before.operations.byDisplayId.get('001')),/PRIVATE_CHILD_1/)
  assert.match(formatCallDetail(before,before.operations.byDisplayId.get('002')),/PRIVATE_CHILD_2/)
  assert.match(formatCallDetail(before,before.operations.byDisplayId.get('P1')),/PRIVATE_ERROR_1/)
  replace(p1.result,p1.result,'tool/result',{...p1.result.data,message:{...p1.result.data.message,content:text('SAFE_REPLACED')}})
  const round=take().transcript.byTurn.get(1)
  assert.deepEqual(round.operations.records.map(op=>op.kind),['direct','direct','ptc'])
  const changed=formatCallDetail(round,round.operations.byDisplayId.get('P1'))
  assert.match(changed,/SAFE_REPLACED/)
  assert.doesNotMatch(changed,/PRIVATE_ERROR_1|OLD_RESULT_1/)
  assert.doesNotMatch(buildCompressionMaterial([round]).join(''),/PRIVATE_CHILD_1|PRIVATE_NESTED_1/)
  const native=s.deriveMessages()
  // Upper transformation retains the second assistant's identity and the call
  // ID, but changes the program. Raw arguments and old children stay hidden.
  const projected=native.map(m=>m.id===p2.root.data.message.id?{...m,content:[{...m.content[0],arguments:'{"code":"SAFE_ARGS"}'}]}:m)
  const after=captureEffective(s,'run_code',projected).transcript.byTurn.get(1)
  assert.equal(after.operations.records.filter(op=>op.kind==='ptc').length,0)
  const mat=buildCompressionMaterial([after]).join('')
  assert.match(mat,/SAFE_ARGS/); assert.doesNotMatch(mat,/PRIVATE_CHILD_2|SURVIVING_ARGS/)
  // Removing only the caller cannot mint a record from a surviving log start
  // or its native orphan result.
  const orphan=captureEffective(s,'run_code',native.filter(m=>m.id!==p2.root.data.message.id)).transcript.byTurn.get(1)
  assert.deepEqual(orphan.operations.records.map(op=>op.displayId),['P1'])
})

test('empty interruption, admitted-only cancellation, visible partial, original input error and steering are distinguished',async t=>{
  const {s,addUser,assistant,start,end,take,text}=await openSession(t)
  start(1);end(1,'aborted')
  start(2);addUser('NEVER_PROCESSED');end(2,'aborted')
  start(3);addUser('PERSIST_QUESTION');assistant(3,1,text('DELIVERED_PREFIX'),{interrupted:true});end(3,'aborted')
  start(4);addUser('FITS_HISTORY_ONLY');end(4,'error')
  start(5);addUser('STEERING_A');addUser('STEERING_B');end(5,'aborted')
  start(6);addUser('DISPATCHED_REASONING_ONLY');assistant(6,1,[{type:'reasoning',text:'PRIVATE_REASONING'}],{interrupted:true});end(6,'aborted')
  start(7);addUser('DISPATCHED_NO_PREFIX');s.append('assistant/attempt',{turn:7,step:1,stream:[]});end(7,'aborted')
  start(8);addUser('ONLY_FOREIGN_CONTEXT','synthetic-source');s.append('assistant/attempt',{turn:8,step:1,stream:[]});end(8,'aborted')
  start(9)
  const {transcript}=take()
  assert.deepEqual(transcript.closedRounds.map(r=>r.turn),[3,4,5,6,7])
  assert.equal(transcript.openRound.turn,9)
  const material=buildCompressionMaterial(transcript.closedRounds).join('')
  assert.match(material,/DELIVERED_PREFIX/); assert.match(material,/FITS_HISTORY_ONLY/); assert.match(material,/STEERING_A/)
  assert.match(material,/DISPATCHED_REASONING_ONLY/); assert.match(material,/DISPATCHED_NO_PREFIX/)
  assert.doesNotMatch(material,/NEVER_PROCESSED|ONLY_FOREIGN_CONTEXT|PRIVATE_REASONING/)
})

test('a missing native projection contract never falls back to snapshotEvents()',()=>{
  assert.throws(()=>captureEffective({snapshotEvents(){throw Error('must not read raw bodies')}}),/不回退/)
})


test('withdrawn text cannot reenter from a free-form turn-end diagnostic, and an inherited disabled clock is not dialogue',async t=>{
  const {s,addUser,assistant,start,end,replace,take,text,user}=await openSession(t)
  start(1);const q=addUser('WITHDRAWN_IN_DIAGNOSTIC');assistant(1,1,text('VISIBLE_PREFIX'),{interrupted:true})
  s.append('turn/end',{turn:1,reason:{kind:'aborted',reason:{kind:'hook',reason:'WITHDRAWN_IN_DIAGNOSTIC'}}})
  replace(q,q,'user/message',user('NO_CLOCK_IN_HISTORY','time-context'))
  start(2);addUser('ACTUAL_DATE: 2026-01-02');end(2)
  const {transcript}=take()
  const mat=buildCompressionMaterial(transcript.closedRounds).join('')
  assert.match(mat,/VISIBLE_PREFIX/); assert.match(mat,/aborted by hook/); assert.match(mat,/ACTUAL_DATE: 2026-01-02/)
  assert.doesNotMatch(mat,/NO_CLOCK_IN_HISTORY|WITHDRAWN_IN_DIAGNOSTIC/)
  assert.doesNotMatch(formatTurnOverview(transcript.byTurn.get(1)),/NO_CLOCK_IN_HISTORY|WITHDRAWN_IN_DIAGNOSTIC/)
})


test('a changed checkpoint or partial result rewrite cannot launder old read_chat_turn output',async t=>{
  const {s,addUser,assistant,start,end,take,text,user,replace}=await openSession(t)
  const before=addUser('out of turn','third-party-context')
  start(1);addUser('Original question');const a=assistant(1,1,text('Original answer'));end(1)
  const first=replace(before,a,'user/message',user('CHECKPOINT_BEFORE','other-source'))
  const basis=take().transcript.lookupBasis
  start(2);addUser('read current history')
  assistant(2,1,[{type:'tool-call',id:'old-lookup',name:'read_chat_turn',arguments:'{"turn":1}'}])
  const beg=s.append('tool/call',{turn:2,step:1,name:'read_chat_turn',arguments:'{"turn":1}',callId:'old-lookup'})
  const result=s.append('tool/result',{turn:2,step:1,meta:{slimHistoryBasis:basis},message:{role:'tool',
    id:'lookup-result',toolCallId:'old-lookup',source:{kind:'tool',callId:'old-lookup'},content:text('Saw CHECKPOINT_BEFORE')}},
    {surfaceOp:'append',sourceEventSeqs:[beg.seq]})
  assistant(2,2,text('done'));end(2)
  let round=take().transcript.byTurn.get(2)
  assert.match(formatCallDetail(round,round.operations.byDisplayId.get('001')),/Saw CHECKPOINT_BEFORE/)
  replace(first,first,'user/message',user('CHECKPOINT_AFTER','other-source'))
  replace(result,result,'tool/result',{...result.data,message:{...result.data.message,content:text('Saw CHECKPOINT_BEFORE; partial rewrite')}})
  const {transcript,entries}=take()
  round=transcript.byTurn.get(2)
  assert.notEqual(transcript.lookupBasis,basis)
  assert.doesNotMatch(formatCallDetail(round,round.operations.byDisplayId.get('001')),/CHECKPOINT_BEFORE/)
  assert.equal(transcript.byTurn.has(1),false,'a replacement containing only plugin context is not an exchange')
  assert.match(JSON.stringify(buildSlimMessages({view:{transcript,entries},state:{},sessionId:s.id})),/CHECKPOINT_AFTER/)
  assert.doesNotMatch(buildCompressionMaterial(transcript.closedRounds).join(''),/CHECKPOINT_AFTER/)
  assert.doesNotMatch(buildCompressionMaterial(transcript.closedRounds).join(''),/CHECKPOINT_BEFORE/)
  assert.doesNotMatch(JSON.stringify(entries.map(e=>e.message)),/CHECKPOINT_BEFORE/)
  assert.match(JSON.stringify(s.snapshotEvents()),/CHECKPOINT_BEFORE/)
})


test('prefix-scoped lookup basis keeps earlier lookups valid after later retraction, while retiring direct, indirect, PTC and search lookups after earlier edits', async t => {
  const { s, addUser, assistant, start, end, take, text, user, replace } = await openSession(t)
  const addDirectLookup = (turn, id, name, args, resultText) => {
    const basis = take().transcript.lookupBasis
    assistant(turn, 1, [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }])
    const beg = s.append('tool/call', { turn, step: 1, name, arguments: JSON.stringify(args), callId: id })
    return s.append('tool/result', {
      turn, step: 1, meta: { slimHistoryBasis: basis },
      message: { role: 'tool', id: id + '-res', toolCallId: id, source: { kind: 'tool', callId: id }, content: text(resultText) },
    }, { surfaceOp: 'append', sourceEventSeqs: [beg.seq] })
  }
  const addPtcLookup = (turn, rootId, childName, childArgs, childText, outerText) => {
    const basis = take().transcript.lookupBasis
    const args = JSON.stringify({ code: `return await tools.${childName}(${JSON.stringify(childArgs)})` })
    assistant(turn, 1, [{ type: 'tool-call', id: rootId, name: 'run_code', arguments: args }])
    const beg = s.append('tool/call', { turn, step: 1, name: 'run_code', arguments: args, callId: rootId })
    const sub = { rootCallId: rootId, parentCallId: rootId, subCallId: rootId + ':ptc:1', name: childName, arguments: childArgs }
    s.append('tool/ptc-dispatch-start', sub)
    s.append('tool/ptc-dispatch', { ...sub, isError: false, meta: { slimHistoryBasis: basis }, content: text(childText) })
    return s.append('tool/result', {
      turn, step: 1,
      message: { role: 'tool', id: rootId + '-res', toolCallId: rootId, source: { kind: 'tool', callId: rootId }, content: text(outerText) },
    }, { surfaceOp: 'append', sourceEventSeqs: [beg.seq] })
  }

  // Turn 1: early lookup (before turn 2 exists)
  start(1); addUser('TURN1_KEEP'); addDirectLookup(1, 'lk-t1', 'read_chat_turn', { mode: 'list' }, 'T1_LOOKUP_OK'); assistant(1, 2, text('A1')); end(1)
  // Turn 2: target turn that will be referenced later
  start(2); const q2 = addUser('TURN2_SECRET_ALPHA'); const a2 = assistant(2, 1, text('A2_SECRET_ALPHA')); end(2)
  // Turn 3: direct lookup of turn 2
  start(3); addUser('check t2'); addDirectLookup(3, 'lk-t3', 'read_chat_turn', { turn: 2 }, 'SAW_TURN2_SECRET_ALPHA'); assistant(3, 2, text('A3')); end(3)
  // Turn 4: indirect lookup reading turn 3
  start(4); addUser('check t3'); addDirectLookup(4, 'lk-t4', 'read_tool_call', { turn: 3, call: '001' }, 'INDIRECT_TURN2_SECRET_ALPHA'); assistant(4, 2, text('A4')); end(4)
  // Turn 5: PTC nested lookup + search lookup
  start(5); addUser('ptc search'); addPtcLookup(5, 'ptc-t5', 'read_chat_turn', { mode: 'search', keywords: ['ALPHA'] }, 'PTC_CHILD_ALPHA', 'PTC_OUTER_ALPHA'); assistant(5, 2, text('A5')); end(5)
  // Turn 6: last turn to retract first
  start(6); const q6 = addUser('TURN6_TAIL'); const a6 = assistant(6, 1, text('A6_TAIL')); end(6)

  // Step 1: Retract turn 6 (the last turn). Lookups in turns 1, 3, 4, 5 MUST remain valid.
  replace(q6, a6, 'user/message', user('', 'test-retraction'))
  let view = take()
  assert.deepEqual(view.transcript.closedRounds.map(r => r.turn), [1, 2, 3, 4, 5])
  assert.match(formatCallDetail(view.transcript.byTurn.get(1), view.transcript.byTurn.get(1).operations.byDisplayId.get('001')), /T1_LOOKUP_OK/)
  assert.match(formatCallDetail(view.transcript.byTurn.get(3), view.transcript.byTurn.get(3).operations.byDisplayId.get('001')), /SAW_TURN2_SECRET_ALPHA/)
  assert.match(formatCallDetail(view.transcript.byTurn.get(4), view.transcript.byTurn.get(4).operations.byDisplayId.get('001')), /INDIRECT_TURN2_SECRET_ALPHA/)
  assert.match(formatCallDetail(view.transcript.byTurn.get(5), view.transcript.byTurn.get(5).operations.byDisplayId.get('P1')), /PTC_OUTER_ALPHA/)
  assert.match(formatCallDetail(view.transcript.byTurn.get(5), view.transcript.byTurn.get(5).operations.byDisplayId.get('001')), /PTC_CHILD_ALPHA/)

  // Step 2: Retract turn 2. Turn 1's lookup (strictly before turn 2) stays valid,
  // while turns 3, 4, 5 (direct, indirect, PTC wrapper + child) MUST all be retired!
  replace(q2, a2, 'user/message', user('', 'test-retraction'))
  view = take()
  assert.match(formatCallDetail(view.transcript.byTurn.get(1), view.transcript.byTurn.get(1).operations.byDisplayId.get('001')), /T1_LOOKUP_OK/)
  for (const turn of [3, 4]) {
    const r = view.transcript.byTurn.get(turn)
    assert.doesNotMatch(formatCallDetail(r, r.operations.byDisplayId.get('001')), /SECRET_ALPHA/)
    assert.match(formatCallDetail(r, r.operations.byDisplayId.get('001')), /有效历史已更新/)
  }
  const r5 = view.transcript.byTurn.get(5)
  assert.doesNotMatch(formatCallDetail(r5, r5.operations.byDisplayId.get('P1')), /PTC_OUTER_ALPHA/)
  assert.match(formatCallDetail(r5, r5.operations.byDisplayId.get('P1')), /有效历史已更新/)
  assert.equal(r5.operations.records.filter(op => op.kind === 'ptc').length, 0, 'PTC children of retired lookup wrapper must be hidden')
  assert.doesNotMatch(buildCompressionMaterial(view.transcript.closedRounds).join(''), /SECRET_ALPHA|PTC_OUTER_ALPHA|PTC_CHILD_ALPHA/)
})
