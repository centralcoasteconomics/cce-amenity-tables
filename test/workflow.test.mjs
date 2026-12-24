// The rules the workflows keep (SEC-20261223-01 and -02), read from the files as text: this repo has no YAML package.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows')
const code = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l))
const weekly = readFileSync(join(DIR, 'weekly.yml'), 'utf8')
const job = (name) => code(weekly).join('\n').split(/^(?= {2}[\w-]+:$)/m).find((b) => b.startsWith(`  ${name}:`))

/** Each `run:` with its block, by indentation. */
function runs(lines) {
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:- )?)run:(.*)$/.exec(lines[i])
    if (!m) continue
    let body = m[2]
    while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > m[1].length)) body += '\n' + lines[++i]
    out.push(body)
  }
  return out
}

for (const file of readdirSync(DIR)) {
  const lines = code(readFileSync(join(DIR, file), 'utf8'))
  test(`${file}: no run: line contains an expression`, () => {
    const all = runs(lines)
    assert.ok(all.length > 0)
    for (const r of all) assert.ok(!r.includes('${{'), r)
  })
  test(`${file}: every action is pinned to a commit, and no checkout keeps its token`, () => {
    const uses = lines.filter((l) => /\buses:/.test(l))
    assert.ok(uses.length > 0)
    for (const u of uses) assert.match(u, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+/)
    lines.forEach((l, i) => { if (/uses: actions\/checkout@/.test(l)) assert.match(lines[i + 1], /persist-credentials: false/) })
  })
}

test('weekly.yml: the build job can only read and holds no secret; only the publish job writes', () => {
  assert.ok(code(weekly).includes('permissions: {}'))
  const build = job('build'), publish = job('publish')
  assert.match(build, /permissions:\n {6}contents: read\n {4}\w/)
  assert.doesNotMatch(build, /secrets\.|github\.token|GITHUB_TOKEN|: write/)
  assert.match(publish, /permissions:\n {6}contents: write\n {4}\w/)
  // The footprints need no key or address of their own, and never reach the data branch.
  assert.doesNotMatch(code(weekly).join('\n'), /MS_FOOTPRINTS_|R2_ACCOUNT_ID/)
  assert.match(publish, /git add -A -- \. ':!msbldg'/)
  // The handoff is checked before the first step that is given a key.
  const check = publish.indexOf('handoff.mjs open')
  assert.ok(check > 0 && check < publish.search(/secrets\.|github\.token/))
})

test('weekly.yml: only a run on main can publish, and a held build is red on any branch', () => {
  assert.match(job('publish'), /^ {4}if: \$\{\{ !inputs\.measure_only && github\.ref == 'refs\/heads\/main' \}\}$/m)
  assert.match(job('build'), /steps\.build\.outcome == 'failure' && \(steps\.seal\.outcome != 'success' \|\| github\.ref != 'refs\/heads\/main'\)/)
})
