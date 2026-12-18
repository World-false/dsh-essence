import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  buildActiveCompactionSystemPrompt, buildActiveCompactionUserPrompt,
  buildCompressionSystemPrompt, buildCompressionUserPrompt,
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
const records = '…第 32 轮的用户输入、工具调用和结果、进度与已发送回复…'
const automatic = buildCompressionUserPrompt({
  historySummary, history, previousMemory, records,
  turn: 32, batchIndex: 1, batchCount: 1,
})
const active = buildActiveCompactionUserPrompt({
  previousCompaction: { summary: historySummary, coversThroughTurn: 30 },
  dialogueHistory: history,
  previousMemory: { summary: previousMemory, coversThroughTurn: 31 },
  uncoveredRecords: records, uncoveredFromTurn: 32, throughTurn: 32,
})
const section = [
  start, '', '#### 每轮自动压缩', '', '```text', buildCompressionSystemPrompt(), '```', '',
  '示例中，第 1～30 轮已主动压缩，第 31 轮有自动记忆，正在处理第 32 轮。', '',
  '```text', automatic, '```', '',
  '#### 主动压缩', '', '```text', buildActiveCompactionSystemPrompt(), '```', '',
  '如果第 32 轮自动压缩失败，此时执行 `/compact`，模型会收到以下材料。第 32 轮的问答和工具结果只在最后的工作记录中出现一次。', '',
  '```text', active, '```', '', end,
].join('\n')
readme = `${readme.slice(0, from)}${section}${readme.slice(to + end.length)}`
writeFileSync(readmePath, readme)
console.log('README.md compression prompt section updated')
