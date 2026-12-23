// One packed file per layer per state (PMTiles version 3), for the private bucket cce-map-data (2026-12-22).
// Design: the app's map data design of 2026-12-19. The app reads these with its own reader (Site Due Diligence,
// src/shared/pmtiles.ts); this writes them and reads them back to check. No dependencies.
//
// Squares keep their size and their bytes: each square's .json.gz is stored as it is (tile type unknown, tile
// compression none), so the app opens a square from the bucket exactly as it opens one from the data branch.
//   0.1 degree squares (tiles/, the amenity layer):  zoom 13, x = lng index + 1800,  y = lat index + 900
//   0.01 degree squares (lines/, bldg/):             zoom 16, x = lng index + 18000, y = lat index + 9000
// The directories are gzip. The root directory and header fit in the first 16 KiB; the rest go to leaf directories.
// Spec: github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
import { closeSync, openSync, readSync, writeSync, fstatSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'

export const HEADER_BYTES = 127
export const FIRST_READ = 16384
export const GRID = { coarse: { z: 13, dx: 1800, dy: 900, deg: 0.1 }, fine: { z: 16, dx: 18000, dy: 9000, deg: 0.01 } }

/** The Hilbert tile id of z/x/y, the spec's numbering. */
export function zxyToTileId(z, x, y) {
  const n = 2 ** z
  if (x < 0 || y < 0 || x >= n || y >= n) throw new Error(`square ${x}, ${y} is outside zoom ${z}`)
  let acc = (n * n - 1) / 3
  let tx = x, ty = y
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = tx & s ? 1 : 0
    const ry = ty & s ? 1 : 0
    acc += s * s * ((3 * rx) ^ ry)
    if (ry === 0) {
      if (rx === 1) { tx = s - 1 - (tx % s); ty = s - 1 - (ty % s) } else { tx %= s; ty %= s }
      const t = tx; tx = ty; ty = t
    } else { tx %= s; ty %= s }
  }
  return acc
}

/** "<lat index>_<lng index>" to z/x/y on the grid. */
export function squareZxy(grid, id) {
  const m = /^(-?\d+)_(-?\d+)$/.exec(id)
  if (!m) throw new Error(`${id} is not a square id`)
  const g = GRID[grid]
  return { z: g.z, x: Number(m[2]) + g.dx, y: Number(m[1]) + g.dy }
}

function putVarint(out, v) {
  let x = v
  while (x >= 0x80) { out.push((x % 128) | 0x80); x = Math.floor(x / 128) }
  out.push(x)
}
function directoryBytes(entries) {
  const out = []
  putVarint(out, entries.length)
  let last = 0
  for (const e of entries) { putVarint(out, e.tileId - last); last = e.tileId }
  for (const e of entries) putVarint(out, e.runLength)
  for (const e of entries) putVarint(out, e.length)
  entries.forEach((e, k) => putVarint(out, k > 0 && e.offset === entries[k - 1].offset + entries[k - 1].length ? 0 : e.offset + 1))
  return gzipSync(Buffer.from(out), { level: 9 })
}

/** The root and leaf directories, with the root small enough to come with the header in the first read. */
export function buildDirectories(entries) {
  const root = directoryBytes(entries)
  if (root.length <= FIRST_READ - HEADER_BYTES) return { root, leaves: Buffer.alloc(0), leafCount: 0 }
  for (let size = 4096; ; size *= 2) {
    const rootEntries = []
    const parts = []
    let off = 0
    for (let k = 0; k < entries.length; k += size) {
      const b = directoryBytes(entries.slice(k, k + size))
      rootEntries.push({ tileId: entries[k].tileId, offset: off, length: b.length, runLength: 0 })
      parts.push(b)
      off += b.length
    }
    const r = directoryBytes(rootEntries)
    if (r.length <= FIRST_READ - HEADER_BYTES) return { root: r, leaves: Buffer.concat(parts), leafCount: parts.length }
  }
}

function header(h) {
  const b = Buffer.alloc(HEADER_BYTES)
  b.write('PMTiles', 0, 'latin1')
  b[7] = 3
  const u64 = (at, v) => { b.writeUInt32LE(v % 2 ** 32, at); b.writeUInt32LE(Math.floor(v / 2 ** 32), at + 4) }
  u64(8, h.rootOffset); u64(16, h.rootLength); u64(24, h.metaOffset); u64(32, h.metaLength); u64(40, h.leafOffset); u64(48, h.leafLength)
  u64(56, h.dataOffset); u64(64, h.dataLength); u64(72, h.count); u64(80, h.count); u64(88, h.count)
  b[96] = 1 // clustered: squares in tile id order
  b[97] = 2 // directories and metadata gzip
  b[98] = 1 // squares stored as they are (each is its own .json.gz)
  b[99] = 0 // tile type unknown
  b[100] = h.z; b[101] = h.z
  const e7 = (at, v) => b.writeInt32LE(Math.round(v * 1e7), at)
  e7(102, h.w); e7(106, h.s); e7(110, h.e); e7(114, h.n)
  b[118] = h.z; e7(119, (h.w + h.e) / 2); e7(123, (h.s + h.n) / 2)
  return b
}

/**
 * Pack squares into one file. `squares`: [{ id, size, read() }] where read() gives the square's bytes. Squares
 * are read twice at most (sizes first, then the bytes as they are written), so a statewide layer never sits in
 * memory at once. Returns { bytes, sha256, squares, bounds, leafDirectories }.
 */
export function packFile(path, grid, squares, metadata) {
  const g = GRID[grid]
  const items = squares.map((s) => { const p = squareZxy(grid, s.id); return { ...s, tileId: zxyToTileId(p.z, p.x, p.y) } }).sort((a, b) => a.tileId - b.tileId)
  for (let k = 1; k < items.length; k++) if (items[k].tileId === items[k - 1].tileId) throw new Error(`square ${items[k].id} is listed twice`)
  let off = 0
  const entries = items.map((s) => { const e = { tileId: s.tileId, offset: off, length: s.size, runLength: 1 }; off += s.size; return e })
  if (entries.some((e) => !(e.length > 0))) throw new Error('an empty square cannot be packed (the build writes no file for an empty square)')
  const { root, leaves, leafCount } = buildDirectories(entries)
  const meta = gzipSync(Buffer.from(JSON.stringify(metadata)), { level: 9 })
  let s = 90, w = 180, n = -90, e = -180
  for (const it of items) {
    const [la, ln] = it.id.split('_').map(Number)
    s = Math.min(s, la * g.deg); n = Math.max(n, (la + 1) * g.deg); w = Math.min(w, ln * g.deg); e = Math.max(e, (ln + 1) * g.deg)
  }
  if (!items.length) { s = w = n = e = 0 }
  const rootOffset = HEADER_BYTES, metaOffset = rootOffset + root.length, leafOffset = metaOffset + meta.length, dataOffset = leafOffset + leaves.length
  const head = header({ rootOffset, rootLength: root.length, metaOffset, metaLength: meta.length, leafOffset, leafLength: leaves.length, dataOffset, dataLength: off, count: items.length, z: g.z, s, w, n, e })
  const hash = createHash('sha256')
  const fd = openSync(path, 'w')
  let written = 0
  const put = (b) => { hash.update(b); let at = 0; while (at < b.length) at += writeSync(fd, b, at); written += b.length }
  try {
    put(head); put(root); put(meta); put(leaves)
    for (const it of items) {
      const b = it.read()
      if (b.length !== it.size) throw new Error(`square ${it.id} changed size while packing (${it.size} then ${b.length})`)
      put(b)
    }
  } finally { closeSync(fd) }
  return { bytes: written, sha256: hash.digest('hex'), squares: items.length, bounds: [w, s, e, n], leafDirectories: leafCount }
}

// ---- Reading back (the publish check) ------------------------------------------------------------------------------

function varint(b, p) {
  let out = 0, mul = 1
  for (let k = 0; k < 8; k++) { const x = b[p.i++]; out += (x & 0x7f) * mul; if (x < 0x80) return out; mul *= 128 }
  throw new Error('a number in a directory is too long')
}
export function readDirectory(gz) {
  const b = gunzipSync(gz)
  const p = { i: 0 }
  const n = varint(b, p)
  const out = []
  let id = 0
  for (let k = 0; k < n; k++) { id += varint(b, p); out.push({ tileId: id, offset: 0, length: 0, runLength: 1 }) }
  for (const e of out) e.runLength = varint(b, p)
  for (const e of out) e.length = varint(b, p)
  for (let k = 0; k < n; k++) { const x = varint(b, p); out[k].offset = x === 0 && k > 0 ? out[k - 1].offset + out[k - 1].length : x - 1 }
  return out
}

/** Every square in a packed file, as { tileId, offset, length } with offsets into the file. */
export function readIndex(path) {
  const fd = openSync(path, 'r')
  try {
    const at = (o, l) => { const b = Buffer.alloc(l); let got = 0; while (got < l) { const k = readSync(fd, b, got, l - got, o + got); if (!k) throw new Error(`short read at ${o}`); got += k } return b }
    const h = at(0, HEADER_BYTES)
    if (h.toString('latin1', 0, 7) !== 'PMTiles' || h[7] !== 3) throw new Error('not a PMTiles version 3 file')
    const u64 = (o) => h.readUInt32LE(o + 4) * 2 ** 32 + h.readUInt32LE(o)
    const hd = { rootOffset: u64(8), rootLength: u64(16), leafOffset: u64(40), dataOffset: u64(56), dataLength: u64(64), count: u64(72), z: h[100], tileType: h[99], tileCompression: h[98], size: fstatSync(fd).size }
    const out = []
    for (const e of readDirectory(at(hd.rootOffset, hd.rootLength))) {
      if (e.runLength > 0) out.push({ tileId: e.tileId, offset: hd.dataOffset + e.offset, length: e.length })
      else for (const l of readDirectory(at(hd.leafOffset + e.offset, e.length))) out.push({ tileId: l.tileId, offset: hd.dataOffset + l.offset, length: l.length })
    }
    return { header: hd, squares: out, read: null }
  } finally { closeSync(fd) }
}
