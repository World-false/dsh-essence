import { readFileSync } from 'node:fs'
const p = process.argv[2]
const s = JSON.parse(readFileSync(p, 'utf8'))
console.log('top keys', Object.keys(s))
console.log('memory meta', s.memory ? { turn: s.memory.coversThroughTurn, seq: s.memory.coversThroughSeq, len: s.memory.summary?.length, generator: s.memory.generator } : null)
console.log('archive', s.archive ? { throughTurn: s.archive.throughTurn, throughSeq: s.archive.throughSeq } : null)
console.log('compression', JSON.stringify(s.compression, null, 2))