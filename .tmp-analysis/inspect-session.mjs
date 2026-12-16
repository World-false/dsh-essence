import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
const p = process.argv[2]
const buf = readFileSync(p)
let offset = 0, frames = 0, out = ''
while (offset < buf.length) {
  const end = buf.indexOf(Buffer.from('28b52ffd', 'hex'), offset + 4)
  const slice = end === -1 ? buf.subarray(offset) : buf.subarray(offset, end)
  try { out += zstdDecompressSync(slice).toString('utf8'); frames += 1 } catch (e) { console.log('frame error at', offset, e.message); break }
  if (end === -1) break
  offset = end
}
console.log('frames', frames, 'out chars', out.length)
const lines = out.split('\n').filter(Boolean)
console.log('lines', lines.length)
const objs = lines.map(l => JSON.parse(l))
const types = {}
for (const o of objs) { const t = o.type ?? 'unknown'; types[t] = (types[t]??0)+1 }
console.log('types', types)
console.log('first', JSON.stringify(objs[0]).slice(0,800))
console.log('second', JSON.stringify(objs[1]).slice(0,800))
console.log('last', JSON.stringify(objs.at(-1)).slice(0,500))