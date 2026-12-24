// Publish guards, in the spirit of cce-transit-tables: a held set of tiles always beats a
// degraded one. A red run publishes nothing, so the last good tiles stay live, and it exits
// non-zero so the run is visibly red.
//
// COLLAPSE. OSM in California grows a little every week; a statewide layer does not lose a tenth
// of its features in seven days. A truncated download, a Geofabrik hiccup or a filter typo
// would still parse and still yield tiles, and every site in the state would quietly score
// fewer amenities. So the build compares against the last PUBLISHED summary (state/published.json):
//   - a layer total below (1 - MAX_TOTAL_DROP) of the published one holds the run;
//   - a category (one key=value filter, e.g. pois:amenity=library) with at least
//     CATEGORY_MIN_PREV features published, below (1 - MAX_CATEGORY_DROP), holds the run. This is
//     the feed-dropout analogue: the statewide total can survive one tag going to zero.
//   - a smaller drop is published with a warning, because real clean-ups do happen.
// GOLDEN PROBE (golden.json): a fixed list of long-standing public places, each looked up
// through reader.mjs against the tiles just written. One missing holds the run. This is the
// end-to-end check that the tiles, the tiling and the reader agree, on real places.
// VINTAGE. An extract older than the published one never replaces it (red); the same one is
// skipped (green, nothing new); one older than MAX_AGE_DAYS at build time is red, because the
// app would be citing a stale vintage as this week's. One dated more than MAX_AHEAD_DAYS after the build is red too.

export const MAX_TOTAL_DROP = 0.1
export const WARN_TOTAL_DROP = 0.03
export const MAX_CATEGORY_DROP = 0.25
export const CATEGORY_MIN_PREV = 100
export const MAX_AGE_DAYS = 14
export const MAX_AHEAD_DAYS = 1

/**
 * The one form an extract's timestamp may take: YYYY-MM-DDTHH:MM:SSZ, and a real date. The value comes from a downloaded
 * file and ends up in a commit message, a bucket key and citations; Date.parse alone is no check, because it ignores
 * any text in parentheses (SEC-20261223-01).
 */
export function isOsmTimestamp(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s)) return false
  const t = Date.parse(s)
  return !Number.isNaN(t) && new Date(t).toISOString() === s.replace('Z', '.000Z')
}

/**
 * @param {{ totals: Record<string, number>, categories: Record<string, number>, osmTimestamp: string } | null} prev last published summary
 * @param {{ totals: Record<string, number>, categories: Record<string, number>, osmTimestamp: string, buildDate: string }} next
 * @returns {{ red: string[], warn: string[], skip: string | null }}
 */
export function checkSummary(prev, next) {
  const red = [], warn = []
  let skip = null
  for (const [layer, n] of Object.entries(next.totals)) {
    if (layer !== 'barriers' && n === 0) red.push(`${layer}: 0 features`)
  }
  if (!next.osmTimestamp) red.push('the extract carries no OSM data timestamp, so the vintage cannot be cited')
  else if (!isOsmTimestamp(next.osmTimestamp)) red.push('the OSM data timestamp is not YYYY-MM-DDTHH:MM:SSZ')
  else {
    const ageDays = (Date.parse(next.buildDate) - Date.parse(next.osmTimestamp)) / 86400000
    // A date ahead of the clock would publish, then make every later extract read as older than the published one.
    if (ageDays < -MAX_AHEAD_DAYS) red.push(`the OSM timestamp ${next.osmTimestamp} is after the build date ${next.buildDate}`)
    if (!(ageDays <= MAX_AGE_DAYS)) red.push(`the extract is ${Math.round(ageDays)} days old (OSM timestamp ${next.osmTimestamp}); limit ${MAX_AGE_DAYS}`)
  }
  if (prev) {
    if (prev.osmTimestamp && next.osmTimestamp) {
      if (next.osmTimestamp < prev.osmTimestamp) red.push(`the extract (${next.osmTimestamp}) is older than the published one (${prev.osmTimestamp})`)
      else if (next.osmTimestamp === prev.osmTimestamp) skip = `the extract (${next.osmTimestamp}) is the one already published`
    }
    for (const [layer, p] of Object.entries(prev.totals ?? {})) {
      const n = next.totals[layer] ?? 0
      if (!p) continue
      const drop = 1 - n / p
      if (drop > MAX_TOTAL_DROP) red.push(`${layer}: COLLAPSED ${p} -> ${n} (-${(drop * 100).toFixed(1)}%), limit ${MAX_TOTAL_DROP * 100}%`)
      else if (drop > WARN_TOTAL_DROP) warn.push(`${layer}: down ${(drop * 100).toFixed(1)}% (${p} -> ${n}); published, check the extract`)
    }
    for (const [cat, p] of Object.entries(prev.categories ?? {})) {
      if (p < CATEGORY_MIN_PREV) continue
      const n = next.categories[cat] ?? 0
      const drop = 1 - n / p
      if (drop > MAX_CATEGORY_DROP) red.push(`${cat}: DROPPED ${p} -> ${n} (-${(drop * 100).toFixed(1)}%), limit ${MAX_CATEGORY_DROP * 100}%`)
    }
  }
  return { red, warn, skip }
}

/**
 * Golden probe. Each entry: { label, layer, tag: "k=v", name: "<regex>", lat, lng, withinM }.
 * Passes when the reader returns, within `withinM` of the point, an element carrying the tag
 * whose name matches the regex (case-insensitive).
 * @param {{ query: Function }} reader a reader over the tiles just built
 */
export async function goldenProbe(reader, golden) {
  const results = []
  for (const g of golden) {
    if (g.layer === 'lines' || g.layer === 'buildings') { results.push(await fineProbe(reader, g)); continue }
    const [k, v] = g.tag.split('=')
    const re = new RegExp(g.name, 'i')
    const { elements } = await reader.query(g.layer ?? 'pois', g.lat, g.lng, g.withinM)
    const hit = elements.find((e) => e.tags?.[k] === v && re.test(e.tags?.name ?? ''))
    results.push({ label: g.label, ok: !!hit, found: hit ? `${hit.type}/${hit.id} "${hit.tags.name}"` : null })
  }
  return results
}

const RAD = Math.PI / 180

function pointInRing(x, y, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/**
 * Golden probe for a fine layer, through reader.queryBox exactly as the app asks:
 *   buildings: { layer: "buildings", contains: true, lat, lng } passes when a footprint in the
 *     tiles contains the point (a way's ring, or a relation's outer members);
 *   lines: { layer: "lines", tag: "k=v", name?: "<regex>", lat, lng, withinM } passes when a
 *     way with that tag (and a matching name, when given) touches the box withinM around the point.
 * A refusal (the layer missing from the build) is a miss, never a pass.
 */
async function fineProbe(reader, g) {
  const m = g.withinM ?? 30
  const dLat = (m / 6371008.8) / RAD, dLng = dLat / Math.cos(g.lat * RAD)
  try {
    const { elements } = await reader.queryBox(g.layer, g.lat - dLat, g.lng - dLng, g.lat + dLat, g.lng + dLng)
    let hit = null
    if (g.layer === 'buildings') {
      hit = elements.find((e) => {
        const rings = e.type === 'way' ? [e.geometry] : e.members.filter((x) => x.role !== 'inner').map((x) => x.geometry)
        return rings.some((r) => r.length >= 4 && pointInRing(g.lng, g.lat, r.map((p) => [p.lon, p.lat])))
      })
    } else {
      const [k, v] = g.tag.split('=')
      const re = g.name ? new RegExp(g.name, 'i') : null
      hit = elements.find((e) => e.tags?.[k] === v && (!re || re.test(e.tags?.name ?? '')))
    }
    return { label: g.label, ok: !!hit, found: hit ? `${hit.type}/${hit.id}${hit.tags?.name ? ` "${hit.tags.name}"` : ''}` : null }
  } catch (e) {
    return { label: g.label, ok: false, found: null, error: e instanceof Error ? e.message : String(e) }
  }
}

// PER SQUARE (2026-12-19). The statewide totals hardly move when one square goes missing, and the app reads a
// missing square as "nothing here". So every square is compared with the published one: a square that had
// SQUARE_MIN_PREV features or more and lost more than MAX_SQUARE_DROP of them, or is gone, holds the run.
export const SQUARE_MIN_PREV = 50
export const MAX_SQUARE_DROP = 0.5

/**
 * @param {Record<string, Record<string, number>> | null | undefined} prev published counts: square id -> layer -> features
 * @param {Record<string, Record<string, number>>} next this build's counts, same shape
 * @returns {string[]} one line per square and layer that fell too far (empty when none did)
 */
export function checkSquares(prev, next) {
  const red = []
  for (const [id, layers] of Object.entries(prev ?? {})) {
    for (const [layer, p] of Object.entries(layers)) {
      if (layer === 'bytes' || !(p >= SQUARE_MIN_PREV)) continue
      const n = next[id]?.[layer] ?? 0
      if (1 - n / p > MAX_SQUARE_DROP) red.push(`square ${id} ${layer}: ${n ? 'FELL' : 'MISSING'} ${p} -> ${n}`)
    }
  }
  return red
}
