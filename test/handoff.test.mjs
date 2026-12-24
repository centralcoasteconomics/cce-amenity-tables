// The strict timestamp (SEC-20261223-01) and the checked handoff between the workflow's two jobs (SEC-20261223-02).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from '../build.mjs'
import { pack } from '../pack.mjs'
import { checkSummary, isOsmTimestamp } from '../lib/guards.mjs'
import { CAPS, checkResult, open, seal } from '../handoff.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIX = join(ROOT, 'test', 'fixtures')
const STAMP = '2026-10-18T12:00:00Z'
const HOSTILE = [
  '2026-10-18T12:00:00Z ($(touch owned))', '2026-10-18 ($(touch owned))', '2026-10-18T12:00:00Z\nstatus=publish', '2026-10-18T12:00:00Z\n',
  '2026-10-18', '2026-10-18T12:00:00', '2026-10-18T12:00:00.000Z', '2026-10-18T12:00:00+00:00', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', '', 'null', null, undefined, 1792324800000
]

async function withBuild(fn, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cce-handoff-'))
  const p = { dir, out: join(dir, 'out'), result: join(dir, 'result.json'), dest: join(dir, 'handoff'), out2: join(dir, 'out2'), result2: join(dir, 'result2.json') }
  try {
    const r = await build({ opl: join(FIX, 'fixture.opl'), fine: false, out: p.out, result: p.result, published: join(dir, 'none.json'), osmTimestamp: STAMP, buildDate: '2026-10-19T00:00:00Z', golden: join(FIX, 'golden-fixture.json'), ...opts })
    await fn({ ...p, r })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
const openArgs = (p, expected) => ({ from: p.dest, expected, out: p.out2, result: p.result2 })

// Changes the sealed files as someone who controls the build job could: every size and SHA-256 written again to match.
function reseal(p, change) {
  change()
  const list = JSON.parse(readFileSync(join(p.dest, 'handoff.json'), 'utf8'))
  for (const n of Object.keys(list.files)) { const b = readFileSync(join(p.dest, n)); list.files[n] = { bytes: b.length, sha256: sha(b) } }
  const body = JSON.stringify(list)
  writeFileSync(join(p.dest, 'handoff.json'), body)
  return sha(body)
}
// Rewrites the header of the archive's first entry and fixes its checksum.
function editHeader(p, edit) {
  const path = join(p.dest, 'out.tar'), tar = readFileSync(path), h = tar.subarray(0, 512)
  edit(h)
  h.fill(32, 148, 156)
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  writeFileSync(path, tar)
}
const rename = (h, name) => { h.fill(0, 0, 100); h.write(name, 0) }

test('timestamp: only YYYY-MM-DDTHH:MM:SSZ and a real date', () => {
  assert.equal(isOsmTimestamp(STAMP), true)
  assert.equal(isOsmTimestamp('2028-02-29T23:59:59Z'), true)
  for (const s of HOSTILE) assert.equal(isOsmTimestamp(s), false, JSON.stringify(s))
  // Why Date.parse is not the check: it accepts the first hostile value.
  assert.equal(Number.isNaN(Date.parse(HOSTILE[1])), false)
})

test('timestamp: a date ahead of the build holds the run; one within a day does not', () => {
  const red = (osmTimestamp) => checkSummary(null, { osmTimestamp, buildDate: '2026-10-19T00:00:00Z', totals: {}, categories: {} }).red
  assert.match(red('2099-01-01T00:00:00Z').join(), /is after the build date/)
  assert.deepEqual(red('2026-10-19T12:00:00Z'), [])
})

test('timestamp: the build, the guards, the packer and the handoff each refuse a hostile one', async () => {
  const bad = HOSTILE[0]
  await assert.rejects(withBuild(() => {}, { osmTimestamp: bad }), /is not YYYY-MM-DDTHH:MM:SSZ; nothing built/)
  assert.match(checkSummary(null, { osmTimestamp: bad, buildDate: '2026-10-19T00:00:00Z', totals: {}, categories: {} }).red.join(), /is not YYYY/)
  await withBuild((p) => {
    const m = JSON.parse(readFileSync(join(p.out, 'manifest.json'), 'utf8'))
    writeFileSync(join(p.out, 'manifest.json'), JSON.stringify({ ...m, osmTimestamp: bad }))
    assert.throws(() => pack({ out: p.out, dest: join(p.dir, 'pack'), log: () => {} }), /no OSM timestamp of the form/)
    assert.throws(() => checkResult({ ...p.r, summary: { ...p.r.summary, osmTimestamp: bad } }), /is not YYYY/)
  })
})

test('handoff: a green build arrives byte for byte, and any tar can read the archive', async () => {
  await withBuild((p) => {
    const s = seal(p)
    assert.equal(s.status, 'publish')
    const r = open(openArgs(p, s.sha256))
    assert.deepEqual([r.status, r.osmTimestamp], ['publish', STAMP])
    execFileSync('diff', ['-r', p.out, p.out2])
    assert.deepEqual(readFileSync(p.result2), readFileSync(p.result))
    const listed = execFileSync('tar', ['-tf', join(p.dest, 'out.tar')], { encoding: 'utf8' }).trim().split('\n')
    assert.equal(listed.length, r.files)
    assert.ok(listed.includes('manifest.json') && listed.includes('tiles/342_-1193.json.gz'))
  })
})

test('handoff: a held build hands over the result only', async () => {
  await withBuild((p) => {
    assert.equal(p.r.status, 'held')
    const s = seal(p)
    assert.equal(existsSync(join(p.dest, 'out.tar')), false)
    assert.equal(open(openArgs(p, s.sha256)).status, 'held')
    assert.equal(existsSync(p.out2), false)
  }, { golden: join(FIX, 'golden-fixture-missing.json') })
})

test('handoff: seal stops on a file the build does not write', async () => {
  await withBuild((p) => { writeFileSync(join(p.out, 'extra.sh'), 'x'); assert.throws(() => seal(p), /not a file the build writes/) })
  await withBuild((p) => { symlinkSync('/etc/hosts', join(p.out, 'tiles', '1_1.json.gz')); assert.throws(() => seal(p), /not a plain file/) })
})

test('handoff: open refuses a changed, missing or extra file', async () => {
  const cases = [
    [(p) => { const f = join(p.dest, 'out.tar'), b = readFileSync(f); b[600] ^= 1; writeFileSync(f, b) }, /does not match its SHA-256/],
    [(p) => writeFileSync(join(p.dest, 'result.json'), '{}'), /not the size/],
    [(p) => writeFileSync(join(p.dest, 'handoff.json'), '{}'), /does not match the SHA-256 the build job gave/],
    [(p) => rmSync(join(p.dest, 'out.tar')), /exactly the files/],
    [(p) => writeFileSync(join(p.dest, 'more'), ''), /exactly the files/]
  ]
  for (const [change, why] of cases) await withBuild((p) => { const s = seal(p); change(p); assert.throws(() => open(openArgs(p, s.sha256)), why); assert.equal(existsSync(p.result2), false) })
  await withBuild((p) => { seal(p); for (const x of [undefined, '', 'abc']) assert.throws(() => open(openArgs(p, x)), /gave no SHA-256/) })
})

test('handoff: with every SHA-256 made to match, open still takes only the build\'s own kinds of file', async () => {
  const header = (edit) => (p) => editHeader(p, edit)
  const cases = [
    ...['../reader.mjs', '/tmp/x', '.git/config', 'tiles/../../reader.mjs', 'scripts/publish-r2.sh', 'tiles/.git', 'constructor'].map((n) => [header((h) => rename(h, n)), /not a file the build writes/]),
    ...['1', '2', '5', 'x', 'L'].map((t) => [header((h) => h.write(t, 156)), /not a plain file in the archive/]),
    [header((h) => h.write('up', 345)), /not a plain file in the archive/],
    [header((h) => rename(h, 'manifest.json')), /EEXIST/],
    [header((h) => h.write((CAPS.text + 1).toString(8).padStart(11, '0'), 124)), /over the cap/],
    [header((h) => h.write('-0000000001', 124)), /no plain size/],
    [(p) => { const f = join(p.dest, 'out.tar'); writeFileSync(f, readFileSync(f).subarray(0, 700)) }, /cut short/],
    [(p) => { const f = join(p.dest, 'result.json'), r = JSON.parse(readFileSync(f, 'utf8')); r.summary.osmTimestamp = '2026-10-17T12:00:00Z'; writeFileSync(f, JSON.stringify(r)) }, /different OSM timestamps/],
    [(p) => { const f = join(p.dest, 'result.json'), r = JSON.parse(readFileSync(f, 'utf8')); r.red.push('x'); writeFileSync(f, JSON.stringify(r)) }, /guard red/],
    [(p) => { const f = join(p.dest, 'result.json'), r = JSON.parse(readFileSync(f, 'utf8')); r.status = 'held'; writeFileSync(f, JSON.stringify(r)) }, /squares are in the handoff/]
  ]
  for (const [change, why] of cases) await withBuild((p) => { seal(p); const x = reseal(p, () => change(p)); assert.throws(() => open(openArgs(p, x)), why); assert.equal(existsSync(p.result2), false) })
})

test('handoff: the commands the workflow runs, with their step outputs', async () => {
  await withBuild((p) => {
    const output = join(p.dir, 'gh-output')
    const run = (args, env = {}) => spawnSync(process.execPath, [join(ROOT, 'handoff.mjs'), ...args], { cwd: p.dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, ...env } })
    writeFileSync(output, '')
    assert.equal(run(['seal', '--dest', p.dest]).status, 0)
    const digest = /^sha256=([0-9a-f]{64})\n$/.exec(readFileSync(output, 'utf8'))[1]
    writeFileSync(output, '')
    const args = ['open', '--from', p.dest, '--out', 'out2', '--result', 'result2.json']
    assert.equal(run(args, { HANDOFF_SHA256: 'f'.repeat(64) }).status, 1)
    assert.equal(readFileSync(output, 'utf8'), '')
    assert.equal(run(args, { HANDOFF_SHA256: digest }).status, 0)
    assert.equal(readFileSync(output, 'utf8'), `status=publish\nosm=${STAMP}\n`)
  })
})
