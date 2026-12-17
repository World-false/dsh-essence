import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { buildCompressionSystemPrompt, buildCompressionUserPrompt } from '../src/prompts.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readmePath = join(root, 'README.md')
let readme = readFileSync(readmePath, 'utf8')
const start = '<!-- BEGIN COMPRESSION PROMPT -->'
const end = '<!-- END COMPRESSION PROMPT -->'
const from = readme.indexOf(start)
const to = readme.indexOf(end)
if (from < 0 || to < from) throw new Error('README compression prompt markers are missing')
const example = buildCompressionUserPrompt({
  history: '…此前仍可见的用户原话和助手已发送的回复，带轮次标签…',
  previousMemory: '…上一份有效记忆…',
  records: '…第 3 轮的有效输入、工具调用和结果、进度与已发送回复等材料…',
  turn: 3, batchIndex: 1, batchCount: 2,
})
const section = [
  start, '', '```text', buildCompressionSystemPrompt(), '```', '',
  '压缩请求的第二条消息示例，正文用占位文字表示。', '',
  '```text', example, '```', '', end,
].join('\n')
readme = `${readme.slice(0, from)}${section}${readme.slice(to + end.length)}`
writeFileSync(readmePath, readme)
console.log('README.md compression prompt section updated')
