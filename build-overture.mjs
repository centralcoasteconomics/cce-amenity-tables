// DATA-OPEN-PLACES step 2: the Overture Maps Places name layer, from the DuckDB extract (lib/overture.mjs
// overtureSql, one JSON object per line) to out/names/. Run by the weekly workflow when OVERTURE_RELEASE is set:
//   node build-overture.mjs --ndjson /tmp/overture/places.ndjson --release 2026-10-21.0 --out out
// With --sql it prints the DuckDB query that writes that file instead (lib/overture.mjs checks the release's form).
// Exits non-zero, and writes nothing, when the extract holds fewer than --min records (a truncated download).
import { createReadStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { OvertureTiler, overtureSql } from './lib/overture.mjs'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const ndjson = arg('ndjson'), release = arg('release'), out = arg('out', 'out'), min = Number(arg('min', '50000'))
if (process.argv.includes('--sql') && ndjson && release) { process.stdout.write(overtureSql(release, ndjson)); process.exit(0) }
if (!ndjson || !existsSync(ndjson) || !release) { console.error('usage: build-overture.mjs --ndjson <file> --release <id> [--out out] [--min n]'); process.exit(2) }

const tiler = new OvertureTiler()
let rows = 0
for await (const line of createInterface({ input: createReadStream(ndjson) })) {
  if (!line.trim()) continue
  rows++
  tiler.add(JSON.parse(line))
}
if (tiler.kept < min) { console.error(`overture: only ${tiler.kept} records kept of ${rows} read (minimum ${min}); nothing written`); process.exit(1) }
const m = tiler.writeTiles(out, release, new Date().toISOString())
console.log(`overture ${release}: ${rows} read, ${m.kept} kept in ${m.tiles} tiles (${Math.round(m.bytes / 1024)} KB); dropped ${JSON.stringify(m.dropped)}`)
