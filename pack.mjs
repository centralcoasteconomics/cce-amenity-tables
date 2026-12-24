#!/usr/bin/env node
// Packs a green build's squares into one PMTiles file per layer for the private bucket cce-map-data (2026-12-22),
// checks every square back against its source file, and writes the current.json each layer will get once its file
// is uploaded and read back (scripts/publish-r2.sh uploads, checks the SHA-256, then moves the pointers, last).
//
//   node pack.mjs --out out --dest /tmp/pack [--state ca]
//
// Writes <dest>/<layer>/<state>/<extract date>.pmtiles (msbldg: <release>-<link hash>.pmtiles) and current.json beside it
// for each layer the build carries (tiles/ as "amenity", lines/ as "lines", bldg/ as "bldg", msbldg/ as "msbldg"), and
// <dest>/pack.json, the list.
// Exit 1, packing nothing usable, when a square reads back different or a count differs from the manifest.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isOsmTimestamp } from './lib/guards.mjs'
import { MS_CREDIT, MS_LICENCE, MS_SOURCE, msFileId } from './lib/msfootprints.mjs'
import { packFile, readIndex, squareZxy, zxyToTileId } from './lib/pmtiles.mjs'

const LAYERS = [
  { name: 'amenity', dir: 'tiles', grid: 'coarse', count: (m) => m.totals?.tiles, features: (m) => (m.totals?.pois ?? 0) + (m.totals?.substations ?? 0) + (m.totals?.barriers ?? 0) },
  { name: 'lines', dir: 'lines', grid: 'fine', count: (m) => m.layers?.lines?.tiles, features: (m) => m.layers?.lines?.features },
  { name: 'bldg', dir: 'bldg', grid: 'fine', count: (m) => m.layers?.buildings?.tiles, features: (m) => m.layers?.buildings?.features },
  { name: 'msbldg', dir: 'msbldg', grid: 'fine', own: footprints }
]

// The footprints with estimated heights are not OpenStreetMap data: their own manifest, credit and licence, and the
// licence text inside the file, because CDLA Permissive 2.0 asks that it travel with the data. The pointer is also the
// manifest lib/msfootprints.mjs createFootprintReader asks for (schema, builtOn, release, credit, licence).
function footprints(dir, builtAt) {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  const id = msFileId(m)
  const about = { source: MS_SOURCE, attribution: MS_CREDIT, license: MS_LICENCE.id, licenseUrl: MS_LICENCE.url }
  return {
    file: `${id}.pmtiles`, want: m.tiles, features: m.kept,
    meta: { extract: m.release, linksHash: m.linksHash, ...about, licenseText: readFileSync(new URL('./licences/CDLA-Permissive-2.0.txt', import.meta.url), 'utf8') },
    pointer: { extract: m.release, release: m.release, linksHash: m.linksHash, builtOn: builtAt, credit: MS_CREDIT, licence: MS_LICENCE, ...about }
  }
}

export function pack({ out, dest, state = 'ca', builtAt = new Date().toISOString(), log = console.log }) {
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  const osmTimestamp = manifest.osmTimestamp
  if (!isOsmTimestamp(osmTimestamp)) throw new Error('the manifest has no OSM timestamp of the form YYYY-MM-DDTHH:MM:SSZ')
  const extract = osmTimestamp.slice(0, 10)
  const done = []
  for (const L of LAYERS) {
    const dir = join(out, L.dir)
    if (!existsSync(dir)) continue
    const names = readdirSync(dir).filter((n) => n.endsWith('.json.gz'))
    const about = { attribution: manifest.attribution, license: manifest.license ?? 'ODbL-1.0' }
    const info = L.own ? L.own(dir, builtAt) : {
      file: `${extract}.pmtiles`, want: L.count(manifest), features: L.features(manifest),
      meta: { extract, osmTimestamp, ...about, source: manifest.source }, pointer: { extract, osmTimestamp, source: manifest.source, ...about }
    }
    const { want, file } = info
    if (want == null) throw new Error(`${L.dir}/ is in the build but the manifest does not count its squares`)
    if (names.length !== want) throw new Error(`${L.name}: ${names.length} square files, the manifest counts ${want}`)
    const squares = names.map((n) => { const id = n.slice(0, -'.json.gz'.length); const p = join(dir, n); return { id, path: p, size: statSync(p).size, read: () => readFileSync(p) } })
    const folder = join(dest, L.name, state)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, file)
    const t = Date.now()
    const r = packFile(path, L.grid, squares, { name: `cce ${L.name} ${state}`, layer: L.name, state, ...info.meta, squares: squares.length })
    // The publish check, before anything leaves the runner: the index lists exactly these squares, and each reads
    // back byte for byte.
    const idx = readIndex(path)
    if (idx.squares.length !== squares.length) throw new Error(`${L.name}: the packed index lists ${idx.squares.length} squares, ${squares.length} were packed`)
    const byId = new Map(squares.map((s) => { const p = squareZxy(L.grid, s.id); return [zxyToTileId(p.z, p.x, p.y), s] }))
    const fd = readFileSync(path)
    let same = 0
    for (const e of idx.squares) {
      const s = byId.get(e.tileId)
      if (!s) throw new Error(`${L.name}: the index lists a square that was not packed (tile ${e.tileId})`)
      if (!fd.subarray(e.offset, e.offset + e.length).equals(s.read())) throw new Error(`${L.name}: square ${s.id} reads back different`)
      same++
    }
    const pointer = {
      schema: 1, layer: L.name, state, file, key: `${L.name}/${state}/${file}`, sha256: r.sha256, bytes: r.bytes, ...info.pointer,
      counts: { squares: r.squares, features: info.features ?? null }, bounds: r.bounds, builtAt
    }
    writeFileSync(join(folder, 'current.json'), JSON.stringify(pointer, null, 1) + '\n')
    log(`${L.name}/${state}/${file}: ${r.squares} squares, ${(r.bytes / 1e6).toFixed(1)} MB, ${r.leafDirectories} leaf directories, sha256 ${r.sha256}, all ${same} read back the same, ${((Date.now() - t) / 1000).toFixed(1)} s`)
    done.push({ layer: L.name, path, pointer })
  }
  if (!done.length) throw new Error('the build has no squares to pack')
  writeFileSync(join(dest, 'pack.json'), JSON.stringify(done.map((d) => ({ layer: d.layer, file: d.path, key: d.pointer.key, sha256: d.pointer.sha256, bytes: d.pointer.bytes, pointer: `${d.layer}/${state}/current.json` })), null, 1) + '\n')
  return done
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values: a } = parseArgs({ options: { out: { type: 'string', default: 'out' }, dest: { type: 'string' }, state: { type: 'string', default: 'ca' } } })
  if (!a.dest) { console.error('usage: node pack.mjs --out out --dest /tmp/pack [--state ca]'); process.exit(2) }
  try { pack({ out: a.out, dest: a.dest, state: a.state }) } catch (e) { console.error(`Not packed: ${e.message}`); process.exit(1) }
}
