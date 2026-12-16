import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { parseTranscript } from '../src/events.js'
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
const round = transcript.closedRounds.find(r => r.turn === 3)
for (const r of round.operations.records.slice(0, 16)) {
  console.log(r.displayId, r.name, 'isWrapper', r.isWrapper, 'hasChildren', r.hasChildren, 'parent', r.parent?.displayId ?? '-', 'depth', r.depth, 'children', r.children.map(c => c.displayId + ':' + c.name).join(','))
}
console.log('root records', round.operations.records.filter(r => !r.parent).map(r => r.displayId + ':' + r.name).join(', '))