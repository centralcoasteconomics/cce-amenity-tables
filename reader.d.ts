// Types for reader.mjs. The element shapes are the ones Overpass returns, so the app's
// OsmElement (amenitiesOsm.ts) accepts them unchanged.

export type Layer = 'pois' | 'barriers' | 'substations'

/** An element as Overpass prints it: `out center tags` (pois, substations) or `out geom` (barriers). */
export interface OverpassElement {
  type: 'node' | 'way' | 'relation'
  id: number
  /** nodes */
  lat?: number
  lon?: number
  /** ways and relations in pois / substations: the middle of the bounding box, as Overpass computes it */
  center?: { lat: number; lon: number }
  /** ways and relations in pois / substations (extra; Overpass `out bb` names) */
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number }
  /** barriers: every node of the way */
  geometry?: { lat: number; lon: number }[]
  /** only the tags the app reads (lib/tags.mjs *_KEEP_TAGS); a tag is present only when the feature has it */
  tags: Record<string, string>
}

export interface QueryResult {
  /** what `(JSON.parse(text) as OverpassResponse).elements` was; nodes, then ways, then relations, by id */
  elements: OverpassElement[]
  /** OSM data timestamp to cite (the oldest, if two builds met mid-publish), e.g. "2026-10-19T20:21:03Z" */
  vintage: string | null
  osmTimestamps: string[]
  /** tile ids read */
  tiles: string[]
  /** tile ids with no file (no features there); not an error */
  missing: string[]
}

/** One feature as stored in a tile. */
export interface TileFeature {
  t: 'n' | 'w' | 'r'
  id: number
  /** pois / substations: the point (node) or box middle (way, relation) */
  lat?: number
  lng?: number
  /** ways and relations in pois / substations: [south, west, north, east] */
  bbox?: [number, number, number, number]
  /** barriers: [lng, lat] for every node */
  g?: [number, number][]
  tags: Record<string, string>
}

export interface Tile {
  schema: 1
  tile: string
  osmTimestamp: string
  attribution: string
  pois: TileFeature[]
  substations: TileFeature[]
  barriers: TileFeature[]
}

export interface Manifest {
  schema: 1
  buildDate: string
  osmTimestamp: string
  source: string
  attribution: string
  license: 'ODbL-1.0'
  citeAs: string
  tileDeg: number
  totals: { pois: number; substations: number; barriers: number; tiles: number; bytes: number }
  categories: Record<string, number>
  golden: { label: string; ok: boolean; found: string | null }[]
  tiles: Record<string, { pois: number; substations: number; barriers: number; bytes: number }>
}

export interface ReaderOptions {
  /** where tiles/<id>.json.gz and manifest.json live; default DEFAULT_BASE_URL (the data branch) */
  baseUrl?: string
  fetch?: typeof fetch
  /** read a tile yourself (R2, KV, disk); resolve null when there is no such tile */
  loadTile?: (id: string) => Promise<Uint8Array | null>
  /** tiles kept in memory, default 64 */
  cacheTiles?: number
  /** fine layers: read a tile yourself; resolve null when there is no such tile */
  loadFineTile?: (layer: FineLayer, id: string) => Promise<Uint8Array | null>
  /** fine layers: the manifest yourself (it must list `layers.<layer>`); told which layer is asked for */
  loadManifest?: (layer?: FineLayer) => Promise<{ layers?: Partial<Record<FineLayer, FineLayerInfo>> } | null>
  /** fine tiles kept in memory, default 256 */
  cacheFineTiles?: number
  /** refuse a fine layer older than this, default 21 */
  maxAgeDays?: number
  now?: () => number
}

export type FineLayer = 'lines' | 'buildings'

export interface FineLayerInfo {
  prefix: string
  tileDeg: number
  osmTimestamp: string
  features: number
  tiles: number
  bytes: number
  rawBytes: number
}

/** `out tags geom` elements: ways with geometry; building relations with member geometry. */
export interface FineElement {
  /** node: a curb ramp of the lines layer (kerb=lowered or flush, since 2026-12-19), with lat and lon */
  type: 'node' | 'way' | 'relation'
  id: number
  lat?: number
  lon?: number
  geometry?: { lat: number; lon: number }[]
  members?: { type: 'way'; role: string; geometry: { lat: number; lon: number }[] }[]
  tags: Record<string, string>
}

export interface FineQueryResult {
  elements: FineElement[]
  vintage: string | null
  osmTimestamps: string[]
  tiles: string[]
  missing: string[]
}

export interface AmenityTilesReader {
  query(layer: Layer, lat: number, lng: number, radiusM: number): Promise<QueryResult>
  /** Fine layers by box [south, west, north, east]; rejects when the build does not carry the layer or it is stale. */
  queryBox(layer: FineLayer, s: number, w: number, n: number, e: number): Promise<FineQueryResult>
  manifest(): Promise<Manifest>
  tile(id: string): Promise<Tile | null>
  fineTile(layer: FineLayer, id: string): Promise<unknown>
}

export const FINE_DEG: 0.01
export const FINE_PREFIX: Record<FineLayer, string>
export const COORD_SCALE: number
export const FINE_MAX_AGE_DAYS: number
export function fineTileKey(lat: number, lng: number): string
export function fineTilesForBBox(s: number, w: number, n: number, e: number): string[]
export function encodeCoords(coords: [number, number][]): number[]
export function decodeCoords(g: number[]): [number, number][]
export function segmentTouchesBox(a: [number, number], b: [number, number], s: number, w: number, n: number, e: number): boolean
export const TILE_DEG: 0.1
export const SCHEMA: 1
export const ATTRIBUTION: string
export const DEFAULT_BASE_URL: string
export function createReader(opts?: ReaderOptions): AmenityTilesReader
export function sourceLabel(vintage: string | null | undefined): string
export function tileKey(lat: number, lng: number): string
export function tilesForBBox(s: number, w: number, n: number, e: number): string[]
export function tilesForRadius(lat: number, lng: number, radiusM: number): string[]
export function radiusBBox(lat: number, lng: number, radiusM: number): [number, number, number, number]
export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number
export function bboxDistanceM(lat: number, lng: number, bbox: [number, number, number, number]): number
export function lineDistanceM(lat: number, lng: number, coords: [number, number][]): number
export function toOverpassElement(layer: Layer, f: TileFeature): OverpassElement
export function withinRadius(layer: Layer, f: TileFeature, lat: number, lng: number, radiusM: number): boolean
