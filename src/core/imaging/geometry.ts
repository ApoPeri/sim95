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
 * Per-cell surface normals from the DSM. Height steps steeper than `wallSlope` (walls of
 * buildings and hulls) are left out of the gradient, so roofs and decks stay flat; walls
 * are handled as separate facets by the renderers.
 */
export function surfaceNormals(scene: SyntheticScene, wallSlope = 1.5): Float32Array {
  const n = scene.cells, h = scene.surfaceM, cell = scene.cellM;
  const normals = new Float32Array(n * n * 3);
  const limit = wallSlope * cell;
  const diff = (a: number, b: number) => { const d = b - a; return Math.abs(d) > limit ? 0 : d; };
  for (let iy = 0; iy < n; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix, c = h[index]!;
      const left = ix > 0 ? diff(h[index - 1]!, c) : 0, right = ix < n - 1 ? diff(c, h[index + 1]!) : 0;
      const down = iy > 0 ? diff(h[index - n]!, c) : 0, up = iy < n - 1 ? diff(c, h[index + n]!) : 0;
      const gx = (left + right) / (2 * cell), gy = (down + up) / (2 * cell);
      const length = Math.hypot(gx, gy, 1);
      normals[index * 3] = -gx / length;
      normals[index * 3 + 1] = -gy / length;
      normals[index * 3 + 2] = 1 / length;
    }
  }
  return normals;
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

/** Every vertical step higher than `minimumM` between 4-neighbours, as a wall facet. Tree crowns are not walls. */
export function wallFacets(scene: SyntheticScene, minimumM = 2.5): WallFacet[] {
  const n = scene.cells, h = scene.surfaceM, cell = scene.cellM, half = scene.sizeM / 2;
  const walls: WallFacet[] = [];
  for (let iy = 0; iy < n; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix, top = h[index]!;
      if (scene.material[index] === MATERIAL.forest) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const x = ix + dx, y = iy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const base = h[y * n + x]!;
        if (top - base < minimumM) continue;
        walls.push({
          highIndex: index,
          eastM: (ix + 0.5 + dx * 0.5) * cell - half, northM: (iy + 0.5 + dy * 0.5) * cell - half,
          baseM: base, topM: top, normalEast: dx, normalNorth: dy,
        });
      }
    }
  }
  return walls;
}
