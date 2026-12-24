// DATA-OPEN-PLACES step 2: the Overture name layer. The licence check, the tiler and the reader's refusals, on
// hand-made rows (no download).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OvertureTiler, licenceOk, datasetKey, overtureGroup, overtureSql, OVERTURE_LICENCES } from '../lib/overture.mjs'
import { createReader, NAMES_PREFIX } from '../reader.mjs'

const row = (o) => ({ id: 'a', name: 'Westside Library', category: 'library', confidence: 0.9, lat: 34.2801, lng: -119.2901, datasets: ['meta'], ...o })

test('the licence check keeps a record only when every dataset it cites is allowlisted', () => {
  assert.equal(licenceOk(['meta']), true)
  assert.equal(licenceOk(['Microsoft', 'AllThePlaces']), true)
  assert.equal(licenceOk(['meta, Overture']), true, 'the guide writes "meta, Overture"')
  assert.equal(licenceOk(['meta', 'Foursquare']), false, 'Foursquare is held for Ryan')
  assert.equal(licenceOk(['someone-new']), false, 'an unknown dataset is never assumed permissive')
  assert.equal(licenceOk([]), false)
  assert.equal(datasetKey('OpenTravel Alliance'), 'opentravelalliance')
  assert.ok(!OVERTURE_LICENCES.foursquare)
})

test('categories map to the app groups; anything else is not kept', () => {
  assert.equal(overtureGroup('supermarket'), 'grocery')
  assert.equal(overtureGroup('Pharmacy'), 'pharmacy')
  assert.equal(overtureGroup('restaurant'), null)
})

test('the tiler drops what it must, counts why, and writes sorted tiles with each record\'s datasets', () => {
  const t = new OvertureTiler()
  t.add(row({ id: 'b' }))
  t.add(row({ id: 'a', name: 'Eastside Market', category: 'grocery_store', datasets: ['Microsoft'] }))
  t.add(row({ id: 'c', datasets: ['foursquare'] }))
  t.add(row({ id: 'd', category: 'restaurant' }))
  t.add(row({ id: 'e', name: '  ' }))
  t.add(row({ id: 'f', confidence: 0.2 }))
  t.add(row({ id: 'g', lat: null }))
  assert.equal(t.kept, 2)
  assert.deepEqual(t.dropped, { licence: 1, category: 1, name: 1, location: 1, confidence: 1 })
  const out = mkdtempSync(join(tmpdir(), 'names-'))
  const m = t.writeTiles(out, '2026-10-21.0', '2026-11-01T00:00:00.000Z')
  assert.equal(m.tiles, 1)
  assert.deepEqual(Object.keys(m.licences), ['meta', 'microsoft'])
  assert.match(m.note, /Not OpenStreetMap data/)
  assert.deepEqual(readdirSync(join(out, NAMES_PREFIX)).sort(), ['342_-1193.json.gz', 'manifest.json'])
})

test('the reader answers within the radius and refuses a missing or stale layer', async () => {
  const t = new OvertureTiler()
  t.add(row({ id: 'near' }))
  t.add(row({ id: 'far', lat: 34.2999, lng: -119.2101 }))
  const out = mkdtempSync(join(tmpdir(), 'names-'))
  const m = t.writeTiles(out, '2026-10-21.0', '2026-11-01T00:00:00.000Z')
  const load = (id) => { try { return readFileSync(join(out, NAMES_PREFIX, `${id}.json.gz`)) } catch { return null } }
  const r = createReader({ loadNamesManifest: async () => m, loadNamesTile: async (id) => load(id), now: () => Date.parse('2026-11-10T00:00:00Z') })
  const a = await r.queryNames(34.28, -119.29, 300)
  assert.deepEqual(a.names.map((x) => x.id), ['near'])
  assert.equal(a.names[0].group, 'library')
  assert.deepEqual(a.names[0].ds, ['meta'])
  assert.equal(a.release, '2026-10-21.0')
  const stale = createReader({ loadNamesManifest: async () => m, loadNamesTile: async (id) => load(id), now: () => Date.parse('2027-03-01T00:00:00Z') })
  await assert.rejects(stale.queryNames(34.28, -119.29, 300), /days old/)
  const none = createReader({ loadNamesManifest: async () => null, loadNamesTile: async () => null })
  await assert.rejects(none.queryNames(34.28, -119.29, 300), /does not carry/)
})

test('the extract query reads only the named release, inside the California box', () => {
  const q = overtureSql('2026-10-21.0', '/tmp/x.ndjson')
  assert.match(q, /release\/2026-10-21\.0\/theme=places\/type=place/)
  assert.match(q, /bbox\.xmin BETWEEN -124\.5 AND -114\.1/)
  assert.throws(() => overtureSql("2026-10-21.0'; DROP", '/tmp/x'))
})
