#!/usr/bin/env node
// Local parity check of the fine tiles against a brute-force Overpass oracle on the same extract.
//
//   node scripts/check-fine.mjs --opl .work/city.opl --out .work/out [--boxes 300] [--seed 7]
//
// For random parcel-sized boxes inside the extract it compares reader.queryBox with what
// Overpass would send (test/fineOracle.mjs), and, when the app is on disk, runs the app's own
// parseOsmService and footprintsOnParcel / footprintsAround on both answers.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createReader, FINE_PREFIX } from '../reader.mjs'
import { LINE_KEEP_TAGS, BUILDING_KEEP_TAGS } from '../lib/tags.mjs'
import { loadOpl, oracle, compare } from '../test/fineOracle.mjs'
import { loadAppFine } from '../test/appFine.mjs'

const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => (v.startsWith('--') ? [...acc, [v.slice(2), arr[i + 1]]] : acc), []))
const out = a.out ?? '.work/out'
const N = Number(a.boxes ?? 300)
let seed = Number(a.seed ?? 7)
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)

const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
const reader = createReader({
  loadTile: async () => null,
  loadFineTile: async (layer, id) => { const p = join(out, FINE_PREFIX[layer], `${id}.json.gz`); return existsSync(p) ? readFileSync(p) : null },
  loadManifest: async () => manifest,
  now: () => Date.parse(manifest.layers.lines.osmTimestamp)
})
const data = await loadOpl(a.opl)
const app = await loadAppFine()

// Sample inside the extent of the extract's buildings (dense ground), parcel-sized boxes.
const pts = data.bldgWays.map((w) => w.g[0]).filter(Boolean)
const ftLat = 1 / 364000
const stats = { boxes: 0, lines: { problems: 0, ways: 0 }, buildings: { problems: 0, found: 0, extra: 0 }, app: { lines: 0, linesSame: 0, foot: 0, footSame: 0, around: 0, aroundSame: 0 } }
const samples = []
for (let i = 0; i < N; i++) {
  const [lng, lat] = pts[Math.floor(rnd() * pts.length)]
  const halfFt = 40 + rnd() * 160
  const dLat = halfFt * ftLat, dLng = dLat / Math.cos(lat * Math.PI / 180)
  const parcel = [[[lng - dLng, lat - dLat], [lng + dLng, lat - dLat], [lng + dLng, lat + dLat], [lng - dLng, lat + dLat], [lng - dLng, lat - dLat]]]
  const bufLat = 250 * ftLat, bufLng = bufLat / Math.cos(lat * Math.PI / 180)
  const box = [lat - dLat - bufLat, lng - dLng - bufLng, lat + dLat + bufLat, lng + dLng + bufLng]
  stats.boxes++
  for (const layer of ['lines', 'buildings']) {
    const got = (await reader.queryBox(layer, ...box)).elements
    const want = oracle(data, layer, box)
    const p = compare(layer, box, got, want, layer === 'lines' ? LINE_KEEP_TAGS : BUILDING_KEEP_TAGS)
    stats[layer].problems += p.length
    if (p.length && samples.length < 10) samples.push({ layer, box, p: p.slice(0, 3) })
    if (layer === 'lines') stats.lines.ways += want.length
    else { stats.buildings.found += want.length; stats.buildings.extra += got.filter((g) => !want.some((w) => w.type === g.type && w.id === g.id)).length }
    if (!app) continue
    if (layer === 'lines') {
      const pick = (xs) => xs.map((l) => `${l.id}|${l.kind}|${l.name}|${l.pathKind ?? ''}|${l.service ?? ''}`)
      const A = [...new Set(pick(app.siteLines.parseOsmService({ elements: got })))].sort().join('\n'), B = [...new Set(pick(app.siteLines.parseOsmService({ elements: want })))].sort().join('\n')
      stats.app.lines++; if (A === B) stats.app.linesSame++
      else if (samples.length < 10) samples.push({ layer: 'app lines', box })
    } else {
      const F = app.buildingFootprints
      const on = (els) => JSON.stringify(F.footprintsOnParcel(F.parseOverpass({ elements: els }), parcel, 'osm'))
      stats.app.foot++; if (on(got) === on(want)) stats.app.footSame++
      else if (samples.length < 10) samples.push({ layer: 'app footprints', box })
      // Context buildings ask a box of the parcel plus 200 ft.
      const cLat = 200 * ftLat, cLng = cLat / Math.cos(lat * Math.PI / 180)
      const cbox = [lat - dLat - cLat, lng - dLng - cLng, lat + dLat + cLat, lng + dLng + cLng]
      const around = async (els) => JSON.stringify(F.footprintsAround(F.parseOverpass({ elements: els }), parcel, 'osm'))
      const cg = (await reader.queryBox('buildings', ...cbox)).elements
      stats.app.around++; if ((await around(cg)) === (await around(oracle(data, 'buildings', cbox)))) stats.app.aroundSame++
      else if (samples.length < 10) samples.push({ layer: 'app context', box: cbox })
    }
  }
}
console.log(JSON.stringify(stats, null, 1))
if (samples.length) console.log('samples:', JSON.stringify(samples, null, 1))
const bad = stats.lines.problems + stats.buildings.problems + (app ? (stats.app.lines - stats.app.linesSame) + (stats.app.foot - stats.app.footSame) + (stats.app.around - stats.app.aroundSame) : 0)
process.exitCode = bad ? 1 : 0
