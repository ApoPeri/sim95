import { WGS84_ECCENTRICITY_SQUARED, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { GeodeticPosition } from "../types.ts";
import { HEIGHT_BLOCK_CELLS, surfaceNormals } from "./geometry.ts";
import { type GroundMap, type LocalPath, type TileId, tilePosition, tileToGeodetic } from "./ground-map.ts";
import { waterField } from "./ocean.ts";
import { wallTone } from "./optical.ts";
import { generateMapScene, MATERIAL } from "./scene.ts";

/**
 * Real ground in pieces that fit together, for a view that slides over it.
 *
 * A piece is one Web Mercator tile's worth of the same scene `generateMapScene` builds for a
 * picture, packed the way a graphics chip takes it. Its light is not worked out here, so a piece
 * serves whatever the Sun, the haze and the sensor do. Neighbours match along their edges: the
 * made-up detail is fixed to the ground, heights count from the map's zero, and each piece is
 * built a little larger than it is, so slopes do not stop at its rim.
 */

/** Cells a side of a piece, and the rim built round it. */
export const TILE_CELLS = 256, TILE_RIM = 8;
/** Cells a side with the rim. */
export const TILE_SPAN = TILE_CELLS + 2 * TILE_RIM;
/** Blocks a side of a piece's coarse height map. */
export const TILE_BLOCKS = TILE_CELLS / HEIGHT_BLOCK_CELLS;

/** Set in the material byte of a cell that is part of a building. */
export const BUILT_FLAG = 128;

/** How far round a point its patterns are fixed to one origin, degrees. */
const REGION_DEG = 0.25;

export interface TileFrame {
  readonly center: GeodeticPosition;
  /** Side from east to west, m. */
  readonly sizeM: number;
  /** A tile is this much longer from east to west than from north to south: they are square on the map, not quite on the ground. */
  readonly northScale: number;
  /** East and north of the region's origin, for the ground's patterns, m. */
  readonly anchorM: readonly [number, number];
}

const RAD = Math.PI / 180;
/** Side of a tile from east to west at a latitude, m. */
export function tileSideM(latitudeRad: number, z: number): number {
  const w = Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED * Math.sin(latitudeRad) ** 2);
  return 2 * Math.PI * WGS84_SEMI_MAJOR_AXIS_M / w * Math.cos(latitudeRad) / 2 ** z;
}

/** East and north of a place from the origin its ground's patterns are fixed to, m. */
export function groundAnchor({ latitudeRad, longitudeRad }: Pick<GeodeticPosition, "latitudeRad" | "longitudeRad">): [number, number] {
  const region = (angleRad: number) => (Math.floor(angleRad / RAD / REGION_DEG) + 0.5) * REGION_DEG * RAD;
  const from = region(latitudeRad), at = tilePosition(latitudeRad, longitudeRad, 0), origin = tilePosition(from, region(longitudeRad), 0), side = tileSideM(from, 0);
  return [(at.x - origin.x) * side, (origin.y - at.y) * side];
}

export function tileFrame({ x, y, z }: TileId): TileFrame {
  const center = { ...tileToGeodetic(x + 0.5, y + 0.5, z), heightM: 0 }, sizeM = tileSideM(center.latitudeRad, z);
  const w2 = 1 - WGS84_ECCENTRICITY_SQUARED * Math.sin(center.latitudeRad) ** 2;
  return { center, sizeM, northScale: w2 / (1 - WGS84_ECCENTRICITY_SQUARED), anchorM: groundAnchor(center) };
}

/** The tiles' own zoom whose cells are no larger than `cellM`, between `least` and `most`. */
export function tileZoomFor(latitudeRad: number, cellM: number, least = 6, most = 17): number {
  return Math.max(least, Math.min(most, Math.ceil(Math.log2(tileSideM(latitudeRad, 0) / TILE_CELLS / cellM) - 1e-9)));
}

export interface GroundTileOptions {
  readonly seed: number;
  /** Moves the traffic and the waves along, s. */
  readonly timeS: number;
  readonly windSpeedMS: number;
  readonly windFromRad?: number | undefined;
  readonly fetchM?: number | undefined;
}

/** Rows run from south to north. All but the heights are without the rim. */
export interface GroundTile {
  /** Square root of the reflectance in three bands, and the material with BUILT_FLAG. */
  readonly colour: Uint8Array;
  /** Surface heights above the map's zero with the rim round them, m. */
  readonly heightM: Float32Array;
  /** East and north slope of the ground or the waves, height above the bare ground, m, and foam. */
  readonly shape: Float32Array;
  /** Buildings: square root of their walls' reflectance, and glass. Water: roughness, over 1.5. */
  readonly walls: Uint8Array;
  /** Highest surface in each block of HEIGHT_BLOCK_CELLS cells. */
  readonly blockMaxM: Float32Array;
  readonly meanM: number;
  readonly maxM: number;
  /** Mean-square slope of the waves drawn; null where there is no water. */
  readonly waveSlopeVariance: number | null;
}

const stretched = (path: LocalPath, scale: number): LocalPath => path.map((value, k) => k % 2 === 1 ? value * scale : value) as LocalPath;

/** The map as the tile has it: square. */
export function squareMap(map: GroundMap, northScale: number): GroundMap {
  const rings = (paths: readonly LocalPath[]) => paths.map(path => stretched(path, northScale));
  return {
    ...map, areas: map.areas.map(area => ({ ...area, rings: rings(area.rings) })), buildings: map.buildings.map(item => ({ ...item, rings: rings(item.rings) })),
    lines: map.lines.map(line => ({ ...line, path: stretched(line.path, northScale) })),
  };
}

/** Side of the ground a tile is built from, m. */
export const tileSceneSideM = (frame: TileFrame): number => frame.sizeM * TILE_SPAN / TILE_CELLS;

/** `map` covers tileSceneSideM about the tile's centre and has been through squareMap. */
export function buildGroundTile(map: GroundMap, frame: TileFrame, options: GroundTileOptions): GroundTile {
  const scene = generateMapScene(map, { sizeM: tileSceneSideM(frame), cells: TILE_SPAN, seed: options.seed, timeS: options.timeS, anchorM: frame.anchorM });
  const datum = scene.datumM ?? 0, normals = surfaceNormals(scene), n = TILE_CELLS;
  const water = waterField(scene, { windSpeedMS: options.windSpeedMS, windFromRad: options.windFromRad, fetchM: options.fetchM, timeS: options.timeS });
  const colour = new Uint8Array(n * n * 4), shape = new Float32Array(n * n * 4), walls = new Uint8Array(n * n * 4), heightM = new Float32Array(TILE_SPAN * TILE_SPAN);
  const blockMaxM = new Float32Array(TILE_BLOCKS * TILE_BLOCKS).fill(-Infinity), tones = scene.objects.map(object => wallTone(object, scene.seed));
  // The height data goes on under the sea, where each tile would find a level of its own.
  for (let index = 0; index < heightM.length; index += 1) {
    const height = scene.surfaceM[index]! + datum;
    heightM[index] = scene.material[index] === MATERIAL.water && height < 0 ? 0 : height;
  }
  let sum = 0, maxM = -Infinity;
  const root = (value: number) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, value))));
  for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) {
    const from = (y + TILE_RIM) * TILE_SPAN + x + TILE_RIM, to = (y * n + x) * 4, material = scene.material[from]!, isWater = material === MATERIAL.water, built = scene.built![from]!;
    const height = heightM[from]!, block = (y / HEIGHT_BLOCK_CELLS | 0) * TILE_BLOCKS + (x / HEIGHT_BLOCK_CELLS | 0);
    for (let band = 0; band < 3; band += 1) colour[to + band] = root(scene.albedo[from * 3 + band]!);
    colour[to + 3] = material + (built > 0 ? BUILT_FLAG : 0);
    if (isWater && water) {
      shape[to] = water.slopeE[from]!; shape[to + 1] = water.slopeN[from]!; shape[to + 3] = water.foam[from]!;
      walls[to] = Math.round(255 * Math.min(1, water.roughness[from]! / 1.5));
    } else {
      const up = normals[from * 3 + 2]!;
      shape[to] = -normals[from * 3]! / up; shape[to + 1] = -normals[from * 3 + 1]! / up;
    }
    shape[to + 2] = scene.surfaceM[from]! - scene.terrainM[from]!;
    const tone = built > 0 ? tones[built - 1] : undefined;
    if (tone) { for (let band = 0; band < 3; band += 1) walls[to + band] = root(tone[band]!); walls[to + 3] = Math.round(255 * tone[3]); }
    if (height > blockMaxM[block]!) blockMaxM[block] = height;
    if (height > maxM) maxM = height;
    sum += height;
  }
  return { colour, heightM, shape, walls, blockMaxM, meanM: sum / (n * n), maxM, waveSlopeVariance: water ? water.resolvedSlopeVariance : null };
}
