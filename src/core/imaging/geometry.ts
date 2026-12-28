import { eciToEcef, eciVectorToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { enuAxesEcef } from "../frames/local-frames.ts";
import { moonPositionEciM } from "../environment/moon.ts";
import { sunDirectionEcef, sunPositionEciM } from "../environment/sun.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { GeodeticPosition, Mission, Vector3 } from "../types.ts";
import { dot, magnitude, subtract } from "../vector.ts";
import { MATERIAL, type SyntheticScene } from "./scene.ts";

/** East-north-up tangent frame at a scene centre, in ECEF. */
export interface LocalFrame {
  readonly originEcefM: Vector3;
  readonly east: Vector3;
  readonly north: Vector3;
  readonly up: Vector3;
}

export function localFrame(center: GeodeticPosition): LocalFrame {
  const axes = enuAxesEcef(center.latitudeRad, center.longitudeRad);
  return { originEcefM: geodeticToEcef(center), ...axes };
}

/** An ECEF position as local east, north, up metres from the scene centre. */
export function ecefToLocal(frame: LocalFrame, positionEcefM: Vector3): Vector3 {
  const d = subtract(positionEcefM, frame.originEcefM);
  return [dot(d, frame.east), dot(d, frame.north), dot(d, frame.up)];
}

/** An ECEF direction as local east, north, up components. */
export function ecefDirectionToLocal(frame: LocalFrame, directionEcef: Vector3): Vector3 {
  return [dot(directionEcef, frame.east), dot(directionEcef, frame.north), dot(directionEcef, frame.up)];
}

export function normalize3(v: Vector3): Vector3 {
  const length = magnitude(v);
  return [v[0] / length, v[1] / length, v[2] / length];
}

/** Elevation and azimuth (clockwise from north) of a local direction. */
export function elevationAzimuth(direction: Vector3): { elevationRad: number; azimuthRad: number } {
  const unit = normalize3(direction);
  const azimuth = Math.atan2(unit[0], unit[1]);
  return { elevationRad: Math.asin(Math.max(-1, Math.min(1, unit[2]))), azimuthRad: azimuth < 0 ? azimuth + 2 * Math.PI : azimuth };
}

/** Local unit vector for an elevation and azimuth (clockwise from north). */
export function directionFromElevationAzimuth(elevationRad: number, azimuthRad: number): Vector3 {
  const c = Math.cos(elevationRad);
  return [c * Math.sin(azimuthRad), c * Math.cos(azimuthRad), Math.sin(elevationRad)];
}

/** Something that moves (or stands) and can carry an imaging payload: a position in ECEF at any time. */
export interface PlatformTrack {
  readonly id: string;
  readonly name: string;
  readonly kind: "satellite" | "station";
  positionEcefM(timeUnixS: number): Vector3;
}

/** A satellite or ground station of a mission as a platform track. */
export function missionPlatform(mission: Mission, id: string): PlatformTrack {
  const satellite = mission.satellites.find(asset => asset.id === id);
  if (satellite) {
    if (satellite.centralBody === "moon") throw new RangeError(`${satellite.name} orbits the Moon; synthetic imagery is of Earth targets`);
    return { id, name: satellite.name, kind: "satellite", positionEcefM: timeUnixS => eciToEcef(propagateSatellite(satellite, timeUnixS)).positionM };
  }
  const station = mission.stations.find(asset => asset.id === id);
  if (station) {
    if (station.body === "moon") throw new RangeError(`${station.name} is on the Moon; synthetic imagery is of Earth targets`);
    const positionM = geodeticToEcef(station.position);
    return { id, name: station.name, kind: "station", positionEcefM: () => positionM };
  }
  throw new RangeError(`Unknown satellite or ground station: ${id}`);
}

/** Sun and Moon as seen from the scene centre at a time: local unit directions, Sun distance, and the Moon's phase angle. */
export interface Illuminators {
  readonly sunLocal: Vector3;
  readonly sunDistanceM: number;
  readonly moonLocal: Vector3;
  /** Sun–Moon–observer angle: 0 at full moon, π at new moon. */
  readonly moonPhaseAngleRad: number;
}

export function illuminatorsAt(frame: LocalFrame, timeUnixS: number): Illuminators {
  const sunLocal = normalize3(ecefDirectionToLocal(frame, sunDirectionEcef(timeUnixS)));
  const sunEciM = sunPositionEciM(timeUnixS);
  const moonEciM = moonPositionEciM(timeUnixS);
  const moonEcefM = eciVectorToEcef(moonEciM, timeUnixS);
  const moonFromSite = subtract(moonEcefM, frame.originEcefM);
  const moonLocal = normalize3(ecefDirectionToLocal(frame, moonFromSite));
  const moonToSun = normalize3(subtract(sunEciM, moonEciM));
  const moonToEarth = normalize3([-moonEciM[0], -moonEciM[1], -moonEciM[2]]);
  return {
    sunLocal, sunDistanceM: magnitude(sunEciM), moonLocal,
    moonPhaseAngleRad: Math.acos(Math.max(-1, Math.min(1, dot(moonToSun, moonToEarth)))),
  };
}

// --- Heightfield queries ---------------------------------------------------------------------

export function cellIndexAt(scene: SyntheticScene, eastM: number, northM: number): number {
  const ix = Math.floor((eastM + scene.sizeM / 2) / scene.cellM);
  const iy = Math.floor((northM + scene.sizeM / 2) / scene.cellM);
  if (ix < 0 || iy < 0 || ix >= scene.cells || iy >= scene.cells) return -1;
  return iy * scene.cells + ix;
}

/** Cells per side of the blocks whose highest surface lets rays skip empty air. */
export const HEIGHT_BLOCK_CELLS = 16;

const blockCache = new WeakMap<Float32Array, Float32Array>();

/** Highest surface in each block of cells, row by row; cached per surface. */
export function surfaceBlockMax(scene: Pick<SyntheticScene, "surfaceM" | "cells">): Float32Array {
  const cached = blockCache.get(scene.surfaceM);
  if (cached) return cached;
  const n = scene.cells, side = Math.ceil(n / HEIGHT_BLOCK_CELLS);
  const blocks = new Float32Array(side * side).fill(-Infinity);
  for (let iy = 0; iy < n; iy += 1) {
    const row = Math.floor(iy / HEIGHT_BLOCK_CELLS) * side;
    for (let ix = 0; ix < n; ix += 1) {
      const block = row + Math.floor(ix / HEIGHT_BLOCK_CELLS), height = scene.surfaceM[iy * n + ix]!;
      if (height > blocks[block]!) blocks[block] = height;
    }
  }
  blockCache.set(scene.surfaceM, blocks);
  return blocks;
}

/** Steps a coordinate (in cells, moving `d` per step) can take and still be inside its block. */
export function stepsInBlock(position: number, block: number, d: number): number {
  if (d > 0) return Math.ceil(((block + 1) * HEIGHT_BLOCK_CELLS - position) / d);
  if (d < 0) return Math.floor((block * HEIGHT_BLOCK_CELLS - position) / d) + 1;
  return Infinity;
}

/**
 * Whether a ray from a point toward a distant source (unit direction, up component > 0) is
 * blocked by the surface. Outside the patch nothing blocks. `startOffsetM` lifts the start
 * off the surface it leaves. Samples are half a cell apart; blocks the ray has already
 * cleared are stepped over whole, which changes the cost and not the answer.
 */
export function rayBlocked(scene: SyntheticScene, eastM: number, northM: number, heightM: number, direction: Vector3, startOffsetM = 0.3): boolean {
  if (direction[2] <= 0) return true;
  const horizontal = Math.hypot(direction[0], direction[1]);
  if (horizontal < 1e-9) return false;
  const n = scene.cells, surface = scene.surfaceM, blocks = surfaceBlockMax(scene), side = Math.ceil(n / HEIGHT_BLOCK_CELLS);
  const dx = 0.5 * direction[0] / horizontal, dy = 0.5 * direction[1] / horizontal, dz = 0.5 * scene.cellM * direction[2] / horizontal;
  // Position in cells from the south-west corner.
  const x0 = (eastM + scene.sizeM / 2) / scene.cellM + dx * 0.5, y0 = (northM + scene.sizeM / 2) / scene.cellM + dy * 0.5, z0 = heightM + startOffsetM + dz * 0.5;
  for (let k = 0; ;) {
    const x = x0 + k * dx, y = y0 + k * dy, z = z0 + k * dz;
    if (z > scene.maxSurfaceM || x < 0 || y < 0 || x >= n || y >= n) return false;
    const bx = Math.floor(x / HEIGHT_BLOCK_CELLS), by = Math.floor(y / HEIGHT_BLOCK_CELLS);
    if (z >= blocks[by * side + bx]!) { k += Math.max(1, Math.min(stepsInBlock(x, bx, dx), stepsInBlock(y, by, dy))); continue; }
    if (surface[Math.floor(y) * n + Math.floor(x)]! > z) return true;
    k += 1;
  }
}

/**
 * `rayBlocked` for many rays the same way: the same answers, and much sooner. For each block it is worked out
 * beforehand how high a ray in it must be to clear everything that still lies ahead.
 */
export function shadowTracer(scene: SyntheticScene, direction: Vector3): (eastM: number, northM: number, heightM: number, startOffsetM: number) => boolean {
  if (direction[2] <= 0) return () => true;
  const horizontal = Math.hypot(direction[0], direction[1]);
  if (horizontal < 1e-9) return () => false;
  const { cells: n, surfaceM: surface, cellM, maxSurfaceM } = scene, half = scene.sizeM / 2, blocks = surfaceBlockMax(scene), side = Math.ceil(n / HEIGHT_BLOCK_CELLS);
  const dx = 0.5 * direction[0] / horizontal, dy = 0.5 * direction[1] / horizontal, dz = 0.5 * cellM * direction[2] / horizontal;
  const clear = clearHeights(blocks, side, dx, dy, dz);
  return (eastM, northM, heightM, startOffsetM) => {
    const x0 = (eastM + half) / cellM + dx * 0.5, y0 = (northM + half) / cellM + dy * 0.5, z0 = heightM + startOffsetM + dz * 0.5;
    for (let k = 0; ;) {
      const x = x0 + k * dx, y = y0 + k * dy, z = z0 + k * dz;
      if (z > maxSurfaceM || x < 0 || y < 0 || x >= n || y >= n) return false;
      const bx = x / HEIGHT_BLOCK_CELLS | 0, by = y / HEIGHT_BLOCK_CELLS | 0, block = by * side + bx;
      if (z >= clear[block]!) return false;
      if (z >= blocks[block]!) { k += Math.max(1, Math.min(stepsInBlock(x, bx, dx), stepsInBlock(y, by, dy))); continue; }
      if (surface[(y | 0) * n + (x | 0)]! > z) return true;
      k += 1;
    }
  };
}

/** For each block, a height at which a ray moving `dx`, `dy` cells and `dz` metres a step clears that block and all it can still come to. */
function clearHeights(blocks: Float32Array, side: number, dx: number, dy: number, dz: number): Float32Array {
  const clear = Float32Array.from(blocks), alongX = Math.abs(dx) >= Math.abs(dy), long = alongX ? dx : dy, lean = (alongX ? dy : dx) / Math.abs(long), sign = Math.sign(long);
  const rise = dz * HEIGHT_BLOCK_CELLS / Math.abs(long);
  let highest = -Infinity;
  for (const height of blocks) if (height > highest) highest = height;
  for (let across = 0; across < side; across += 1) for (let at = 0; at < side; at += 1) {
    const index = alongX ? across * side + at : at * side + across;
    let need = clear[index]!;
    // A ray has crossed at least `on - 1` whole blocks when it enters the one `on` further, and at most `on + 1` when it leaves it.
    for (let on = 0; highest - Math.max(0, on - 1) * rise > need; on += 1) {
      const ahead = at + sign * on;
      if (ahead < 0 || ahead >= side) break;
      const near = lean * Math.max(0, on - 1), far = lean * (on + 1), low = Math.max(0, across + Math.floor(Math.min(near, far))), high = Math.min(side - 1, across + Math.floor(1 + Math.max(near, far)));
      for (let beside = low; beside <= high; beside += 1) need = Math.max(need, blocks[alongX ? beside * side + ahead : ahead * side + beside]! - Math.max(0, on - 1) * rise);
    }
    // A little more, for rounding.
    clear[index] = need + 1e-3;
  }
  return clear;
}

/** What a view ray meets first. */
export interface ViewHit {
  index: number;
  eastM: number;
  northM: number;
  heightM: number;
  /** The outward side of the cell it came in by, where that is a wall: −1, 0 or 1 each. */
  wallEast: number;
  wallNorth: number;
}

/**
 * Marches rays down a line of sight (`view`, a unit vector toward the sensor) from above the tallest
 * object to the first surface. A ray is named by where it would meet the scene's mean ground: in cells
 * (`u`, `v`) and in metres, and by the cell `under` that point. The answer is one object, used again.
 * `slanted` allows for rays that start far outside the scene.
 */
export function viewTracer(scene: SyntheticScene, view: Vector3, slanted: boolean): (u: number, v: number, eastM: number, northM: number, under: number) => ViewHit {
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, surface = scene.surfaceM, blocks = surfaceBlockMax(scene), blockSide = Math.ceil(n / HEIGHT_BLOCK_CELLS);
  const kx = view[0] / view[2], ky = view[1] / view[2], horizontalPerMetre = Math.hypot(kx, ky), reference = scene.meanTerrainM;
  const dz = horizontalPerMetre > 1e-6 ? Math.min(cell * 0.5 / horizontalPerMetre, 1) : 0;
  // One step down the view ray, in cells.
  const stepX = -dz * kx / cell, stepY = -dz * ky / cell, wallStepM = 1.5 * cell, top = scene.maxSurfaceM + 0.01;
  const clamp = (value: number) => value < 0 ? 0 : value >= n ? n - 1 : Math.floor(value);
  const enter = (from: number, step: number) => step > 0 ? -from / step : step < 0 ? (n - from) / step : 0;
  const hit: ViewHit = { index: 0, eastM: 0, northM: 0, heightM: 0, wallEast: 0, wallNorth: 0 };
  return (u, v, eastM, northM, under) => {
    hit.index = under; hit.eastM = eastM; hit.northM = northM; hit.heightM = surface[under]!; hit.wallEast = 0; hit.wallNorth = 0;
    if (dz === 0) return hit;
    const x0 = u + (top - reference) * kx / cell, y0 = v + (top - reference) * ky / cell;
    // A slanting ray may start far outside the scene, over ground with nothing on it.
    const first = slanted ? Math.max(0, Math.min(Math.floor(Math.max(enter(x0, stepX), enter(y0, stepY))), Math.floor((top - reference) / dz))) : 0;
    for (let k = first; k < 100_000; ) {
      const z = top - k * dz, px = x0 + k * stepX, py = y0 + k * stepY;
      if (px >= 0 && py >= 0 && px < n && py < n) {
        // Skip air above everything in this block.
        const bx = Math.floor(px / HEIGHT_BLOCK_CELLS), by = Math.floor(py / HEIGHT_BLOCK_CELLS);
        const clear = Math.ceil((z - blocks[by * blockSide + bx]!) / dz);
        if (clear > 1) { k += Math.max(1, Math.min(clear, stepsInBlock(px, bx, stepX), stepsInBlock(py, by, stepY))); continue; }
      }
      const index = clamp(py) * n + clamp(px), height = slanted && (px < 0 || py < 0 || px >= n || py >= n) ? scene.terrainM[index]! : surface[index]!;
      if (height >= z) {
        hit.index = index; hit.eastM = px * cell - half; hit.northM = py * cell - half; hit.heightM = height;
        if (k > 0) {
          const previousX = clamp(px - stepX), previousY = clamp(py - stepY), previousIndex = previousY * n + previousX;
          // Entered the cell through its side: a wall facing the sensor. Gentle terrain steps are not walls.
          if (index !== previousIndex && height > z + dz && height - surface[previousIndex]! > wallStepM && !naturalGround(scene, index)) {
            hit.heightM = z;
            const dxCells = previousX - index % n, dyCells = previousY - Math.floor(index / n);
            if (dxCells !== 0 && (dyCells === 0 || Math.abs(kx) >= Math.abs(ky))) hit.wallEast = Math.sign(dxCells);
            else hit.wallNorth = Math.sign(dyCells);
          }
        }
        break;
      }
      k += 1;
    }
    return hit;
  };
}

/** Which materials are bare ground: 1 where a step in height is a slope, however steep, and not a wall. */
export const NATURAL = Uint8Array.from({ length: Object.keys(MATERIAL).length }, (_, material) => material === MATERIAL.grass || material === MATERIAL.soil || material === MATERIAL.rock || material === MATERIAL.sand ? 1 : 0);
export const naturalGround = ({ material, surfaceM, terrainM }: SyntheticScene, index: number): boolean => NATURAL[material[index]!] === 1 && surfaceM[index]! - terrainM[index]! < 0.5;

const WALL_SLOPE = 1.5;
/**
 * Per-cell surface normals from the DSM. Height steps steeper than WALL_SLOPE (walls of
 * buildings and hulls) are left out of the gradient, so roofs and decks stay flat; walls
 * are handled as separate facets by the renderers. Cliffs of bare ground keep their slope.
 */
export function surfaceNormals(scene: SyntheticScene): Float32Array {
  const normals = new Float32Array(scene.cells * scene.cells * 3);
  fillNormals(scene, normals, 0, scene.cells);
  return normals;
}

/** Works out `surfaceNormals` for the rows from `from` up to `to`. */
export function fillNormals(scene: SyntheticScene, normals: Float32Array, from: number, to: number): void {
  const n = scene.cells, h = scene.surfaceM, cell = scene.cellM, limit = WALL_SLOPE * cell;
  const diff = (from: number, to: number) => { const d = h[to]! - h[from]!; return Math.abs(d) > limit && !(naturalGround(scene, from) && naturalGround(scene, to)) ? 0 : d; };
  for (let iy = from; iy < to; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix;
      const left = ix > 0 ? diff(index - 1, index) : 0, right = ix < n - 1 ? diff(index, index + 1) : 0;
      const down = iy > 0 ? diff(index - n, index) : 0, up = iy < n - 1 ? diff(index, index + n) : 0;
      const gx = (left + right) / (2 * cell), gy = (down + up) / (2 * cell);
      const length = Math.sqrt(gx * gx + gy * gy + 1);
      normals[index * 3] = -gx / length;
      normals[index * 3 + 1] = -gy / length;
      normals[index * 3 + 2] = 1 / length;
    }
  }
}

/** A vertical face: the top of a height step between two neighbouring cells. */
export interface WallFacet {
  /** Cell on the high side (its material and colour are the wall's). */
  readonly highIndex: number;
  /** Position of the wall foot, local metres. */
  readonly eastM: number;
  readonly northM: number;
  readonly baseM: number;
  readonly topM: number;
  /** Outward horizontal unit normal (east, north). */
  readonly normalEast: number;
  readonly normalNorth: number;
}

/** Every vertical step higher than `minimumM` between 4-neighbours, as a wall facet, row by row. Tree crowns and bare slopes are not walls. `from` and `to` are the rows of the cells the walls stand on. */
export function wallFacets(scene: SyntheticScene, from = 0, to = scene.cells): WallFacet[] {
  const cell = scene.cellM, half = scene.sizeM / 2, walls: WallFacet[] = [];
  forWalls(scene, from, to, (highIndex, ix, iy, normalEast, normalNorth, baseM, topM) => {
    walls.push({ highIndex, eastM: (ix + 0.5 + normalEast * 0.5) * cell - half, northM: (iy + 0.5 + normalNorth * 0.5) * cell - half, baseM, topM, normalEast, normalNorth });
  });
  return walls;
}

const LEAST_WALL_M = 2.5, SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** The same, without an object for each. */
export function forWalls(scene: SyntheticScene, from: number, to: number, visit: (highIndex: number, ix: number, iy: number, normalEast: number, normalNorth: number, baseM: number, topM: number) => void): void {
  const n = scene.cells, h = scene.surfaceM;
  for (let iy = from; iy < to; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix, top = h[index]!, low = top - LEAST_WALL_M + 1e-3;
      // Few cells have a wall, so first whether any side drops far enough.
      if (!(ix < n - 1 && h[index + 1]! <= low || ix > 0 && h[index - 1]! <= low || iy < n - 1 && h[index + n]! <= low || iy > 0 && h[index - n]! <= low)) continue;
      if (scene.material[index] === MATERIAL.forest || naturalGround(scene, index)) continue;
      for (const [dx, dy] of SIDES) {
        const x = ix + dx, y = iy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const base = h[y * n + x]!;
        if (top - base >= LEAST_WALL_M) visit(index, ix, iy, dx, dy, base, top);
      }
    }
  }
}
