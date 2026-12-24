// The Overture Maps Places name layer (DATA-OPEN-PLACES step 2, Ryan's T2, 2026-11-01): a NAME-ONLY fill for an
// amenity OpenStreetMap or a state register mapped without one. Kept apart from the OSM tiles (its own `names/`
// folder and manifest), because it is a different licence: never ODbL, no OSM data in it.
//
// THE LICENCE CHECK, record by record. Overture Places mixes upstream datasets under different licences
// (docs.overturemaps.org/guides/places, read 2026-11-01). A record is kept only when EVERY dataset it cites is on
// the allowlist below; a record citing any other dataset, or none, is dropped and counted. Foursquare (Apache 2.0,
// with an "all rights reserved" notice) is left out until Ryan decides it; adding it is one line here.
//
// Each kept record carries its datasets, so the app can print the attribution each one asks for. Pure: no I/O
// except writeTiles.

import { mkdirSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { tileKey, NAMES_PREFIX, NAMES_SCHEMA } from '../reader.mjs'

/** dataset (lower case) -> its licence and the attribution line Overture's attribution page gives. */
export const OVERTURE_LICENCES = {
  meta: { licence: 'CDLA-Permissive-2.0', credit: 'Data from Meta. Available under CDLA Permissive 2.0.' },
  microsoft: { licence: 'CDLA-Permissive-2.0', credit: 'Data from Microsoft. Available under CDLA Permissive 2.0.' },
  brightquery: { licence: 'CDLA-Permissive-2.0', credit: 'Data from BrightQuery. Available under CDLA Permissive 2.0.' },
  pinmeto: { licence: 'CDLA-Permissive-2.0', credit: 'Data from PinMeTo. Available under CDLA Permissive 2.0.' },
  dac: { licence: 'CDLA-Permissive-2.0', credit: 'Data from DAC. Available under CDLA Permissive 2.0.' },
  uberall: { licence: 'CDLA-Permissive-2.0', credit: 'Data from Uberall. Available under CDLA Permissive 2.0.' },
  krick: { licence: 'CDLA-Permissive-2.0', credit: 'Data from Krick. Available under CDLA Permissive 2.0.' },
  birdeye: { licence: 'CDLA-Permissive-2.0', credit: 'Data from Birdeye. Available under CDLA Permissive 2.0.' },
  renderseo: { licence: 'CDLA-Permissive-2.0', credit: 'Data from RenderSEO. Available under CDLA Permissive 2.0.' },
  opentravel: { licence: 'CDLA-Permissive-2.0', credit: 'Data from OpenTravel Alliance. Available under CDLA Permissive 2.0.' },
  alltheplaces: { licence: 'CC0-1.0', credit: 'Data from AllThePlaces. Available under CC0 1.0.' }
}
export const OVERTURE_CITE = 'Overture Maps Foundation, overturemaps.org'

/** The datasets a record cites, normalised ("Meta" and "meta, Overture" both read "meta"). */
export const datasetKey = (d) => String(d ?? '').toLowerCase().split(/[,(]/)[0].replace(/[^a-z0-9]/g, '')

/** Whether every dataset a record cites is allowlisted. */
export function licenceOk(datasets) {
  const keys = (datasets ?? []).map(datasetKey).filter(Boolean)
  return keys.length > 0 && keys.every((k) => OVERTURE_LICENCES[k])
}

/**
 * Overture taxonomy -> the app's amenity groups (src/shared/types.ts AmenityCategory, grouped where Overture does
 * not draw the app's line: grocery full or neighbourhood, school levels). Anything else is not kept.
 */
const GROUPS = {
  park: ['park', 'playground', 'dog_park', 'state_park', 'national_park', 'community_garden', 'recreation_area'],
  library: ['library', 'public_library'],
  grocery: ['supermarket', 'grocery_store', 'international_grocery_store', 'organic_grocery_store', 'health_food_store', 'asian_grocery_store', 'mexican_grocery_store'],
  farmers_market: ['farmers_market'],
  school: ['school', 'elementary_school', 'middle_school', 'high_school', 'public_school', 'charter_school', 'college_university', 'community_college', 'adult_education'],
  senior_center: ['senior_center', 'community_center', 'community_services_non_profits'],
  special_needs: ['social_service_organizations', 'disability_services_and_support_organization', 'developmental_disability_services'],
  medical: ['hospital', 'medical_center', 'urgent_care_clinic', 'community_health_center', 'family_practice', 'health_and_medical', 'doctor', 'clinic'],
  pharmacy: ['pharmacy', 'drugstore']
}
const GROUP_OF = new Map(Object.entries(GROUPS).flatMap(([g, list]) => list.map((c) => [c, g])))
export const overtureGroup = (category) => GROUP_OF.get(String(category ?? '').toLowerCase()) ?? null

/** Records below this existence confidence are not kept (Overture: 0 to 1, null when unknown). */
export const MIN_CONFIDENCE = 0.5

export class OvertureTiler {
  constructor() {
    this.tiles = new Map()
    this.kept = 0
    this.dropped = { licence: 0, category: 0, name: 0, location: 0, confidence: 0 }
    this.byDataset = {}
  }

  /** One row of the extract: { id, name, category, confidence, lat, lng, datasets }. */
  add(row) {
    const name = String(row?.name ?? '').trim()
    if (!name) { this.dropped.name++; return }
    if (!Number.isFinite(row.lat) || !Number.isFinite(row.lng)) { this.dropped.location++; return }
    const group = overtureGroup(row.category)
    if (!group) { this.dropped.category++; return }
    if (typeof row.confidence === 'number' && row.confidence < MIN_CONFIDENCE) { this.dropped.confidence++; return }
    if (!licenceOk(row.datasets)) { this.dropped.licence++; return }
    const ds = [...new Set(row.datasets.map(datasetKey))].sort()
    for (const d of ds) this.byDataset[d] = (this.byDataset[d] ?? 0) + 1
    const id = tileKey(row.lat, row.lng)
    let t = this.tiles.get(id)
    if (!t) this.tiles.set(id, (t = []))
    t.push({ id: String(row.id), lat: Number(row.lat.toFixed(7)), lng: Number(row.lng.toFixed(7)), name, group, category: String(row.category), ds, ...(typeof row.confidence === 'number' ? { c: Number(row.confidence.toFixed(3)) } : {}) })
    this.kept++
  }

  /** names/<tile>.json.gz and names/manifest.json; records sorted by id, so an unchanged tile is byte-identical. */
  writeTiles(outDir, release, builtOn) {
    const dir = join(outDir, NAMES_PREFIX)
    mkdirSync(dir, { recursive: true })
    let bytes = 0
    const ids = [...this.tiles.keys()].sort()
    for (const id of ids) {
      const recs = this.tiles.get(id).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const gz = gzipSync(JSON.stringify({ schema: NAMES_SCHEMA, tile: id, release, names: recs }), { level: 9 })
      writeFileSync(join(dir, `${id}.json.gz`), gz)
      bytes += gz.length
    }
    const manifest = {
      schema: NAMES_SCHEMA, release, builtOn, cite: OVERTURE_CITE,
      licences: Object.fromEntries(Object.keys(this.byDataset).sort().map((d) => [d, OVERTURE_LICENCES[d]])),
      kept: this.kept, dropped: this.dropped, byDataset: this.byDataset, tiles: ids.length, bytes,
      note: 'Name-only fill for mapped amenities without a name. Not OpenStreetMap data; no ODbL obligation. Each record lists its datasets (ds); print each dataset\'s credit and the Overture citation wherever a name is shown or exported.'
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    return manifest
  }
}

/** The DuckDB extract for California (the documented bbox filter), one JSON object per line. */
export function overtureSql(release, outFile) {
  if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(release)) throw new Error(`overture: bad release id ${release}`)
  return `INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';
COPY (
  SELECT id, names.primary AS name, taxonomy.primary AS category, confidence,
         ST_Y(geometry) AS lat, ST_X(geometry) AS lng,
         list_transform(sources, s -> s.dataset) AS datasets
  FROM read_parquet('s3://overturemaps-us-west-2/release/${release}/theme=places/type=place/*', hive_partitioning = 1)
  WHERE bbox.xmin BETWEEN -124.5 AND -114.1 AND bbox.ymin BETWEEN 32.5 AND 42.1 AND names.primary IS NOT NULL
) TO '${outFile}' (FORMAT JSON);`
}
