#!/usr/bin/env node
// The one door between the workflow's two jobs (SEC-20261223-02, 2026-12-24). The build job parses third party data and
// holds no write key; the publish job holds the write keys and takes nothing from the build except what passes here.
//
//   node handoff.mjs seal --dest <folder> [--out out] [--result result.json]     build job
//   node handoff.mjs open --from <folder> [--out out] [--result result.json]     publish job, HANDOFF_SHA256 in the env
//
// seal writes <folder>/result.json, <folder>/out.tar (only when the status is "publish") and <folder>/handoff.json, the
// size and SHA-256 of each; the SHA-256 of handoff.json itself goes to the step output, so it travels apart from the files.
// open checks all of that, the size caps, the status and the timestamp, then unpacks. It reads the tar itself and accepts
// only plain files with the names the build writes, so an archive can bring no link, no path outside out/, no .git
// folder and no script. Any mismatch is exit 1, before a write key is used.
//
// A new layer folder in out/ must be added to SQUARE_FILE here (and LAYER_FILES, when it brings its own manifest), or
// seal stops the run.
import { appendFileSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { isOsmTimestamp } from './lib/guards.mjs'
import { msFileId } from './lib/msfootprints.mjs'

const MB = 1e6
// Room over the build of 2026-12-22 (150,117 files, 232 MB, largest square 0.15 MB) and the README's estimate with buildings on.
export const CAPS = { files: 700_000, tar: 2000 * MB, square: 4 * MB, manifest: 64 * MB, text: 1 * MB, result: 64 * MB, handoff: 0.01 * MB }
const SQUARE_FILE = /^(tiles|lines|bldg|names|msbldg)\/-?\d{1,5}_-?\d{1,5}\.json\.gz$/
const TOP_FILES = { 'manifest.json': 'manifest', 'ATTRIBUTION.md': 'text', 'README.md': 'text' }
// The layers that are not OpenStreetMap data carry their own manifest and come only when their step ran.
const LAYER_FILES = { 'names/manifest.json': 'text', 'msbldg/manifest.json': 'text', 'msbldg/LICENSE.txt': 'text' }
const SHA256 = /^[0-9a-f]{64}$/
const BLOCK = 512

const need = (ok, why) => { if (!ok) throw new Error(why) }
const shown = (s) => JSON.stringify(String(s).slice(0, 80))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function capOf(name) {
  if (SQUARE_FILE.test(name)) return CAPS.square
  const kind = [TOP_FILES, LAYER_FILES].find((o) => Object.hasOwn(o, name))?.[name]
  need(kind, `${shown(name)} is not a file the build writes`)
  return CAPS[kind]
}

/** A layer with its own manifest is whole or not there; the footprints' release and link hash name a file in the bucket. */
function checkLayers(out) {
  for (const n of Object.keys(LAYER_FILES)) need(!existsSync(join(out, dirname(n))) || existsSync(join(out, n)), `the build has ${dirname(n)}/ but no ${n}`)
  if (existsSync(join(out, 'msbldg'))) msFileId(JSON.parse(readFileSync(join(out, 'msbldg/manifest.json'), 'utf8')))
}

function plainFile(path, cap) {
  const st = lstatSync(path)
  need(st.isFile(), `${path} is not a plain file`)
  need(st.size <= cap, `${path} is ${st.size} bytes, over the cap of ${cap}`)
  return st.size
}

function hashFile(path) {
  const h = createHash('sha256'), buf = Buffer.alloc(1 << 20), fd = openSync(path, 'r')
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)) } finally { closeSync(fd) }
  return h.digest('hex')
}

/** What the publish job acts on in result.json: a known status, a strict timestamp, no guard red on a publish. */
export function checkResult(r) {
  need(['publish', 'skip', 'held'].includes(r?.status), 'result.json has no known status')
  need(r.summary && Array.isArray(r.red) && Array.isArray(r.warn) && Array.isArray(r.golden), 'result.json is not a build result')
  const osm = r.summary.osmTimestamp ?? null
  need(osm === null || isOsmTimestamp(osm), `the OSM timestamp ${shown(osm)} is not YYYY-MM-DDTHH:MM:SSZ`)
  if (r.status === 'publish') need(osm !== null && r.red.length === 0, 'a build with no timestamp or with a guard red cannot be published')
  return { status: r.status, osmTimestamp: osm }
}

// Plain ustar, readable by any tar. Every field but the name and size is fixed.
function tarHeader(name, size) {
  need(Buffer.byteLength(name) <= 100, `${shown(name)} is too long a name`)
  const h = Buffer.alloc(BLOCK)
  h.write(name, 0)
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116)
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136)
  h.write('0', 156); h.write('ustar\x0000', 257)
  h.write(tarSum(h).toString(8).padStart(6, '0') + '\0 ', 148)
  return h
}
function tarSum(h) {
  let s = 0
  for (let i = 0; i < BLOCK; i++) s += i >= 148 && i < 156 ? 32 : h[i]
  return s
}

function writeTar(out, path) {
  const names = []
  for (const e of readdirSync(out, { withFileTypes: true })) {
    if (e.isDirectory()) for (const n of readdirSync(join(out, e.name))) names.push(`${e.name}/${n}`)
    else names.push(e.name)
  }
  need(names.length <= CAPS.files, `${names.length} files, over the cap of ${CAPS.files}`)
  const fd = openSync(path, 'wx')
  try {
    for (const name of names.sort()) {
      const size = plainFile(join(out, name), capOf(name))
      const pad = (BLOCK - (size % BLOCK)) % BLOCK
      writeFileSync(fd, Buffer.concat([tarHeader(name, size), readFileSync(join(out, name)), Buffer.alloc(pad)]))
    }
    writeFileSync(fd, Buffer.alloc(2 * BLOCK))
  } finally { closeSync(fd) }
  return names.length
}

function readTar(path, out) {
  need(!existsSync(out), `${out} is already there; the files are only unpacked into a new folder`)
  mkdirSync(out, { recursive: true })
  const total = lstatSync(path).size, fd = openSync(path, 'r'), h = Buffer.alloc(BLOCK)
  let pos = 0, files = 0
  const read = (buf) => { need(readSync(fd, buf, 0, buf.length, pos) === buf.length, 'the archive is cut short'); pos += buf.length }
  try {
    for (;;) {
      read(h)
      if (h.every((b) => b === 0)) break
      const field = (at, len) => h.toString('latin1', at, at + len).replace(/\0.*$/s, '')
      need(parseInt(field(148, 8), 8) === tarSum(h), 'an archive header is damaged')
      const name = field(0, 100), octal = field(124, 12)
      need(h[156] === 0x30 && field(345, 155) === '', `${shown(name)} is not a plain file in the archive`)
      const cap = capOf(name)
      need(/^[0-7]{11}$/.test(octal), `${shown(name)} has no plain size`)
      const size = parseInt(octal, 8)
      need(size <= cap, `${shown(name)} is ${size} bytes, over the cap of ${cap}`)
      need(pos + size <= total, 'the archive is cut short')
      need(++files <= CAPS.files, `more than ${CAPS.files} files`)
      const body = Buffer.alloc(size)
      if (size) read(body)
      if (SQUARE_FILE.test(name)) need(body[0] === 0x1f && body[1] === 0x8b, `${name} is not gzip`)
      if (name.includes('/')) mkdirSync(join(out, dirname(name)), { recursive: true })
      writeFileSync(join(out, name), body, { flag: 'wx' }) // a name listed twice stops here
      pos += (BLOCK - (size % BLOCK)) % BLOCK
    }
  } finally { closeSync(fd) }
  return files
}

export function seal({ out, result, dest }) {
  plainFile(result, CAPS.result)
  const { status } = checkResult(JSON.parse(readFileSync(result, 'utf8')))
  mkdirSync(dest, { recursive: true })
  need(readdirSync(dest).length === 0, `${dest} is not empty`)
  copyFileSync(result, join(dest, 'result.json'))
  const names = ['result.json']
  if (status === 'publish') { checkLayers(out); writeTar(out, join(dest, 'out.tar')); names.push('out.tar') }
  const files = Object.fromEntries(names.map((n) => [n, { bytes: plainFile(join(dest, n), n === 'out.tar' ? CAPS.tar : CAPS.result), sha256: hashFile(join(dest, n)) }]))
  const body = JSON.stringify({ schema: 1, files }, null, 1) + '\n'
  writeFileSync(join(dest, 'handoff.json'), body)
  return { status, files, sha256: sha256(body) }
}

export function open({ from, expected, out, result }) {
  need(SHA256.test(expected ?? ''), 'the build job gave no SHA-256')
  plainFile(join(from, 'handoff.json'), CAPS.handoff)
  const list = readFileSync(join(from, 'handoff.json'))
  need(sha256(list) === expected, 'handoff.json does not match the SHA-256 the build job gave')
  const { files } = JSON.parse(list)
  need(files?.['result.json'], 'handoff.json does not list result.json')
  need(readdirSync(from).sort().join() === [...Object.keys(files), 'handoff.json'].sort().join(), 'the folder does not hold exactly the files handoff.json lists')
  for (const [n, f] of Object.entries(files)) {
    need(n === 'result.json' || n === 'out.tar', `${shown(n)} is not a file the build hands over`)
    need(plainFile(join(from, n), n === 'out.tar' ? CAPS.tar : CAPS.result) === f.bytes, `${n} is not the size the build wrote`)
    need(hashFile(join(from, n)) === f.sha256, `${n} does not match its SHA-256`)
  }
  const { status, osmTimestamp } = checkResult(JSON.parse(readFileSync(join(from, 'result.json'), 'utf8')))
  need(!!files['out.tar'] === (status === 'publish'), `the status is ${status} but the squares ${files['out.tar'] ? 'are' : 'are not'} in the handoff`)
  let count = 0
  if (status === 'publish') {
    count = readTar(join(from, 'out.tar'), out)
    for (const n of Object.keys(TOP_FILES)) need(existsSync(join(out, n)), `the build has no ${n}`)
    checkLayers(out)
    need(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).osmTimestamp === osmTimestamp, 'manifest.json and result.json carry different OSM timestamps')
  }
  copyFileSync(join(from, 'result.json'), result)
  return { status, osmTimestamp, files: count }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values: a, positionals: [verb] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string', default: 'out' }, result: { type: 'string', default: 'result.json' }, dest: { type: 'string' }, from: { type: 'string' } } })
  const output = (o) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join('')) }
  try {
    if (verb === 'seal' && a.dest) {
      const r = seal({ out: a.out, result: a.result, dest: a.dest })
      output({ sha256: r.sha256 })
      console.log(`sealed (${r.status}): ${Object.entries(r.files).map(([n, f]) => `${n} ${f.bytes} bytes`).join(', ')}; handoff.json sha256 ${r.sha256}`)
    } else if (verb === 'open' && a.from) {
      const r = open({ from: a.from, expected: process.env.HANDOFF_SHA256, out: a.out, result: a.result })
      output({ status: r.status, osm: r.osmTimestamp ?? '' })
      console.log(`checked (${r.status}): OSM ${r.osmTimestamp}, ${r.files} files unpacked`)
    } else { console.error('usage: node handoff.mjs seal --dest <folder> | open --from <folder>'); process.exit(2) }
  } catch (e) { console.error(`Handoff refused: ${e.message}`); process.exit(1) }
}
