// cce-amenity-tables reader. Self-contained (no imports), so the app can vendor this one file.
//
// It answers the three OpenStreetMap questions the app sends to Overpass today, from the weekly
// California tiles, in the SAME element shape Overpass returns. The app keeps every line of its
// own classification (classifyAmenity, exclusionFor, toBarrier...), so the records it builds are
// unchanged; only the source of the elements moves:
//
//   amenitiesOsm.ts   runQuery(AMENITY_QUERY(lat, lng, RADIUS_M))  ->  tiles.query('pois', lat, lng, RADIUS_M)
//                     runQuery(BARRIER_QUERY(lat, lng, RADIUS_M))  ->  tiles.query('barriers', lat, lng, RADIUS_M)
//   infrastructure.ts substations(): the Overpass POST            ->  tiles.query('substations', lat, lng, m)
//
// `query` resolves to { elements, vintage, osmTimestamps, tiles, missing }. `elements` is what
// `(JSON.parse(text) as OverpassResponse).elements` was. Cite the vintage on every fact:
// sourceLabel(vintage) gives "OpenStreetMap (OSM extract of 2026-10-19)".
//
// Phase 2 (2026-10-23): two more questions, by bounding box, from the fine 0.01 degree tiles:
//
//   siteLines.ts          overpassServiceQuery(box)  ->  tiles.queryBox('lines', s, w, n, e)
//   buildingFootprints.ts overpassQuery(box)         ->  tiles.queryBox('buildings', s, w, n, e)
//
// `queryBox` resolves to the same { elements, vintage, ... } with `out tags geom` elements. It
// REFUSES (throws) when the build does not list the layer in manifest.json or the layer is older
// than `maxAgeDays` (21 by default), so a missing layer is never read as "nothing here".
//
// Data: (c) OpenStreetMap contributors, ODbL 1.0. See ATTRIBUTION.md.

export const TILE_DEG = 0.1
// DATA-OPEN-PLACES step 2: the Overture Maps Places name layer (lib/overture.mjs), its own folder and manifest.
export const NAMES_PREFIX = 'names'
export const NAMES_SCHEMA = 1
/** Overture publishes monthly; a copy older than this is refused, never read as "no name here". */
export const NAMES_MAX_AGE_DAYS = 75
/** Fine tiles (lines, buildings): hundredths of a degree, about 1.1 km by 0.9 km in California. */
export const FINE_DEG = 0.01
/** Where each fine layer's tiles live under the base URL. */
export const FINE_PREFIX = { lines: 'lines', buildings: 'bldg' }
/** Coordinates in fine tiles are integers of 1e-7 degree (OSM's own precision), delta-encoded. */
export const COORD_SCALE = 1e7
export const FINE_MAX_AGE_DAYS = 21
export const SCHEMA = 1
export const ATTRIBUTION = '© OpenStreetMap contributors, ODbL'
export const DEFAULT_BASE_URL = 'https://raw.githubusercontent.com/centralcoasteconomics/cce-amenity-tables/data'
const EARTH_M = 6371008.8
const RAD = Math.PI / 180

/** Tile id for a point: integer tenths of a degree, "<floor(lat*10)>_<floor(lng*10)>". */
export function tileKey(lat, lng) {
  return `${Math.floor(lat / TILE_DEG + 1e-9)}_${Math.floor(lng / TILE_DEG + 1e-9)}`
}

/** Every tile id a [south, west, north, east] box overlaps. */
export function tilesForBBox(s, w, n, e) {
  const out = []
  const i0 = Math.floor(s / TILE_DEG + 1e-9), i1 = Math.floor(n / TILE_DEG + 1e-9)
  const j0 = Math.floor(w / TILE_DEG + 1e-9), j1 = Math.floor(e / TILE_DEG + 1e-9)
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) out.push(`${i}_${j}`)
  return out
}

/** Fine tile id for a point: "<floor(lat*100)>_<floor(lng*100)>". */
export function fineTileKey(lat, lng) {
  return `${Math.floor(lat / FINE_DEG + 1e-9)}_${Math.floor(lng / FINE_DEG + 1e-9)}`
}

/** Every fine tile id a [south, west, north, east] box overlaps. */
export function fineTilesForBBox(s, w, n, e) {
  const out = []
  const i0 = Math.floor(s / FINE_DEG + 1e-9), i1 = Math.floor(n / FINE_DEG + 1e-9)
  const j0 = Math.floor(w / FINE_DEG + 1e-9), j1 = Math.floor(e / FINE_DEG + 1e-9)
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) out.push(`${i}_${j}`)
  return out
}

/** [[lng, lat], ...] -> the delta-encoded integer list a fine tile stores: [x0, y0, dx1, dy1, ...]. */
export function encodeCoords(coords) {
  const out = []
  let px = 0, py = 0
  for (const [lng, lat] of coords) {
    const x = Math.round(lng * COORD_SCALE), y = Math.round(lat * COORD_SCALE)
    out.push(x - px, y - py)
    px = x; py = y
  }
  return out
}

/** The inverse of encodeCoords: [[lng, lat], ...]. */
export function decodeCoords(g) {
  const out = []
  let x = 0, y = 0
  for (let i = 0; i + 1 < g.length; i += 2) {
    x += g[i]; y += g[i + 1]
    out.push([x / COORD_SCALE, y / COORD_SCALE])
  }
  return out
}

/** True when segment a-b ([lng, lat]) touches the box [s, w, n, e] (Overpass's bbox rule for ways). */
export function segmentTouchesBox(a, b, s, w, n, e) {
  const inside = (p) => p[0] >= w && p[0] <= e && p[1] >= s && p[1] <= n
  if (inside(a) || inside(b)) return true
  if (Math.max(a[0], b[0]) < w || Math.min(a[0], b[0]) > e || Math.max(a[1], b[1]) < s || Math.min(a[1], b[1]) > n) return false
  // Liang-Barsky clip of the segment against the box.
  let t0 = 0, t1 = 1
  const dx = b[0] - a[0], dy = b[1] - a[1]
  for (const [p, q] of [[-dx, a[0] - w], [dx, e - a[0]], [-dy, a[1] - s], [dy, n - a[1]]]) {
    if (p === 0) { if (q < 0) return false; continue }
    const r = q / p
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r } else { if (r < t0) return false; if (r < t1) t1 = r }
  }
  return t0 <= t1
}

function lineTouchesBox(coords, s, w, n, e) {
  if (coords.length === 1) return segmentTouchesBox(coords[0], coords[0], s, w, n, e)
  for (let i = 0; i + 1 < coords.length; i++) if (segmentTouchesBox(coords[i], coords[i + 1], s, w, n, e)) return true
  return false
}

function boxOfCoords(coords) {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity
  for (const [x, y] of coords) { if (y < s) s = y; if (y > n) n = y; if (x < w) w = x; if (x > e) e = x }
  return [s, w, n, e]
}

/** The box (degrees) that holds a circle of `radiusM` metres around a point, with a small margin. */
export function radiusBBox(lat, lng, radiusM) {
  const dLat = (radiusM / EARTH_M) / RAD * 1.001
  const dLng = dLat / Math.max(0.01, Math.cos(lat * RAD))
  return [lat - dLat, lng - dLng, lat + dLat, lng + dLng]
}

export function tilesForRadius(lat, lng, radiusM) {
  return tilesForBBox(...radiusBBox(lat, lng, radiusM))
}

/** Great-circle distance in metres. */
export function haversineM(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * RAD, dLng = (lng2 - lng1) * RAD
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)))
}

/** Distance (m) from a point to a lat/lng box: 0 inside, else to the nearest point of the box. */
export function bboxDistanceM(lat, lng, [s, w, n, e]) {
  return haversineM(lat, lng, Math.min(n, Math.max(s, lat)), Math.min(e, Math.max(w, lng)))
}

/** Distance (m) from a point to a polyline of [lng, lat] pairs (local plane around the point). */
export function lineDistanceM(lat, lng, coords) {
  const kx = Math.cos(lat * RAD) * RAD * EARTH_M, ky = RAD * EARTH_M
  let best = Infinity
  for (let i = 0; i < coords.length; i++) {
    const ax = (coords[i][0] - lng) * kx, ay = (coords[i][1] - lat) * ky
    if (coords.length === 1) return Math.hypot(ax, ay)
    if (i === coords.length - 1) break
    const bx = (coords[i + 1][0] - lng) * kx, by = (coords[i + 1][1] - lat) * ky
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy
    const t = L > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy))
  }
  return best
}

const TYPE = { n: 'node', w: 'way', r: 'relation' }

/**
 * One tile record as an Overpass element.
 *   pois / substations (`out center tags`): node -> { type, id, lat, lon, tags };
 *     way / relation -> { type, id, center: { lat, lon }, bounds, tags }. `bounds` is extra
 *     (Overpass `out bb` names) and harmless to the app, which never reads it.
 *   barriers (`out geom`): { type: 'way', id, geometry: [{ lat, lon }], tags }.
 */
export function toOverpassElement(layer, f) {
  const type = TYPE[f.t]
  if (layer === 'barriers') return { type, id: f.id, geometry: f.g.map(([lon, lat]) => ({ lat, lon })), tags: { ...f.tags } }
  if (f.t === 'n') return { type, id: f.id, lat: f.lat, lon: f.lng, tags: { ...f.tags } }
  const [s, w, n, e] = f.bbox
  return { type, id: f.id, center: { lat: f.lat, lon: f.lng }, bounds: { minlat: s, minlon: w, maxlat: n, maxlon: e }, tags: { ...f.tags } }
}

/** True when a tile feature falls within `radiusM` of the point, by the rule Overpass `around` uses. */
export function withinRadius(layer, f, lat, lng, radiusM) {
  if (layer === 'barriers') return lineDistanceM(lat, lng, f.g) <= radiusM
  if (f.t === 'n') return haversineM(lat, lng, f.lat, f.lng) <= radiusM
  // Ways and relations: Overpass measures to the geometry; the tiles keep its bounding box, which
  // can only be nearer, so this admits every feature Overpass would and, rarely, a large area
  // whose box (not outline) reaches the circle. The app's distances use the center either way.
  return bboxDistanceM(lat, lng, f.bbox) <= radiusM
}

/** "2026-10-19T20:21:03Z" -> "OpenStreetMap (OSM extract of 2026-10-19)". */
export function sourceLabel(vintage) {
  return `OpenStreetMap (OSM extract of ${String(vintage ?? 'unknown date').slice(0, 10)})`
}

async function gunzipToText(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  // Already plain JSON (a server or test that decompressed it): starts with "{".
  if (bytes[0] === 0x7b) return new TextDecoder().decode(bytes)
  const ds = new DecompressionStream('gzip')
  const stream = new Blob([bytes]).stream().pipeThrough(ds)
  return await new Response(stream).text()
}

/**
 * @param {object} [opts]
 * @param {string} [opts.baseUrl] where `tiles/<id>.json.gz` and `manifest.json` live
 * @param {typeof fetch} [opts.fetch]
 * @param {(id: string) => Promise<Uint8Array|null>} [opts.loadTile] read a tile yourself (null = no such tile)
 * @param {number} [opts.cacheTiles] tiles kept in memory (default 64)
 */
export function createReader(opts = {}) {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
  const doFetch = opts.fetch ?? globalThis.fetch
  const cacheMax = opts.cacheTiles ?? 64
  const cache = new Map()
  let manifestP = null

  async function loadRaw(id) {
    if (opts.loadTile) return opts.loadTile(id)
    const res = await doFetch(`${baseUrl}/tiles/${id}.json.gz`)
    // No file = no features in that tenth of a degree (ocean, desert); the build writes a tile
    // only when it has something. Any other status is a failure, never an empty answer.
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`amenity tiles: HTTP ${res.status} for tile ${id}`)
    return new Uint8Array(await res.arrayBuffer())
  }

  async function tile(id) {
    if (cache.has(id)) {
      const t = cache.get(id)
      cache.delete(id); cache.set(id, t)
      return t
    }
    const p = (async () => {
      const raw = await loadRaw(id)
      if (raw == null) return null
      const t = JSON.parse(await gunzipToText(raw))
      if (t.schema !== SCHEMA) throw new Error(`amenity tiles: tile ${id} has schema ${t.schema}, this reader reads ${SCHEMA}`)
      return t
    })()
    cache.set(id, p)
    p.catch(() => cache.delete(id))
    while (cache.size > cacheMax) cache.delete(cache.keys().next().value)
    return p
  }

  async function manifest() {
    if (!manifestP) {
      manifestP = (async () => {
        const res = await doFetch(`${baseUrl}/manifest.json`)
        if (!res.ok) throw new Error(`amenity tiles: HTTP ${res.status} for manifest.json`)
        return res.json()
      })()
      manifestP.catch(() => { manifestP = null })
    }
    return manifestP
  }

  /**
   * Overpass-shaped elements of one layer within `radiusM` metres of the point.
   * @param {'pois'|'barriers'|'substations'} layer
   */
  async function query(layer, lat, lng, radiusM) {
    if (!['pois', 'barriers', 'substations'].includes(layer)) throw new Error(`amenity tiles: unknown layer ${layer}`)
    const ids = tilesForRadius(lat, lng, radiusM)
    const tiles = await Promise.all(ids.map(tile))
    const seen = new Set()
    const elements = []
    const stamps = new Set()
    const missing = []
    tiles.forEach((t, i) => {
      if (!t) { missing.push(ids[i]); return }
      if (t.osmTimestamp) stamps.add(t.osmTimestamp)
      for (const f of t[layer] ?? []) {
        const k = f.t + f.id
        if (seen.has(k)) continue // a large feature is stored in every tile it touches
        if (!withinRadius(layer, f, lat, lng, radiusM)) continue
        seen.add(k)
        elements.push(toOverpassElement(layer, f))
      }
    })
    // Overpass prints nodes, then ways, then relations, each by id. Keep that order: the app sorts
    // by distance with a stable sort, so equal distances keep this order in both sources.
    const ord = { node: 0, way: 1, relation: 2 }
    elements.sort((a, b) => ord[a.type] - ord[b.type] || a.id - b.id)
    let osmTimestamps = [...stamps].sort()
    if (!osmTimestamps.length) {
      const m = await manifest().catch(() => null)
      if (m?.osmTimestamp) osmTimestamps = [m.osmTimestamp]
    }
    // Two vintages can meet for a few minutes while a new build propagates; cite the older.
    return { elements, vintage: osmTimestamps[0] ?? null, osmTimestamps, tiles: ids, missing }
  }

  // ---- Fine layers -----------------------------------------------------------------------

  const fineCache = new Map()
  const fineMax = opts.cacheFineTiles ?? 256
  const maxAgeDays = opts.maxAgeDays ?? FINE_MAX_AGE_DAYS
  const now = opts.now ?? (() => Date.now())

  async function loadFineRaw(layer, id) {
    if (opts.loadFineTile) return opts.loadFineTile(layer, id)
    const res = await doFetch(`${baseUrl}/${FINE_PREFIX[layer]}/${id}.json.gz`)
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`${layer} tiles: HTTP ${res.status} for tile ${id}`)
    return new Uint8Array(await res.arrayBuffer())
  }

  function fineTile(layer, id) {
    const key = `${layer}/${id}`
    if (fineCache.has(key)) {
      const t = fineCache.get(key)
      fineCache.delete(key); fineCache.set(key, t)
      return t
    }
    const p = (async () => {
      const raw = await loadFineRaw(layer, id)
      if (raw == null) return null
      const t = JSON.parse(await gunzipToText(raw))
      if (t.schema !== SCHEMA) throw new Error(`${layer} tiles: tile ${id} has schema ${t.schema}, this reader reads ${SCHEMA}`)
      return t
    })()
    fineCache.set(key, p)
    p.catch(() => fineCache.delete(key))
    while (fineCache.size > fineMax) fineCache.delete(fineCache.keys().next().value)
    return p
  }

  /** The manifest entry of a fine layer, or a refusal: a build without it must never read as empty. */
  async function fineLayerInfo(layer) {
    // The layer asked for is passed (2026-12-22, the app's packed reader answers one layer at a time); older loaders ignore it.
    const m = opts.loadManifest ? await opts.loadManifest(layer) : await manifest()
    const info = m?.layers?.[layer]
    if (!info || !info.osmTimestamp) throw new Error(`${layer} tiles: this build does not carry the ${layer} layer`)
    const ageDays = (now() - Date.parse(info.osmTimestamp)) / 86400000
    if (!(ageDays <= maxAgeDays)) throw new Error(`${layer} tiles: the copy is ${Math.round(ageDays)} days old (OSM extract of ${info.osmTimestamp.slice(0, 10)}), limit ${maxAgeDays}`)
    return info
  }

  /**
   * Overpass `out tags geom` elements of a fine layer touching the box [s, w, n, e].
   *   lines: a way is returned when one of its segments touches the box (Overpass's own rule).
   *     A long way is stored in pieces; the pieces read are joined back by node index, so a
   *     way that leaves and re-enters the tiles read comes back as more than one element with
   *     the same id (Overpass would send it once, whole). Callers that key on the id must
   *     tell them apart.
   *   buildings: a way or relation is returned when its bounding box touches the box. That can
   *     admit a footprint whose box, not outline, reaches it (never fewer than Overpass); the
   *     app clips every footprint to the parcel or measures its distance anyway.
   * @param {'lines'|'buildings'} layer
   */
  async function queryBox(layer, s, w, n, e) {
    if (!FINE_PREFIX[layer]) throw new Error(`amenity tiles: unknown fine layer ${layer}`)
    const info = await fineLayerInfo(layer)
    const ids = fineTilesForBBox(s, w, n, e)
    const tiles = await Promise.all(ids.map((id) => fineTile(layer, id)))
    const stamps = new Set()
    const missing = []
    const elements = []
    if (layer === 'lines') {
      const byWay = new Map()
      const points = new Map()
      tiles.forEach((t, i) => {
        if (!t) { missing.push(ids[i]); return }
        if (t.osmTimestamp) stamps.add(t.osmTimestamp)
        for (const f of t.features ?? []) {
          let w0 = byWay.get(f.id)
          if (!w0) byWay.set(f.id, (w0 = { tags: f.tags, pieces: new Map() }))
          if (!w0.pieces.has(f.s)) w0.pieces.set(f.s, decodeCoords(f.g))
        }
        // Curb ramps (kerb nodes), kept beside the ways since 2026-12-19.
        for (const f of t.nodes ?? []) if (f.lat >= s && f.lat <= n && f.lng >= w && f.lng <= e) points.set(f.id, f)
      })
      for (const id of [...points.keys()].sort((a, b) => a - b)) { const f = points.get(id); elements.push({ type: 'node', id, lat: f.lat, lon: f.lng, tags: { ...f.tags } }) }
      for (const id of [...byWay.keys()].sort((a, b) => a - b)) {
        const wy = byWay.get(id)
        const pieces = [...wy.pieces].sort((a, b) => a[0] - b[0])
        const runs = []
        for (const [start, coords] of pieces) {
          const last = runs[runs.length - 1]
          const lastEnd = last ? last.start + last.coords.length - 1 : -2
          if (last && start <= lastEnd) {
            const extra = coords.slice(lastEnd - start + 1)
            if (extra.length) last.coords = last.coords.concat(extra)
          } else runs.push({ start, coords: coords.slice() })
        }
        for (const r of runs) {
          if (r.coords.length < 1 || !lineTouchesBox(r.coords, s, w, n, e)) continue
          elements.push({ type: 'way', id, geometry: r.coords.map(([lon, lat]) => ({ lat, lon })), tags: { ...wy.tags } })
        }
      }
    } else {
      const seen = new Set()
      const ways = [], rels = []
      tiles.forEach((t, i) => {
        if (!t) { missing.push(ids[i]); return }
        if (t.osmTimestamp) stamps.add(t.osmTimestamp)
        for (const f of t.features ?? []) {
          const k = f.t + f.id
          if (seen.has(k)) continue
          seen.add(k)
          if (f.t === 'w') {
            const c = decodeCoords(f.g)
            const [bs, bw, bn, be] = boxOfCoords(c)
            if (bn < s || bs > n || be < w || bw > e) continue
            ways.push({ type: 'way', id: f.id, geometry: c.map(([lon, lat]) => ({ lat, lon })), tags: { ...f.tags } })
          } else {
            const members = f.m.map(([role, g]) => ({ type: 'way', role, geometry: decodeCoords(g).map(([lon, lat]) => ({ lat, lon })) }))
            const all = members.flatMap((m) => m.geometry.map((p) => [p.lon, p.lat]))
            if (!all.length) continue
            const [bs, bw, bn, be] = boxOfCoords(all)
            if (bn < s || bs > n || be < w || bw > e) continue
            rels.push({ type: 'relation', id: f.id, members, tags: { ...f.tags } })
          }
        }
      })
      ways.sort((a, b) => a.id - b.id); rels.sort((a, b) => a.id - b.id)
      elements.push(...ways, ...rels)
    }
    let osmTimestamps = [...stamps].sort()
    if (!osmTimestamps.length) osmTimestamps = [info.osmTimestamp]
    return { elements, vintage: osmTimestamps[0] ?? null, osmTimestamps, tiles: ids, missing }
  }

  // ---- The Overture name layer -------------------------------------------------------------

  let namesManifestP = null
  async function namesManifest() {
    if (opts.loadNamesManifest) return opts.loadNamesManifest()
    if (!namesManifestP) {
      namesManifestP = (async () => {
        const res = await doFetch(`${baseUrl}/${NAMES_PREFIX}/manifest.json`)
        if (!res.ok) throw new Error(`names tiles: HTTP ${res.status} for manifest.json`)
        return res.json()
      })()
      namesManifestP.catch(() => { namesManifestP = null })
    }
    return namesManifestP
  }
  const namesCache = new Map()
  function namesTile(id) {
    if (namesCache.has(id)) return namesCache.get(id)
    const p = (async () => {
      let raw
      if (opts.loadNamesTile) raw = await opts.loadNamesTile(id)
      else {
        const res = await doFetch(`${baseUrl}/${NAMES_PREFIX}/${id}.json.gz`)
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`names tiles: HTTP ${res.status} for tile ${id}`)
        raw = new Uint8Array(await res.arrayBuffer())
      }
      if (raw == null) return null
      const t = JSON.parse(await gunzipToText(raw))
      if (t.schema !== NAMES_SCHEMA) throw new Error(`names tiles: tile ${id} has schema ${t.schema}, this reader reads ${NAMES_SCHEMA}`)
      return t
    })()
    namesCache.set(id, p)
    p.catch(() => namesCache.delete(id))
    while (namesCache.size > cacheMax) namesCache.delete(namesCache.keys().next().value)
    return p
  }

  /**
   * Overture name records within `radiusM` of the point: { names, release, licences, cite }. REFUSES (throws) when
   * the build has no names layer or the copy is older than NAMES_MAX_AGE_DAYS, so a missing layer never reads as
   * "no name published".
   */
  async function queryNames(lat, lng, radiusM) {
    const m = await namesManifest()
    if (!m || m.schema !== NAMES_SCHEMA || !m.builtOn) throw new Error('names tiles: this build does not carry the Overture name layer')
    const limit = opts.namesMaxAgeDays ?? NAMES_MAX_AGE_DAYS
    const ageDays = (now() - Date.parse(m.builtOn)) / 86400000
    if (!(ageDays <= limit)) throw new Error(`names tiles: the copy is ${Math.round(ageDays)} days old (Overture release ${m.release}), limit ${limit}`)
    const ids = tilesForRadius(lat, lng, radiusM)
    const tiles = await Promise.all(ids.map(namesTile))
    const names = []
    for (const t of tiles) for (const r of t?.names ?? []) if (haversineM(lat, lng, r.lat, r.lng) <= radiusM) names.push(r)
    names.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return { names, release: m.release, licences: m.licences ?? {}, cite: m.cite ?? null }
  }

  return { query, queryBox, manifest, tile, fineTile, queryNames }
}
