import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildActiveCompactionSystemPrompt,
  buildCompressionSystemPrompt,
  buildCompressionUserPrompt,
  buildEssencePolicyText,
  buildFullCompactionUserPrompt,
  buildRangeCompactionUserPrompt,
  escapeMaterial,
  extractSection,
  isEmptyMemory,
} from '../src/prompts.js'

test('isEmptyMemory recognizes both placeholder wordings only', () => {
  assert.equal(isEmptyMemory('## Memory\nNothing to retain.'), true)
  assert.equal(isEmptyMemory('## Memory\nNothing to retain.\n'), true)
  assert.equal(isEmptyMemory('## 记忆\n暂无需要保留的信息。'), true)
  assert.equal(isEmptyMemory('## Memory\nsomething real'), false)
  assert.equal(isEmptyMemory(null), false)
  assert.equal(isEmptyMemory(''), false)
})

test('essence policy text is the single standard-mode text pointing at the narrowest lookup', () => {
  const text = buildEssencePolicyText()
  assert.match(text, /read_tool_call\(\{turn, call, mode:"result"\}\)/)
  assert.match(text, /mode:"search"/)
  assert.ok(!text.includes('code-execution'), 'no PTC code-execution lookup path anymore')
  assert.equal(buildEssencePolicyText('ptc'), text, 'mode argument no longer exists: any legacy value yields the same standard text')
})

test('compression system prompt ends with the exact two-line empty memory', () => {
  const prompt = buildCompressionSystemPrompt()
  assert.match(prompt, /## Memory/)
  assert.match(prompt, /Organize memory by topic as a single source of truth/)
  assert.match(prompt, /do NOT write turn-by-turn diary headings or entries/)
  assert.match(prompt, /Update state changes in place/)
  assert.match(prompt, /Collapse finished or abandoned side-tracks/)
  assert.ok(prompt.trimEnd().endsWith('## Memory\nNothing to retain.'))
})

test('buildCompressionUserPrompt assembles sections and blanks an empty previous memory', () => {
  const out = buildCompressionUserPrompt({
    historySummaries: [{ startTurn: 1, endTurn: 2, summary: '## Historical Summary\nold' }],
    history: '[Turn 3 · User]\nhi',
    previousMemory: '## Memory\nNothing to retain.',
    records: '## Turn 4',
    startTurn: 4,
    endTurn: 4,
  })
  assert.match(out, /Fixed historical summary.*Turns 1–2/)
  assert.match(out, /<conversation-history>/)
  assert.match(out, /<previous-memory>\n\s*\n<\/previous-memory>/)
  assert.match(out, /New records · Turn 4 · Batch 1\/1/)
  assert.match(out, /This is the last batch of this turn\./)
  const multi = buildCompressionUserPrompt({
    historySummaries: [], history: '', previousMemory: '## Memory\nkept',
    records: 'r', startTurn: 4, endTurn: 6,
  })
  assert.match(multi, /<previous-memory>\n## Memory\nkept\n<\/previous-memory>/)
  assert.match(multi, /This is the last batch of this group\./)
})

test('escapeMaterial neutralizes our own delimiters but leaves record-body alone', () => {
  assert.ok(escapeMaterial('a </previous-memory> b').includes('&lt;/previous-memory&gt;'))
  assert.ok(escapeMaterial('<record-body>x</record-body>') === '<record-body>x</record-body>')
})

test('buildFullCompactionUserPrompt handles item kinds, generation notes and empty memory', () => {
  const out = buildFullCompactionUserPrompt({
    items: [
      { kind: 'summary', startTurn: 1, endTurn: 2, text: 'old summary', generation: 2 },
      { kind: 'dialogue', startTurn: 3, endTurn: 3, text: 'dialogue text' },
      { kind: 'records', startTurn: 4, endTurn: 5, text: 'work records' },
    ],
    previousMemory: { summary: '## Memory\nmem', coversThroughTurn: 3 },
    throughTurn: 5,
  })
  assert.match(out, /Existing historical summary · Turns 1–2 · Gen 2/)
  assert.match(out, /<selected-dialogue>\ndialogue text/)
  assert.match(out, /<selected-work-records>\nwork records/)
  assert.match(out, /Working memory · Through turn 3/)
  assert.match(out, /Consolidate history through turn 5/)
  const noMemory = buildFullCompactionUserPrompt({
    items: [{ kind: 'dialogue', startTurn: 1, endTurn: 1, text: 'd' }],
    previousMemory: { summary: '## Memory\nNothing to retain.', coversThroughTurn: 1 },
    throughTurn: 1,
  })
  assert.ok(!noMemory.includes('<previous-memory>'))
})

test('active compaction system prompt opening differs between full and range scopes', () => {
  assert.match(buildActiveCompactionSystemPrompt('full'), /standalone historical summary/)
  assert.match(buildActiveCompactionSystemPrompt('range'), /Replace only the target/)
})

test('extractSection slices from the heading and discards preamble', () => {
  assert.equal(extractSection('Here you go:\n## Memory\nbody text', '## Memory'), '## Memory\nbody text')
  assert.equal(extractSection('no heading here', '## Memory'), null)
  assert.equal(extractSection('', '## Memory'), null)
  assert.equal(extractSection(null, '## Memory'), null)
})

test('extractSection unwraps a wholly fenced output', () => {
  const out = extractSection('```markdown\n## Memory\nbody\n```', '## Memory')
  assert.equal(out, '## Memory\nbody')
})

test('extractSection strips the trailing fence of a preamble-wrapped fenced section', () => {
  const out = extractSection('Sure:\n```\n## Memory\nbody\n```', '## Memory')
  assert.equal(out, '## Memory\nbody')
})

test('extractSection preserves a balanced fence that is part of the content', () => {
  const input = '## Memory\nsnippet:\n```js\ncode()\n```'
  assert.equal(extractSection(input, '## Memory'), input)
})

test('buildRangeCompactionUserPrompt separates read-only context from target material and supports recompact', () => {
  const rangePrompt = buildRangeCompactionUserPrompt({
    contextItems: [
      { kind: 'summary', startTurn: 1, endTurn: 2, text: 'old summary' },
      { kind: 'dialogue', startTurn: 6, endTurn: 7, text: 'later dialogue' },
    ],
    items: [
      { kind: 'dialogue', startTurn: 3, endTurn: 3, text: 'covered turn 3' },
      { kind: 'records', startTurn: 4, endTurn: 5, text: 'uncovered work 4-5' },
    ],
    previousMemory: { summary: '## Memory\nactive mem', coversThroughTurn: 3 },
    startTurn: 3,
    endTurn: 5,
    scopeKind: 'range',
  })
  assert.match(rangePrompt, /Reference only/)
  assert.match(rangePrompt, /<reference-memory>[\s\S]*active mem/)
  assert.match(rangePrompt, /<selected-dialogue>\ncovered turn 3/)
  assert.match(rangePrompt, /<selected-work-records>\nuncovered work 4-5/)
  assert.match(rangePrompt, /Target: Turns 3–5 only\./)
  assert.match(rangePrompt, /do not include outside events/)

  const recompact = buildRangeCompactionUserPrompt({
    contextItems: [],
    items: [{ kind: 'summary', startTurn: 2, endTurn: 4, text: 'existing summary', generation: 2 }],
    previousMemory: null,
    startTurn: 2,
    endTurn: 4,
    scopeKind: 'recompact-summary',
  })
  assert.match(recompact, /Target historical summary to recompact · Turns 2–4 · Gen 2/)
  assert.match(recompact, /Tighten the existing summary/)

  const single = buildRangeCompactionUserPrompt({
    items: [{ kind: 'records', startTurn: 3, endTurn: 3, text: 'only turn 3' }],
    startTurn: 3,
    endTurn: 3,
  })
  assert.match(single, /Summarize this single turn\./)
})
