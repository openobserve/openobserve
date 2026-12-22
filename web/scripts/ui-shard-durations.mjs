// Regenerate ui-shard-durations.json: download the ui-unit-blob-* artifacts of a green CI run (they expire after 1 day), then `node scripts/ui-shard-durations.mjs <dir-with-blob-json-files> [--min-gain=0.1]` (Node 22.18+).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'flatted'
import { partition } from './ui-shard-sequencer.ts'

const args = process.argv.slice(2)
const dir = args.find((a) => !a.startsWith('--')) ?? '.vitest-reports'
const minGain = Number(args.find((a) => a.startsWith('--min-gain='))?.split('=')[1] ?? -Infinity)
const shards = 4
const file = new URL('./ui-shard-durations.json', import.meta.url)

const out = {}
for (const f of readdirSync(dir, { recursive: true }).filter((n) => n.endsWith('.json'))) {
  for (const t of parse(readFileSync(join(dir, f), 'utf8'))[1]) {
    const ms = (t.result?.duration ?? 0) + (t.collectDuration ?? 0) + (t.setupDuration ?? 0) + (t.environmentLoad ?? 0) + (t.prepareDuration ?? 0)
    out[t.filepath.slice(t.filepath.indexOf('/web/') + 5)] = Math.round(ms / 100) / 10
  }
}
const sorted = Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))

// Summed spec seconds of the busiest shard (a load measure, not wall time) when the specs are split by `times`.
const slowest = (times) => Math.max(...partition(Object.keys(sorted), shards, times).map((bin) => bin.reduce((s, p) => s + sorted[p], 0)))
const before = slowest(JSON.parse(readFileSync(file, 'utf8')))
const after = slowest(sorted)
if (!after) throw new Error(`No spec times found in ${dir}`)
const gain = before / after - 1
console.log(`${Object.keys(sorted).length} files; busiest of ${shards} shards: ${before.toFixed(0)} spec-seconds with the committed times, ${after.toFixed(0)} with these (${(gain * 100).toFixed(1)}% gain)`)

if (gain < minGain) {
  console.log(`Gain is under ${minGain * 100}%; ${file.pathname} is left as it is.`)
} else {
  writeFileSync(file, JSON.stringify(sorted, null, 0).replace(/,"/g, ',\n"') + '\n')
}
