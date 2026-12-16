import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { buildCompressionSystemPrompt } from '../src/prompts.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readmePath = join(root, 'README.md')
let readme = readFileSync(readmePath, 'utf8')
const start = '<!-- BEGIN COMPRESSION PROMPT -->'
const end = '<!-- END COMPRESSION PROMPT -->'
const from = readme.indexOf(start)
const to = readme.indexOf(end)
if (from < 0 || to < from) throw new Error('README compression prompt markers are missing')
const prompt = buildCompressionSystemPrompt(4096)
const section = `${start}\n\n\`\`\`text\n${prompt}\n\`\`\`\n\n${end}`
readme = `${readme.slice(0, from)}${section}${readme.slice(to + end.length)}`
writeFileSync(readmePath, readme)
console.log('README.md compression prompt section updated')
