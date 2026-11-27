import { TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { evaluateSweptCoverage } from "./coverage-sweep.ts";
import { packCoverageGrid, packCoverageSample, type CoverageSampleBuffers, type CoverageVisibilityKernel } from "./coverage-kernel.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { missionTargetResolver, validateMission } from "../scenario/mission.ts";
import { hasEarthLineOfSight } from "../environment/observation.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { hasExtendedConstraints, mountedSensors, sensorCoversTarget } from "../sensors/sensors.ts";
import type { CartesianState, Mission, SatelliteAsset, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { dot, magnitude, subtract } from "../vector.ts";

export interface CoverageOptions {
  readonly startUnixS: number;
  readonly durationS: number;
  readonly stepS: number;
  readonly latitudeMinRad: number;
  readonly latitudeMaxRad: number;
  readonly longitudeMinRad: number;
  readonly longitudeMaxRad: number;
  readonly gridStepRad: number;
  readonly minimumElevationRad: number;
  readonly useSensors: boolean;
  /**
   * Sensor coverage only: count a look at any time during each step, not just at the sample
   * instants, so a footprint narrower than the distance it moves in a step is never stepped
   * over. Each sample then stands for the step that follows it.
   */
  readonly sweep?: boolean;
  /**
   * Sensor coverage only: a grid point stands for its whole cell (a square gridStepRad on a
   * side) and counts as seen when any part of the cell is: every footprint is widened on the
   * ground by half a cell. Smooths maps of sensors narrower than the grid spacing.
   */
  readonly wholeCell?: boolean;
}

export interface CoverageCell {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly accessCount: number;
  readonly coverageFraction: number;
  readonly maxGapS: number;
  readonly meanTimeToAccessS: number;
  readonly ageOfDataS: number | null;
  readonly lastAccessUnixS: number | null;
  readonly visits: number;
}

export interface CoverageResult {
  readonly options: CoverageOptions;
  readonly cells: readonly CoverageCell[];
  readonly sampleCount: number;
}

export interface AnalysisProgress {
  readonly completed: number;
  readonly total: number;
}

type GridPoint = {
  latitudeRad: number;
  longitudeRad: number;
  positionEcefM: Vector3;
  radiusM: number;
  east: Vector3;
  north: Vector3;
  up: Vector3;
  accessCount: number;
  maxGapS: number;
  totalGapS: number;
  gapCount: number;
  lastAccessOffsetS: number | null;
  previouslyCovered: boolean;
  visits: number;
};

// Legacy equal-area grid clamps 1/cos(latitude) so polar cells stay bounded.
const minimumLatitudeCosine = 0.1;
const roundoffFactor = 32 * Number.EPSILON;

function clearsElevationMask(point: GridPoint, satelliteEcefM: Vector3, minimumElevationRad: number): boolean {
  const displacementM = subtract(satelliteEcefM, point.positionEcefM);
  // More than a metre below the point's horizon plane: below any mask (masks are never negative),
  // whatever the round-off. Skips the full test for most of the planet.
  if (dot(displacementM, point.up) < -1) return false;
  const rangeM = magnitude(displacementM);
  positive(rangeM, "coverage observer-target rangeM");
  const direction: Vector3 = [displacementM[0] / rangeM, displacementM[1] / rangeM, displacementM[2] / rangeM];
  const up = dot(direction, point.up);
  const horizontal = Math.hypot(dot(direction, point.east), dot(direction, point.north));
  const tolerance = roundoffFactor * Math.max(rangeM, point.radiusM, magnitude(satelliteEcefM)) / rangeM;
  const elevationRad = horizontal <= tolerance ? Math.sign(up) * Math.PI / 2
    : Math.abs(up) <= tolerance ? 0 : Math.atan2(up, horizontal);
  return elevationRad >= minimumElevationRad && hasEarthLineOfSight(point.positionEcefM, satelliteEcefM);
}

export function* analyzeCoverage(mission: Mission, options: CoverageOptions, kernel?: CoverageVisibilityKernel): Generator<AnalysisProgress, CoverageResult, void> {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new RangeError("coverage options must be an object");
  const settings = { ...options };
  const { startUnixS, durationS, stepS, latitudeMinRad, latitudeMaxRad, longitudeMinRad, longitudeMaxRad, gridStepRad, minimumElevationRad, useSensors } = settings;
  finite(startUnixS, "startUnixS");
  positive(durationS, "durationS");
  positive(stepS, "stepS");
  positive(gridStepRad, "gridStepRad");
  inRange(latitudeMinRad, -Math.PI / 2, Math.PI / 2, "latitudeMinRad");
  inRange(latitudeMaxRad, -Math.PI / 2, Math.PI / 2, "latitudeMaxRad");
  inRange(longitudeMinRad, -Math.PI, Math.PI, "longitudeMinRad");
  inRange(longitudeMaxRad, -Math.PI, Math.PI, "longitudeMaxRad");
  inRange(minimumElevationRad, 0, Math.PI / 2, "minimumElevationRad");
  if (typeof useSensors !== "boolean") throw new RangeError("useSensors must be a boolean");
  for (const key of ["sweep", "wholeCell"] as const) if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw new RangeError(`${key} must be a boolean`);
  // Both are sensor-footprint refinements; geometric visibility regions are wide enough not to alias.
  const swept = useSensors && (settings.sweep === true || settings.wholeCell === true);
  const sweepSteps = settings.sweep === true;
  const marginM = settings.wholeCell === true ? WGS84_SEMI_MAJOR_AXIS_M * gridStepRad / 2 : 0;
  if (latitudeMinRad >= latitudeMaxRad) throw new RangeError("latitudeMaxRad must exceed latitudeMinRad");
  const longitudeSpanRad = longitudeMaxRad - longitudeMinRad + (longitudeMaxRad < longitudeMinRad ? TAU : 0);
  if (longitudeSpanRad <= 0) throw new RangeError("longitude bounds must enclose a nonzero range; use [-pi, pi] for the entire world");
  const endUnixS = startUnixS + durationS;
  finite(endUnixS, "endUnixS");
  if (endUnixS <= startUnixS || startUnixS + Math.min(stepS, durationS) <= startUnixS
    || Math.max(Math.abs(startUnixS), Math.abs(endUnixS)) * Number.EPSILON >= Math.min(stepS, durationS)) {
    throw new RangeError("coverage timestamps have insufficient precision to resolve the requested time steps");
  }
  validateMission(mission);
  // Legacy samples at t = start + j*step for j = 0..ceil(duration/step)-1; the
  // exact end is only sampled when duration is an integer multiple of step.
  const sampleCount = Math.max(1, Math.ceil(durationS / stepS));
  // Equal-area grid: longitude step grows as 1/cos(latitude) so cells stay
  // roughly square. Points sit on lat/lon coordinates, not cell centers.
  const points: GridPoint[] = [];
  const longitudeMaxUnwrapped = longitudeMinRad + longitudeSpanRad;
  const latitudeBound = latitudeMaxRad + roundoffFactor * Math.max(1, Math.abs(latitudeMaxRad));
  const longitudeBound = longitudeMaxUnwrapped + roundoffFactor * Math.max(1, Math.abs(longitudeMaxUnwrapped));
  for (let latitudeIndex = 0; latitudeMinRad + latitudeIndex * gridStepRad <= latitudeBound; latitudeIndex += 1) {
    const latitudeRad = Math.min(latitudeMinRad + latitudeIndex * gridStepRad, latitudeMaxRad);
    const effectiveCos = Math.max(Math.abs(Math.cos(latitudeRad)), minimumLatitudeCosine);
    const longitudeStepRad = gridStepRad / effectiveCos;
    const sinLatitude = Math.sin(latitudeRad);
    const cosLatitude = Math.cos(latitudeRad);
    for (let unwrapped = longitudeMinRad; unwrapped <= longitudeBound; unwrapped += longitudeStepRad) {
      const longitudeRad = unwrapped > Math.PI ? unwrapped - TAU : unwrapped;
      const sinLongitude = Math.sin(longitudeRad);
      const cosLongitude = Math.cos(longitudeRad);
      const positionEcefM = geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
      points.push({
        latitudeRad, longitudeRad, positionEcefM, radiusM: magnitude(positionEcefM),
        east: [-sinLongitude, cosLongitude, 0],
        north: [-sinLatitude * cosLongitude, -sinLatitude * sinLongitude, cosLatitude],
        up: [cosLatitude * cosLongitude, cosLatitude * sinLongitude, sinLatitude],
        accessCount: 0, maxGapS: 0, totalGapS: 0, gapCount: 0, lastAccessOffsetS: null, previouslyCovered: false, visits: 0,
      });
    }
  }
  const resolveTarget = missionTargetResolver(mission);
  const covered = new Uint8Array(points.length);
  // The WASM kernel knows only range, elevation and cutout constraints; sensors using the
  // lighting, exclusion, rate or expression constraints take the scalar path.
  if (kernel && useSensors && mission.satellites.some(satellite => satellite.sensors.some(hasExtendedConstraints))) kernel = undefined;
  const extended = mission.satellites.some(satellite => satellite.sensors.some(hasExtendedConstraints));
  if (kernel && swept && !kernel.evaluateSwept) kernel = undefined;
  const packedGrid = swept && !kernel ? packCoverageGrid(points) : null;
  if (kernel) kernel.prepareGrid(packCoverageGrid(points), points.length);
  type SatelliteState = { satellite: SatelliteAsset; eci: CartesianState<"ECI">; ecef: CartesianState<"ECEF"> };
  const stateAt = (timeUnixS: number): SatelliteState[] => mission.satellites.map(satellite => {
    const eci = propagateSatellite(satellite, timeUnixS);
    return { satellite, eci, ecef: eciToEcef(eci) };
  });
  const pack = (states: readonly SatelliteState[]): CoverageSampleBuffers => packCoverageSample(states.map(({ satellite, eci }) => ({ asset: satellite, eci })), resolveTarget);
  let next: { timeUnixS: number; states: SatelliteState[]; packed: CoverageSampleBuffers } | null = null;
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    const offsetS = sampleIndex * stepS;
    const timeUnixS = startUnixS + offsetS;
    const satelliteStates: SatelliteState[] = next && next.timeUnixS === timeUnixS ? next.states : stateAt(timeUnixS);
    if (swept) {
      // Sweep the step to the next sample (or, at the end of the window, to its end); without
      // sweep, a zero-length step keeps the instant but still widens footprints to the cell.
      const endS = sweepSteps ? Math.min(timeUnixS + stepS, endUnixS) : timeUnixS;
      const sampleA: CoverageSampleBuffers = next && next.timeUnixS === timeUnixS ? next.packed : pack(satelliteStates);
      const statesB = endS === timeUnixS ? satelliteStates : stateAt(endS);
      const sampleB: CoverageSampleBuffers = endS === timeUnixS ? sampleA : pack(statesB);
      next = { timeUnixS: endS, states: statesB, packed: sampleB };
      if (kernel) kernel.evaluateSwept!(sampleA, sampleB, minimumElevationRad, marginM, covered);
      else {
        // Sensors with lighting, exclusion, rate or expression constraints: the geometry finds
        // when the footprint crossed the point, and the full scalar test is applied at that time.
        const confirm = extended ? (satellite: number, sensor: number, fraction: number, point: number): boolean => {
          const asset = mission.satellites[satellite]!;
          const mounted = mountedSensors(asset)[sensor]!;
          if (!hasExtendedConstraints(mounted)) return true;
          const atUnixS = timeUnixS + (endS - timeUnixS) * fraction;
          const eci = propagateSatellite(asset, atUnixS);
          return sensorCoversTarget(mounted, eci, ecefToEci({ frame: "ECEF", timeUnixS: atUnixS, positionM: points[point]!.positionEcefM, velocityMps: [0, 0, 0] }).positionM, resolveTarget);
        } : undefined;
        evaluateSweptCoverage(packedGrid!, points.length, sampleA.satellites, sampleB.satellites, sampleA.satelliteCount, sampleA.sensors, sampleB.sensors, covered, minimumElevationRad, marginM, confirm);
      }
    } else if (kernel) {
      kernel.evaluate(packCoverageSample(satelliteStates.map(({ satellite, eci }) => ({ asset: satellite, eci })), resolveTarget), minimumElevationRad, useSensors, covered);
    } else {
      points.forEach((point, index) => {
        let targetPositionEciM: Vector3 | null = null;
        covered[index] = satelliteStates.some(({ satellite, eci, ecef }) => {
          if (useSensors && satellite.sensors.length === 0) return false;
          if (!clearsElevationMask(point, ecef.positionM, minimumElevationRad)) return false;
          if (!useSensors) return true;
          targetPositionEciM ??= ecefToEci({ frame: "ECEF", timeUnixS, positionM: point.positionEcefM, velocityMps: [0, 0, 0] }).positionM;
          return mountedSensors(satellite).some(sensor => sensorCoversTarget(sensor, eci, targetPositionEciM!, resolveTarget));
        }) ? 1 : 0;
      });
    }
    points.forEach((point, index) => {
      const isCovered = covered[index] === 1;
      if (isCovered) {
        point.accessCount += 1;
        if (!point.previouslyCovered) point.visits += 1;
        // Legacy records the gap between consecutive access sample times at the
        // moment coverage resumes; a trailing gap is reported via age of data.
        if (point.lastAccessOffsetS !== null) {
          const gapS = offsetS - point.lastAccessOffsetS;
          if (gapS > point.maxGapS) point.maxGapS = gapS;
          point.totalGapS += gapS;
          point.gapCount += 1;
        }
        point.lastAccessOffsetS = offsetS;
      }
      point.previouslyCovered = isCovered;
    });
    yield { completed: sampleIndex + 1, total: sampleCount };
  }
  const cells = points.map(point => ({
    latitudeRad: point.latitudeRad,
    longitudeRad: point.longitudeRad,
    accessCount: point.accessCount,
    coverageFraction: point.accessCount / sampleCount,
    maxGapS: point.maxGapS,
    meanTimeToAccessS: point.gapCount > 0 ? point.totalGapS / point.gapCount : point.maxGapS,
    ageOfDataS: point.lastAccessOffsetS === null ? null : durationS - point.lastAccessOffsetS,
    lastAccessUnixS: point.lastAccessOffsetS === null ? null : startUnixS + point.lastAccessOffsetS,
    visits: point.visits,
  }));
  return { options: settings, cells, sampleCount };
}
