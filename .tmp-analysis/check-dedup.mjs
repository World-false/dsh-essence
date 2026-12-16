import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { parseTranscript } from '../src/events.js'
import { resultTextOfRecord } from '../src/describe.js'
const p = process.argv[2]
const buf = readFileSync(p)
let offset = 0, out = ''
while (offset < buf.length) {
  const end = buf.indexOf(Buffer.from('28b52ffd', 'hex'), offset + 4)
  out += zstdDecompressSync(end === -1 ? buf.subarray(offset) : buf.subarray(offset, end)).toString('utf8')
  if (end === -1) break
  offset = end
}
const events = out.split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => Number.isInteger(o.seq))
const transcript = parseTranscript(events, 'run_code')
const norm = t => String(t ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
let pairs = 0, chars = 0
for (const round of transcript.closedRounds) {
  const recs = round.operations.records
  console.log('TURN', round.turn, 'endSeq', round.endSeq, 'records', recs.length, 'calls', round.operations.toolCallCount)
  const byId = round.operations.byDisplayId
  const wrapperDups = new Map()
  for (const r of recs) {
    if (!r.isWrapper) continue
    const t = norm(resultTextOfRecord(r))
    let sameChildren = 0
    for (const c of recs) {
      if (c === r || c.isWrapper || c.parent !== r) continue
      if (c.resultEvent === undefined) continue
      if (norm(resultTextOfRecord(c)) === t && t.length > 0) { sameChildren += 1; pairs += 1; chars += t.length; console.log('  DUP wrapper', r.displayId, 'child', c.displayId, 'name', c.name, 'chars', t.length, 'depth', c.depth, 'parentIsWrapper', !!c.parent?.isWrapper) }
    }
    if (sameChildren) wrapperDups.set(r.displayId, sameChildren)
  }
  console.log('  wrappers with equal direct children:', [...wrapperDups.entries()].map(([k,v]) => k + ':' + v).join(', ') || 'none')
}
console.log('TOTAL pairs', pairs, 'chars', chars)
console.log('closed turns', transcript.closedRounds.map(r => r.turn), 'open', transcript.openRound?.turn)