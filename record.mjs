#!/usr/bin/env node
// Record a run in state/ (committed to main by the workflow).
//   node record.mjs --published   after the data branch was pushed: the summary becomes the
//                                 baseline the next run's guards compare against
//   node record.mjs               held or skipped: history only, the baseline is untouched
//   node record.mjs --footprints  after the bucket took the footprints (out/msbldg/): the link hash the next build
//                                 compares with, so an unchanged dataset is not downloaded again
// state/msfootprints.json  the last footprints in the bucket (written only by --footprints)
// state/published.json  the last PUBLISHED summary (totals, categories, OSM timestamp)
// state/history.json    the last 104 runs (two years of weekly runs), newest last

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { msFileId } from './lib/msfootprints.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const published = process.argv.includes('--published')
const stateDir = join(HERE, 'state')
if (process.argv.includes('--footprints')) {
  const m = JSON.parse(readFileSync(join(HERE, 'out', 'msbldg', 'manifest.json'), 'utf8'))
  const id = msFileId(m)
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'msfootprints.json'), JSON.stringify({ release: m.release, linksHash: m.linksHash, builtOn: new Date().toISOString(), kept: Number(m.kept), tiles: Number(m.tiles), bytes: Number(m.bytes) }, null, 1) + '\n')
  console.log(`recorded: footprints ${id}`)
  process.exit(0)
}
const resultPath = join(HERE, 'result.json')
if (!existsSync(resultPath)) {
  console.error('record: no result.json (the build did not finish); nothing recorded')
  process.exit(1)
}
const r = JSON.parse(readFileSync(resultPath, 'utf8'))
mkdirSync(stateDir, { recursive: true })

if (published) {
  const { schema, buildDate, osmTimestamp, source, totals, categories } = r.summary
  writeFileSync(join(stateDir, 'published.json'), JSON.stringify({ schema, buildDate, osmTimestamp, source, totals, categories }, null, 1) + '\n')
}
const histPath = join(stateDir, 'history.json')
const hist = existsSync(histPath) ? JSON.parse(readFileSync(histPath, 'utf8')) : []
hist.push({
  buildDate: r.summary.buildDate,
  osmTimestamp: r.summary.osmTimestamp,
  status: published ? 'published' : r.status,
  totals: r.summary.totals,
  red: r.red,
  warn: r.warn,
  goldenMissing: r.golden.filter((g) => !g.ok).map((g) => g.label)
})
writeFileSync(histPath, JSON.stringify(hist.slice(-104), null, 1) + '\n')
console.log(`recorded: ${published ? 'published' : r.status} (${r.summary.osmTimestamp})`)
