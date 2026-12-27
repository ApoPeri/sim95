import { WGS84_ECCENTRICITY_SQUARED, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { GeodeticPosition } from "../types.ts";
import { HEIGHT_BLOCK_CELLS, surfaceNormals } from "./geometry.ts";
import { type GroundMap, type LocalPath, type TileId, tilePosition, tileToGeodetic } from "./ground-map.ts";
import { waterField } from "./ocean.ts";
import { wallHeading, wallId } from "./optical.ts";
import { generateMapScene, lattice, MATERIAL, SCRUB, TINT, YARDS } from "./scene.ts";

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

/** In the third number of a cell's making: its wall's heading is known (12 bits, a full turn), and it is a warehouse's. */
export const HEADING_KNOWN = 1 << 12, WAREHOUSE = 1 << 13;
/** Building heights are kept in steps of this, m, and the roughness of water up to this. */
export const HEIGHT_STEP_M = 0.05, MOST_ROUGHNESS = 1.5;
/** Lamplight is kept as a fourth root, up to this radiance, W m⁻² sr⁻¹ µm⁻¹. */
export const LAMP_MOST = 0.5;
const lampByte = (radiance: number): number => Math.round(255 * Math.min(1, radiance / LAMP_MOST) ** 0.25);

/** How far round a point its patterns are fixed to one origin, degrees. */
const REGION_DEG = 0.25;
/** How far apart regions may start in the pattern, m. */
const REGION_APART_M = 4e6;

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
  const region = (angleRad: number) => Math.floor(angleRad / RAD / REGION_DEG), middle = (index: number) => (index + 0.5) * REGION_DEG * RAD;
  const row = region(latitudeRad), column = region(longitudeRad), from = middle(row), at = tilePosition(latitudeRad, longitudeRad, 0), origin = tilePosition(from, middle(column), 0), side = tileSideM(from, 0);
  // Each region starts somewhere else in the pattern, or it would come round again in the next.
  return [(at.x - origin.x) * side + Math.floor(lattice(column, row, 81) * REGION_APART_M), (origin.y - at.y) * side + Math.floor(lattice(column, row, 82) * REGION_APART_M)];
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
  /** MapSceneOptions.yards. */
  readonly yards?: number;
  /** MapSceneOptions.scrub. */
  readonly scrub?: number;
  /** MapSceneOptions.snowM. */
  readonly snowM?: number;
  /** MapSceneOptions.tint. */
  readonly tint?: number;
  /** MapSceneOptions.greenness. */
  readonly greenness?: number;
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
  /** Buildings: wallId, height, and which way the wall below faces with its flags. Water: its roughness in place of the height. Then the share of windows lit after dark, all of 65535. */
  readonly made: Uint16Array;
  /** Light of lamps leaving the ground, three bands and one spare, and its mean over each block: lampByte. */
  readonly lamps: Uint8Array;
  readonly glow: Uint8Array;
  /** The mean of the lamps, three bands. */
  readonly lampMean: readonly number[];
  /** Highest surface in each block of HEIGHT_BLOCK_CELLS cells. */
  readonly blockMaxM: Float32Array;
  readonly meanM: number;
  readonly minM: number;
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
  const scene = generateMapScene(map, { sizeM: tileSceneSideM(frame), cells: TILE_SPAN, seed: options.seed, yards: options.yards ?? YARDS, greenness: options.greenness ?? 1, scrub: options.scrub ?? SCRUB, snowM: options.snowM ?? 0, tint: options.tint ?? TINT, timeS: options.timeS, anchorM: frame.anchorM });
  const datum = scene.datumM ?? 0, normals = surfaceNormals(scene), n = TILE_CELLS;
  const water = waterField(scene, { windSpeedMS: options.windSpeedMS, windFromRad: options.windFromRad, fetchM: options.fetchM, timeS: options.timeS });
  const colour = new Uint8Array(n * n * 4), shape = new Float32Array(n * n * 4), made = new Uint16Array(n * n * 4), lamps = new Uint8Array(n * n * 4), heightM = new Float32Array(TILE_SPAN * TILE_SPAN);
  const blockMaxM = new Float32Array(TILE_BLOCKS * TILE_BLOCKS).fill(-Infinity), blockLamps = new Float32Array(TILE_BLOCKS * TILE_BLOCKS * 3);
  // The height data goes on under the sea, where each tile would find a level of its own.
  for (let index = 0; index < heightM.length; index += 1) {
    const height = scene.surfaceM[index]! + datum;
    heightM[index] = scene.material[index] === MATERIAL.water && height < 0 ? 0 : height;
  }
  let sum = 0, minM = Infinity, maxM = -Infinity;
  const { surfaceM } = scene, stepM = 1.5 * scene.cellM, ways = [1, -1, TILE_SPAN, -TILE_SPAN, TILE_SPAN + 1, TILE_SPAN - 1, 1 - TILE_SPAN, -1 - TILE_SPAN];
  const root = (value: number) => Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, value))));
  for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) {
    const from = (y + TILE_RIM) * TILE_SPAN + x + TILE_RIM, to = (y * n + x) * 4, material = scene.material[from]!, isWater = material === MATERIAL.water, built = scene.built![from]!;
    const height = heightM[from]!, block = (y / HEIGHT_BLOCK_CELLS | 0) * TILE_BLOCKS + (x / HEIGHT_BLOCK_CELLS | 0);
    for (let band = 0; band < 3; band += 1) colour[to + band] = root(scene.albedo[from * 3 + band]!);
    colour[to + 3] = material + (built > 0 ? BUILT_FLAG : 0);
    if (isWater && water) {
      shape[to] = water.slopeE[from]!; shape[to + 1] = water.slopeN[from]!; shape[to + 3] = water.foam[from]!;
      made[to + 1] = Math.round(65535 * Math.min(1, water.roughness[from]! / MOST_ROUGHNESS));
    } else {
      const up = normals[from * 3 + 2]!;
      shape[to] = -normals[from * 3]! / up; shape[to + 1] = -normals[from * 3 + 1]! / up;
    }
    shape[to + 2] = scene.surfaceM[from]! - scene.terrainM[from]!;
    const object = built > 0 ? scene.objects[built - 1] : undefined;
    if (object) {
      made[to] = wallId(object); made[to + 1] = Math.min(65535, Math.round(object.heightM / HEIGHT_STEP_M));
      made[to + 2] = object.kind === "warehouse" ? WAREHOUSE : 0;
      // Only a cell at the edge of something has a wall: it is taken half way up.
      let lowest = surfaceM[from]!;
      for (const way of ways) lowest = Math.min(lowest, surfaceM[from + way]!);
      const heading = surfaceM[from]! - lowest > stepM ? wallHeading(scene, from, (surfaceM[from]! + lowest) / 2, object.headingRad) : null;
      if (heading !== null) made[to + 2]! |= HEADING_KNOWN | Math.round(heading / (2 * Math.PI) * 4096) & 4095;
    }
    made[to + 3] = Math.round(65535 * Math.min(1, scene.windows?.[from] ?? 0));
    for (let band = 0; band < 3; band += 1) { const light = scene.lights[from * 3 + band]!; lamps[to + band] = lampByte(light); blockLamps[block * 3 + band]! += light / HEIGHT_BLOCK_CELLS ** 2; }
    if (height > blockMaxM[block]!) blockMaxM[block] = height;
    if (height > maxM) maxM = height;
    if (height < minM) minM = height;
    sum += height;
  }
  const glow = new Uint8Array(TILE_BLOCKS * TILE_BLOCKS * 4), lampMean = [0, 0, 0];
  for (let k = 0; k < TILE_BLOCKS * TILE_BLOCKS; k += 1) for (let band = 0; band < 3; band += 1) { const light = blockLamps[k * 3 + band]!; glow[k * 4 + band] = lampByte(light); lampMean[band]! += light / TILE_BLOCKS ** 2; }
  return { colour, heightM, shape, made, lamps, glow, lampMean, blockMaxM, meanM: sum / (n * n), minM, maxM, waveSlopeVariance: water ? water.resolvedSlopeVariance : null };
}
