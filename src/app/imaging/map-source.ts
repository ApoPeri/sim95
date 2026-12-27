// Fetches the real ground about a point: OpenStreetMap features from OpenFreeMap's vector tiles
// and heights from the Terrain Tiles open data set. Both are public, need no key and answer any
// website. The requests name tiles a kilometre or two across and carry nothing about the mission;
// they are only made when a real-map scene is asked for.
import { type ElevationTile, type GroundTiles, type PhotoTile, type TileId, tilesAround } from "../../core/imaging/ground-map.ts";
import { decodeHeights, type Heights } from "../../core/imaging/hills.ts";
import type { GeodeticPosition } from "../../core/types.ts";

const FEATURES_INDEX = "https://tiles.openfreemap.org/planet";
const ELEVATION_TILES = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
export const MAP_ATTRIBUTION = "OpenFreeMap © OpenMapTiles, data from OpenStreetMap; terrain: Mapzen Terrain Tiles (USGS SRTM, 3DEP and GMTED2010, NOAA ETOPO1, EU-DEM and others)";
/** The service asks for at most this many requests at once. */
const PARALLEL = 4;
const TIMEOUT_MS = 20_000;

export interface GroundResult { readonly key: string; readonly ground: GroundTiles; /** What could not be had, if anything. */ readonly note: string }

async function inTurn<T, R>(items: readonly T[], visit: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    for (let k = next++; k < items.length; k = next++) out[k] = await visit(items[k]!);
  }));
  return out;
}

// One limit for everything: a clip asks for several places at once.
let open = 0;
const queue: (() => void)[] = [];
async function get(url: string, signal: AbortSignal): Promise<Response> {
  if (open >= PARALLEL) await new Promise<void>(resolve => queue.push(resolve)); else open += 1;
  try { return await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]), credentials: "omit" }); }
  finally { const next = queue.shift(); if (next) next(); else open -= 1; }
}

// Real satellite photos for live views on the move: EOX's cloudless Sentinel-2 mosaic of 2016 (10 m), CC BY 4.0. Later
// years have holes or may not be used commercially. EOX asks for the credit below, with its links, wherever they show.
const PHOTO_TILES = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g";
export const PHOTO_LEAST_ZOOM = 4, PHOTO_MOST_ZOOM = 14;
export const PHOTO_CREDIT: readonly { readonly text: string; readonly href?: string }[] = [
  { text: "Photo: " }, { text: "EOxCloudless", href: "https://cloudless.eox.at" }, { text: " by EOX (modified Copernicus Sentinel data 2016), " }, { text: "CC BY 4.0", href: "https://creativecommons.org/licenses/by/4.0/" },
];
/** The same in one line. */
export const PHOTO_NOTE = PHOTO_CREDIT.map(({ text, href }) => href ? `${text} (${href})` : text).join("");
/** A line of a picture's report that names where its ground is from. */
export const isCredit = (line: string): boolean => /^(Map|Photo|Terrain): /.test(line);
/** One photo tile, 256 pixels a side, rows from the south. */
export async function fetchPhoto({ z, x, y }: TileId, signal: AbortSignal): Promise<ImageBitmap> {
  const response = await fetch(`${PHOTO_TILES}/${z}/${y}/${x}.jpg`, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]), credentials: "omit" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none", imageOrientation: "flipY" });
  if (bitmap.width === 256 && bitmap.height === 256) return bitmap;
  bitmap.close();
  throw new Error("unexpected photo size");
}

export const TERRAIN_CREDIT = "Terrain: Mapzen Terrain Tiles (USGS SRTM, 3DEP and GMTED2010, NOAA ETOPO1, EU-DEM and others)";
/** The heights of one tile, for the hills of a slanted satellite photo. */
export async function fetchHeights({ z, x, y }: TileId, signal: AbortSignal): Promise<Heights> {
  const response = await get(`${ELEVATION_TILES}/${z}/${x}/${y}.png`, signal);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const image = await pixels(await response.blob());
  if (image.width !== 256 || image.height !== 256) throw new Error("unexpected height tile size");
  return decodeHeights(image.data);
}

let tileUrl: Promise<string> | null = null;
function featureTiles(signal: AbortSignal): Promise<string> {
  tileUrl ??= get(FEATURES_INDEX, signal).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const url = (await response.json() as { tiles?: string[] }).tiles?.[0];
    // Only ever this host, whatever the index says.
    if (!url || new URL(url).host !== new URL(FEATURES_INDEX).host) throw new Error("unexpected tile index");
    return url;
  }).catch(error => { tileUrl = null; throw error; });
  return tileUrl;
}

async function pixels(blob: Blob): Promise<ImageData> {
  // Heights are coded in the exact pixel values: no colour management.
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  return pixelsOf(bitmap);
}
function pixelsOf(bitmap: ImageBitmap): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2D canvas");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

/** Average colour of the globe's own day map about a point: what the region's ground looks like from orbit. */
let dayMap: Promise<HTMLImageElement> | null = null;
async function regionColour(center: GeodeticPosition): Promise<[number, number, number] | null> {
  dayMap ??= (async () => { const image = new Image(); image.src = new URL("textures/earth-day-4k.webp", document.baseURI).href; await image.decode(); return image; })().catch(error => { dayMap = null; throw error; });
  try {
    const image = await dayMap, canvas = document.createElement("canvas");
    canvas.width = canvas.height = 5;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    const u = (center.longitudeRad / (2 * Math.PI) + 0.5) % 1, v = 0.5 - center.latitudeRad / Math.PI;
    const x = Math.min(image.width - 5, Math.max(0, Math.round((u + 1) % 1 * image.width) - 2)), y = Math.min(image.height - 5, Math.max(0, Math.round(v * image.height) - 2));
    context.drawImage(image, x, y, 5, 5, 0, 0, 5, 5);
    const { data } = context.getImageData(0, 0, 5, 5);
    // Near a coast some of these are sea: use the pixels that look like land, if any do.
    const all = Array.from({ length: 25 }, (_, k) => [data[k * 4]! / 255, data[k * 4 + 1]! / 255, data[k * 4 + 2]! / 255] as const);
    const land = all.filter(([r, g, b]) => b <= Math.max(r, g) * 1.05), used = land.length > 0 ? land : all;
    return [0, 1, 2].map(band => used.reduce((sum, rgb) => sum + rgb[band]!, 0) / used.length) as [number, number, number];
  } catch { return null; }
}

// Tiles stay for the session's latest places: neighbouring frames of a clip share most of theirs.
const KEPT_TILES = 160;
const kept = new Map<string, Promise<unknown>>();
function keep<T>(name: string, load: () => Promise<T>): Promise<T> {
  const known = kept.get(name) as Promise<T> | undefined;
  if (known) { kept.delete(name); kept.set(name, known); return known; }
  const loading = load();
  loading.catch(() => { if (kept.get(name) === loading) kept.delete(name); });
  kept.set(name, loading);
  if (kept.size > KEPT_TILES) kept.delete(kept.keys().next().value!);
  return loading;
}

export const FEATURE_ZOOM = 14;
/** The heights hold the sea's bed everywhere at this zoom, 300 m a pixel at most; closer up they are often level there. */
const SEA_BED_ZOOM = 9;
/** Whether any of a tile is at sea level or under it. */
const reachesSea = ({ rgba }: ElevationTile): boolean => { for (let k = 0; k < rgba.length; k += 64) if (rgba[k]! < 128 || rgba[k] === 128 && rgba[k + 1] === 0) return true; return false; };
/** Most tiles a view may take of each kind: a wide one gets coarser tiles. */
const MOST_TILES = 16;
const featureIds = (center: GeodeticPosition, sizeM: number, most = MOST_TILES): TileId[] => tilesAround(center, sizeM + 80, FEATURE_ZOOM, most);
const elevationIds = (center: GeodeticPosition, sizeM: number, most = MOST_TILES): TileId[] => tilesAround(center, sizeM * 1.1, FEATURE_ZOOM, most);
const nameOf = (kind: "features" | "elevation" | "photo", tile: TileId): string => `${kind}/${tile.z}/${tile.x}/${tile.y}`;
const namesOf = (center: GeodeticPosition, sizeM: number, most?: number): string[] => [...featureIds(center, sizeM, most).map(tile => nameOf("features", tile)), ...elevationIds(center, sizeM, most).map(tile => nameOf("elevation", tile))];

/** How many tiles a set of views needs in all. */
export function tileCount(centers: readonly GeodeticPosition[], sizeM: number): number {
  return new Set(centers.flatMap(center => namesOf(center, sizeM))).size;
}

/** How many tiles of a view would have to be fetched. */
export function missingTiles(center: GeodeticPosition, sizeM: number, most?: number, tinted = false): number {
  const names = namesOf(center, sizeM, most);
  if (tinted && performance.now() >= noTintUntilMs) names.push(...tintIds(center, sizeM, most).map(tile => nameOf("photo", tile)));
  return names.filter(name => !kept.has(name)).length;
}

/** Ground is built without its photo's colours if that takes longer, ms. */
const TINT_PATIENCE_MS = 4000;
/** After photos that did not come none are asked for so long, or every piece of ground would wait for them, ms. */
const TINT_PAUSE_MS = 60_000;
let noTintUntilMs = 0;
const tintIds = (center: GeodeticPosition, sizeM: number, most = MOST_TILES): TileId[] => tilesAround(center, sizeM * 1.1 + 100, PHOTO_MOST_ZOOM, most);
/** The photos to tint a place's ground by: all of them or none, or a patch would stand out. */
async function tintPhotos(center: GeodeticPosition, sizeM: number, signal: AbortSignal, most: number): Promise<PhotoTile[]> {
  if (performance.now() < noTintUntilMs) return [];
  try {
    const patience = AbortSignal.any([signal, AbortSignal.timeout(TINT_PATIENCE_MS)]);
    return await inTurn(tintIds(center, sizeM, most), tile => keep(nameOf("photo", tile), async () => ({ tile, side: 256, rgba: pixelsOf(await fetchPhoto(tile, patience)).data })));
  } catch {
    if (!signal.aborted) noTintUntilMs = performance.now() + TINT_PAUSE_MS;
    return [];
  }
}

/** `tinted`: with the satellite photos that natural ground takes its colours from. */
export async function fetchGround(center: GeodeticPosition, sizeM: number, signal: AbortSignal, most = MOST_TILES, tinted = false): Promise<GroundResult> {
  const features = (async () => {
    try {
      const url = await featureTiles(signal);
      return await inTurn(featureIds(center, sizeM, most), async tile => {
        const address = url.replace("{z}", String(tile.z)).replace("{x}", String(tile.x)).replace("{y}", String(tile.y));
        const bytes = await keep(nameOf("features", tile), async () => {
          const response = await get(address, signal);
          // An empty tile (open ocean, say) may simply not exist.
          if (response.status === 404 || response.status === 204) return new Uint8Array(0);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return new Uint8Array(await response.arrayBuffer());
        });
        return { tile, bytes };
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Map tiles not fetched (${error instanceof Error ? error.message : String(error)}). Real map needs the internet.`);
    }
  })();
  const heightTiles = (ids: readonly TileId[]) => inTurn(ids, async (tile): Promise<ElevationTile | null> => {
    const address = `${ELEVATION_TILES}/${tile.z}/${tile.x}/${tile.y}.png`;
    try {
      return await keep(nameOf("elevation", tile), async () => {
        const response = await get(address, signal);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const image = await pixels(await response.blob());
        return { tile, rgba: image.data, side: image.width };
      });
    } catch { return null; }
  }).then(tiles => tiles.filter((tile): tile is ElevationTile => tile !== null));
  const heights = heightTiles(elevationIds(center, sizeM, most));
  // One coarse tile, kept for the whole region, tells how deep the sea is.
  const depths = heights.then(tiles => tiles.some(reachesSea) ? heightTiles(tilesAround(center, sizeM * 1.1, SEA_BED_ZOOM, 4)) : []);
  const [parts, elevation, seaBed, regionRgb, photos] = await Promise.all([features, heights, depths, regionColour(center), tinted ? tintPhotos(center, sizeM, signal, most) : []]);
  signal.throwIfAborted();
  return {
    key: [...parts.map(part => `${part.tile.z}/${part.tile.x}/${part.tile.y}`), elevation.length, seaBed.length, photos.length, regionRgb?.map(value => value.toFixed(3)).join(",")].join("|"),
    ground: { features: parts, elevation, seaBed, regionRgb, photos },
    note: elevation.length > 0 ? "" : "No terrain heights: level ground.",
  };
}
