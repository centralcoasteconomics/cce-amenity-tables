// The fine layers (lines, buildings): tiling, the reader's box query against a brute-force
// Overpass oracle, the manifest gate, the golden probes, and parity with the app's own parsers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from '../build.mjs'
import { createReader, encodeCoords, decodeCoords, fineTileKey, segmentTouchesBox, FINE_PREFIX } from '../reader.mjs'
import { LINE_KEEP_TAGS, LINE_KERBS, BUILDING_KEEP_TAGS, LINE_HIGHWAYS, LINE_RAILWAYS, LINE_PATH_HIGHWAYS, matchesFine, fineOsmiumExpressions } from '../lib/tags.mjs'
import { PIECE_MAX_NODES, FineTiler } from '../lib/fine.mjs'
import { goldenProbe, checkSquares } from '../lib/guards.mjs'
import { loadOpl, oracle, compare } from './fineOracle.mjs'
import { loadAppFine, appSkip, APP } from './appFine.mjs'

const esc = (s) => s.replace(/[ ,=@%]/g, (c) => `%${c.codePointAt(0).toString(16)}%`)
const T = (tags) => 'T' + Object.entries(tags).map(([k, v]) => `${esc(k)}=${esc(v)}`).join(',')
let nid = 1
// OSM stores 7 decimals; so does the fixture.
const r7 = (v) => Number(v.toFixed(7))
const way = (id, tags, pts) => `w${id} ${T(tags)} N${pts.map(([x, y]) => `n${nid++}x${r7(x)}y${r7(y)}`).join(',')}`
const sq = (x, y, d) => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]

// A small piece of Ventura, around 34.28 -119.29, crossing fine tile edges on purpose.
function fixtureOpl() {
  nid = 1
  const L = []
  L.push(way(1001, { highway: 'service', service: 'driveway' }, [[-119.2951, 34.2811], [-119.2948, 34.2812], [-119.2946, 34.2815]]))
  L.push(way(1002, { highway: 'footway', footway: 'sidewalk' }, [[-119.2952, 34.2810], [-119.2940, 34.2810]]))
  L.push(way(1003, { highway: 'cycleway', name: 'Ojai Valley Trail' }, [[-119.2935, 34.2895], [-119.2933, 34.2899], [-119.2931, 34.2903], [-119.2929, 34.2907]]))
  // A rail line of 200 nodes across six fine tiles: stored in pieces (over PIECE_MAX_NODES).
  const rail = []
  for (let i = 0; i < 200; i++) rail.push([Number((-119.3195 + i * 0.0003).toFixed(7)), Number((34.2805 + Math.sin(i / 9) * 0.0004).toFixed(7))])
  L.push(way(1004, { railway: 'rail', name: 'Coast Line', usage: 'main' }, rail))
  L.push(way(1005, { highway: 'residential', name: 'Main Street' }, [[-119.2950, 34.2820], [-119.2940, 34.2820]]))
  L.push(way(1006, { railway: 'abandoned' }, [[-119.2905, 34.2851], [-119.2895, 34.2853]]))
  L.push(way(1007, { highway: 'path', path: 'sidewalk' }, [[-119.2949, 34.2813], [-119.2947, 34.2813]]))
  L.push(way(1008, { highway: 'footway', footway: 'crossing', railway: 'rail' }, [[-119.2949, 34.2816], [-119.2947, 34.2816]]))
  // A marked crossing, and curb ramps: two the app reads, one kind it does not.
  L.push(way(1009, { highway: 'footway', footway: 'crossing', crossing: 'marked', 'crossing:markings': 'zebra' }, [[-119.2948, 34.2814], [-119.2947, 34.2814]]))
  L.push(`n900001 ${T({ kerb: 'lowered', barrier: 'kerb' })} x-119.2948 y34.2814`, `n900002 ${T({ kerb: 'flush' })} x-119.2947 y34.2814`, `n900003 ${T({ kerb: 'raised' })} x-119.2946 y34.2814`)
  L.push(way(2001, { building: 'yes', height: '12', 'building:levels': '3', name: 'Not kept' }, sq(-119.2945, 34.2805, 0.0002)))
  L.push(way(2002, { building: 'no' }, sq(-119.2941, 34.2805, 0.0001)))
  L.push(way(2003, { building: 'warehouse' }, sq(-119.3003, 34.2797, 0.0006)))
  L.push(way(2101, {}, sq(-119.2930, 34.2830, 0.0005)))
  L.push(way(2102, {}, sq(-119.2928, 34.2832, 0.0001)))
  L.push(`r2100 ${T({ type: 'multipolygon', building: 'apartments', 'building:levels': '4' })} Mw2101@outer,w2102@inner`)
  return L.join('\n') + '\n'
}

async function buildFine(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cce-fine-'))
  const opl = join(dir, 'fine.opl')
  writeFileSync(opl, fixtureOpl())
  const golden = join(dir, 'golden.json')
  writeFileSync(golden, JSON.stringify({ places: [
    { label: 'fixture building', layer: 'buildings', contains: true, lat: 34.2806, lng: -119.2944 },
    { label: 'fixture relation building', layer: 'buildings', contains: true, lat: 34.2831, lng: -119.2929 },
    { label: 'fixture trail', layer: 'lines', tag: 'highway=cycleway', name: 'Ojai Valley', lat: 34.29, lng: -119.2932, withinM: 30 },
    { label: 'fixture rail', layer: 'lines', tag: 'railway=rail', lat: 34.2805, lng: -119.3, withinM: 80 }
  ] }))
  // The coarse layers read their own fixture; the fine pass reads this one.
  const r = await build({ opl: join(import.meta.dirname, 'fixtures', 'fixture.opl'), fineOpl: opl, out: join(dir, 'out'), work: join(dir, 'work'), result: join(dir, 'r.json'), published: join(dir, 'none.json'), osmTimestamp: '2026-10-18T12:00:00Z', buildDate: '2026-10-19T00:00:00Z', golden, ...extra })
  const manifest = JSON.parse(readFileSync(join(dir, 'out', 'manifest.json'), 'utf8'))
  const reader = createReader({
    loadFineTile: async (layer, id) => { const p = join(dir, 'out', FINE_PREFIX[layer], `${id}.json.gz`); return existsSync(p) ? readFileSync(p) : null },
    loadManifest: async () => manifest,
    now: () => Date.parse('2026-10-20T00:00:00Z')
  })
  return { dir, opl, r, reader, manifest }
}

test('fine: coordinates round-trip exactly at OSM precision; tile keys', () => {
  const c = [[-119.2951234, 34.2811987], [-119.2948, 34.2812], [-122.4192800, 37.7793200]]
  assert.deepEqual(decodeCoords(encodeCoords(c)), c)
  assert.equal(fineTileKey(34.2811, -119.2951), '3428_-11930')
  assert.equal(segmentTouchesBox([0, 0], [2, 2], 0.9, 0.9, 1.1, 1.1), true)
  assert.equal(segmentTouchesBox([0, 2], [2, 2.5], 0, 0, 1, 1), false)
  assert.equal(segmentTouchesBox([-1, 0.5], [2, 0.5], 0, 0, 1, 1), true, 'a segment passing through with both ends outside')
})

test('fine: tag rules follow the app queries; sidewalks and curb ramps are kept, building=no is left out', () => {
  assert.equal(matchesFine('lines', 'w', { highway: 'service' }), true)
  assert.equal(matchesFine('lines', 'w', { highway: 'footway', footway: 'sidewalk' }), true, 'the app reads sidewalks since YD-391 (b)')
  assert.equal(matchesFine('lines', 'n', { kerb: 'lowered' }), true)
  assert.equal(matchesFine('lines', 'n', { kerb: 'raised' }), false)
  assert.equal(matchesFine('buildings', 'n', { kerb: 'lowered' }), false)
  assert.equal(matchesFine('lines', 'w', { highway: 'footway', footway: 'crossing', railway: 'rail' }), true, 'a rail tag keeps it (the app reads it as rail)')
  assert.equal(matchesFine('lines', 'w', { highway: 'residential' }), false)
  assert.equal(matchesFine('lines', 'r', { railway: 'rail' }), false, 'ways only')
  assert.equal(matchesFine('buildings', 'w', { building: 'no' }), false)
  assert.equal(matchesFine('buildings', 'r', { building: 'yes' }), true)
  assert.deepEqual(fineOsmiumExpressions(), ['w/highway=service,cycleway,path,footway,pedestrian,bridleway', 'w/railway=rail,light_rail,narrow_gauge,disused,abandoned,preserved', 'n/kerb=lowered,flush', 'wr/building'])
})

test('fine: the build writes both layers, counts them, passes its probes', async () => {
  const { dir, r, manifest } = await buildFine()
  assert.equal(r.status, 'publish', r.red.join('; '))
  assert.equal(r.summary.totals.lines, 10, 'service, cycleway, rail, abandoned rail, two sidewalks, two crossings and two curb ramps')
  assert.equal(r.summary.totals.buildings, 3, 'two ways and one relation; building=no out')
  assert.ok(r.golden.every((g) => g.ok), JSON.stringify(r.golden))
  assert.equal(manifest.layers.lines.prefix, 'lines')
  assert.equal(manifest.layers.buildings.prefix, 'bldg')
  assert.equal(manifest.layers.lines.osmTimestamp, '2026-10-18T12:00:00Z')
  assert.ok(manifest.layers.lines.tiles >= 6 && manifest.layers.buildings.tiles >= 2)
  assert.equal(r.summary.categories['lines:railway=rail'], 2)
  rmSync(dir, { recursive: true, force: true })
})

test('fine: the reader answers every box exactly as Overpass would (brute-force oracle)', async () => {
  const { dir, opl, reader } = await buildFine()
  const data = await loadOpl(opl)
  let boxes = 0, seen = 0
  for (let lat = 34.278; lat < 34.292; lat += 0.0013) {
    for (let lng = -119.321; lng < -119.288; lng += 0.0017) {
      for (const size of [0.0004, 0.0015, 0.004]) {
        const box = [lat, lng, lat + size, lng + size * 1.2]
        for (const layer of ['lines', 'buildings']) {
          const got = (await reader.queryBox(layer, ...box)).elements
          const want = oracle(data, layer, box)
          seen += want.length
          const problems = compare(layer, box, got, want, layer === 'lines' ? LINE_KEEP_TAGS : BUILDING_KEEP_TAGS)
          assert.deepEqual(problems, [], `${layer} ${box}: ${problems.join('; ')}`)
        }
        boxes++
      }
    }
  }
  assert.ok(boxes > 300 && seen > 150, `not vacuous: ${boxes} boxes, ${seen} features expected`)
  rmSync(dir, { recursive: true, force: true })
})

test('fine: a long way is stored in pieces and joined back whole', async () => {
  const { dir, reader } = await buildFine()
  const whole = (await reader.queryBox('lines', 34.27, -119.33, 34.29, -119.25)).elements.filter((e) => e.id === 1004)
  assert.equal(whole.length, 1)
  assert.equal(whole[0].geometry.length, 200, 'every node, in order')
  assert.ok(200 > PIECE_MAX_NODES)
  const mid = (await reader.queryBox('lines', 34.2795, -119.3001, 34.2812, -119.2999)).elements.filter((e) => e.id === 1004)
  assert.equal(mid.length, 1)
  assert.ok(mid[0].geometry.length < 200, 'a box in one tile reads that tile only')
  assert.equal(mid[0].tags.usage, undefined, 'only the tags the app reads are kept')
  rmSync(dir, { recursive: true, force: true })
})

test('fine: a build without the layer, or a stale one, is refused, never read as empty', async () => {
  const { dir, manifest } = await buildFine()
  const tiles = (layer, id) => { const p = join(dir, 'out', FINE_PREFIX[layer], `${id}.json.gz`); return existsSync(p) ? readFileSync(p) : null }
  const noLayer = createReader({ loadFineTile: async (l, i) => tiles(l, i), loadManifest: async () => ({ osmTimestamp: '2026-10-18T12:00:00Z' }) })
  await assert.rejects(noLayer.queryBox('buildings', 34.28, -119.3, 34.281, -119.29), /does not carry the buildings layer/)
  const stale = createReader({ loadFineTile: async (l, i) => tiles(l, i), loadManifest: async () => manifest, now: () => Date.parse('2026-11-30T00:00:00Z') })
  await assert.rejects(stale.queryBox('lines', 34.28, -119.3, 34.281, -119.29), /days old .*limit 21/)
  // Over HTTP: tiles under lines/ and bldg/, 404 = no features there, other failures throw.
  const fakeFetch = async (url) => {
    const m = /\/(lines|bldg)\/(.+)\.json\.gz$/.exec(url)
    if (url.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 })
    if (m) { const p = join(dir, 'out', m[1], `${m[2]}.json.gz`); return existsSync(p) ? new Response(readFileSync(p), { status: 200 }) : new Response('', { status: 404 }) }
    return new Response('', { status: 404 })
  }
  const http = createReader({ baseUrl: 'https://example.test/data', fetch: fakeFetch, now: () => Date.parse('2026-10-20T00:00:00Z') })
  const q = await http.queryBox('buildings', 34.2804, -119.2946, 34.2808, -119.2942)
  assert.deepEqual(q.elements.map((e) => e.id), [2001])
  assert.deepEqual(q.elements[0].tags, { building: 'yes', height: '12', 'building:levels': '3' })
  assert.equal(q.vintage, '2026-10-18T12:00:00Z')
  const empty = await http.queryBox('buildings', 35.5, -118.5, 35.501, -118.499)
  assert.equal(empty.elements.length, 0)
  assert.ok(empty.missing.length > 0)
  const failing = createReader({ baseUrl: 'https://example.test', fetch: async (u) => (u.endsWith('manifest.json') ? new Response(JSON.stringify(manifest)) : new Response('', { status: 503 })), now: () => Date.parse('2026-10-20T00:00:00Z') })
  await assert.rejects(failing.queryBox('lines', 34.28, -119.3, 34.281, -119.29), /HTTP 503/)
  rmSync(dir, { recursive: true, force: true })
})

test('fine: golden probes miss on a wrong point and when the layer is absent', async () => {
  const { dir, reader } = await buildFine()
  const miss = await goldenProbe(reader, [{ label: 'empty lot', layer: 'buildings', contains: true, lat: 34.2850, lng: -119.3100 }, { label: 'no such trail', layer: 'lines', tag: 'highway=cycleway', name: 'Nope', lat: 34.29, lng: -119.2932, withinM: 30 }])
  assert.deepEqual(miss.map((m) => m.ok), [false, false])
  const absent = createReader({ loadFineTile: async () => null, loadManifest: async () => ({}) })
  const r = await goldenProbe(absent, [{ label: 'x', layer: 'buildings', contains: true, lat: 34.2806, lng: -119.2944 }])
  assert.equal(r[0].ok, false)
  assert.match(r[0].error, /does not carry/)
  rmSync(dir, { recursive: true, force: true })
})

test('fine: tiles are deterministic (byte-identical across builds)', async () => {
  const a = await buildFine(), b = await buildFine()
  for (const [p, id] of [['lines', '3428_-11932'], ['bldg', '3428_-11930']]) {
    assert.deepEqual(readFileSync(join(a.dir, 'out', p, `${id}.json.gz`)), readFileSync(join(b.dir, 'out', p, `${id}.json.gz`)))
  }
  rmSync(a.dir, { recursive: true, force: true }); rmSync(b.dir, { recursive: true, force: true })
})

test('fine: tag lists match the app source', { skip: appSkip }, () => {
  const lines = readFileSync(join(APP, 'src/main/connectors/siteLines.ts'), 'utf8')
  const q = /export function overpassServiceQuery[\s\S]*?return `([^`]*)`/.exec(lines)[1]
  assert.ok(q.includes(`way["highway"~"^(${LINE_HIGHWAYS.join('|')})$"]`), 'highway values')
  assert.ok(q.includes(`way["railway"~"^(${LINE_RAILWAYS.join('|')})$"]`), 'railway values')
  assert.match(q, /out tags geom;$/)
  assert.ok(q.includes(`node["kerb"~"^(${LINE_KERBS.join('|')})$"]`), 'kerb values')
  // Every tag the app's parser reads off a line must be kept (a tag added there fails here first).
  const parser = /export function crossingMarked[\s\S]*?export function parseOsmService[\s\S]*?\n}\n/.exec(lines)[0]
  const read = new Set([...parser.matchAll(/\bt\.([a-z]+)\b/g)].map((m) => m[1]).concat([...parser.matchAll(/\bt\['([^']+)'\]/g)].map((m) => m[1])))
  assert.deepEqual([...read].filter((k) => !LINE_KEEP_TAGS.includes(k)), [], 'tags the app reads but the layer drops')
  const paths = /OSM_PATH_HIGHWAYS = new Set\(\[([^\]]*)\]\)/.exec(lines)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1))
  assert.deepEqual(paths, LINE_PATH_HIGHWAYS)
  const rails = /OSM_RAILWAYS = new Set\(\[([^\]]*)\]\)/.exec(lines)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1))
  assert.deepEqual(rails, LINE_RAILWAYS)
  const foot = readFileSync(join(APP, 'src/main/connectors/buildingFootprints.ts'), 'utf8')
  assert.ok(foot.includes('(way["building"](${bb});relation["building"](${bb}););out tags geom;'))
})

test("fine: the app's own parsers build the same records from the tiles and from Overpass", { skip: appSkip }, async () => {
  const app = await loadAppFine()
  const { dir, opl, reader } = await buildFine()
  const data = await loadOpl(opl)
  const parcel = [[[-119.2947, 34.2804], [-119.2941, 34.2804], [-119.2941, 34.2809], [-119.2947, 34.2809], [-119.2947, 34.2804]]]
  const box = [34.2797, -119.2956, 34.2816, -119.2932]
  const F = app.buildingFootprints
  const fromTiles = F.footprintsOnParcel(F.parseOverpass({ elements: (await reader.queryBox('buildings', ...box)).elements }), parcel, 'osm')
  const fromOverpass = F.footprintsOnParcel(F.parseOverpass({ elements: oracle(data, 'buildings', box) }), parcel, 'osm')
  assert.deepEqual(fromTiles, fromOverpass)
  assert.equal(fromTiles.footprints.length, 1)
  assert.equal(fromTiles.footprints[0].levels, 3)
  const rb = [34.2826, -119.2935, 34.2838, -119.2922]
  const relT = F.parseOverpass({ elements: (await reader.queryBox('buildings', ...rb)).elements })
  assert.deepEqual(relT, F.parseOverpass({ elements: oracle(data, 'buildings', rb) }))
  assert.equal(relT.find((x) => x.id === 'osm:relation/2100').rings.length, 2, 'outer and inner')
  const S = app.siteLines
  const lb = [34.2810, -119.2955, 34.2818, -119.2940]
  const a = S.parseOsmService({ elements: (await reader.queryBox('lines', ...lb)).elements })
  const b = S.parseOsmService({ elements: oracle(data, 'lines', lb) })
  assert.deepEqual(a, b)
  assert.deepEqual(a.map((l) => l.kind).sort(), ['crossing', 'crossing', 'curb-ramp', 'curb-ramp', 'private-drive', 'sidewalk', 'sidewalk'])
  assert.ok(a.some((l) => l.kind === 'crossing' && l.pathKind === 'marked'))
  rmSync(dir, { recursive: true, force: true })
})

test('a lines-only build carries no building tile, total or category', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fine-lines-'))
  const t = new FineTiler(join(dir, 'spool'), ['lines'])
  t.add({ t: 'w', id: 1, tags: { highway: 'service' }, nodes: [{ lat: 34.0001, lng: -118.0001 }, { lat: 34.0002, lng: -118.0002 }] })
  t.add({ t: 'w', id: 2, tags: { building: 'yes' }, nodes: [{ lat: 34.0001, lng: -118.0001 }, { lat: 34.0002, lng: -118.0002 }, { lat: 34.0001, lng: -118.0003 }, { lat: 34.0001, lng: -118.0001 }] })
  const stats = t.writeTiles(join(dir, 'out'), '2026-12-14T00:00:00Z')
  assert.deepEqual(Object.keys(stats), ['lines'])
  assert.equal(stats.lines.tiles, 1)
  assert.deepEqual(t.totals, { lines: 1 })
  assert.equal(existsSync(join(dir, 'out', 'bldg')), false)
})

test('guards: one square going missing holds the run, though the statewide total hardly moves', async () => {
  const prev = { '342_-1193': { pois: 400, substations: 2, bytes: 9000 }, '340_-1183': { pois: 5000, lines: 80 }, '360_-1170': { pois: 8 } }
  assert.deepEqual(checkSquares(prev, prev), [])
  assert.deepEqual(checkSquares(prev, { ...prev, '360_-1170': {} }), [], 'a nearly empty square may change')
  assert.deepEqual(checkSquares(prev, { ...prev, '340_-1183': { pois: 4000, lines: 60 } }), [])
  const gone = { ...prev }; delete gone['342_-1193']
  assert.deepEqual(checkSquares(prev, gone), ['square 342_-1193 pois: MISSING 400 -> 0'])
  assert.deepEqual(checkSquares(prev, { ...prev, '340_-1183': { pois: 5000, lines: 10 } }), ['square 340_-1183 lines: FELL 80 -> 10'])
  // End to end: the build holds when the live manifest had a square this build does not.
  const { dir, manifest } = await buildFine()
  const p = join(dir, 'prev.json')
  writeFileSync(p, JSON.stringify(manifest))
  const same = await buildFine({ prevManifest: p })
  assert.equal(same.r.status, 'publish', same.r.red.join('; '))
  writeFileSync(p, JSON.stringify({ ...manifest, tiles: { ...manifest.tiles, '400_-1200': { pois: 60, substations: 0, barriers: 0, bytes: 1 } } }))
  const held = await buildFine({ prevManifest: p })
  assert.equal(held.r.status, 'held')
  assert.ok(held.r.red.some((x) => x.includes('square 400_-1200 pois: MISSING')))
  for (const d of [dir, same.dir, held.dir]) rmSync(d, { recursive: true, force: true })
})
