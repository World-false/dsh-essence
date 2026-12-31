// DSH 0.4.0-rc.1+ SDK process, genuine Slim Standard preset and deterministic LOCAL model.
// DSH_INSTALL_DIR=<installed @deepseek-ai/dsh dir> node scripts/integration-native.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(import.meta.url)
const install = resolve(process.env.DSH_INSTALL_DIR || dirname(require.resolve('@deepseek-ai/dsh/package.json')))
const node = process.env.DSH_NODE_EXECUTABLE || process.execPath
const cli = join(install, 'lib', 'bin.js')
const pkg = p => JSON.parse(readFileSync(p,'utf8'))
if (!existsSync(join(install,'package.json')))
  throw new Error('DSH install not found: ' + join(install,'package.json') + '. Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh directory (an install inside app.asar must be run via Electron-as-Node).')
if (!existsSync(node))
  throw new Error('Node/Electron executable not found: ' + node + '. Set DSH_NODE_EXECUTABLE to a valid Node/Electron executable path.')
const version = pkg(join(install,'package.json')).version
// Validate against engines.dsh in package.json (currently ^0.4.0-rc.1): accept
// 0.4.0-rc.x and later 0.4.x, reject older or incompatible major/minor versions.
const range = pkg(join(repo,'package.json')).engines?.dsh ?? ''
const parseVer = v => { const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim()); return m ? { major:+m[1], minor:+m[2], patch:+m[3], pre: m[4] ? m[4].split('.') : null } : null }
const cmpPre = (a,b) => {
  if (!a || !b) return a === b ? 0 : a ? -1 : 1 // a release sorts after its prereleases
  for (let i = 0; i < Math.max(a.length,b.length); i++) {
    if (i >= a.length) return -1; if (i >= b.length) return 1
    const x = /^\d+$/.test(a[i]) ? +a[i] : a[i], y = /^\d+$/.test(b[i]) ? +b[i] : b[i]
    if (x !== y) return x < y ? -1 : 1
  } return 0
}
const cmpVer = (a,b) => (a.major-b.major) || (a.minor-b.minor) || (a.patch-b.patch) || cmpPre(a.pre,b.pre)
const base = parseVer(range.replace(/^\D+/, ''))
const got = parseVer(version)
const inRange = !!base && !!got && (range.trim().startsWith('^')
  ? cmpVer(got,base) >= 0 && got.major === base.major && (base.major > 0 || got.minor === base.minor)
  : cmpVer(got,base) >= 0)
assert.ok(inRange, 'these tests target DSH ' + range + ' (got ' + version + ')')
const sdkResolve = createRequire(join(install,'package.json'))
const root = realpathSync.native(mkdtempSync(join(process.env.DSH_TEST_TMPDIR || repo,'.native-sdk-')))
const file = join(root,'capture.jsonl'), work = join(root,'work'), home = join(root,'dsh-home')
const keep = process.argv.includes('--keep')
const stateDir = join(home,'storages','dsh-slim','sessions')
const hash = id => createHash('sha256').update(id).digest('hex')
function saved(id) {
  try { return pkg(join(stateDir,hash(id)+'.json')) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}
function read() {
  // One complete JSON line per synchronous append in the child.
  const raw = existsSync(file) ? readFileSync(file,'utf8') : ''
  return raw.slice(0,raw.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line=>JSON.parse(line))
}
const env = {...process.env, DSH_HOME:home, DSH_AGENTS_HOME:join(root,'agents'), USERPROFILE:join(root,'user'), HOME:join(root,'user'),
  TMPDIR:join(root,'tmp'), TEMP:join(root,'tmp'), TMP:join(root,'tmp'), ELECTRON_RUN_AS_NODE:'1',
  SLIM_COMPAT_CAPTURE:file, DSH_TELEMETRY_DISABLED:'1', NO_COLOR:'1' }
for (const key of ['DSH_PROFILE','DSH_PROFILE_DIR','DSH_SESSION_ID','DSH_WEB_URL','DSH_SHELL','DEEPSEEK_API_KEY']) delete env[key]
const textBlocks = text => [{type:'text',text}]

function setup() {
  for (const dir of [work,env.TMPDIR,env.HOME]) mkdirSync(dir,{recursive:true})
  const init = spawnSync(node,[cli,'--profile','sdk-preset','--help'],{cwd:work,env,encoding:'utf8',timeout:60000})
  assert.equal(init.status,0,'official sdk-preset bootstrap: ' + (init.error?.message || init.stderr))
  const profile = join(home,'profiles','compat')
  cpSync(join(home,'profiles','sdk-preset'),profile,{recursive:true})
  mkdirSync(join(profile,'node_modules'),{recursive:true})
  const bundle = join(profile,'node_modules','dsh-essence')
  for (const entry of ['package.json', ...pkg(join(repo,'package.json')).files]) {
    cpSync(join(repo,entry),join(bundle,entry),{recursive:true})
  }
  const pkgPath = join(profile,'package.json'), config = pkg(pkgPath)
  config.dsh.profile.bundles.push('dsh-essence')
  writeFileSync(pkgPath,JSON.stringify(config))
  // Give the companion the *same* released package instances as the CLI, also
  // when dependencies are hoisted under pnpm or bundled into a desktop install.
  // A Windows junction cannot point inside Electron's virtual app.asar.
  const companion = join(root,'companion.mjs')
  const fixture = readFileSync(join(repo,'scripts','fixtures','native-companion.mjs'),'utf8')
  writeFileSync(companion,fixture.replace(/from '(@deepseek-ai\/dsh-[\w-]+)'/g,
    (_, name) => 'from ' + JSON.stringify(pathToFileURL(sdkResolve.resolve(name)).href)))
  writeFileSync(join(profile,'cordis.patch.yml'), [
    '- id: agent-preset-registry','  config:','    default: slim-standard',
    '- insert:', '    - id: native-test-companion','      name: ' + JSON.stringify(companion.replaceAll('\\','/')), '',
  ].join('\n'))
}
let instance
async function start() {
  const child = spawn(node,[cli,'--profile','compat'],{cwd:work,env,stdio:['pipe','pipe','pipe']})
  let n = 0, stderr = '', stopping = false
  const pending = new Map(), closed = once(child,'close')
  child.stderr.on('data',b=>{stderr = (stderr+b).slice(-12000)})
  const rejectAll = e => { for (const cb of pending.values()) cb.reject(e); pending.clear() }
  child.on('close',(code,signal)=>rejectAll(Error('SDK exited: ' + [code,signal] + '\n' + stderr)))
  child.stdin.on('error',rejectAll)
  createInterface({input:child.stdout}).on('line',line=>{
    let m; try { m=JSON.parse(line) } catch { return }
    if (m.method || !pending.has(m.id)) return
    const cb = pending.get(m.id)
    pending.delete(m.id)
    if (m.error) cb.reject(Error(JSON.stringify(m.error))); else cb.resolve(m.result)
  })
  function send(method,params={}) {
    return new Promise((res,rej)=>{
      const id=++n, t=setTimeout(()=>{pending.delete(id);rej(Error(method + ' timed out\n' + stderr))},20000)
      pending.set(id,{resolve:v=>{clearTimeout(t);res(v)},reject:e=>{clearTimeout(t);rej(e)}})
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + '\n')
    })
  }
  instance = {send, get stderr(){return stderr},
    async prompt(id,value) {
      await send('session/prompt',{sessionId:id,contentBlocks:Array.isArray(value) ? value : textBlocks(value)})
      await send('session/wait',{sessionId:id})
    },
    async close(){
      if (stopping) return
      stopping = true
      const t = setTimeout(()=>child.kill('SIGKILL'),7000)
      try {
        if (child.exitCode === null && child.signalCode === null) await send('shutdown')
      } finally { child.stdin.end(); try {await closed} finally {clearTimeout(t)} }
    },
  }
  await send('initialize',{cwd:work,provider:'native-compat',model:'compat-model'})
}
async function eventually(label,probe) {
  const until = Date.now()+10000
  do { const hit = probe(); if (hit) return hit; await delay(30) } while (Date.now()<until)
  throw Error('SDK did not reach ' + label)
}
const body = req => JSON.stringify(req.messages)
function contains(s,...xs) { for(const x of xs) assert.ok(s.includes(x),'missing eligible marker: '+x) }
function excludes(s,...xs) { for(const x of xs) assert.ok(!s.includes(x),'retired or spurious marker: '+x) }
const reqs = (id,purpose) => read().filter(e=>e.kind==='request' && e.id===id && e.purpose===purpose)
const main = (id,turn,step=1) => {
  const r = reqs(id,'main').find(e=>e.turn===turn && e.step===step)
  assert.ok(r,'missing main request: '+[id,turn,step].join('/'))
  assert.ok(!r.tools.includes('run_code'), 'slim-standard must not expose PTC run_code')
  for (const required of ['read', 'fixture_echo', 'read_chat_turn', 'read_tool_call']) {
    assert.ok(r.tools.includes(required), 'slim-standard missing expected standard tool: ' + required)
  }
  return r
}
const end = (id,turn) => read().find(e=>e.kind==='end' && e.id===id && e.turn===turn)
const state = (id,turn) => eventually('saved memory for ' + id + '/'+turn, () => {
  const s = saved(id); return s?.memory?.coversThroughTurn === turn ? s : false
})
const run = (id,txt) => instance.prompt(id,txt)
const output = r => {
  const tools = r.messages.filter(m=>m.role==='tool')
  assert.ok(tools.length > 0, 'expected at least one direct tool result in step')
  const text = tools.flatMap(t => (t.content ?? []).map(b=>b.text??'')).join('\n')
  assert.doesNotMatch(text,/is not a function|SyntaxError|unknown tool|Unhandled exception/)
  return text
}
function panelAt(id,turn,label='main') {
  const p = read().findLast(e=>e.kind==='panel' && e.id===id && e.turn===turn && e.label===label)
  assert.ok(p,'missing compression page observation for '+id+'/'+turn+'/'+label)
  return JSON.stringify([p.current,p.summaries])
}
const RETIRED = ['OLD_Q_A24','OLD_FINAL_F49','OLD_TOOL_U54','VISIBLE_REPLACEMENT_82M']
const checks = [], failures=[]
async function check(name,fn) {
  try { await fn(); checks.push(name); console.log('PASS ' + name) }
  catch (error) { failures.push([name,error]); console.error('FAIL ' + name + ': '+error.message) }
}

try {
  setup(); await start()
  await check('live direct tool calls and deferred history queries stay available', async()=>{
    const id='native-history'
    await run(id,'COMPAT:ORIGINAL OLD_Q_A24')
    contains(output(main(id,1,2)),'ECHO:OLD_TOOL_U54')
    const s = await state(id,1)
    contains(s.memory.summary,'OLD_Q_A24','OLD_FINAL_F49','OLD_TOOL_U54')
    await run(id,'COMPAT:HISTORY')
    contains(output(main(id,2,2)), 'OLD_Q_A24','OLD_FINAL_F49','ECHO:OLD_TOOL_U54','fixture_echo')
    await state(id,2)
    assert.equal(reqs(id,'compaction').length,2)
  })
  await check('replace, retract and reject stale saved memory across every read path', async()=>{
    const id='native-edit'
    await run(id,'COMPAT:ORIGINAL OLD_Q_A24'); await state(id,1)
    await run(id,'COMPAT:REPLACE')
    const swapped = main(id,2)
    contains(panelAt(id,2,'before'),'OLD_Q_A24')
    excludes(panelAt(id,2),'OLD_Q_A24')
    contains(body(swapped),'VISIBLE_REPLACEMENT_82M','OLD_FINAL_F49')
    excludes(body(swapped),'OLD_Q_A24')
    // Only the user question changed. Its otherwise intact answer & PTC work
    // remain available until the second rewrite actually retires the range.
    contains(output(main(id,2,2)),'ECHO:OLD_TOOL_U54')
    await state(id,2)
    await run(id,'COMPAT:RETRACT'); await state(id,3)
    const events = read()
    const at = events.findIndex(e=>e.kind==='surface'&&e.id===id&&e.scenario==='retract')
    assert.ok(at>=0)
    contains(events[at].raw.join('\n'),'OLD_Q_A24','OLD_FINAL_F49')
    assert.deepEqual(events[at].retiredStillActive,[])
    excludes(events[at].effective.join('\n'),'OLD_Q_A24','VISIBLE_REPLACEMENT_82M','OLD_FINAL_F49')
    // The native log also retained a *separate* result of the (then-allowed)
    // historical lookup in turn 2. Its source was revoked: Slim must not return
    // that derived copy to queries, memory or any subsequent model request.
    contains(events[at].effective.join('\n'),'ECHO:OLD_TOOL_U54')
    await run(id,'COMPAT:HISTORY')
    const result = output(main(id,4,2))
    excludes(result,...RETIRED)
    const s = await state(id,4)
    excludes(s.memory.summary,...RETIRED)
    excludes(panelAt(id,4),...RETIRED)
    for (const req of read().slice(at+1).filter(e=>e.kind==='request'&&e.id===id)) excludes(body(req),...RETIRED)
  })
  await check('cached returns of Slim history tools do not become a back door', async()=>{
    const id='native-derived'
    await run(id,'COMPAT:ORIGINAL OLD_Q_A24'); await state(id,1)
    await run(id,'COMPAT:HISTORY'); await state(id,2)
    contains(output(main(id,2,2)),'OLD_Q_A24','OLD_FINAL_F49','ECHO:OLD_TOOL_U54')
    await run(id,'COMPAT:REVOKE_SOURCE'); await state(id,3)
    contains(panelAt(id,3,'before'),'OLD_Q_A24')
    await run(id,'COMPAT:READ_DERIVED')
    excludes(output(main(id,4,2)),...RETIRED)
    const s = await state(id,4); excludes(s.memory.summary,...RETIRED)
    excludes(panelAt(id,4),...RETIRED)
    const all=read(), at=all.findIndex(e=>e.kind==='surface'&&e.id===id&&e.scenario==='derived-source')
    assert.ok(at>=0)
    for (const r of all.slice(at+1).filter(e=>e.kind==='request'&&e.id===id)) excludes(body(r),...RETIRED)
  })
  await check('unknown third-party messages keep their relative order and survive turn end', async()=>{
    const id='native-inject'
    await run(id,'COMPAT:INJECT')
    await state(id,1)
    await run(id,'COMPAT:CHECK_INJECT')
    for (const turn of [1,2]) {
      const msgs = main(id,turn).messages.map(m => JSON.stringify(m.content))
      const pos = ['PRE_CONTEXT_M73','COMPAT:INJECT','POST_CONTEXT_V72'].map(v => msgs.findIndex(m=>m.includes(v)))
      assert.ok(pos[0]>=0&&pos[0]<pos[1]&&pos[1]<pos[2],'native order changed: '+pos)
    }
    await state(id,2)
  })
  await check('empty cancellation has no request, memory or history stub; partial abort waits for the next normal turn', async()=>{
    const id='native-abort'
    await run(id,'COMPAT:EMPTY_ABORT')
    assert.equal(end(id,1)?.reason.kind,'aborted')
    assert.equal(reqs(id,'main').length,0)
    await run(id,'COMPAT:AFTER_EMPTY'); await state(id,2)
    assert.equal(reqs(id,'compaction').length,1)
    const after = main(id,2)
    excludes(body(after),'COMPAT:EMPTY_ABORT')
    const extras = after.messages.filter(m=>m.source?.kind?.startsWith('slim'))
    excludes(JSON.stringify(extras),'[第 1 轮','[Slim 第 1 轮','slim:status:1:')
    await run(id,'COMPAT:PARTIAL')
    assert.equal(end(id,3)?.reason.kind,'aborted')
    contains(end(id,3).effective.join('\n'),'PARTIAL_REPLY_Q2')
    // No new user action wakes compression: the partial turn stays pending.
    await delay(100)
    assert.equal(reqs(id,'compaction').length,1,'a stopped turn does not compress on its own')
    assert.equal(saved(id)?.memory?.coversThroughTurn,2)
    assert.equal(reqs(id,'compaction').some(req=>body(req).includes('PARTIAL_REPLY_Q2')),false)
    await run(id,'COMPAT:AFTER_PARTIAL')
    await state(id,4)
    const materials = reqs(id,'compaction').find(req=>body(req).includes('PARTIAL_REPLY_Q2'))
    assert.ok(materials, 'the stopped turn joins the following normal turn in one compression')
    assert.match(body(materials),/\[New records · Turns 3–4 · Batch 1\/1\]/)
    assert.match(body(materials),/## Turn 3\\nStatus: aborted by user/)
    assert.match(body(materials),/## Turn 4\\nStatus: completed/)
    assert.ok(/中断|未完成|终止|取消|abort|unfinished|incomplete/i.test(body(materials)), 'partial work keeps its status')
    contains(body(main(id,4)),'PARTIAL_REPLY_Q2')
  })
  await check('a real unanswered prompt survives an abort; an attempt alone is not conversation', async()=>{
    const id='native-admitted', empty='native-attempt-only'
    await run(id,'COMPAT:ADMITTED_ABORT UNANSWERED_D19')
    contains(body(main(id,1)),'UNANSWERED_D19')
    const admitted=end(id,1)
    assert.equal(admitted.reason.kind,'aborted'); assert.equal(admitted.attempts,1); assert.equal(admitted.replies,0)
    contains(admitted.effective.join('\n'),'UNANSWERED_D19')
    await delay(100)
    assert.equal(saved(id)?.memory ?? null, null, 'an interrupted turn is not covered until the next normal completion')
    assert.equal(reqs(id,'compaction').some(req=>body(req).includes('UNANSWERED_D19')),false)
    await run(id,'COMPAT:AFTER_ADMITTED')
    const next=main(id,2)
    contains(JSON.stringify(next.messages.filter(m=>m.source?.kind==='user')),'UNANSWERED_D19')
    assert.match(JSON.stringify(next.messages.filter(m=>m.source?.kind==='slim-context')), /未正常完成|未完成|未获答|没有保存到最终助手回复/)
    await state(id,2)
    const admittedMaterials = reqs(id,'compaction').find(req=>body(req).includes('UNANSWERED_D19'))
    assert.ok(admittedMaterials, 'the interrupted turn is compressed with the following normal turn')
    assert.match(body(admittedMaterials),/\[New records · Turns 1–2 · Batch 1\/1\]/)
    assert.match(body(admittedMaterials),/## Turn 1\\nStatus: aborted by user/)
    assert.match(body(admittedMaterials),/## Turn 2\\nStatus: completed/)

    await run(empty,'COMPAT:ATTEMPT_ONLY')
    contains(body(main(empty,1)),'CONTEXT_FROM_EXTENSION'); excludes(body(main(empty,1)),'COMPAT:ATTEMPT_ONLY')
    assert.equal(end(empty,1).attempts,1); assert.equal(end(empty,1).replies,0)
    await run(empty,'COMPAT:AFTER_ATTEMPT_ONLY'); await state(empty,2)
    assert.equal(reqs(empty,'compaction').length,1,'a model attempt without any effective user/work is not a turn of conversation')
    const entries=main(empty,2).messages.filter(m=>m.source?.kind?.startsWith('slim'))
    excludes(JSON.stringify(entries),'slim:status:1:','[Slim 第 1 轮','[第 1 轮')
  })
  await check('same-node native image projection wins without changing raw evidence', async()=>{
    const id='native-projection'
    const img={type:'image',mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPY78gOAALKAQiQAcv7AAAAAElFTkSuQmCC'}
    await run(id,[...textBlocks('COMPAT:IMAGE_SOURCE'),img]);await state(id,1)
    await run(id,'COMPAT:PROJECT')
    const p = read().find(e=>e.id===id&&e.kind==='projection')
    assert.ok(p?.sameNodes&&p.generationChanged)
    assert.equal(p.raw.find(b=>b.type==='image')?.offloaded,undefined)
    const image = p.effective.find(b=>b.type==='image')
    assert.equal(image?.offloaded,true)
    function noOriginal(r) {
      assert.ok(!r.messages.flatMap(m=>m.content).some(b=>b.type==='image'&&b.attachment?.attachmentId===image.attachment.attachmentId&&!b.offloaded),'pre-offload image returned')
    }
    noOriginal(main(id,2)); await state(id,2)
  })
  await check('late model response after a surface change cannot republish revoked memory', async()=>{
    const id='native-race'
    await run(id,'COMPAT:RACE RACE_OLD_AQ5')
    await eventually('retraction during in-flight compaction',()=>read().some(e=>e.kind==='surface'&&e.id===id&&e.scenario==='race'))
    await run(id,'COMPAT:AFTER_RACE')
    const s = await state(id,2)
    excludes(body(main(id,2)),'RACE_OLD_AQ5','RACE_REPLY_ZZ')
    excludes(s.memory.summary,'RACE_OLD_AQ5','RACE_REPLY_ZZ')
    excludes(panelAt(id,2),'RACE_OLD_AQ5','RACE_REPLY_ZZ')
  })
  await check('steer joins the next step; followup remains a separate turn after memory', async()=>{
    const id='native-queue'
    await run(id,'COMPAT:QUEUE')
    await eventually('queued next turn finished',()=>end(id,2))
    contains(body(main(id,1,2)),'COMPAT:STEERED')
    excludes(body(main(id,1,2)),'COMPAT:QUEUED_NEXT')
    contains(body(main(id,2)),'COMPAT:QUEUED_NEXT','QUEUED_CANARY_B8')
    assert.ok(main(id,2).messages.some(m=>m.source?.kind==='slim-memory'&&JSON.stringify(m.content).includes('QUEUED_CANARY_B8')),'followup did not see prior saved memory')
    await state(id,2)
    assert.equal(reqs(id,'compaction').length,2)
    const log=read().filter(e=>e.id===id)
    const offered=log.findIndex(e=>e.kind==='queue-admitted'), released=log.findIndex(e=>e.kind==='queue-memory-released')
    const second=log.findIndex(e=>e.kind==='request'&&e.purpose==='main'&&e.turn===2)
    assert.ok(offered>=0&&released>offered&&second>released,'next turn model request raced an unfinished previous summary')
  })
  await check('a native rewind child does not inherit memory from beyond its cut', async()=>{
    const id='native-rewind-parent', child='native-rewind-child'
    await run(id,'COMPAT:KEEP KEPT_PREFIX_43'); await state(id,1)
    await run(id,'COMPAT:ORIGINAL OLD_Q_A24')
    contains((await state(id,2)).memory.summary,'OLD_Q_A24')
    await run(id,'COMPAT:MAKE_REWIND')
    assert.ok(read().some(e=>e.kind==='rewind'&&e.id===child&&e.parent===id&&e.origin==='rewind'))
    const r = main(child,2), s = await state(child,2)
    contains(body(r),'KEPT_PREFIX_43','COMPAT:CHILD')
    excludes(body(r),...RETIRED); excludes(s.memory.summary,...RETIRED)
    contains(body(main(id,3)),'OLD_Q_A24') // the parent session did not change
  })
  await check('active /compact consolidates history, resets auto-memory, continues turns, and survives cold SDK restart', async()=>{
    const id='native-active-compact'
    await run(id,'COMPAT:KEEP COMPACT_T1_M1'); await state(id,1)
    await run(id,'COMPAT:KEEP COMPACT_T2_M2'); await state(id,2)
    await run(id,'COMPAT:RUN_COMPACT')
    const afterFirst = await eventually('active compaction saved',()=>{const s=saved(id); return s?.compaction?.coversThroughTurn===2 && s.memory===null ? s : null})
    contains(afterFirst.compaction.summary,'ACTIVE_SUMMARY:','COMPACT_T1_M1','COMPACT_T2_M2')
    await run(id,'COMPAT:KEEP COMPACT_T3_M3'); await state(id,4)
    const turn4 = main(id,4)
    contains(body(turn4),'[Slim 历史摘要 · 已替代第 1–2 轮原始问答]','ACTIVE_SUMMARY:','COMPACT_T3_M3')
    excludes(body(turn4),'COMPAT:KEEP COMPACT_T1_M1','COMPAT:KEEP COMPACT_T2_M2')
    const turn4Auto = reqs(id,'compaction').find(r=>body(r).includes('## Turn 4'))
    assert.ok(turn4Auto,'missing turn 4 auto-compression request')
    contains(body(turn4Auto),'<history-summary>','ACTIVE_SUMMARY:')
    await run(id,'COMPAT:RUN_COMPACT')
    const afterSecond = await eventually('second active compaction saved',()=>{const s=saved(id); return s?.compaction?.coversThroughTurn===4 && s.memory===null ? s : null})
    contains(afterSecond.compaction.summary,'ACTIVE_SUMMARY:','COMPACT_T1_M1','COMPACT_T2_M2','COMPACT_T3_M3')
  })
  await instance.close(); await start()
  await check('cold SDK process resumes edited, projected, compacted and race sessions', async()=>{
    for (const [id,turn] of [['native-edit',5],['native-race',3],['native-projection',3],['native-derived',5],['native-rewind-child',3],['native-active-compact',6]]) {
      await instance.send('session/resume',{sessionId:id})
      await run(id,'COMPAT:COLD_RESUME')
      const r = main(id,turn)
      const s = await state(id,turn)
      if(['native-edit','native-derived','native-rewind-child'].includes(id)) {excludes(body(r),...RETIRED);excludes(s.memory.summary,...RETIRED)}
      if(['native-edit','native-derived'].includes(id)) excludes(panelAt(id,turn),...RETIRED)
      if(id==='native-race') {excludes(body(r),'RACE_OLD_AQ5','RACE_REPLY_ZZ');excludes(s.memory.summary,'RACE_OLD_AQ5','RACE_REPLY_ZZ');excludes(panelAt(id,turn),'RACE_OLD_AQ5','RACE_REPLY_ZZ')}
      if(id==='native-projection') assert.ok(!r.messages.flatMap(m=>m.content).some(b=>b.type==='image'&&!b.offloaded),'original image revived after cold resume')
      if(id==='native-active-compact') {contains(body(r),'[Slim 历史摘要 · 已替代第 1–4 轮原始问答]','ACTIVE_SUMMARY:');excludes(body(r),'COMPAT:KEEP COMPACT_T1_M1','COMPAT:KEEP COMPACT_T3_M3');assert.equal(s.compaction?.coversThroughTurn,4)}
    }
  })
  if(failures.length) throw new AggregateError(failures.map(([,e])=>e),failures.length+' SDK groups failed')
  console.log(JSON.stringify({sdk:version,passed:checks.length,requests:read().filter(e=>e.kind==='request').length,networkModel:false}))
} finally {
  if (failures.length && instance?.stderr) console.error(instance.stderr.slice(-2500))
  try {await instance?.close()} finally {
    if(keep) console.log('Isolated fixture retained: '+root)
    else {
      // DSH marks image objects read-only. Windows refuses to unlink them.
      const objects = join(home,'attachments','v1','objects')
      if (process.platform === 'win32' && existsSync(objects)) {
        for (const file of readdirSync(objects,{recursive:true,withFileTypes:true})) {
          if (file.isFile()) chmodSync(join(file.parentPath,file.name),0o600)
        }
      }
      rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:150})
    }
  }
}
