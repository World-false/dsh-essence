// Test-only Cordis plugin. The only model is a deterministic local adapter.
// No monkey-patching of DSH or Slim. Every change is a real event/API call.
import { appendFileSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import { LlmAdapter, createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { buildForkSeed } from '@deepseek-ai/dsh-session'

export const name = 'dsh-slim-native-companion'
export const inject = ['llm', 'tools', 'agents', 'agentPresets', 'commands', 'sessionData']
const user = (text, kind = 'user') => createUserMessage({ source: { kind }, content: [{ type: 'text', text }] })
const textOf = message => (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
const markers = ['OLD_Q_A24', 'OLD_FINAL_F49', 'OLD_TOOL_U54', 'VISIBLE_REPLACEMENT_82M',
  'RACE_OLD_AQ5', 'RACE_REPLY_ZZ', 'PARTIAL_REPLY_Q2', 'QUEUED_CANARY_B8', 'UNANSWERED_D19', 'COMPACT_T1_M1', 'COMPACT_T2_M2', 'COMPACT_T3_M3']
const record = item => appendFileSync(process.env.SLIM_COMPAT_CAPTURE, JSON.stringify(item) + '\n')

// Observe actual native nodes, not session.deriveMessages() (which Slim can decorate).
function view(s) {
  const events = s.snapshotEvents()
  return s.surface.nodes.map(seq => ({ seq, message: s.deriveEventMessage(events[seq]) }))
}
function find(s, text) {
  const hits = view(s).filter(row => textOf(row.message) === text)
  if (hits.length !== 1) throw Error('expected one live node for ' + text + ', got ' + hits.length)
  return hits[0].seq
}
function replace(s, startSeq, endSeq, replacement, scenario, position) {
  const nodes = s.surface.nodes
  const first = nodes.indexOf(startSeq), last = nodes.indexOf(endSeq)
  if (first < 0 || last < first) throw Error('invalid fixture range in ' + scenario)
  const intent = { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: nodes.slice(first,last+1) }
  if (replacement !== null) s.append('user/message', user(replacement), intent)
  else {
    // Empty developer nodes are a documented null projection in rc.3. The old
    // range remains in the log but contributes *zero* model-visible messages.
    const message = createDeveloperMessage({ source: { kind: 'fixture-hide' }, content: [] })
    s.append('developer/message', { turn:position.turn, step:position.step, message }, intent)
  }
  const events = s.snapshotEvents()
  record({ kind:'surface', id:s.id, scenario, retiredStillActive:intent.sourceEventSeqs.filter(seq=>s.surface.nodes.includes(seq)),
    raw:events.filter(e => e.type === 'user/message' || e.type === 'assistant/message').map(e => textOf(e.data?.message ?? e.data)),
    effective:view(s).map(row => textOf(row.message)) })
}
function *answer(text) {
  yield { type:'block-start', index:0, blockType:'text' }
  yield { type:'text-delta', index:0, text }
  yield { type:'block-end', index:0, block:{ type:'text', text } }
  yield { type:'usage', usage:{ inputTokens:37, outputTokens:8 } }
  yield { type:'finish', reason:{ kind:'stop' } }
}
function *toolCalls(calls) {
  let index = 0
  for (const call of calls) {
    const args = JSON.stringify(call.args ?? {})
    yield { type:'block-start', index, blockType:'tool-call' }
    yield { type:'tool-call-delta', index, id:call.id, name:call.name, argumentsDelta:args }
    yield { type:'block-end', index, block:{ type:'tool-call', id:call.id, name:call.name, arguments:args } }
    index += 1
  }
  yield { type:'usage', usage:{ inputTokens:40, outputTokens:10 } }
  yield { type:'finish', reason:{ kind:'tool-calls' } }
}
const lookupCalls = (turn, round) => [
  { id:`lookup-${turn}-full`, name:'read_chat_turn', args:{ turn:round } },
  { id:`lookup-${turn}-tools`, name:'read_chat_turn', args:{ turn:round, mode:'tools' } },
  { id:`lookup-${turn}-call`, name:'read_tool_call', args:{ turn:round, call:'001', mode:'result' } },
  { id:`lookup-${turn}-list`, name:'read_chat_turn', args:{ mode:'list' } },
]

export function apply(ctx) {
  const current = new Map()
  const raced = new Set(), hideOnStep = new Map()
  const queued = Promise.withResolvers()
  let releaseFirstQueueCompression = true
  let compSeq = 0
  // These are the same read-only APIs used by the compression page. Include
  // previously seen turn/end IDs as a reader may still have an old row open.
  function panel(session, label, turn) {
    const h = ctx.get('slimHistory')
    if (!h) throw Error('the Slim history service is absent')
    const id = session.id, rows = h.records(id).records
    const seqs = new Set([...rows.map(row=>row.seq), ...session.snapshotEvents().filter(e=>e.type==='turn/end').map(e=>e.seq)])
    record({kind:'panel', id, label, turn, current:h.current(id).memory?.summary ?? null,
      rows:rows.map(({seq,turn,status})=>({seq,turn,status})),
      summaries:[...seqs].map(seq=>[seq,h.summary(id,seq)])})
  }
  ctx.tools.register(defineTool({ name:'fixture_echo', description:'Echo synthetic data.',
    parameters:{ text:{ type:'string', required:true } },
    output:{ schema:{ type:'string' }, render:(_args, value) => [{ type:'text', text:value }] },
    execute: async args => 'ECHO:' + args.text,
  }))
  ctx.on('agent/pre-step', async ({ agent, turn, step, messages }, next) => {
    const s = agent.session
    const trigger = messages.map(textOf).join('\n').match(/COMPAT:[A-Z_]+/)?.[0]
    current.set(s.id, { agent, turn, step, trigger:trigger ?? current.get(s.id)?.trigger })
    if (trigger === 'COMPAT:QUEUED_NEXT') {record({kind:'queue-admitted',id:s.id});queued.resolve()}
    if (trigger === 'COMPAT:EMPTY_ABORT') agent.cancel({kind:'user'})
    if (trigger === 'COMPAT:REPLACE') {
      panel(s,'before',turn)
      const seq = find(s,'COMPAT:ORIGINAL OLD_Q_A24')
      replace(s,seq,seq,'VISIBLE_REPLACEMENT_82M','replace')
    } else if (trigger === 'COMPAT:RETRACT') {
      hideOnStep.set(s.id,[find(s,'VISIBLE_REPLACEMENT_82M'),find(s,'OLD_FINAL_F49'),null,'retract'])
    } else if (trigger === 'COMPAT:REVOKE_SOURCE') {
      panel(s,'before',turn)
      hideOnStep.set(s.id,[find(s,'COMPAT:ORIGINAL OLD_Q_A24'),find(s,'OLD_FINAL_F49'),null,'derived-source'])
    } else if (trigger === 'COMPAT:MAKE_REWIND') {
      const events = s.snapshotEvents()
      const boundary = events.find(e=>e.type==='turn/end' && e.data.turn===1).seq
      const childId = 'native-rewind-child', endSeq = boundary + 1
      const data = await ctx.sessionData.create(
        childId,
        { cwd:s.header.cwd, isSeeded:true, parentSession:s.id, origin:'rewind', agentPreset:'slim-standard' },
        { seed:buildForkSeed(events,boundary), parentSource:{sessionId:s.id,endSeq}, inheritedEventCount:endSeq },
      )
      const handle = await ctx.agents.createFromData(data, {
        agentOptions:{provider:'native-compat',model:'compat-model'}, setup:async scope=>{await ctx.agentPresets.mount(scope,'slim-standard')} })
      handle.agent.followup(user('COMPAT:CHILD'))
      await handle.agent.whenIdle()
      record({kind:'rewind',id:childId, origin:handle.agent.session.header.origin, parent:handle.agent.session.header.parentSession})
    } else if (trigger === 'COMPAT:RUN_COMPACT') {
      agent.cancel({kind:'user'})
      void agent.whenIdle().then(async () => {
        const cmdRes = await (agent.ctx.get?.('commands') ?? ctx.commands).execute(agent, '/compact', [], new AbortController().signal)
        record({kind:'compact-command', id:s.id, result:cmdRes?.result})
      })
      return next()
    } else if (trigger === 'COMPAT:PROJECT') {
      const seq = find(s,'COMPAT:IMAGE_SOURCE'), event = s.snapshotEvents()[seq]
      const nodes = [...s.surface.nodes], generation = s.surface.contentGeneration
      s.append('image/offload', {targets:[{seq, imageIndexes:[0]}]})
      record({kind:'projection', id:s.id, sameNodes:JSON.stringify(nodes) === JSON.stringify(s.surface.nodes),
        generationChanged:s.surface.contentGeneration > generation, raw:event.data.content, effective:s.deriveEventMessage(event)?.content})
    }
    const decision = await next()
    if (trigger === 'COMPAT:ATTEMPT_ONLY' && decision.kind === 'enter') {
      return {...decision,messages:[user('CONTEXT_FROM_EXTENSION','fixture-context-only')]}
    }
    if (trigger === 'COMPAT:INJECT' && decision.kind === 'enter') {
      return {...decision, messages:[user('PRE_CONTEXT_M73','fixture-alpha'), ...decision.messages, user('POST_CONTEXT_V72','fixture-omega')]}
    }
    return decision
  }, {prepend:true})
  ctx.on('session/event', (s,e) => {
    // v4 persistence requires developer/message to be inside its numbered step.
    // The Session disallows recursive appends during publication; wait one
    // microtask so step/start is committed, before model admission.
    if (e.type === 'step/start' && hideOnStep.has(s.id)) {
      const range=hideOnStep.get(s.id)
      hideOnStep.delete(s.id)
      queueMicrotask(()=>replace(s,...range,e.data))
    }
    if (e.type === 'turn/end') {
      record({kind:'end', id:s.id, turn:e.data.turn, reason:e.data.reason,
        attempts:s.snapshotEvents().filter(row=>row.type==='assistant/attempt'&&row.data.turn===e.data.turn).length,
        replies:s.snapshotEvents().filter(row=>row.type==='assistant/message'&&row.data.turn===e.data.turn).length,
        effective:view(s).map(row=>textOf(row.message))})
    }
  })
  class FixtureModel extends LlmAdapter {
    async resolveModel(provider,model) { return { provider, id:model, name:model, context:{contextWindow:128000} } }
    async *stream(options) {
      const id = options.sessionId, state = current.get(id) ?? {}
      const { agent, trigger, turn, step } = state
      const purpose = options.purpose ?? 'main'
      record({kind:'request', id, turn, step, trigger, purpose, messages:options.messages, tools:options.tools?.map(t=>t.name)})
      if (purpose === 'compaction') {
        const body = JSON.stringify(options.messages)
        const isActive = options.messages[1]?.source?.kind === 'slim-active-compaction'
        const summary = (isActive ? '## 历史摘要\n\nACTIVE_SUMMARY: ' : '## 记忆\n\nSYNTHETIC_MEMORY: ') + markers.filter(x => body.includes(x)).join(' ')
        if (id === 'native-queue' && releaseFirstQueueCompression) {
          releaseFirstQueueCompression=false
          // The next turn can be offered to DSH while the previous summary is
          // unfinished. Do not release that summary until the offer is observed.
          await queued.promise; await tick()
          record({kind:'queue-memory-released',id})
        }
        if (body.includes('RACE_OLD_AQ5') && !raced.has(id)) {
          raced.add(id)
          // Return a deliberately stale answer after the real surface changed.
          // Even a compressor that does not honour AbortSignal cannot publish it.
          await tick()
          const s = agent.session
          replace(s,find(s,'COMPAT:RACE RACE_OLD_AQ5'),find(s,'RACE_REPLY_ZZ'),'SAFE_RACE_REPLACEMENT','race')
          await tick()
        }
        if (options.tools?.some(t => t.name === 'finish_memory')) {
          yield* toolCalls([{ id:'auto-mem-write-' + (compSeq++), name:'write', args:{ content: summary } }])
        } else {
          yield* answer(summary)
        }
        return
      }
      if (purpose !== 'main') { yield* answer('auxiliary'); return }
      if (['native-edit','native-race','native-derived'].includes(id)) panel(agent.session,'main',turn)
      if (trigger === 'COMPAT:ORIGINAL') {
        if (step === 1) yield* toolCalls([{ id:'fixture-root', name:'fixture_echo', args:{ text:'OLD_TOOL_U54' } }])
        else yield* answer('OLD_FINAL_F49')
      } else if (trigger === 'COMPAT:REPLACE') {
        if (step === 1) yield* toolCalls([{ id:'fixture-still-authorized', name:'read_tool_call', args:{ turn:1, call:'001', mode:'result' } }])
        else yield* answer('REPLACED_QUESTION_CONFIRMED')
      } else if (trigger === 'COMPAT:HISTORY' || trigger === 'COMPAT:READ_DERIVED') {
        if (step === 1) yield* toolCalls(lookupCalls(turn, trigger === 'COMPAT:READ_DERIVED' ? 2 : 1))
        else yield* answer('HISTORY_READ_OK')
      } else if (['COMPAT:ADMITTED_ABORT','COMPAT:ATTEMPT_ONLY'].includes(trigger)) {
        // This is not a pre-step abort: the adapter actually received a request,
        // but no content block was emitted. rc.3 persists assistant/attempt.
        agent.cancel({kind:'user'})
        yield {type:'finish',reason:{kind:'stop'}}
      } else if (trigger === 'COMPAT:PARTIAL') {
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text:'PARTIAL_REPLY_Q2'}
        agent.cancel({kind:'user'})
        yield {type:'finish',reason:{kind:'stop'}}
      } else if (trigger === 'COMPAT:QUEUE' && step === 1) {
        agent.steer(user('COMPAT:STEERED'))
        agent.followup(user('COMPAT:QUEUED_NEXT'))
        yield* answer('QUEUED_CANARY_B8')
      } else if (trigger === 'COMPAT:RACE') yield* answer('RACE_REPLY_ZZ')
      else yield* answer('ORDINARY_OK')
    }
  }
  ctx.llm.registerAdapter(['native-compat'], new FixtureModel())
}
