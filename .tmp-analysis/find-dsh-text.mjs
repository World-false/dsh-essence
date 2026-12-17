import fs from 'node:fs'
import path from 'node:path'
const root = process.argv[2]
const needles = process.argv.slice(3).filter(Boolean)
let scanned = 0, hits = 0
function walk(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) { walk(full); continue }
    if (!/\.(?:js|mjs|cjs|ts|tsx|d\.ts|md|json|css)$/.test(e.name)) continue
    let stat; try { stat = fs.statSync(full) } catch { continue }
    if (stat.size > 2_000_000) continue
    let text; try { text = fs.readFileSync(full, 'utf8') } catch { continue }
    scanned++
    if (!needles.some(n => text.includes(n))) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (needles.some(n => lines[i].includes(n))) {
        hits++
        if (hits <= 200) console.log(full + ':' + (i + 1) + ':' + lines[i].slice(0, 300))
      }
    }
  }
}
walk(root)
console.error('scanned=' + scanned + ' hits=' + hits)
