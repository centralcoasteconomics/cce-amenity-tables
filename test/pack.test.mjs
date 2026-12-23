// The packed files for the private bucket (lib/pmtiles.mjs, pack.mjs), 2026-12-22.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync, gunzipSync } from 'node:zlib'
import { buildDirectories, FIRST_READ, HEADER_BYTES, readDirectory, readIndex, squareZxy, zxyToTileId } from '../lib/pmtiles.mjs'
import { pack } from '../pack.mjs'

const STAMP = '2026-12-19T21:20:56Z'

test('tile ids follow the spec numbering (values from the published reference reader)', () => {
  for (const [z, x, y, id] of [[0, 0, 0, 0], [1, 0, 0, 1], [1, 0, 1, 2], [1, 1, 1, 3], [1, 1, 0, 4], [13, 607, 1242, 24354152], [16, 6071, 12420, 1533731962], [16, 65535, 65535, 4294967295]]) assert.equal(zxyToTileId(z, x, y), id)
  assert.deepEqual(squareZxy('coarse', '342_-1192'), { z: 13, x: 608, y: 1242 })
  assert.deepEqual(squareZxy('fine', '3420_-11915'), { z: 16, x: 6085, y: 12420 })
})

test('a statewide directory splits into leaves and the root fits in the first read', () => {
  const entries = []
  let off = 0
  // Irregular gaps and sizes, as real squares are (a regular run would gzip into one small root).
  let seed = 12345
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
  let id = 1e9
  for (let k = 0; k < 150000; k++) { id += 1 + rnd(40); const len = 50 + rnd(60000); entries.push({ tileId: id, offset: off, length: len, runLength: 1 }); off += len }
  const d = buildDirectories(entries)
  assert.ok(d.leafCount > 1)
  assert.ok(d.root.length <= FIRST_READ - HEADER_BYTES)
  const back = []
  for (const r of readDirectory(d.root)) back.push(...readDirectory(d.leaves.subarray(r.offset, r.offset + r.length)))
  assert.deepEqual(back, entries)
})

function fakeBuild(dir, { coarse = 4, fine = 30, miscount = false } = {}) {
  mkdirSync(join(dir, 'tiles'), { recursive: true })
  mkdirSync(join(dir, 'lines'), { recursive: true })
  for (let k = 0; k < coarse; k++) writeFileSync(join(dir, 'tiles', `${342 + k}_-1192.json.gz`), gzipSync(JSON.stringify({ schema: 1, tile: `${342 + k}_-1192`, pois: [k] })))
  for (let k = 0; k < fine; k++) writeFileSync(join(dir, 'lines', `${3420 + k}_-11915.json.gz`), gzipSync(JSON.stringify({ schema: 1, tile: `${3420 + k}_-11915`, features: [], nodes: [{ t: 'n', id: k }] })))
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ schema: 1, osmTimestamp: STAMP, source: 'test', attribution: 'test', license: 'ODbL-1.0', totals: { tiles: coarse + (miscount ? 1 : 0), pois: coarse, substations: 0, barriers: 0 }, layers: { lines: { tiles: fine, features: fine } } }))
}

test('pack: one file per layer, every square read back, pointers in the app\'s format', () => {
  const root = mkdtempSync(join(tmpdir(), 'pack-'))
  try {
    fakeBuild(join(root, 'out'))
    const done = pack({ out: join(root, 'out'), dest: join(root, 'dest'), builtAt: '2026-12-22T00:00:00Z', log: () => {} })
    assert.deepEqual(done.map((d) => d.layer), ['amenity', 'lines'])
    const lines = done.find((d) => d.layer === 'lines')
    const ptr = JSON.parse(readFileSync(join(root, 'dest', 'lines', 'ca', 'current.json'), 'utf8'))
    assert.equal(ptr.key, 'lines/ca/2026-12-19.pmtiles')
    assert.equal(ptr.file, '2026-12-19.pmtiles')
    assert.match(ptr.sha256, /^[0-9a-f]{64}$/)
    assert.equal(ptr.extract, '2026-12-19')
    assert.equal(ptr.osmTimestamp, STAMP)
    assert.deepEqual(ptr.counts, { squares: 30, features: 30 })
    const idx = readIndex(lines.path)
    assert.equal(idx.header.tileType, 0)
    assert.equal(idx.header.tileCompression, 1)
    assert.equal(idx.header.z, 16)
    const file = readFileSync(lines.path)
    const want = zxyToTileId(16, -11915 + 18000, 3425 + 9000)
    const e = idx.squares.find((s) => s.tileId === want)
    assert.deepEqual(JSON.parse(gunzipSync(file.subarray(e.offset, e.offset + e.length))).nodes, [{ t: 'n', id: 5 }])
    const list = JSON.parse(readFileSync(join(root, 'dest', 'pack.json'), 'utf8'))
    assert.deepEqual(list.map((l) => l.key), ['amenity/ca/2026-12-19.pmtiles', 'lines/ca/2026-12-19.pmtiles'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('pack refuses when the squares on disk do not match the manifest\'s count', () => {
  const root = mkdtempSync(join(tmpdir(), 'pack-'))
  try {
    fakeBuild(join(root, 'out'), { miscount: true })
    assert.throws(() => pack({ out: join(root, 'out'), dest: join(root, 'dest'), log: () => {} }), /square files, the manifest counts/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
