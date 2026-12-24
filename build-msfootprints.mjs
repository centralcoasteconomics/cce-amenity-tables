// YD-391 (d): California building footprints with estimated heights (lib/msfootprints.mjs) to <out>/msbldg/.
// Run by the weekly workflow's build job, which holds no key, only when the repository variable MS_FOOTPRINTS is "on"
// (off until Ryan's go):
//   node build-msfootprints.mjs --out <folder> [--links <file or url>] [--prev state/msfootprints.json] [--min 5000000]
// The dataset changes a few times a year, so nothing is built (exit 0, no folder) when dataset-links.csv hashes the same
// as the last copy the bucket took, unless that copy is REBUILD_DAYS old: the reader refuses one past 200 days, so an
// unchanged dataset is confirmed again before then. Exits 1, writing nothing, when a source tile cannot be read, no
// upload date is a real date, or fewer than --min buildings are kept (a truncated download).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MsFootprintTiler, MS_LINKS_URL, MSBLDG_PREFIX, californiaLinks, isMsRelease } from './lib/msfootprints.mjs'

export const REBUILD_DAYS = 150

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

function* linesOf(buf) {
  for (let at = 0; at < buf.length;) {
    let end = buf.indexOf(10, at)
    if (end < 0) end = buf.length
    yield buf.toString('utf8', at, end)
    at = end + 1
  }
}

/** Returns the manifest written, or null when the published copy is still the dataset's own. Throws, writing nothing. */
export async function buildFootprints({ csv, out, prev = null, min = 5_000_000, get = download, now = new Date(), log = console.log }) {
  const rows = californiaLinks(csv)
  const linksHash = createHash('sha256').update(rows.map((r) => `${r.quadkey},${r.url},${r.uploadDate}`).join('\n')).digest('hex').slice(0, 16)
  const age = prev ? (now.getTime() - Date.parse(prev.builtOn)) / 86400000 : NaN
  if (prev?.linksHash === linksHash && age > -1 && age < REBUILD_DAYS) {
    log(`msfootprints: dataset unchanged (${rows.length} California tiles, links ${linksHash}); nothing to build`)
    return null
  }
  const release = rows.map((r) => r.uploadDate).filter(isMsRelease).sort().at(-1)
  if (!release) throw new Error('no source tile has an upload date of the form YYYY-MM-DD')

  const tiler = new MsFootprintTiler()
  for (const r of rows) {
    // The whole tile is read and unzipped before a building is added, so a second attempt never counts one twice.
    let body = null
    for (let attempt = 1; !body; attempt++) {
      try { body = gunzipSync(await get(r.url)) } catch (e) {
        log(`${r.quadkey}: attempt ${attempt} failed (${JSON.stringify(e.message)})`)
        if (attempt === 3) throw new Error(`source tile ${r.quadkey} could not be read`)
      }
    }
    let n = 0
    const before = tiler.kept
    for (const line of linesOf(body)) { n++; if (line.trim()) tiler.add(JSON.parse(line), r.quadkey, n) }
    log(`${r.quadkey}: ${n} lines, ${tiler.kept - before} kept`)
  }
  if (tiler.kept < min) throw new Error(`only ${tiler.kept} buildings kept (minimum ${min})`)

  let bytes = 0
  for (const [path, text] of tiler.tileTexts(release)) {
    const f = join(out, path)
    mkdirSync(dirname(f), { recursive: true })
    const gz = gzipSync(text, { level: 9 })
    writeFileSync(f, gz)
    bytes += gz.length
  }
  const m = tiler.manifest(release, now.toISOString(), linksHash, bytes)
  writeFileSync(join(out, MSBLDG_PREFIX, 'LICENSE.txt'), readFileSync(new URL('./licences/CDLA-Permissive-2.0.txt', import.meta.url)))
  writeFileSync(join(out, MSBLDG_PREFIX, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
  log(`msfootprints ${release}: ${m.kept} buildings (${m.withHeight} with a height) in ${m.tiles} tiles, ${Math.round(bytes / 1048576)} MB; dropped ${JSON.stringify(m.dropped)}`)
  return m
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
  const links = arg('links', MS_LINKS_URL), prev = arg('prev')
  try {
    await buildFootprints({
      csv: /^https:/.test(links) ? (await download(links)).toString('utf8') : readFileSync(links, 'utf8'),
      out: arg('out', 'out'), min: Number(arg('min', '5000000')),
      prev: prev && existsSync(prev) ? JSON.parse(readFileSync(prev, 'utf8')) : null
    })
  } catch (e) { console.error(`msfootprints: ${e.message}; nothing published`); process.exit(1) }
}
