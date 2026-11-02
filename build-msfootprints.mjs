// YD-391 (d): California building footprints with estimated heights (lib/msfootprints.mjs) to out/msbldg/.
// Run by the weekly workflow only when the repository variable MS_FOOTPRINTS is "on" (off until Ryan's go):
//   node build-msfootprints.mjs --out out [--links <file or url>] [--prev <old manifest.json>] [--min 5000000]
// The dataset changes a few times a year, so the build is skipped (exit 0, `status=skip`) when dataset-links.csv
// hashes the same as the last published build's. Exits non-zero, writing nothing, when fewer than --min buildings
// are kept (a truncated download).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { createGunzip, gzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { MsFootprintTiler, MS_LINKS_URL, MSBLDG_PREFIX, californiaLinks } from './lib/msfootprints.mjs'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const out = arg('out', 'out'), links = arg('links', MS_LINKS_URL), prev = arg('prev'), min = Number(arg('min', '5000000'))
const setOutput = (k, v) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`) }

const csv = /^https:/.test(links) ? await (await fetch(links)).text() : readFileSync(links, 'utf8')
const rows = californiaLinks(csv)
const linksHash = createHash('sha256').update(rows.map((r) => `${r.quadkey},${r.url},${r.uploadDate}`).join('\n')).digest('hex').slice(0, 16)
if (prev && existsSync(prev) && JSON.parse(readFileSync(prev, 'utf8')).linksHash === linksHash) {
  console.log(`msfootprints: dataset unchanged (${rows.length} California tiles, links ${linksHash}); nothing to build`)
  setOutput('status', 'skip')
  process.exit(0)
}

const release = rows.map((r) => r.uploadDate).filter(Boolean).sort().at(-1) ?? 'unknown'
const tiler = new MsFootprintTiler()
for (const r of rows) {
  let ok = false
  for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
    try {
      const res = await fetch(r.url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      let n = 0
      const lines = createInterface({ input: Readable.fromWeb(res.body).pipe(createGunzip()) })
      const before = tiler.kept
      for await (const line of lines) { n++; if (line.trim()) tiler.add(JSON.parse(line), r.quadkey, n) }
      console.log(`${r.quadkey}: ${n} lines, ${tiler.kept - before} kept`)
      ok = true
    } catch (e) {
      console.error(`${r.quadkey}: attempt ${attempt} failed (${e.message})`)
      if (attempt === 3) { console.error('msfootprints: a source tile could not be read; nothing written'); setOutput('status', 'held'); process.exit(1) }
    }
  }
}
if (tiler.kept < min) { console.error(`msfootprints: only ${tiler.kept} buildings kept (minimum ${min}); nothing written`); setOutput('status', 'held'); process.exit(1) }

let bytes = 0
for (const [path, text] of tiler.tileTexts(release)) {
  const f = join(out, path)
  mkdirSync(dirname(f), { recursive: true })
  const gz = gzipSync(text, { level: 9 })
  writeFileSync(f, gz)
  bytes += gz.length
}
const m = tiler.manifest(release, new Date().toISOString(), linksHash, bytes)
writeFileSync(join(out, MSBLDG_PREFIX, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
writeFileSync(join(out, MSBLDG_PREFIX, 'LICENSE.txt'), readFileSync(new URL('./licences/CDLA-Permissive-2.0.txt', import.meta.url), 'utf8'))
console.log(`msfootprints ${release}: ${m.kept} buildings (${m.withHeight} with a height) in ${m.tiles} tiles, ${Math.round(bytes / 1048576)} MB; dropped ${JSON.stringify(m.dropped)}`)
setOutput('status', 'publish')
