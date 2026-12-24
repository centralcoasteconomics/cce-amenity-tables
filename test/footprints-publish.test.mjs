// The footprint and name layers through the split workflow: build, handoff, pack, and the reader on the packed file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { build } from '../build.mjs'
import { buildFootprints, REBUILD_DAYS } from '../build-msfootprints.mjs'
import { open, seal } from '../handoff.mjs'
import { readIndex, squareZxy, zxyToTileId } from '../lib/pmtiles.mjs'
import { californiaLinks, createFootprintReader, isMsRelease, msFileId } from '../lib/msfootprints.mjs'
import { OvertureTiler } from '../lib/overture.mjs'
import { pack } from '../pack.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIX = join(ROOT, 'test', 'fixtures')
const NOW = new Date('2026-12-24T00:00:00Z')
const quiet = () => {}
const csv = (date = '2026-02-23') => `Location,QuadKey,Url,Size,UploadDate\nUnitedStates,023010232,https://x/a.gz,1KB,${date}\n`
const sq = (lng, lat, d = 0.0001) => [[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]
const line = (ring, height) => JSON.stringify({ type: 'Feature', properties: { height, confidence: -1 }, geometry: { type: 'Polygon', coordinates: [ring] } })
const SOURCE = gzipSync([line(sq(-119.2901, 34.2801), 7.3), line(sq(-119.2701, 34.2801), -1)].join('\n') + '\n')
const footprints = (o) => buildFootprints({ csv: csv(), min: 1, now: NOW, log: quiet, get: async () => SOURCE, ...o })

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cce-msbldg-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
/** A green build with both layers in out/, as the build job leaves it. */
async function fullBuild(dir) {
  const p = { out: join(dir, 'out'), result: join(dir, 'result.json'), dest: join(dir, 'handoff') }
  await build({ opl: join(FIX, 'fixture.opl'), fine: false, out: p.out, result: p.result, published: join(dir, 'none.json'), osmTimestamp: '2026-10-18T12:00:00Z', buildDate: '2026-10-19T00:00:00Z', golden: join(FIX, 'golden-fixture.json') })
  await footprints({ out: p.out })
  const names = new OvertureTiler()
  names.add({ id: 'a', name: 'Westside Library', category: 'library', confidence: 0.9, lat: 34.2801, lng: -119.2901, datasets: ['meta'] })
  names.writeTiles(p.out, '2026-10-21.0', NOW.toISOString())
  return p
}

test('footprint build: skipped while the recorded copy is the same and fresh, built again when it is old or changed', async () => {
  await withDir(async (out) => {
    const m = await footprints({ out })
    assert.deepEqual([m.release, m.kept, m.tiles], ['2026-02-23', 2, 2])
    const again = (ageDays, linksHash = m.linksHash) => footprints({ out: join(out, 'b'), prev: { linksHash, builtOn: new Date(NOW - ageDays * 86400000).toISOString() } })
    assert.equal(await again(REBUILD_DAYS - 1), null)
    assert.equal(existsSync(join(out, 'b')), false)
    assert.ok(await again(REBUILD_DAYS + 1))
    assert.ok(await again(-400), 'a record dated ahead of the clock never skips the build')
    assert.ok(await again(1, '0'.repeat(16)))
  })
})

test('footprint build: a failed read is tried again and counts nothing twice; a lost tile or a bad list writes nothing', async () => {
  await withDir(async (out) => {
    let calls = 0
    const flaky = async () => (++calls === 1 ? SOURCE.subarray(0, SOURCE.length - 20) : SOURCE)
    assert.equal((await footprints({ out: join(out, 'a'), get: flaky })).kept, 2)
    assert.equal(calls, 2)
    await assert.rejects(footprints({ out: join(out, 'b'), get: async () => { throw new Error('gone') } }), /could not be read/)
    await assert.rejects(footprints({ out: join(out, 'b'), min: 3 }), /only 2 buildings/)
    await assert.rejects(footprints({ out: join(out, 'b'), csv: csv('../../x') }), /upload date/)
    assert.equal(existsSync(join(out, 'b')), false)
    assert.throws(() => californiaLinks(csv().replace('https://', 'file://')), /no https link/)
  })
})

test('footprint release: only a real date and a plain hash can name a file', () => {
  const m = { schema: 1, release: '2026-02-23', linksHash: '0123456789abcdef' }
  assert.equal(msFileId(m), '2026-02-23-0123456789abcdef')
  for (const release of ['2026-02-30', '2026-2-3', '2026-02-23\n', '../2026-02-23', '$(touch x)', null, undefined]) { assert.equal(isMsRelease(release), false); assert.throws(() => msFileId({ ...m, release })) }
  for (const linksHash of ['', '../../x', '0123456789ABCDEF', '0123456789abcdef0', null]) assert.throws(() => msFileId({ ...m, linksHash }))
})

test('both layers pass the handoff whole, and the footprints read back from the packed file through their own reader', async () => {
  await withDir(async (dir) => {
    const p = await fullBuild(dir), out2 = join(dir, 'out2')
    open({ from: p.dest, expected: seal(p).sha256, out: out2, result: join(dir, 'result2.json') })
    assert.deepEqual(readdirSync(out2, { recursive: true }).sort(), readdirSync(p.out, { recursive: true }).sort())
    assert.ok(existsSync(join(out2, 'names', 'manifest.json')) && existsSync(join(out2, 'msbldg', 'LICENSE.txt')))

    const done = pack({ out: out2, dest: join(dir, 'pack'), builtAt: NOW.toISOString(), log: quiet })
    assert.deepEqual(done.map((d) => d.layer), ['amenity', 'msbldg'])
    const { path, pointer } = done[1]
    assert.match(pointer.key, /^msbldg\/ca\/2026-02-23-[0-9a-f]{16}\.pmtiles$/)
    assert.deepEqual([pointer.license, pointer.counts, pointer.osmTimestamp], ['CDLA-Permissive-2.0', { squares: 2, features: 2 }, undefined])
    const file = readFileSync(path), at = (k) => Number(file.readBigUInt64LE(k))
    const meta = JSON.parse(gunzipSync(file.subarray(at(24), at(24) + at(32))))
    assert.match(meta.licenseText, /Community Data License Agreement/)
    assert.doesNotMatch(JSON.stringify(meta), /ODbL|OpenStreetMap/)

    const squares = new Map(readIndex(path).squares.map((e) => [e.tileId, file.subarray(e.offset, e.offset + e.length)]))
    const reader = createFootprintReader({ loadManifest: async () => pointer, loadTile: async (id) => { const z = squareZxy('fine', id); return squares.get(zxyToTileId(z.z, z.x, z.y)) ?? null }, now: () => NOW.getTime() })
    const got = await reader.queryBox(34.28, -119.2902, 34.281, -119.29)
    assert.deepEqual(got.buildings.map((b) => [b.id, b.heightM]), [['023010232-1', 7.3]])
    assert.equal(got.release, '2026-02-23')

    // The same dataset built again later: the same bytes under the same name, so the bucket keeps its file.
    rmSync(join(p.out, 'msbldg'), { recursive: true })
    await footprints({ out: p.out, now: new Date('2027-06-01T00:00:00Z') })
    const later = pack({ out: p.out, dest: join(dir, 'pack2'), log: quiet })[1].pointer
    assert.deepEqual([later.key, later.sha256], [pointer.key, pointer.sha256])
  })
})

test('the handoff refuses part of a layer, a stray file in one, and a release that is not a date', async () => {
  const cases = [
    [(o) => rmSync(join(o, 'msbldg', 'manifest.json')), /no msbldg\/manifest\.json/],
    [(o) => rmSync(join(o, 'msbldg', 'LICENSE.txt')), /no msbldg\/LICENSE\.txt/],
    [(o) => rmSync(join(o, 'names', 'manifest.json')), /no names\/manifest\.json/],
    [(o) => writeFileSync(join(o, 'names', 'x.sh'), ''), /not a file the build writes/],
    [(o) => writeFileSync(join(o, 'tiles', 'manifest.json'), '{}'), /not a file the build writes/],
    [(o) => { const f = join(o, 'msbldg', 'manifest.json'); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f)), release: '../../x' })) }, /no release of the form/]
  ]
  for (const [change, why] of cases) await withDir(async (dir) => { const p = await fullBuild(dir); change(p.out); assert.throws(() => seal(p), why) })
})

test('record --footprints writes what the next build compares with, on this job\'s own clock', async () => {
  await withDir(async (dir) => {
    for (const f of ['record.mjs', 'package.json', 'lib']) cpSync(join(ROOT, f), join(dir, f), { recursive: true })
    mkdirSync(join(dir, 'state'))
    const m = await footprints({ out: join(dir, 'out') })
    const r = spawnSync(process.execPath, [join(dir, 'record.mjs'), '--footprints'], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const s = JSON.parse(readFileSync(join(dir, 'state', 'msfootprints.json'), 'utf8'))
    assert.deepEqual([s.release, s.linksHash, s.kept], [m.release, m.linksHash, 2])
    assert.ok(Math.abs(Date.now() - Date.parse(s.builtOn)) < 60_000)
    assert.deepEqual(readdirSync(join(dir, 'state')), ['msfootprints.json'])
  })
})

test('the name layer\'s query is printed by its own script, and a hostile release is refused', () => {
  const run = (release) => spawnSync(process.execPath, [join(ROOT, 'build-overture.mjs'), '--sql', '--ndjson', '/tmp/x.ndjson', '--release', release], { encoding: 'utf8' })
  assert.match(run('2026-10-21.0').stdout, /release\/2026-10-21\.0\//)
  const bad = run("2026-10-21.0'; DROP")
  assert.notEqual(bad.status, 0)
  assert.equal(bad.stdout, '')
})
