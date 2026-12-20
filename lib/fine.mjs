// The fine layers (phase 2): site lines and building footprints in 0.01 degree tiles.
//
// These are dense (the state has millions of footways, service drives and buildings), so unlike
// the coarse Tiler nothing is held in memory for the whole state: each feature is serialised
// once and appended to a per-tile spool file under the work directory, flushed in batches, and
// the spool files are turned into sorted, gzipped tiles at the end (writeTiles).
//
// Geometry rules, chosen to match what Overpass `out tags geom` returns to the app:
//   - A line way of at most PIECE_MAX_NODES nodes is stored WHOLE in every tile one of its
//     segments touches (as the barriers are).
//   - A longer way (a rail line, a long trail) is stored as pieces: in each tile, every run of
//     consecutive segments touching that tile, with the index of its first node. Neighbouring
//     tiles share the segment that crosses between them, so the reader joins the pieces it reads
//     back into one run by node index. This keeps a 100 km rail line from being copied whole
//     into a hundred tiles.
//   - A building way is stored whole in every tile its bounding box touches; a building relation
//     is stored with every member way's geometry and role (outer, inner), as `out geom` sends it.
//   - Coordinates are integers of 1e-7 degree, delta-encoded (reader.mjs encodeCoords), which is
//     OSM's own precision, so nothing is rounded away and the tiles compress well.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { matchesFine, keepFineTags, fineCategories } from './tags.mjs'
import { fineTileKey, fineTilesForBBox, encodeCoords, FINE_PREFIX, SCHEMA, ATTRIBUTION } from '../reader.mjs'

export const PIECE_MAX_NODES = 128
export const FINE_LAYERS = ['lines', 'buildings']
const FLUSH_BYTES = 64 * 1024 * 1024

function segTiles(g, i) {
  const [x1, y1] = g[i], [x2, y2] = g[i + 1]
  return fineTilesForBBox(Math.min(y1, y2), Math.min(x1, x2), Math.max(y1, y2), Math.max(x1, x2))
}

function boxOf(coords) {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity
  for (const [x, y] of coords) { if (y < s) s = y; if (y > n) n = y; if (x < w) w = x; if (x > e) e = x }
  return [s, w, n, e]
}

export class FineTiler {
  /**
   * @param {string} spoolDir an empty work directory (removed and recreated)
   * @param {string[]} layers the fine layers this build carries; a layer left out is never written or listed
   */
  constructor(spoolDir, layers = FINE_LAYERS) {
    this.spoolDir = spoolDir
    this.layers = layers
    rmSync(spoolDir, { recursive: true, force: true })
    for (const L of FINE_LAYERS) mkdirSync(join(spoolDir, L), { recursive: true })
    this.buf = { lines: new Map(), buildings: new Map() }
    this.buffered = 0
    this.totals = Object.fromEntries(layers.map((L) => [L, 0]))
    this.categories = {}
    // Geometry of the ways that are neither lines nor buildings: in the filtered extract they are
    // there only as members of building relations (osmium keeps referenced objects). A building
    // way that is also a member of a building relation is rare; its ring is then missing from the
    // relation (it is still its own footprint) and counted in skipped.memberMissing.
    this.memberGeom = new Map()
    this.skipped = { noLocation: 0, memberMissing: 0, relationNoMembers: 0 }
  }

  _put(layer, line, tileIds) {
    const m = this.buf[layer]
    for (const id of tileIds) {
      let a = m.get(id)
      if (!a) m.set(id, (a = []))
      a.push(line)
      this.buffered += line.length + 1
    }
    if (this.buffered > FLUSH_BYTES) this.flush()
  }

  _count(layer, type, tags) {
    this.totals[layer]++
    for (const c of fineCategories(layer, type, tags)) this.categories[`${layer}:${c}`] = (this.categories[`${layer}:${c}`] ?? 0) + 1
  }

  flush() {
    for (const L of FINE_LAYERS) {
      for (const [id, lines] of this.buf[L]) appendFileSync(join(this.spoolDir, L, `${id}.jsonl`), lines.join('\n') + '\n')
      this.buf[L].clear()
    }
    this.buffered = 0
  }

  /** Feed one parsed OPL object (lib/opl.mjs). Objects arrive nodes, then ways, then relations. */
  add(obj) {
    if (!obj) return
    if (obj.t === 'n') {
      if (!this.layers.includes('lines') || !matchesFine('lines', 'n', obj.tags)) return
      if (obj.lat == null || obj.lng == null) { this.skipped.noLocation++; return }
      this._put('lines', JSON.stringify({ t: 'n', id: obj.id, lat: obj.lat, lng: obj.lng, tags: keepFineTags('lines', obj.tags, 'n') }), [fineTileKey(obj.lat, obj.lng)])
      this._count('lines', 'n', obj.tags)
      return
    }
    if (obj.t === 'w') {
      const g = (obj.nodes ?? []).filter((p) => p.lat != null && p.lng != null).map((p) => [p.lng, p.lat])
      const isLine = this.layers.includes('lines') && matchesFine('lines', 'w', obj.tags)
      const isBldg = this.layers.includes('buildings') && matchesFine('buildings', 'w', obj.tags)
      if (!isLine && !isBldg) {
        if (g.length >= 2 && this.layers.includes('buildings')) this.memberGeom.set(obj.id, encodeCoords(g))
        return
      }
      if (!g.length) { this.skipped.noLocation++; return }
      if (isLine) this._addLine(obj, g)
      if (isBldg) {
        const [s, w, n, e] = boxOf(g)
        this._put('buildings', JSON.stringify({ t: 'w', id: obj.id, g: encodeCoords(g), tags: keepFineTags('buildings', obj.tags) }), fineTilesForBBox(s, w, n, e))
        this._count('buildings', 'w', obj.tags)
      }
      return
    }
    if (obj.t === 'r') {
      if (!this.layers.includes('buildings') || !matchesFine('buildings', 'r', obj.tags)) return
      const m = []
      let all = []
      for (const mem of obj.members ?? []) {
        if (mem.t !== 'w') continue
        const g = this.memberGeom.get(mem.id)
        if (!g) { this.skipped.memberMissing++; continue }
        m.push([mem.role, g])
        all = all.concat(decode(g))
      }
      if (!m.length) { this.skipped.relationNoMembers++; return }
      const [s, w, n, e] = boxOf(all)
      this._put('buildings', JSON.stringify({ t: 'r', id: obj.id, m, tags: keepFineTags('buildings', obj.tags) }), fineTilesForBBox(s, w, n, e))
      this._count('buildings', 'r', obj.tags)
    }
  }

  _addLine(obj, g) {
    const tags = keepFineTags('lines', obj.tags)
    const n = g.length
    if (n === 1) {
      this._put('lines', JSON.stringify({ t: 'w', id: obj.id, s: 0, n, g: encodeCoords(g), tags }), [fineTileKey(g[0][1], g[0][0])])
    } else if (n <= PIECE_MAX_NODES) {
      const tiles = new Set()
      for (let i = 0; i + 1 < n; i++) for (const id of segTiles(g, i)) tiles.add(id)
      this._put('lines', JSON.stringify({ t: 'w', id: obj.id, s: 0, n, g: encodeCoords(g), tags }), [...tiles])
    } else {
      // Runs of consecutive segments per tile: tile id -> [[firstSeg, lastSeg], ...]
      const runs = new Map()
      for (let i = 0; i + 1 < n; i++) {
        for (const id of segTiles(g, i)) {
          let r = runs.get(id)
          if (!r) runs.set(id, (r = []))
          const last = r[r.length - 1]
          if (last && last[1] === i - 1) last[1] = i
          else r.push([i, i])
        }
      }
      for (const [id, rs] of runs) {
        for (const [a, b] of rs) {
          this._put('lines', JSON.stringify({ t: 'w', id: obj.id, s: a, n, g: encodeCoords(g.slice(a, b + 2)), tags }), [id])
        }
      }
    }
    this._count('lines', 'w', obj.tags)
  }

  /**
   * Turn the spool into tiles: out/<prefix>/<id>.json.gz, features sorted (type, id, piece
   * start) and gzipped with no name and a zero mtime, so an unchanged tile is byte-identical.
   * @returns per layer { tiles, bytes, rawBytes, largest: [id, bytes] }
   */
  writeTiles(outDir, osmTimestamp) {
    this.flush()
    const stats = {}
    const ord = { w: 0, r: 1 }
    for (const L of this.layers) {
      const dir = join(outDir, FINE_PREFIX[L])
      mkdirSync(dir, { recursive: true })
      let tiles = 0, bytes = 0, rawBytes = 0
      let largest = [null, 0]
      const spool = join(this.spoolDir, L)
      // Features per 0.1 degree square, for the per square guard (lib/guards.mjs checkSquares).
      const squares = {}
      const files = existsSync(spool) ? readdirSync(spool).filter((f) => f.endsWith('.jsonl')).sort() : []
      for (const f of files) {
        const id = f.slice(0, -6)
        const seen = new Set()
        const feats = [], nodes = []
        for (const line of readFileSync(join(spool, f), 'utf8').split('\n')) {
          if (!line) continue
          const x = JSON.parse(line)
          const k = `${x.t}${x.id}:${x.s ?? 0}`
          if (seen.has(k)) continue
          seen.add(k)
          if (x.t === 'n') nodes.push(x)
          else feats.push(x)
        }
        feats.sort((a, b) => ord[a.t] - ord[b.t] || a.id - b.id || (a.s ?? 0) - (b.s ?? 0))
        nodes.sort((a, b) => a.id - b.id)
        // `nodes` is its own list, so a reader that knows only ways never sees a point among them.
        const json = JSON.stringify({ schema: SCHEMA, tile: id, layer: L, osmTimestamp, attribution: ATTRIBUTION, features: feats, ...(nodes.length ? { nodes } : {}) })
        const gz = gzipSync(json, { level: 9 })
        writeFileSync(join(dir, `${id}.json.gz`), gz)
        const sq = id.split('_').map((v) => Math.floor(Number(v) / 10)).join('_')
        squares[sq] = (squares[sq] ?? 0) + feats.length + nodes.length
        tiles++; bytes += gz.length; rawBytes += json.length
        if (gz.length > largest[1]) largest = [id, gz.length]
      }
      stats[L] = { tiles, bytes, rawBytes, largest, squares }
    }
    return stats
  }
}

function decode(g) {
  const out = []
  let x = 0, y = 0
  for (let i = 0; i + 1 < g.length; i += 2) { x += g[i]; y += g[i + 1]; out.push([x / 1e7, y / 1e7]) }
  return out
}
