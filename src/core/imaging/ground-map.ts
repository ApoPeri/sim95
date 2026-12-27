import type { GeodeticPosition } from "../types.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { ecefToLocal, localFrame } from "./geometry.ts";

/**
 * Real ground for the imaging simulators: OpenStreetMap features (Mapbox vector tiles in the
 * OpenMapTiles layout) and an elevation raster (Terrarium tiles), brought into a scene's local
 * east-north-up metres. Decoding only: the caller fetches the tiles, and generateMapScene
 * (scene.ts) draws them on a scene grid.
 */

/** Rings or lines as flat east, north pairs, m. */
export type LocalPath = Float32Array;

export interface GroundArea { readonly layer: "water" | "landcover" | "landuse" | "park" | "aeroway" | "transportation"; readonly kind: string; readonly rings: readonly LocalPath[]; /** Buildings of the whole map tile it came in, per km². */ readonly buildingsPerKm2?: number; /** Service roads of that tile, km per km². */ readonly serviceKmPerKm2?: number; /** Way its sides and the buildings and service roads of that tile run, or square to it, clockwise from east, rad. */ readonly alongRad?: number }
/** `key` is the same for a feature wherever the scene is centred, so what is made up about it stays put. */
export interface GroundBuilding { readonly key: number; readonly rings: readonly LocalPath[]; readonly heightM: number; readonly baseM: number }
export interface GroundLine { readonly key: number; readonly layer: "transportation" | "waterway" | "aeroway"; readonly kind: string; readonly minor: boolean; readonly bridge: boolean; readonly path: LocalPath }

export interface GroundElevation {
  /** Heights above the ellipsoid or sea level, m; row 0 is the south edge. */
  readonly heightsM: Float32Array;
  readonly side: number;
  /** Side of the square it covers, centred on the scene. */
  readonly spanM: number;
}

/** Plain data: it can be posted to a worker. */
export interface GroundMap {
  readonly center: GeodeticPosition;
  readonly areas: readonly GroundArea[];
  readonly buildings: readonly GroundBuilding[];
  readonly lines: readonly GroundLine[];
  /** Null where no elevation could be had: the ground is then level. */
  readonly elevation: GroundElevation | null;
  /** The bed of the sea in view, from a coarse tile: the fine ones are mostly level there. */
  readonly seaBed?: GroundElevation | null;
  /** Average colour of the region's land from orbit (sRGB, 0–1), which bare ground is tinted by. */
  readonly regionRgb: readonly [number, number, number] | null;
  /** What a satellite photo shows there, which natural ground is tinted by. */
  readonly photo?: GroundPhoto | null;
}

/** Reflectance in three bands about the centre, rows from the south; NaN where there is no photo. */
export interface GroundPhoto { readonly rgb: Float32Array; readonly side: number; readonly spanM: number }

// --- Tile arithmetic -------------------------------------------------------------------------

/** Web Mercator, and so the tiles, end here. */
export const MAP_LATITUDE_LIMIT_RAD = 85 * Math.PI / 180;

export interface TileId { readonly z: number; readonly x: number; readonly y: number }

export function tilePosition(latitudeRad: number, longitudeRad: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  return { x: (longitudeRad / (2 * Math.PI) + 0.5) * n, y: (0.5 - Math.asinh(Math.tan(latitudeRad)) / (2 * Math.PI)) * n };
}

export function tileToGeodetic(x: number, y: number, z: number): { latitudeRad: number; longitudeRad: number } {
  const n = 2 ** z;
  return { latitudeRad: Math.atan(Math.sinh((0.5 - y / n) * 2 * Math.PI)), longitudeRad: (x / n - 0.5) * 2 * Math.PI };
}

/** Tiles covering a square `spanM` wide about a point, at `z` or the deepest shallower zoom that needs no more than `most`. */
export function tilesAround(center: Pick<GeodeticPosition, "latitudeRad" | "longitudeRad">, spanM: number, z: number, most = 16): TileId[] {
  if (Math.abs(center.latitudeRad) > MAP_LATITUDE_LIMIT_RAD) throw new RangeError("Map tiles stop at 85° latitude; use one of the synthetic scenes nearer the poles");
  for (let zoom = z; ; zoom -= 1) {
    const at = tilePosition(center.latitudeRad, center.longitudeRad, zoom), n = 2 ** zoom;
    const reach = spanM / 2 / (40_075_017 * Math.cos(center.latitudeRad)) * n;
    const x0 = Math.floor(at.x - reach), x1 = Math.floor(at.x + reach), y0 = Math.max(0, Math.floor(at.y - reach)), y1 = Math.min(n - 1, Math.floor(at.y + reach));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > most && zoom > 0) continue;
    const tiles: TileId[] = [];
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) tiles.push({ z: zoom, x: ((x % n) + n) % n, y });
    return tiles;
  }
}

// --- Vector tiles ------------------------------------------------------------------------------

// Browsers and Node both have it, but the core compiles without either one's types.
declare const TextDecoder: { new(): { decode(bytes: Uint8Array): string } };

/** The few protocol-buffer readings a vector tile needs. */
class Reader {
  at: number;
  readonly end: number;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array, at = 0, end = bytes.length) { this.bytes = bytes; this.at = at; this.end = end; }
  varint(): number {
    let value = 0, scale = 1;
    for (let k = 0; k < 10; k += 1) {
      if (this.at >= this.end) throw new RangeError("Map tile is cut short");
      const byte = this.bytes[this.at++]!;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
    throw new RangeError("Map tile holds a malformed number");
  }
  /** The next field's bytes as a reader of its own. */
  message(): Reader {
    const length = this.varint(), start = this.at;
    if (start + length > this.end) throw new RangeError("Map tile is cut short");
    this.at = start + length;
    return new Reader(this.bytes, start, this.at);
  }
  text(): string { const m = this.message(); return new TextDecoder().decode(this.bytes.subarray(m.at, m.end)); }
  float(size: 4 | 8): number {
    if (this.at + size > this.end) throw new RangeError("Map tile is cut short");
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.at, size);
    this.at += size;
    return size === 4 ? view.getFloat32(0, true) : view.getFloat64(0, true);
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.at += 8;
    else if (wire === 2) this.message();
    else if (wire === 5) this.at += 4;
    else throw new RangeError("Map tile holds an unknown field type");
  }
}

type TagValue = string | number | boolean;
export interface TileFeature { readonly layer: string; readonly type: 1 | 2 | 3; readonly tags: Readonly<Record<string, TagValue>>; /** Paths in tile units, 0–1 across the tile. */ readonly paths: readonly Float64Array[] }

const zigzag = (value: number): number => value % 2 === 1 ? -(value + 1) / 2 : value / 2;

/** Features of the named layers of a Mapbox vector tile (specification 2.1). */
export function decodeVectorTile(bytes: Uint8Array, layers: ReadonlySet<string>): TileFeature[] {
  const out: TileFeature[] = [];
  const tile = new Reader(bytes);
  while (tile.at < tile.end) {
    const key = tile.varint();
    if (key !== (3 << 3 | 2)) { tile.skip(key & 7); continue; }
    const layer = tile.message();
    let name = "", extent = 4096;
    const keys: string[] = [], values: TagValue[] = [], features: Reader[] = [];
    while (layer.at < layer.end) {
      const field = layer.varint();
      switch (field >> 3) {
        case 1: name = layer.text(); break;
        case 2: features.push(layer.message()); break;
        case 3: keys.push(layer.text()); break;
        case 4: values.push(tagValue(layer.message())); break;
        case 5: extent = layer.varint(); break;
        default: layer.skip(field & 7);
      }
    }
    if (!layers.has(name)) continue;
    for (const feature of features) {
      let type = 0, geometry: Reader | null = null;
      const tags: Record<string, TagValue> = {};
      while (feature.at < feature.end) {
        const field = feature.varint();
        if (field >> 3 === 2) { const pairs = feature.message(); while (pairs.at < pairs.end) { const k = keys[pairs.varint()], v = values[pairs.varint()]; if (k !== undefined && v !== undefined) tags[k] = v; } }
        else if (field >> 3 === 3) type = feature.varint();
        else if (field >> 3 === 4) geometry = feature.message();
        else feature.skip(field & 7);
      }
      if (geometry && (type === 1 || type === 2 || type === 3)) out.push({ layer: name, type, tags, paths: tilePaths(geometry, extent, type === 3) });
    }
  }
  return out;
}

function tagValue(value: Reader): TagValue {
  let out: TagValue = "";
  while (value.at < value.end) {
    const field = value.varint();
    switch (field >> 3) {
      case 1: out = value.text(); break;
      case 2: out = value.float(4); break;
      case 3: out = value.float(8); break;
      case 4: case 5: out = value.varint(); break;
      case 6: out = zigzag(value.varint()); break;
      case 7: out = value.varint() !== 0; break;
      default: value.skip(field & 7);
    }
  }
  return out;
}

function tilePaths(geometry: Reader, extent: number, closed: boolean): Float64Array[] {
  const paths: Float64Array[] = [];
  let x = 0, y = 0, path: number[] = [];
  const finish = () => { if (path.length >= 4) paths.push(Float64Array.from(path)); path = []; };
  while (geometry.at < geometry.end) {
    const command = geometry.varint(), id = command & 7;
    if (id === 7) { if (closed && path.length >= 6) path.push(path[0]!, path[1]!); continue; }
    if (id !== 1 && id !== 2) throw new RangeError("Map tile holds an unknown drawing command");
    for (let count = command >> 3; count > 0; count -= 1) {
      x += zigzag(geometry.varint()); y += zigzag(geometry.varint());
      if (id === 1) finish();
      path.push(x / extent, y / extent);
    }
  }
  finish();
  return paths;
}

/** A feature's identity: its tile and first point. */
function featureKey(tile: TileId, path: Float64Array): number {
  let h = Math.imul(tile.x, 0x27d4eb2d) ^ Math.imul(tile.y, 0x165667b1) ^ Math.imul(Math.round(path[0]! * 4096), 0x9e3779b1) ^ Math.imul(Math.round(path[1]! * 4096), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return (h ^ (h >>> 13)) >>> 0;
}

// --- Into the scene's frame ----------------------------------------------------------------------

/** Separates a multipolygon's rings into polygons: each outer ring (clockwise as seen on the tile) with the holes after it. */
function splitPolygons(rings: readonly Float64Array[]): Float64Array[][] {
  const polygons: Float64Array[][] = [];
  for (const ring of rings) {
    let twice = 0;
    for (let k = 0; k + 3 < ring.length; k += 2) twice += ring[k]! * ring[k + 3]! - ring[k + 2]! * ring[k + 1]!;
    if (twice > 0 || polygons.length === 0) polygons.push([ring]); else polygons.at(-1)!.push(ring);
  }
  return polygons;
}

const MAP_LAYERS: ReadonlySet<string> = new Set(["water", "landcover", "landuse", "park", "aeroway", "transportation", "waterway", "building"]);

/** Adds the ways the sides of some paths run to `to`, long ones first: a sum of their directions turned four times over, so that sides square to each other agree. In tile units, so it is the same wherever the scene is centred. */
function addSides(to: [number, number], paths: readonly Float64Array[], closed: boolean): void {
  for (const path of paths) for (let k = closed ? 0 : 2; k < path.length; k += 2) {
    const from = k === 0 ? path.length - 2 : k - 2, u = path[k]!, v = path[k + 1]!, du = u - path[from]!, dv = v - path[from + 1]!;
    // Where the tile's edge cuts an outline is no side of it.
    if ((du === 0 && (u <= 0 || u >= 1)) || (dv === 0 && (v <= 0 || v >= 1))) continue;
    const c = du * du - dv * dv, s = 2 * du * dv, square = du * du + dv * dv;
    if (square === 0) continue;
    to[0] += (c * c - s * s) / square; to[1] += 2 * c * s / square;
  }
}

/** Features of one vector tile in local metres, leaving out what lies beyond the scene. */
export function groundFeatures(bytes: Uint8Array, tile: TileId, center: GeodeticPosition, sizeM: number): Pick<GroundMap, "areas" | "buildings" | "lines"> {
  const frame = localFrame(center), reach = sizeM / 2 + 40;
  // Tile units to local metres: over a tile of a few km the mapping is smooth, so a 2 × 2 patch of exact points carries it.
  const corner = (u: number, v: number) => ecefToLocal(frame, geodeticToEcef({ ...tileToGeodetic(tile.x + u, tile.y + v, tile.z), heightM: center.heightM }));
  const exact = tile.z >= 12 ? null : corner;
  const c00 = corner(0, 0), c10 = corner(1, 0), c01 = corner(0, 1), c11 = corner(1, 1);
  const local = (path: Float64Array): LocalPath | null => {
    const out = new Float32Array(path.length);
    let e0 = Infinity, e1 = -Infinity, n0 = Infinity, n1 = -Infinity;
    for (let k = 0; k < path.length; k += 2) {
      const u = path[k]!, v = path[k + 1]!;
      const p = exact ? exact(u, v) : null;
      const mix = (axis: 0 | 1) => p ? p[axis] : (c00[axis] * (1 - u) + c10[axis] * u) * (1 - v) + (c01[axis] * (1 - u) + c11[axis] * u) * v;
      const e = mix(0), n = mix(1);
      out[k] = e; out[k + 1] = n;
      e0 = Math.min(e0, e); e1 = Math.max(e1, e); n0 = Math.min(n0, n); n1 = Math.max(n1, n);
    }
    return e0 > reach || e1 < -reach || n0 > reach || n1 < -reach ? null : out;
  };
  const areas: GroundArea[] = [], buildings: GroundBuilding[] = [], lines: GroundLine[] = [];
  const number = (value: TagValue | undefined, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const features = decodeVectorTile(bytes, MAP_LAYERS), sideKm = 40075 * Math.cos(center.latitudeRad) / 2 ** tile.z;
  const buildingsPerKm2 = features.reduce((sum, item) => sum + (item.type === 3 && item.layer === "building" ? item.paths.length : 0), 0) / sideKm ** 2;
  let serviceSides = 0;
  const sides: [number, number] = [0, 0];
  for (const { type, layer, tags, paths } of features) {
    if (type === 3 && layer === "building") addSides(sides, paths, true);
    if (type !== 2 || layer !== "transportation" || tags.class !== "service") continue;
    addSides(sides, paths, false);
    for (const path of paths) for (let k = 2; k < path.length; k += 2) serviceSides += Math.hypot(path[k]! - path[k - 2]!, path[k + 1]! - path[k - 1]!);
  }
  const serviceKmPerKm2 = serviceSides / sideKm;
  for (const feature of features) {
    const { layer, tags } = feature;
    if (feature.type === 1 || tags.brunnel === "tunnel" || tags.indoor === 1) continue;
    if (feature.type === 3 && layer === "building") {
      // One feature often holds a whole block of separate buildings.
      const heightM = Math.min(900, Math.max(2.5, number(tags.render_height, 5))), baseM = Math.max(0, number(tags.render_min_height, 0));
      for (const polygon of splitPolygons(feature.paths)) {
        const outer = local(polygon[0]!);
        if (outer) buildings.push({ key: featureKey(tile, polygon[0]!), rings: [outer, ...polygon.slice(1).map(local).filter((path): path is LocalPath => path !== null)], heightM, baseM });
      }
      continue;
    }
    const kept = feature.paths.map(path => ({ key: featureKey(tile, path), path: local(path) })).filter((item): item is { key: number; path: LocalPath } => item.path !== null);
    const paths = kept.map(item => item.path);
    if (paths.length === 0) continue;
    const kind = String(tags.subclass && layer === "landcover" ? tags.class ?? tags.subclass : tags.class ?? "");
    if (feature.type === 3) {
      const along: [number, number] = [...sides];
      addSides(along, feature.paths, true);
      if (layer !== "waterway") areas.push({ layer: layer as GroundArea["layer"], kind, rings: paths, buildingsPerKm2, serviceKmPerKm2, alongRad: Math.atan2(along[1], along[0]) / 4 });
    } else if (layer === "transportation" || layer === "waterway" || layer === "aeroway") {
      for (const { key, path } of kept) lines.push({ key, layer, kind, minor: tags.ramp === 1 || tags.service !== undefined, bridge: tags.brunnel === "bridge", path });
    }
  }
  return { areas, buildings, lines };
}

export interface ElevationTile { readonly tile: TileId; /** RGBA, 8-bit, row 0 north. */ readonly rgba: Uint8ClampedArray | Uint8Array; readonly side: number }

/** Cubic B-spline weights of the four pixels about a point. */
const spline = (t: number): number[] => [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6, t ** 3 / 6];

/** Terrarium tiles (height = 256 R + G + B/256 − 32768 m) resampled to a grid about the scene centre; null when none covers it. `smooth` rounds the steps between pixels much larger than the ground's detail. */
export function groundElevation(tiles: readonly ElevationTile[], center: GeodeticPosition, sizeM: number, smooth = false): GroundElevation | null {
  if (tiles.length === 0) return null;
  const byKey = new Map(tiles.map(item => [`${item.tile.x}/${item.tile.y}`, item]));
  const z = tiles[0]!.tile.z, n = 2 ** z, pixels = tiles[0]!.side;
  const spanM = sizeM * 1.1, side = Math.min(129, Math.max(17, Math.round(spanM / 15) + 1));
  const height = (px: number, py: number): number | null => {
    const tx = ((Math.floor(px / pixels) % n) + n) % n, ty = Math.floor(py / pixels), item = byKey.get(`${tx}/${ty}`);
    if (!item) return null;
    const k = ((py - ty * pixels) * pixels + (((px % pixels) + pixels) % pixels)) * 4;
    return item.rgba[k]! * 256 + item.rgba[k + 1]! + item.rgba[k + 2]! / 256 - 32768;
  };
  const metresPerRadian = 6_371_000, heightsM = new Float32Array(side * side);
  let last = 0, found = 0;
  for (let row = 0; row < side; row += 1) {
    for (let col = 0; col < side; col += 1) {
      const e = (col / (side - 1) - 0.5) * spanM, north = (row / (side - 1) - 0.5) * spanM;
      const at = tilePosition(center.latitudeRad + north / metresPerRadian, center.longitudeRad + e / (metresPerRadian * Math.cos(center.latitudeRad)), z);
      const fx = at.x * pixels - 0.5, fy = at.y * pixels - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
      let sum = 0, weight = 0;
      const near = smooth ? spline(tx).flatMap((wx, i) => spline(ty).map((wy, j) => [i - 1, j - 1, wx * wy] as const)) : [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]] as const;
      for (const [dx, dy, w] of near) {
        const h = height(x0 + dx, y0 + dy);
        if (h !== null) { sum += h * w; weight += w; }
      }
      if (weight > 0) { last = sum / weight; found += 1; }
      heightsM[row * side + col] = last;
    }
  }
  return found > 0 ? { heightsM, side, spanM } : null;
}

/** Fetched tiles about a place, not yet decoded. Plain data: it can be posted to a worker. */
export interface PhotoTile { readonly tile: TileId; /** Four bytes a pixel, rows from the south. */ readonly rgba: ArrayLike<number>; readonly side: number }
export interface GroundTiles {
  readonly features: readonly { readonly tile: TileId; readonly bytes: Uint8Array }[];
  readonly elevation: readonly ElevationTile[];
  /** Coarse ones, where there is sea. */
  readonly seaBed?: readonly ElevationTile[];
  readonly regionRgb: GroundMap["regionRgb"];
  /** Satellite photos of one zoom, to tint natural ground by. */
  readonly photos?: readonly PhotoTile[];
}

export function groundMapFromTiles(tiles: GroundTiles, center: GeodeticPosition, sizeM: number): GroundMap {
  const parts = tiles.features.map(item => groundFeatures(item.bytes, item.tile, center, sizeM));
  return {
    center, areas: parts.flatMap(part => part.areas), buildings: parts.flatMap(part => part.buildings), lines: parts.flatMap(part => part.lines),
    elevation: groundElevation(tiles.elevation, center, sizeM), ...(tiles.seaBed?.length ? { seaBed: groundElevation(tiles.seaBed, center, sizeM, true) } : {}), regionRgb: tiles.regionRgb,
    ...(tiles.photos?.length ? { photo: groundPhoto(tiles.photos, center, sizeM) } : {}),
  };
}

/** A cloudless mosaic's value from 0 to 1 as reflectance: its gain, the haze still in it, and how much of its enriched colour is real. Fitted to Sentinel-2's calibrated reflectance at 46 places. */
export const PHOTO_GAIN = 0.308, PHOTO_HAZE = [0.004, 0.009, 0.025] as const, PHOTO_COLOUR = 0.84;
/** Metres between the points a photo is taken over at: about its own pixels, but no more than so many of them a side. */
const PHOTO_STEP_M = 10, PHOTO_MOST_SIDE = 512;
/** A photo file keeps colour more coarsely than light: its colour is taken over this many points either way. */
const PHOTO_COLOUR_REACH = 2;

/** The photo about a place, from tiles of one zoom with rows from the south. */
export function groundPhoto(tiles: readonly PhotoTile[], center: GeodeticPosition, sizeM: number): GroundPhoto {
  const stepM = Math.max(PHOTO_STEP_M, sizeM / PHOTO_MOST_SIDE), spanM = sizeM + 2 * (PHOTO_COLOUR_REACH + 2) * stepM, side = Math.ceil(spanM / stepM) + 1, rgb = new Float32Array(side * side * 3).fill(NaN), z = tiles[0]!.tile.z, n = 2 ** z;
  const at = tilePosition(center.latitudeRad, center.longitudeRad, z), tileM = 40_075_017 * Math.cos(center.latitudeRad) / n, byPlace = new Map(tiles.map(item => [`${item.tile.x}/${item.tile.y}`, item]));
  const value = (px: number, py: number, band: number, cells: number): number => {
    const tx = Math.floor(px / cells), ty = Math.floor(py / cells), item = byPlace.get(`${((tx % n) + n) % n}/${ty}`);
    return item ? item.rgba[((cells - 1 - (py - ty * cells)) * cells + px - tx * cells) * 4 + band]! / 255 : NaN;
  };
  const cells = tiles[0]!.side, seen = [0, 0, 0];
  for (let row = 0; row < side; row += 1) for (let column = 0; column < side; column += 1) {
    const x = (at.x + (column / (side - 1) - 0.5) * spanM / tileM) * cells - 0.5, y = (at.y - (row / (side - 1) - 0.5) * spanM / tileM) * cells - 0.5, px = Math.floor(x), py = Math.floor(y), fx = x - px, fy = y - py;
    for (let band = 0; band < 3; band += 1) {
      const raw = (value(px, py, band, cells) * (1 - fx) + value(px + 1, py, band, cells) * fx) * (1 - fy) + (value(px, py + 1, band, cells) * (1 - fx) + value(px + 1, py + 1, band, cells) * fx) * fy;
      seen[band] = Math.max(0.003, PHOTO_GAIN * raw - PHOTO_HAZE[band]!);
    }
    const grey = 0.3 * seen[0]! + 0.59 * seen[1]! + 0.11 * seen[2]!;
    for (let band = 0; band < 3; band += 1) rgb[(row * side + column) * 3 + band] = Math.max(0.003, grey + (seen[band]! - grey) * PHOTO_COLOUR);
  }
  const smooth = new Float32Array(rgb.length), light = (k: number) => 0.3 * rgb[k]! + 0.59 * rgb[k + 1]! + 0.11 * rgb[k + 2]!, within = (value: number) => Math.max(0, Math.min(side - 1, value));
  for (let row = 0; row < side; row += 1) for (let column = 0; column < side; column += 1) {
    const sum = [0, 0, 0], at = (row * side + column) * 3;
    let all = 0;
    for (let y = -PHOTO_COLOUR_REACH; y <= PHOTO_COLOUR_REACH; y += 1) for (let x = -PHOTO_COLOUR_REACH; x <= PHOTO_COLOUR_REACH; x += 1) {
      const from = (within(row + y) * side + within(column + x)) * 3, grey = light(from);
      // Points as bright as this one share its colour; those across an edge do not.
      const weight = 1 / (0.02 + Math.abs(Math.log(grey / light(at)))) / grey;
      if (!(weight > 0)) continue;
      all += weight * grey;
      for (let band = 0; band < 3; band += 1) sum[band]! += weight * rgb[from + band]!;
    }
    for (let band = 0; band < 3; band += 1) smooth[at + band] = light(at) * sum[band]! / all;
  }
  return { rgb: smooth, side, spanM };
}
