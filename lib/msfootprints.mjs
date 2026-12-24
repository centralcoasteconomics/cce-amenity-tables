// YD-391 (d), Ryan's option 1 (2026-11-02): California building footprints with estimated heights, from the Global
// ML Building Footprints dataset (github.com/microsoft/GlobalMLBuildingFootprints), as 0.01 degree tiles under
// `msbldg/`. The app reads them as a third context source beside USA Structures and OpenStreetMap, merged by
// mergeContextBuildings (app: src/main/connectors/buildingFootprints.ts).
//
// LICENCE: CDLA Permissive 2.0 since 2026-03-11 (the repository's LICENSE and README, commit ef94ee3d). It allows
// storing, deriving and redistributing; the licence text travels with redistributed data (msbldg/LICENSE.txt and
// the manifest's `licence` fields), and the credit line is printed wherever a footprint is shown. Not OpenStreetMap
// data: kept apart from the ODbL tiles, its own folder and manifest, never mixed into `bldg/`.
//
// The source is one gzipped GeoJSON-lines file per country and level-9 quadkey, listed in dataset-links.csv. Each
// feature carries only `height` (metres, estimated; -1 unknown) and `confidence` (-1 unknown); no capture date.
//
// SELF-CONTAINED (no imports), so the app can vendor this one file, the same rule as reader.mjs.

export const MSBLDG_PREFIX = 'msbldg'
export const MSBLDG_SCHEMA = 1
export const MS_FINE_DEG = 0.01
export const MS_COORD_SCALE = 1e7
/** The dataset changes a few times a year; a copy older than this is refused, never read as "no building here". */
export const MSBLDG_MAX_AGE_DAYS = 200
export const MS_LINKS_URL = 'https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv'
export const MS_CREDIT = 'Building footprints and estimated heights: Global ML Building Footprints. Available under CDLA Permissive 2.0.'
export const MS_SOURCE = 'github.com/microsoft/GlobalMLBuildingFootprints'
export const MS_LICENCE = { id: 'CDLA-Permissive-2.0', url: 'https://cdla.dev/permissive-2-0/' }
/** California, the bbox the Overture extract uses too. */
export const CA_BBOX = { s: 32.5, w: -124.5, n: 42.1, e: -114.1 }

/** The one form a release may take: YYYY-MM-DD, and a real date. It comes from a downloaded list and names a file. */
export function isMsRelease(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const t = Date.parse(s)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s
}

/** "<release>-<linksHash>", the packed file's name: a changed link list is a new file even on the same upload date. */
export function msFileId(manifest) {
  const { schema, release, linksHash } = manifest ?? {}
  if (schema !== MSBLDG_SCHEMA || !isMsRelease(release) || typeof linksHash !== 'string' || !/^[0-9a-f]{16}$/.test(linksHash)) throw new Error('msfootprints: the manifest has no release of the form YYYY-MM-DD with a 16 digit link hash')
  return `${release}-${linksHash}`
}

// ---- Quadkeys (the dataset's level-9 tiles, Web Mercator) ----------------------------------------------------

/** A quadkey's [south, west, north, east] in degrees. */
export function quadkeyBBox(qk) {
  let x = 0, y = 0
  const z = qk.length
  for (let i = 0; i < z; i++) {
    const d = Number(qk[i]), bit = 1 << (z - 1 - i)
    if (d & 1) x |= bit
    if (d & 2) y |= bit
  }
  const n = 2 ** z
  const lng = (xx) => (xx / n) * 360 - 180
  const lat = (yy) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * yy) / n))) * 180) / Math.PI
  return [lat(y + 1), lng(x), lat(y), lng(x + 1)]
}

/** The dataset-links.csv rows (Location, QuadKey, Url, Size, UploadDate) for United States tiles touching California. */
export function californiaLinks(csvText) {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim())
  const head = lines.shift().split(',').map((h) => h.trim())
  const col = (k) => head.indexOf(k)
  const [iLoc, iQk, iUrl, iSize, iDate] = ['Location', 'QuadKey', 'Url', 'Size', 'UploadDate'].map(col)
  if ([iLoc, iQk, iUrl].some((i) => i < 0)) throw new Error('msfootprints: dataset-links.csv lacks Location, QuadKey or Url')
  const out = []
  for (const l of lines) {
    const c = l.split(',')
    if (c[iLoc] !== 'UnitedStates' || !/^[0-3]+$/.test(c[iQk] ?? '')) continue
    const [s, w, n, e] = quadkeyBBox(c[iQk])
    if (n < CA_BBOX.s || s > CA_BBOX.n || e < CA_BBOX.w || w > CA_BBOX.e) continue
    if (!/^https:\/\//.test(c[iUrl] ?? '')) throw new Error(`msfootprints: tile ${c[iQk]} has no https link`)
    out.push({ quadkey: c[iQk], url: c[iUrl], size: c[iSize] ?? null, uploadDate: c[iDate] ?? null })
  }
  return out.sort((a, b) => (a.quadkey < b.quadkey ? -1 : a.quadkey > b.quadkey ? 1 : 0))
}

// ---- Tiles ---------------------------------------------------------------------------------------------------

export function msTileKey(lat, lng) {
  return `${Math.floor(lat / MS_FINE_DEG + 1e-9)}_${Math.floor(lng / MS_FINE_DEG + 1e-9)}`
}

export function msTilesForBBox(s, w, n, e) {
  const out = []
  const i0 = Math.floor(s / MS_FINE_DEG + 1e-9), i1 = Math.floor(n / MS_FINE_DEG + 1e-9)
  const j0 = Math.floor(w / MS_FINE_DEG + 1e-9), j1 = Math.floor(e / MS_FINE_DEG + 1e-9)
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) out.push(`${i}_${j}`)
  return out
}

/** [[lng, lat], ...] -> delta-encoded integers of 1e-7 degree: [x0, y0, dx1, dy1, ...] (the bldg/ encoding). */
export function msEncode(coords) {
  const out = []
  let px = 0, py = 0
  for (const [lng, lat] of coords) {
    const x = Math.round(lng * MS_COORD_SCALE), y = Math.round(lat * MS_COORD_SCALE)
    out.push(x - px, y - py)
    px = x; py = y
  }
  return out
}

export function msDecode(g) {
  const out = []
  let x = 0, y = 0
  for (let i = 0; i + 1 < g.length; i += 2) {
    x += g[i]; y += g[i + 1]
    out.push([x / MS_COORD_SCALE, y / MS_COORD_SCALE])
  }
  return out
}

const ringBBox = (ring) => {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity
  for (const [x, y] of ring) { if (y < s) s = y; if (y > n) n = y; if (x < w) w = x; if (x > e) e = x }
  return [s, w, n, e]
}

/**
 * Builds msbldg/<tile>.json.gz from the source's GeoJSON lines. A building goes in the tile of its bounding box's
 * middle; the reader pads its search by MS_PAD_DEG so a building straddling a tile edge is still found. Records:
 * { i, g, h?, c? }: a stable id (quadkey and line number), the outer ring, height in metres (one decimal, left out
 * when unknown) and confidence (left out when unknown).
 */
export class MsFootprintTiler {
  constructor() {
    this.tiles = new Map()
    this.kept = 0
    this.withHeight = 0
    this.dropped = { geometry: 0, outside: 0 }
  }

  /** One GeoJSON feature line of quadkey `qk`, line number `n`. */
  add(feature, qk, n) {
    const g = feature?.geometry
    const ring = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null
    if (!Array.isArray(ring) || ring.length < 4 || !ring.every((p) => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]))) { this.dropped.geometry++; return }
    const [s, w, nn, e] = ringBBox(ring)
    const lat = (s + nn) / 2, lng = (w + e) / 2
    if (lat < CA_BBOX.s || lat > CA_BBOX.n || lng < CA_BBOX.w || lng > CA_BBOX.e) { this.dropped.outside++; return }
    const h = Number(feature.properties?.height), c = Number(feature.properties?.confidence)
    const rec = { i: `${qk}-${n}`, g: msEncode(ring), ...(h > 0 ? { h: Math.round(h * 10) / 10 } : {}), ...(c >= 0 ? { c: Math.round(c * 1000) / 1000 } : {}) }
    if (rec.h !== undefined) this.withHeight++
    const id = msTileKey(lat, lng)
    let t = this.tiles.get(id)
    if (!t) this.tiles.set(id, (t = []))
    // Held as JSON text, not objects: about 11.5 million California buildings must fit the runner's heap.
    t.push([rec.i, JSON.stringify(rec)])
    this.kept++
  }

  /**
   * Each tile as [path, JSON text], one at a time; records sorted by id, so an unchanged tile is byte-identical
   * from build to build. The caller gzips and writes (build-msfootprints.mjs), so this stays pure.
   */
  *tileTexts(release) {
    for (const id of [...this.tiles.keys()].sort()) {
      const recs = this.tiles.get(id).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      yield [`${MSBLDG_PREFIX}/${id}.json.gz`, `{"schema":${MSBLDG_SCHEMA},"tile":${JSON.stringify(id)},"release":${JSON.stringify(release)},"buildings":[${recs.map((r) => r[1]).join(',')}]}`]
    }
  }

  manifest(release, builtOn, linksHash, bytes) {
    return {
      schema: MSBLDG_SCHEMA, release, builtOn, linksHash, credit: MS_CREDIT, licence: MS_LICENCE,
      source: MS_SOURCE, kept: this.kept, withHeight: this.withHeight,
      dropped: this.dropped, tiles: this.tiles.size, bytes,
      note: 'Not OpenStreetMap data; no ODbL obligation. CDLA Permissive 2.0: keep LICENSE.txt with any copy of these tiles and print the credit wherever a footprint or height is shown. Heights are estimates from imagery, in metres.'
    }
  }
}

// ---- Reader --------------------------------------------------------------------------------------------------

/** How far past the box the reader looks for tiles, so a building whose middle is in the next tile is found. */
export const MS_PAD_DEG = 0.0015

async function gunzipText(bytes) {
  if (typeof DecompressionStream !== 'undefined') {
    const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    return await new Response(s).text()
  }
  const { gunzipSync } = await import('node:zlib')
  return gunzipSync(bytes).toString('utf8')
}

/**
 * createFootprintReader({ baseUrl, fetch?, now?, maxAgeDays?, loadTile?, loadManifest? }).queryBox(s, w, n, e)
 * resolves to { buildings: [{ id, ring, heightM, confidence }], release, credit, licence }, every building whose
 * bounding box touches the box. REFUSES (throws) when the build has no msbldg layer or the copy is too old, so a
 * missing layer is never read as "no buildings here".
 */
export function createFootprintReader(opts = {}) {
  const baseUrl = String(opts.baseUrl ?? '').replace(/\/$/, '')
  const doFetch = opts.fetch ?? ((u) => fetch(u))
  const now = opts.now ?? (() => Date.now())
  const maxAgeDays = opts.maxAgeDays ?? MSBLDG_MAX_AGE_DAYS
  const cache = new Map()
  const cacheMax = opts.cacheTiles ?? 128
  let manifestP = null

  function manifest() {
    if (opts.loadManifest) return opts.loadManifest()
    if (!manifestP) {
      manifestP = (async () => {
        const res = await doFetch(`${baseUrl}/${MSBLDG_PREFIX}/manifest.json`)
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`footprint tiles: HTTP ${res.status} for manifest.json`)
        return res.json()
      })()
      manifestP.catch(() => { manifestP = null })
    }
    return manifestP
  }

  function tile(id) {
    if (cache.has(id)) return cache.get(id)
    const p = (async () => {
      let raw
      if (opts.loadTile) raw = await opts.loadTile(id)
      else {
        const res = await doFetch(`${baseUrl}/${MSBLDG_PREFIX}/${id}.json.gz`)
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`footprint tiles: HTTP ${res.status} for tile ${id}`)
        raw = new Uint8Array(await res.arrayBuffer())
      }
      if (raw == null) return null
      const t = JSON.parse(await gunzipText(raw))
      if (t.schema !== MSBLDG_SCHEMA) throw new Error(`footprint tiles: tile ${id} has schema ${t.schema}, this reader reads ${MSBLDG_SCHEMA}`)
      return t
    })()
    cache.set(id, p)
    p.catch(() => cache.delete(id))
    while (cache.size > cacheMax) cache.delete(cache.keys().next().value)
    return p
  }

  async function queryBox(s, w, n, e) {
    const m = await manifest()
    if (!m || m.schema !== MSBLDG_SCHEMA || !m.builtOn) throw new Error('footprint tiles: this build does not carry the footprint layer')
    const ageDays = (now() - Date.parse(m.builtOn)) / 86400000
    if (!(ageDays <= maxAgeDays)) throw new Error(`footprint tiles: the copy is ${Math.round(ageDays)} days old (release ${m.release}), limit ${maxAgeDays}`)
    const ids = msTilesForBBox(s - MS_PAD_DEG, w - MS_PAD_DEG, n + MS_PAD_DEG, e + MS_PAD_DEG)
    const tiles = await Promise.all(ids.map(tile))
    const buildings = []
    for (const t of tiles) for (const r of t?.buildings ?? []) {
      const ring = msDecode(r.g)
      const [bs, bw, bn, be] = ringBBox(ring)
      if (bn < s || bs > n || be < w || bw > e) continue
      buildings.push({ id: r.i, ring, heightM: r.h ?? null, confidence: r.c ?? null })
    }
    buildings.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return { buildings, release: m.release, credit: m.credit ?? MS_CREDIT, licence: m.licence ?? MS_LICENCE }
  }

  return { queryBox }
}
