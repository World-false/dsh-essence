import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  buildActiveCompactionSystemPrompt, buildActiveCompactionUserPrompt,
  buildCompressionSystemPrompt, buildCompressionUserPrompt,
  formatActiveContextBlock,
} from '../src/prompts.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readmePath = join(root, 'README.md')
let readme = readFileSync(readmePath, 'utf8')
const start = '<!-- BEGIN COMPRESSION PROMPT -->'
const end = '<!-- END COMPRESSION PROMPT -->'
const from = readme.indexOf(start)
const to = readme.indexOf(end)
if (from < 0 || to < from) throw new Error('README compression prompt markers are missing')
const historySummary = '…Fixed historical summary through turn 30…'
const history = '…第 31 轮用户原话和助手已发送的回复，带轮次标签…'
const previousMemory = '…Working memory through turn 31…'
const records = '…第 32 轮的用户输入与失败记录、第 33 轮的修正进度、第 34 轮的工具调用、结果与最终回复…'
const activeRecords = '…第 32 轮的用户输入、工具调用和结果、进度与已发送回复…'
const automatic = buildCompressionUserPrompt({
  historySummary, history, records,
  currentMemoryRead: '1 ## Memory\n2 …Working memory through turn 31…\n\nLine numbers above are for locating only; never include the line number prefix or its leading space in edit old_string.',
  startTurn: 32, endTurn: 34, batchIndex: 1, batchCount: 1,
  mode: 'tools',
})
const automaticText = buildCompressionUserPrompt({
  historySummary, history, previousMemory, records,
  startTurn: 32, endTurn: 34, batchIndex: 1, batchCount: 1,
  mode: 'text',
})
const active = buildActiveCompactionUserPrompt({
  previousCompaction: { summary: historySummary, coversThroughTurn: 30 },
  dialogueHistory: history,
  previousMemory: { summary: previousMemory, coversThroughTurn: 31 },
  uncoveredRecords: activeRecords, uncoveredFromTurn: 32, throughTurn: 32,
})
const partial = buildActiveCompactionUserPrompt({
  scopeKind: 'range', startTurn: 2, endTurn: 4, items: [],
  context: [
    { kind: 'dialogue', startTurn: 1, endTurn: 1, text: '…第 1 轮给出三个方案…' },
    { kind: 'dialogue', startTurn: 2, endTurn: 2, text: '…第 2 轮选择第二个方案…' },
    { kind: 'summary', startTurn: 3, endTurn: 4, text: '…第 3～4 轮的已有摘要…' },
    { kind: 'dialogue', startTurn: 5, endTurn: 5, text: '…第 5 轮的问答…' },
    { kind: 'memory', endTurn: 5, text: '…截至第 5 轮的自动补充记忆…' },
  ].map(formatActiveContextBlock).join(''),
})
const section = [
  start, '', '#### 每轮自动压缩（默认：工具编辑 `tools`）', '', '```text', buildCompressionSystemPrompt('tools'), '```', '',
  '示例中，第 1～30 轮已主动压缩，第 31 轮有自动记忆，正在处理第 32～34 轮（第 32 轮出错、第 33 轮继续修正、第 34 轮正常结束）。工具编辑模式下旧记忆全文（带行号）直接嵌在 user 消息的 [Current /memory.md] 一节中，不再预置合成的 read 工具对话。', '',
  '```text', automatic, '```', '',
  '#### 每轮自动压缩（`text`：直接输出，旧版模式）', '', '旧记忆放在 `<previous-memory>` 中，不附带工具定义，模型一次性返回整份记忆文本：', '',
  '```text', buildCompressionSystemPrompt('text'), '```', '',
  '```text', automaticText, '```', '',
  '#### 分段主动压缩', '', '```text', buildActiveCompactionSystemPrompt('range'), '```', '',
  '下面只压缩第 2～4 轮。第 1 轮帮助识别第二个方案，第 5 轮和自动记忆只提供背景。', '',
  '```text', partial, '```', '',
  '#### 全量主动压缩', '', '```text', buildActiveCompactionSystemPrompt(), '```', '',
  '如果第 32 轮自动压缩失败，此时执行 `/compact`，模型会收到以下材料。第 32 轮的问答和工具结果只在最后的工作记录中出现一次。', '',
  '```text', active, '```', '', end,
].join('\n')
readme = `${readme.slice(0, from)}${section}${readme.slice(to + end.length)}`
writeFileSync(readmePath, readme)
console.log('README.md compression prompt section updated')
