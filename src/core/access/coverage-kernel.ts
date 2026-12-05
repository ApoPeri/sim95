import { eciToEcef, eciVectorToEcef } from "../frames/frames.ts";
import { mountedSensors, sensorBasis, type SensorTargetResolver } from "../sensors/sensors.ts";
import type { BodySurface } from "../frames/body-surface.ts";
import type { CartesianState, SatelliteAsset, SensorGeometry, Vector3 } from "../types.ts";

export const GRID_POINT_STRIDE = 13;
export const SATELLITE_STRIDE = 5;
export const SENSOR_STRIDE = 18;

export const SENSOR_SHAPE_CONE = 0;
export const SENSOR_SHAPE_RECTANGULAR = 1;
export const SENSOR_SHAPE_AXE_BLADE = 2;

export interface CoverageGridPoint {
  readonly positionEcefM: Vector3;
  readonly radiusM: number;
  readonly up: Vector3;
  readonly east: Vector3;
  readonly north: Vector3;
}

export interface CoverageSampleBuffers {
  readonly satellites: Float64Array;
  readonly satelliteCount: number;
  readonly sensors: Float64Array;
}

export interface CoverageVisibilityKernel {
  readonly name: string;
  prepareGrid(points: Float64Array, pointCount: number): void;
  evaluate(sample: CoverageSampleBuffers, minimumElevationRad: number, useSensors: boolean, covered: Uint8Array): void;
  /** Swept sensor coverage between two samples of the same satellites (see coverage-sweep.ts). */
  /** The body the grid lies on (equatorial and polar radii) for line-of-sight tests; WGS84 until set. Older modules lack it. */
  readonly setBodyRadii?: ((equatorialM: number, polarM: number) => void) | undefined;
  evaluateSwept?(sampleA: CoverageSampleBuffers, sampleB: CoverageSampleBuffers, minimumElevationRad: number, marginM: number, covered: Uint8Array): void;
}

export function packCoverageGrid(points: readonly CoverageGridPoint[]): Float64Array {
  const packed = new Float64Array(points.length * GRID_POINT_STRIDE);
  points.forEach((point, index) => {
    const offset = index * GRID_POINT_STRIDE;
    packed.set(point.positionEcefM, offset);
    packed.set(point.up, offset + 3);
    packed.set(point.east, offset + 6);
    packed.set(point.north, offset + 9);
    packed[offset + 12] = point.radiusM;
  });
  return packed;
}

function geometryParameters(geometry: SensorGeometry): readonly [number, number, number, number] {
  if (geometry.shape === "rectangular") return [SENSOR_SHAPE_RECTANGULAR, geometry.alongTrackHalfAngleRad, geometry.crossTrackHalfAngleRad, 0];
  if (geometry.shape === "axeBlade") return [SENSOR_SHAPE_AXE_BLADE, geometry.halfAngleRad, geometry.bladeAngleRad, geometry.cutoutHalfAngleRad];
  return [SENSOR_SHAPE_CONE, geometry.halfAngleRad, 0, 0];
}

/**
 * Packs satellites and their sensor axes in the grid's body-fixed frame: ECEF by default, or
 * `surface`'s frame (Moon-fixed for a lunar coverage grid).
 */
export function packCoverageSample(satellites: readonly { readonly asset: SatelliteAsset; readonly eci: CartesianState<"ECI"> }[], resolveTarget?: SensorTargetResolver, surface?: BodySurface): CoverageSampleBuffers {
  const sensorCount = satellites.reduce((count, satellite) => count + satellite.asset.sensors.length, 0);
  const packedSatellites = new Float64Array(satellites.length * SATELLITE_STRIDE);
  const packedSensors = new Float64Array(sensorCount * SENSOR_STRIDE);
  let sensorIndex = 0;
  satellites.forEach(({ asset, eci }, satelliteIndex) => {
    const offset = satelliteIndex * SATELLITE_STRIDE;
    packedSatellites.set(surface ? surface.toFixed(eci.positionM) : eciToEcef(eci).positionM, offset);
    packedSatellites[offset + 3] = sensorIndex;
    packedSatellites[offset + 4] = asset.sensors.length;
    for (const sensor of mountedSensors(asset)) {
      const basis = sensorBasis(sensor, eci, resolveTarget);
      const sensorOffset = sensorIndex * SENSOR_STRIDE;
      packedSensors.set(geometryParameters(sensor.geometry), sensorOffset);
      packedSensors.set(surface ? surface.vectorToFixed(basis.x) : eciVectorToEcef(basis.x, eci.timeUnixS), sensorOffset + 4);
      packedSensors.set(surface ? surface.vectorToFixed(basis.y) : eciVectorToEcef(basis.y, eci.timeUnixS), sensorOffset + 7);
      packedSensors.set(surface ? surface.vectorToFixed(basis.z) : eciVectorToEcef(basis.z, eci.timeUnixS), sensorOffset + 10);
      const constraints = sensor.constraints;
      if (constraints) {
        packedSensors[sensorOffset + 13] = 1;
        packedSensors[sensorOffset + 14] = constraints.innerCutoutHalfAngleRad;
        packedSensors[sensorOffset + 15] = constraints.minimumRangeM;
        packedSensors[sensorOffset + 16] = constraints.maximumRangeM;
        packedSensors[sensorOffset + 17] = constraints.minimumElevationRad;
      }
      sensorIndex += 1;
    }
  });
  return { satellites: packedSatellites, satelliteCount: satellites.length, sensors: packedSensors };
}
