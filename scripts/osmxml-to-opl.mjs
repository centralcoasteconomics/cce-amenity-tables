#!/usr/bin/env node
// Local development only: turn an OSM XML extract (.osm or .osm.gz, one element per line, as
// osmium and the city extract services write it) into the OPL that
//   osmium add-locations-to-ways -f opl,add_metadata=false
// prints, so `build.mjs --opl` can run on a Mac without osmium-tool. Nothing is filtered (the
// tilers filter by tag themselves), user names and other metadata are dropped.
//
//   node scripts/osmxml-to-opl.mjs city.osm.gz > .work/city.opl
//   node build.mjs --opl .work/city.opl --fine-opl .work/city.opl --osm-timestamp 2026-10-17T00:00:00Z --golden none --published .work/none.json

import { createReadStream, createWriteStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { createInterface } from 'node:readline'

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const xmlUnescape = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m))
// OPL escapes everything outside a safe set as %<hex>% (osmium's rule; lib/opl.mjs undoes it).
const oplEscape = (s) => [...s].map((c) => (/[\p{L}\p{N}!#$&'()*+\-./:;<>?\[\]^_`{|}~"]/u.test(c) && !/[ ,=@%]/.test(c) ? c : `%${c.codePointAt(0).toString(16)}%`)).join('')
const attr = (line, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(line); return m ? xmlUnescape(m[1]) : null }

export async function convert(input, out) {
  const src = createReadStream(input)
  const rl = createInterface({ input: input.endsWith('.gz') ? src.pipe(createGunzip()) : src, crlfDelay: Infinity })
  const pos = new Map()
  let cur = null
  let n = 0
  const tagStr = (tags) => tags.map(([k, v]) => `${oplEscape(k)}=${oplEscape(v)}`).join(',')
  const emit = () => {
    if (!cur) return
    if (cur.t === 'n') out.write(`n${cur.id} T${tagStr(cur.tags)} x${cur.lon} y${cur.lat}\n`)
    else if (cur.t === 'w') out.write(`w${cur.id} T${tagStr(cur.tags)} N${cur.refs.map((r) => { const p = pos.get(r); return p ? `n${r}x${p[0]}y${p[1]}` : `n${r}x` }).join(',')}\n`)
    else out.write(`r${cur.id} T${tagStr(cur.tags)} M${cur.members.map(([t, r, role]) => `${t}${r}@${oplEscape(role)}`).join(',')}\n`)
    n++
    cur = null
  }
  for await (const raw of rl) {
    const line = raw.trim()
    if (line.startsWith('<node ')) {
      emit()
      const id = Number(attr(line, 'id')), lat = attr(line, 'lat'), lon = attr(line, 'lon')
      pos.set(id, [lon, lat])
      cur = { t: 'n', id, lat, lon, tags: [] }
      if (line.endsWith('/>')) emit()
    } else if (line.startsWith('<way ')) {
      emit(); cur = { t: 'w', id: Number(attr(line, 'id')), refs: [], tags: [] }
      if (line.endsWith('/>')) emit()
    } else if (line.startsWith('<relation ')) {
      emit(); cur = { t: 'r', id: Number(attr(line, 'id')), members: [], tags: [] }
      if (line.endsWith('/>')) emit()
    } else if (line.startsWith('<tag ') && cur) cur.tags.push([attr(line, 'k'), attr(line, 'v')])
    else if (line.startsWith('<nd ') && cur) cur.refs.push(Number(attr(line, 'ref')))
    else if (line.startsWith('<member ') && cur) cur.members.push([attr(line, 'type')[0], attr(line, 'ref'), attr(line, 'role') ?? ''])
    else if (line.startsWith('</node') || line.startsWith('</way') || line.startsWith('</relation')) emit()
  }
  emit()
  return n
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [input, output] = process.argv.slice(2)
  if (!input) { console.error('usage: osmxml-to-opl.mjs <in.osm[.gz]> [out.opl]'); process.exit(2) }
  const out = output ? createWriteStream(output) : process.stdout
  const n = await convert(input, out)
  if (output) await new Promise((r) => out.end(r))
  console.error(`${n.toLocaleString()} objects`)
}
