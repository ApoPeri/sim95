import { bodySurface } from "../frames/body-surface.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { selenographicToMoonFixed } from "../environment/moon-orientation.ts";
import { sensorCoversTarget, type SensorTargetResolver } from "../sensors/sensors.ts";
import type { CartesianState, CentralBody, Sensor, Vector3 } from "../types.ts";

// Live "fold of coverage": how many satellites' sensors can see each surface
// grid point at the current instant. Modeled on the legacy per-frame overlay.
// The grid lies on the Earth (WGS84, ECEF) or on the Moon (mean sphere, Moon-fixed).
export interface FoldGrid {
  readonly body: CentralBody;
  readonly resolutionDeg: number;
  readonly latSegments: number;
  readonly lonSegments: number;
  readonly count: number;
  /** Body-fixed positions: ECEF, or Moon-fixed for a lunar grid. */
  readonly positionsEcefM: Float64Array;
  readonly up: Float64Array;
}

export interface FoldSatellite {
  readonly eci: CartesianState<"ECI">;
  readonly ecef: CartesianState<"ECEF">;
  readonly sensors: readonly Sensor[];
}

// Fold colors indexed by simultaneous coverage count (0-fold up to 7+-fold).
export const FOLD_COLORS: readonly (readonly [number, number, number])[] = [
  [0.15, 0.15, 0.15],
  [0.0, 0.0, 1.0],
  [0.0, 0.8, 1.0],
  [0.0, 0.9, 0.2],
  [1.0, 1.0, 0.0],
  [1.0, 0.5, 0.0],
  [1.0, 0.0, 0.0],
  [0.8, 0.0, 0.5],
];

export function buildFoldGrid(resolutionDeg = 2, body: CentralBody = "earth"): FoldGrid {
  const latSegments = Math.ceil(180 / resolutionDeg);
  const lonSegments = Math.ceil(360 / resolutionDeg);
  const count = (latSegments + 1) * (lonSegments + 1);
  const positionsEcefM = new Float64Array(count * 3);
  const up = new Float64Array(count * 3);
  const degToRad = Math.PI / 180;
  let index = 0;
  for (let latIndex = 0; latIndex <= latSegments; latIndex += 1) {
    const latitudeRad = (-90 + (latIndex / latSegments) * 180) * degToRad;
    const sinLat = Math.sin(latitudeRad);
    const cosLat = Math.cos(latitudeRad);
    for (let lonIndex = 0; lonIndex <= lonSegments; lonIndex += 1) {
      const longitudeRad = (-180 + (lonIndex / lonSegments) * 360) * degToRad;
      const position = body === "moon" ? selenographicToMoonFixed(latitudeRad, longitudeRad, 0, MOON_RADIUS_M) : geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
      positionsEcefM[index * 3] = position[0];
      positionsEcefM[index * 3 + 1] = position[1];
      positionsEcefM[index * 3 + 2] = position[2];
      // Geodetic surface normal (WGS84), or the sphere's radial direction on the Moon.
      up[index * 3] = cosLat * Math.cos(longitudeRad);
      up[index * 3 + 1] = cosLat * Math.sin(longitudeRad);
      up[index * 3 + 2] = sinLat;
      index += 1;
    }
  }
  return { body, resolutionDeg, latSegments, lonSegments, count, positionsEcefM, up };
}

// Counts simultaneous sensor coverage per grid point. The elevation gate
// doubles as the horizon/occultation check for surface points, so the hot loop
// stays allocation-free; only points under a satellite pay for the FOV test.
export function computeFoldCounts(
  grid: FoldGrid,
  satellites: readonly FoldSatellite[],
  minimumElevationRad: number,
  useSensors: boolean,
  resolveTarget: SensorTargetResolver | undefined,
  timeUnixS: number,
  counts: Uint16Array,
): void {
  const sinMinElev = Math.sin(minimumElevationRad);
  const surface = bodySurface(grid.body, timeUnixS);
  // Satellites in the grid's body-fixed frame (ECEF as given, or Moon-fixed).
  const fixed = satellites.map(satellite => grid.body === "earth" ? satellite.ecef.positionM : surface.toFixed(satellite.eci.positionM));
  const positions = grid.positionsEcefM;
  const up = grid.up;
  for (let index = 0; index < grid.count; index += 1) {
    const px = positions[index * 3]!;
    const py = positions[index * 3 + 1]!;
    const pz = positions[index * 3 + 2]!;
    const ux = up[index * 3]!;
    const uy = up[index * 3 + 1]!;
    const uz = up[index * 3 + 2]!;
    let count = 0;
    let targetEci: Vector3 | null = null;
    for (let k = 0; k < satellites.length; k += 1) {
      const satellite = satellites[k]!;
      const s = fixed[k]!;
      const dx = s[0] - px;
      const dy = s[1] - py;
      const dz = s[2] - pz;
      const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (range === 0) continue;
      const sinEl = (dx * ux + dy * uy + dz * uz) / range;
      if (sinEl < sinMinElev) continue;
      if (useSensors) {
        if (satellite.sensors.length === 0) continue;
        targetEci ??= surface.toEci([px, py, pz]);
        if (!satellite.sensors.some(sensor => sensorCoversTarget(sensor, satellite.eci, targetEci!, resolveTarget))) continue;
      }
      count += 1;
    }
    counts[index] = count;
  }
}
