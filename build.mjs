#!/usr/bin/env node
// Build the California amenity tiles from an OSM extract, check them, and say whether to publish.
//
//   node build.mjs --pbf california-latest.osm.pbf        (the weekly run; osmium-tool required)
//   node build.mjs --opl filtered.opl --osm-timestamp ... (tests: an OPL file already filtered)
//
// Writes:  out/tiles/<lat10>_<lng10>.json.gz, out/manifest.json, out/ATTRIBUTION.md, out/README.md
//          result.json  { status: "publish" | "skip" | "held", red[], warn[], summary }
// Exit 1 when held (red). Publishing is the workflow's job, and only when status is "publish"; the result reaches its
// publish job through handoff.mjs.

import { spawn, execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { gzipSync } from 'node:zlib'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseOplLine } from './lib/opl.mjs'
import { Tiler } from './lib/tiler.mjs'
import { osmiumExpressions, fineOsmiumExpressions } from './lib/tags.mjs'
import { FineTiler, FINE_LAYERS } from './lib/fine.mjs'
import { checkSummary, checkSquares, goldenProbe, isOsmTimestamp } from './lib/guards.mjs'
import { createReader, SCHEMA, ATTRIBUTION, TILE_DEG, FINE_DEG, FINE_PREFIX } from './reader.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function args(argv) {
  const a = {}
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue
    const k = argv[i].slice(2)
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
    a[k] = v
  }
  return a
}

function osmTimestampOf(pbf) {
  // Geofabrik writes the replication timestamp into the PBF header; that is the data's vintage.
  const header = execFileSync('osmium', ['fileinfo', '-g', 'header.option.osmosis_replication_timestamp', pbf], { encoding: 'utf8' }).trim()
  if (header) return header
  // Extracts without the header (some sub-extract services): the newest object in the file.
  console.warn('  no replication timestamp in the header; using the newest object timestamp (slow scan)')
  return execFileSync('osmium', ['fileinfo', '-e', '-g', 'data.timestamp.last', pbf], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim() || null
}

async function feedLines(input, tiler) {
  const rl = createInterface({ input, crlfDelay: Infinity })
  let n = 0
  for await (const line of rl) {
    const obj = parseOplLine(line)
    if (Array.isArray(tiler)) for (const t of tiler) t.add(obj)
    else tiler.add(obj)
    if (++n % 1_000_000 === 0) console.log(`  ${n.toLocaleString()} objects read`)
  }
  return n
}

export async function build(opts) {
  const out = opts.out ?? join(HERE, 'out')
  const work = opts.work ?? join(HERE, '.work')
  const buildDate = opts.buildDate ?? new Date().toISOString()
  const tiler = new Tiler()
  let osmTimestamp = opts.osmTimestamp ?? null
  let objects = 0
  const t0 = Date.now()

  // The fine layers (lines, buildings) are a second pass with their own filter, so the coarse
  // layers above read exactly the extract they always read (lib/fine.mjs).
  const wantFine = opts.fine !== false && !!(opts.pbf || opts.fineOpl)
  const fineLayers = Array.isArray(opts.fine) ? opts.fine : FINE_LAYERS
  for (const L of fineLayers) if (!FINE_LAYERS.includes(L)) throw new Error(`unknown fine layer ${L}`)
  const fine = wantFine ? new FineTiler(join(work, 'fine-spool'), fineLayers) : null
  let fineObjects = 0
  const osmiumPass = async (exprs, name, sink) => {
    mkdirSync(work, { recursive: true })
    const filtered = join(work, name)
    console.log(`osmium tags-filter ${exprs.join(' ')}`)
    execFileSync('osmium', ['tags-filter', opts.pbf, ...exprs, '-o', filtered, '--overwrite'], { stdio: 'inherit' })
    const child = spawn('osmium', ['add-locations-to-ways', filtered, '-f', 'opl,add_metadata=false', '-o', '-'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const done = new Promise((res, rej) => child.on('close', (code) => (code === 0 ? res() : rej(new Error(`osmium add-locations-to-ways exited ${code}`)))))
    const n = await feedLines(child.stdout, sink)
    await done
    rmSync(filtered, { force: true })
    return n
  }

  if (opts.pbf) {
    if (!osmTimestamp) osmTimestamp = osmTimestampOf(opts.pbf)
    objects = await osmiumPass(osmiumExpressions(), 'filtered.osm.pbf', tiler)
    if (fine) fineObjects = await osmiumPass(fineOsmiumExpressions(), 'fine.osm.pbf', fine)
  } else if (opts.opl) {
    // One OPL file can feed both (a local run on an unfiltered city extract): pass --fine-opl the same path.
    if (fine && opts.fineOpl === opts.opl) { objects = await feedLines(createReadStream(opts.opl), [tiler, fine]); fineObjects = objects }
    else {
      objects = await feedLines(createReadStream(opts.opl), tiler)
      if (fine) fineObjects = await feedLines(createReadStream(opts.fineOpl), fine)
    }
  } else throw new Error('give --pbf <extract.osm.pbf> or --opl <filtered.opl>')

  // From the downloaded file, so refused outright unless strict (null goes on to the guards, which hold the run).
  if (osmTimestamp !== null && !isOsmTimestamp(osmTimestamp)) throw new Error(`the extract's OSM timestamp ${JSON.stringify(String(osmTimestamp).slice(0, 80))} is not YYYY-MM-DDTHH:MM:SSZ; nothing built`)

  // Write tiles.
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, 'tiles'), { recursive: true })
  const tiles = {}
  let bytes = 0
  for (const [id, t] of tiler.sortedTiles()) {
    const body = { schema: SCHEMA, tile: id, osmTimestamp, attribution: ATTRIBUTION, ...t }
    // gzipSync writes no file name and a zero mtime, so an unchanged tile is byte-identical.
    const gz = gzipSync(JSON.stringify(body), { level: 9 })
    writeFileSync(join(out, 'tiles', `${id}.json.gz`), gz)
    tiles[id] = { pois: t.pois.length, substations: t.substations.length, barriers: t.barriers.length, bytes: gz.length }
    bytes += gz.length
  }

  // Fine tiles beside the coarse ones, in the same out/ (the data branch is replaced whole).
  const fineStats = fine ? fine.writeTiles(out, osmTimestamp) : null
  if (fine) rmSync(join(work, 'fine-spool'), { recursive: true, force: true })
  const layers = fine
    ? Object.fromEntries(fineLayers.map((L) => [L, { prefix: FINE_PREFIX[L], tileDeg: FINE_DEG, osmTimestamp, features: fine.totals[L], tiles: fineStats[L].tiles, bytes: fineStats[L].bytes, rawBytes: fineStats[L].rawBytes, largestTile: fineStats[L].largest, squares: fineStats[L].squares }]))
    : {}

  const summary = {
    schema: SCHEMA,
    buildDate,
    osmTimestamp,
    source: opts.sourceLabel ?? (opts.pbf ? opts.pbf.split('/').pop() : opts.opl.split('/').pop()),
    attribution: ATTRIBUTION,
    license: 'ODbL-1.0',
    citeAs: `OpenStreetMap (OSM extract of ${String(osmTimestamp ?? '').slice(0, 10)})`,
    tileDeg: TILE_DEG,
    totals: { ...tiler.totals, ...(fine ? fine.totals : {}), tiles: Object.keys(tiles).length, bytes },
    categories: Object.fromEntries(Object.entries({ ...tiler.categories, ...(fine ? fine.categories : {}) }).sort()),
    skipped: tiler.skipped,
    ...(fine ? { fineSkipped: fine.skipped, layers } : {}),
    objectsRead: objects,
    ...(fine ? { fineObjectsRead: fineObjects } : {})
  }

  // Golden probe through the reader, against the files just written.
  const goldenAll = opts.golden === false ? [] : JSON.parse(readFileSync(opts.golden ?? join(HERE, 'golden.json'), 'utf8')).places
  // A run without the fine pass (tests on the coarse fixture) probes the coarse places only.
  const golden = goldenAll.filter((g) => !FINE_PREFIX[g.layer] || (fine && fineLayers.includes(g.layer)))
  const fileOrNull = (p) => (existsSync(p) ? readFileSync(p) : null)
  const reader = createReader({
    loadTile: async (id) => fileOrNull(join(out, 'tiles', `${id}.json.gz`)),
    loadFineTile: async (layer, id) => fileOrNull(join(out, FINE_PREFIX[layer], `${id}.json.gz`)),
    loadManifest: async () => ({ layers }),
    now: () => Date.parse(buildDate)
  })
  const probe = await goldenProbe(reader, golden)

  const prevPath = opts.published ?? join(HERE, 'state', 'published.json')
  const prev = existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, 'utf8')) : null
  const { red, warn, skip } = checkSummary(prev, summary)
  // Every square against the manifest that is live now (--prev-manifest). Its absence is said, never passed over.
  const squaresOf = (m) => {
    const all = Object.fromEntries(Object.entries(m?.tiles ?? {}).map(([id, t]) => [id, { ...t }]))
    for (const [L, x] of Object.entries(m?.layers ?? {})) for (const [id, n] of Object.entries(x.squares ?? {})) (all[id] ??= {})[L] = n
    return all
  }
  if (opts.prevManifest) {
    const before = JSON.parse(readFileSync(opts.prevManifest, 'utf8')), now = squaresOf({ tiles, layers })
    // A layer this build was not asked for is not a loss.
    const prevSquares = squaresOf({ tiles: before.tiles, layers: Object.fromEntries(Object.entries(before.layers ?? {}).filter(([L]) => layers[L])) })
    const lost = checkSquares(prevSquares, now)
    console.log(`squares compared: ${Object.keys(prevSquares).length}; ${lost.length} fell too far`)
    for (const x of lost.slice(0, 20)) red.push(x)
    if (lost.length > 20) red.push(`and ${lost.length - 20} more squares`)
  } else warn.push('no live manifest was given, so the squares were not compared')
  for (const p of probe) if (!p.ok) red.push(`golden probe: ${p.label} not found`)
  const status = red.length ? 'held' : skip ? 'skip' : 'publish'

  const manifest = { ...summary, golden: probe, tiles }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n')
  copyFileSync(join(HERE, 'ATTRIBUTION.md'), join(out, 'ATTRIBUTION.md'))
  writeFileSync(join(out, 'README.md'), `# cce-amenity-tables data\n\nGenerated ${buildDate} from ${summary.source}, OSM data as of ${osmTimestamp}.\nDerived from OpenStreetMap. ${ATTRIBUTION}. See ATTRIBUTION.md. Code and docs: the main branch.\n`)

  const result = { status, red, warn, skip, summary, golden: probe, seconds: Math.round((Date.now() - t0) / 1000) }
  writeFileSync(opts.result ?? join(HERE, 'result.json'), JSON.stringify(result, null, 1) + '\n')
  return result
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = args(process.argv.slice(2))
  const r = await build({
    pbf: a.pbf, opl: a.opl, fineOpl: a['fine-opl'], fine: a.fine === 'off' ? false : !a.fine || a.fine === 'on' || a.fine === 'true' ? undefined : a.fine.split(','), out: a.out, work: a.work, published: a.published, prevManifest: a['prev-manifest'], result: a.result,
    golden: a.golden === 'none' ? false : a.golden, osmTimestamp: a['osm-timestamp'], buildDate: a['build-date'], sourceLabel: a.source
  })
  const s = r.summary
  console.log(`\nOSM ${s.osmTimestamp}: ${s.totals.pois} POIs, ${s.totals.substations} substations, ${s.totals.barriers} barrier ways in ${s.totals.tiles} tiles, ${(s.totals.bytes / 1e6).toFixed(1)} MB gzip (${r.seconds} s)`)
  for (const [L, x] of Object.entries(s.layers ?? {})) console.log(`  ${L}: ${x.features} features in ${x.tiles} tiles, ${(x.bytes / 1e6).toFixed(2)} MB gzip (${(x.rawBytes / 1e6).toFixed(2)} MB raw), largest tile ${x.largestTile[0]} ${(x.largestTile[1] / 1e3).toFixed(0)} KB`)
  for (const g of r.golden) console.log(`  golden ${g.ok ? 'ok  ' : 'MISS'} ${g.label}${g.found ? ` -> ${g.found}` : ''}`)
  for (const w of r.warn) console.warn(`  warning: ${w}`)
  if (r.skip) console.log(`  nothing new: ${r.skip}`)
  if (r.red.length) {
    console.error(`\nHELD: refusing to publish; the last published tiles stay live.`)
    for (const x of r.red) console.error(`  - ${x}`)
    process.exitCode = 1
  } else console.log(`\nstatus: ${r.status}`)
}
