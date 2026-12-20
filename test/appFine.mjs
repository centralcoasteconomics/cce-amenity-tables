// Bundle the app's own site lines and footprint parsers (read-only, with the app's esbuild; only
// core/http is stubbed), so the tests can run the app's code on both answers. Null when the app
// is not on this disk (CI).
import { existsSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

export const APP = process.env.CCE_APP_DIR ?? join(homedir(), 'Documents/Claude/Projects/Site Due Diligence/app-yield-desk')
export const appSkip = !existsSync(join(APP, 'src/main/connectors/siteLines.ts')) || !existsSync(join(APP, 'node_modules/esbuild')) ? `app not found at ${APP}` : false

export async function loadAppFine() {
  if (appSkip) return null
  const dir = mkdtempSync(join(tmpdir(), 'cce-fine-app-'))
  const stub = join(dir, 'http-stub.mjs')
  writeFileSync(stub, 'export async function fetchText() { throw new Error("no network in tests") }\nexport async function fetchJson() { throw new Error("no network in tests") }\nexport const qs = (o) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString()\nexport function isSubrequestLimit() { return false }\nexport class SubrequestLimitError extends Error {}\nexport async function fetchBuffer() { throw new Error("no network in tests") }\nexport class PermanentHttpError extends Error {}\n')
  const esbuild = createRequire(join(APP, 'package.json'))('esbuild')
  const out = {}
  for (const name of ['siteLines', 'buildingFootprints']) {
    const file = join(dir, `${name}.mjs`)
    await esbuild.build({
      entryPoints: [join(APP, `src/main/connectors/${name}.ts`)], bundle: true, format: 'esm', platform: 'node', outfile: file, absWorkingDir: APP, logLevel: 'silent',
      plugins: [{ name: 'stub-http', setup(b) { b.onResolve({ filter: /core\/http$/ }, () => ({ path: stub })) } }]
    })
    out[name] = await import(pathToFileURL(file).href)
  }
  return out
}
