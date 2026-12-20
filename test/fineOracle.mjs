// An independent Overpass oracle for the fine layers, computed by brute force from an unfiltered
// OPL file, and the parity checks the tests and scripts/check-fine.mjs run against reader.mjs.
//
// What Overpass sends for the app's two box queries (`out tags geom`):
//   lines:     way["highway"~"^(service|cycleway|path|footway|pedestrian|bridleway)$"](bbox);
//              way["railway"~"^(rail|light_rail|narrow_gauge|disused|abandoned|preserved)$"](bbox);
//              node["kerb"~"^(lowered|flush)$"](bbox);
//   buildings: way["building"](bbox); relation["building"](bbox);
// A way is in a bbox when one of its segments touches it; a relation when one of its members does.
// The whole way is sent. Nothing here imports the tiler, so a tiling bug cannot hide in both.

import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseOplLine } from '../lib/opl.mjs'
import { segmentTouchesBox } from '../reader.mjs'

const HW = /^(service|cycleway|path|footway|pedestrian|bridleway)$/
const RW = /^(rail|light_rail|narrow_gauge|disused|abandoned|preserved)$/

export async function loadOpl(path) {
  const ways = new Map(), rels = [], kerbs = []
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of rl) {
    const o = parseOplLine(line)
    if (!o) continue
    if (o.t === 'n') { if (/^(lowered|flush)$/.test(o.tags.kerb ?? '')) kerbs.push(o); continue }
    if (o.t === 'w') ways.set(o.id, { id: o.id, tags: o.tags, g: (o.nodes ?? []).filter((p) => p.lat != null).map((p) => [p.lng, p.lat]) })
    else rels.push(o)
  }
  const lineWays = [...ways.values()].filter((w) => HW.test(w.tags.highway ?? '') || RW.test(w.tags.railway ?? ''))
  const bldgWays = [...ways.values()].filter((w) => w.tags.building != null)
  const bldgRels = rels.filter((r) => r.tags.building != null).map((r) => ({ id: r.id, tags: r.tags, members: (r.members ?? []).filter((m) => m.t === 'w' && ways.has(m.id)).map((m) => ({ role: m.role, g: ways.get(m.id).g })) }))
  return { kerbs, lineWays, bldgWays, bldgRels }
}

const touches = (g, [s, w, n, e]) => {
  if (g.length === 1) return segmentTouchesBox(g[0], g[0], s, w, n, e)
  for (let i = 0; i + 1 < g.length; i++) if (segmentTouchesBox(g[i], g[i + 1], s, w, n, e)) return true
  return false
}
const geom = (g) => g.map(([lon, lat]) => ({ lat, lon }))

/** Overpass's answer for a box [s, w, n, e], from the loaded OPL. */
export function oracle(data, layer, box) {
  if (layer === 'lines') return [...data.kerbs.filter((k) => k.lat >= box[0] && k.lat <= box[2] && k.lng >= box[1] && k.lng <= box[3]).sort((a, b) => a.id - b.id).map((k) => ({ type: 'node', id: k.id, lat: k.lat, lon: k.lng, tags: { ...k.tags } })), ...data.lineWays.filter((w) => touches(w.g, box)).sort((a, b) => a.id - b.id).map((w) => ({ type: 'way', id: w.id, geometry: geom(w.g), tags: { ...w.tags } }))]
  const ways = data.bldgWays.filter((w) => touches(w.g, box)).sort((a, b) => a.id - b.id).map((w) => ({ type: 'way', id: w.id, geometry: geom(w.g), tags: { ...w.tags } }))
  const rels = data.bldgRels.filter((r) => r.members.some((m) => touches(m.g, box))).sort((a, b) => a.id - b.id).map((r) => ({ type: 'relation', id: r.id, members: r.members.map((m) => ({ type: 'way', role: m.role, geometry: geom(m.g) })), tags: { ...r.tags } }))
  return [...ways, ...rels]
}

const key = (p) => `${p.lon},${p.lat}`

/** True when `part` is a contiguous run of `whole` (node by node, exact coordinates). */
export function isContiguousRun(part, whole) {
  if (!part.length) return false
  const P = part.map(key), W = whole.map(key)
  for (let i = 0; i + P.length <= W.length; i++) {
    let ok = true
    for (let j = 0; j < P.length; j++) if (W[i + j] !== P[j]) { ok = false; break }
    if (ok) return true
  }
  return false
}

/**
 * Compare the reader's answer for one box with the oracle's. Returns a list of problems (empty
 * when they agree). The rules (README "How exact is it"):
 *   lines: the same ways and curb ramp nodes, sidewalks and crossings included; each way's tags
 *     equal on the kept keys; the reader's geometry for a way is one or more contiguous runs of
 *     the whole way that together hold every segment touching the box.
 *   buildings: every oracle footprint except building=no is in the reader's answer with equal
 *     geometry; the reader may add a footprint whose bounding box (not outline) touches the box.
 */
export function compare(layer, box, got, want, keep) {
  const problems = []
  const byId = (xs) => { const m = new Map(); for (const x of xs) { const k = `${x.type}/${x.id}`; if (!m.has(k)) m.set(k, []); m.get(k).push(x) } return m }
  const G = byId(got), W = byId(want)
  const tagsOk = (a, b) => keep.every((k) => a[k] === b[k])
  if (layer === 'lines') {
    for (const [k, [w]] of W) {
      const g = G.get(k)
      if (!g) { problems.push(`${k}: missing`); continue }
      if (w.type === 'node') { if (g.length !== 1 || g[0].lat !== w.lat || g[0].lon !== w.lon || g[0].tags.kerb !== w.tags.kerb) problems.push(`${k}: curb ramp differs`); continue }
      if (!g.every((x) => tagsOk(x.tags, w.tags))) problems.push(`${k}: tags differ`)
      if (!g.every((x) => isContiguousRun(x.geometry, w.geometry))) problems.push(`${k}: geometry is not a run of the way`)
      const segs = new Set(g.flatMap((x) => x.geometry.slice(0, -1).map((p, i) => `${key(p)}>${key(x.geometry[i + 1])}`)))
      const wg = w.geometry.map((p) => [p.lon, p.lat])
      for (let i = 0; i + 1 < wg.length; i++) {
        if (segmentTouchesBox(wg[i], wg[i + 1], ...box) && !segs.has(`${key(w.geometry[i])}>${key(w.geometry[i + 1])}`)) { problems.push(`${k}: segment ${i} touching the box is missing`); break }
      }
    }
    for (const k of G.keys()) if (!W.has(k)) problems.push(`${k}: not in Overpass's answer`)
  } else {
    for (const [k, [w]] of W) {
      if (w.tags.building === 'no') continue
      const g = G.get(k)
      if (!g) { problems.push(`${k}: missing`); continue }
      if (g.length !== 1) problems.push(`${k}: returned ${g.length} times`)
      if (!tagsOk(g[0].tags, w.tags)) problems.push(`${k}: tags differ`)
      const gg = g[0].type === 'way' ? [g[0].geometry] : g[0].members.map((m) => m.geometry)
      const ww = w.type === 'way' ? [w.geometry] : w.members.map((m) => m.geometry)
      if (JSON.stringify(gg) !== JSON.stringify(ww)) problems.push(`${k}: geometry differs`)
    }
    for (const [k, [g]] of G) {
      if (W.has(k)) continue
      const pts = g.type === 'way' ? g.geometry : g.members.flatMap((m) => m.geometry)
      const s = Math.min(...pts.map((p) => p.lat)), n = Math.max(...pts.map((p) => p.lat)), w = Math.min(...pts.map((p) => p.lon)), e = Math.max(...pts.map((p) => p.lon))
      if (n < box[0] || s > box[2] || e < box[1] || w > box[3]) problems.push(`${k}: extra and its box does not touch the query`)
    }
  }
  return problems
}
