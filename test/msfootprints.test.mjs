// YD-391 (d): the footprint layer (lib/msfootprints.mjs). Quadkeys, the California filter, the tiler and the
// reader's refusals, on hand-made features (no download).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { MsFootprintTiler, californiaLinks, createFootprintReader, msDecode, msEncode, quadkeyBBox, MSBLDG_PREFIX, MS_CREDIT } from '../lib/msfootprints.mjs'

const sq = (lng, lat, d = 0.0001) => [[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]
const feat = (ring, height = -1, confidence = -1) => ({ type: 'Feature', properties: { height, confidence }, geometry: { type: 'Polygon', coordinates: [ring] } })

test('a quadkey reads as its Web Mercator box', () => {
  const [s, w, n, e] = quadkeyBBox('021232220')
  assert.ok(Math.abs(w + 123.75) < 1e-9 && Math.abs(e + 123.046875) < 1e-9)
  assert.ok(s > 41.5 && s < 41.51 && n > 42.03 && n < 42.04)
})

test('only United States tiles touching California are kept, sorted', () => {
  const csv = ['Location,QuadKey,Url,Size,UploadDate',
    'UnitedStates,021232220,https://x/a.gz,134.4KB,2026-02-23',
    'UnitedStates,030222222,https://x/b.gz,1MB,2026-02-23',
    'Abyei,122320113,https://x/c.gz,74.7KB,2026-02-23',
    'UnitedStates,021223313,https://x/d.gz,2MB,2026-02-23'].join('\n')
  const r = californiaLinks(csv)
  assert.deepEqual(r.map((x) => x.quadkey), ['021223313', '021232220'], 'a tile over the eastern states and another country are left out')
  assert.throws(() => californiaLinks('A,B\n1,2'), /lacks/)
})

test('coordinates round trip at 1e-7 degree', () => {
  const ring = sq(-119.2901234, 34.2809876)
  assert.deepEqual(msDecode(msEncode(ring)).map(([x, y]) => [x.toFixed(7), y.toFixed(7)]), ring.map(([x, y]) => [x.toFixed(7), y.toFixed(7)]))
})

test('the tiler keeps height and confidence only when known, drops bad or outside geometry, and sorts', () => {
  const t = new MsFootprintTiler()
  t.add(feat(sq(-119.2905, 34.2805), 7.349, -1), '023010232', 2)
  t.add(feat(sq(-119.2901, 34.2801), -1, 0.9), '023010232', 1)
  t.add(feat([[0, 0]]), '023010232', 3)
  t.add(feat(sq(-100, 40)), '023010232', 4)
  assert.equal(t.kept, 2)
  assert.equal(t.withHeight, 1)
  assert.deepEqual(t.dropped, { geometry: 1, outside: 1 })
  const tiles = [...t.tileTexts('2026-02-23')]
  assert.equal(tiles.length, 1)
  assert.equal(tiles[0][0], `${MSBLDG_PREFIX}/3428_-11930.json.gz`)
  const obj = JSON.parse(tiles[0][1])
  assert.deepEqual(obj.buildings.map((b) => b.i), ['023010232-1', '023010232-2'])
  assert.equal(obj.buildings[1].h, 7.3)
  assert.equal(obj.buildings[0].h, undefined)
  assert.equal(obj.buildings[0].c, 0.9)
  const m = t.manifest('2026-02-23', '2026-11-02T00:00:00Z', 'abc', 10)
  assert.equal(m.licence.id, 'CDLA-Permissive-2.0')
  assert.equal(m.credit, MS_CREDIT)
  assert.ok(!/\u2013|\u2014/.test(JSON.stringify(m)), 'no dashes')
})

function readerFor(t, manifest, nowIso = '2026-11-02T00:00:00Z') {
  const files = new Map([...t.tileTexts('2026-02-23')].map(([p, s]) => [p.slice(MSBLDG_PREFIX.length + 1, -'.json.gz'.length), gzipSync(s)]))
  return createFootprintReader({ loadTile: async (id) => files.get(id) ?? null, loadManifest: async () => manifest, now: () => Date.parse(nowIso) })
}

test('the reader finds buildings by box, across a tile edge, with heights in metres', async () => {
  const t = new MsFootprintTiler()
  t.add(feat(sq(-119.29995, 34.2801, 0.0002), 9.5), 'q', 1) // middle in tile -11930, reaches into -11929
  t.add(feat(sq(-119.2801, 34.2801)), 'q', 2)
  const r = readerFor(t, t.manifest('2026-02-23', '2026-11-01T00:00:00Z', 'h', 1))
  const a = await r.queryBox(34.28, -119.2999, 34.281, -119.2990)
  assert.deepEqual(a.buildings.map((b) => b.id), ['q-1'])
  assert.equal(a.buildings[0].heightM, 9.5)
  assert.equal(a.release, '2026-02-23')
  assert.match(a.credit, /CDLA Permissive 2.0/)
  const none = await r.queryBox(34.0, -119.0, 34.001, -118.999)
  assert.deepEqual(none.buildings, [], 'a box with no tiles is an honest empty answer once the layer exists')
})

test('the reader refuses when the layer is missing or too old, never answering empty', async () => {
  const t = new MsFootprintTiler()
  await assert.rejects(readerFor(t, null).queryBox(34, -119, 34.01, -118.99), /does not carry/)
  await assert.rejects(readerFor(t, t.manifest('r', '2026-01-01T00:00:00Z', 'h', 1), '2026-11-02T00:00:00Z').queryBox(34, -119, 34.01, -118.99), /days old/)
})
