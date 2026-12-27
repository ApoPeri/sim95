import { TAU, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { selenographicToMoonFixed } from "../environment/moon-orientation.ts";
import { moonSurface } from "../frames/body-surface.ts";
import { evaluateSweptCoverage } from "./coverage-sweep.ts";
import { GRID_POINT_STRIDE, packCoverageGrid, packCoverageSample, type CoverageSampleBuffers, type CoverageVisibilityKernel } from "./coverage-kernel.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { missionTargetResolver, validateMission } from "../scenario/mission.ts";
import { hasEarthLineOfSight } from "../environment/observation.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { hasExtendedConstraints, mountedSensors, sensorBasis, sensorCoversTarget } from "../sensors/sensors.ts";
import type { CartesianState, Mission, SatelliteAsset, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { dot, magnitude, subtract } from "../vector.ts";
import { satelliteBody } from "../scenario/central-body.ts";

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
  /**
   * The body the grid covers: the Earth (geodetic latitude, the default) or the Moon
   * (selenographic latitude on its mean sphere, in the IAU Moon-fixed frame). The Moon is
   * evaluated by the TypeScript path; the WebAssembly kernel knows only the Earth.
   */
  readonly body?: "earth" | "moon";
  /**
   * A polygonal region: vertices as [latitude, longitude] in radians, in order, at least three.
   * Edges run straight in latitude and longitude (as drawn on a flat map), each the shorter way
   * round in longitude, so a polygon may cross the ±180° meridian; it may not circle a pole.
   * Only grid points inside it are evaluated; the latitude and longitude bounds should enclose it
   * (the panel sets them to its bounding box, west > east when it crosses the meridian).
   */
  readonly polygon?: readonly (readonly [number, number])[];
}

const wrapPi = (angleRad: number): number => angleRad - TAU * Math.round(angleRad / TAU);

/**
 * The polygon with continuous longitudes: each edge the shorter way round, so the longitudes of
 * a polygon over the ±180° meridian run past ±π instead of jumping. The first vertex is unchanged.
 */
export function unwrapRegionPolygon(polygon: readonly (readonly [number, number])[]): [number, number][] {
  const ring: [number, number][] = [];
  for (const [latitudeRad, longitudeRad] of polygon) {
    const previous = ring.at(-1);
    ring.push([latitudeRad, previous ? previous[1] + wrapPi(longitudeRad - previous[1]) : longitudeRad]);
  }
  return ring;
}

/** Whether the polygon's edges, each the shorter way round, wind once around a pole. */
export function regionPolygonCirclesPole(polygon: readonly (readonly [number, number])[]): boolean {
  const ring = unwrapRegionPolygon(polygon);
  const first = ring[0]!, last = ring.at(-1)!;
  return Math.abs(last[1] + wrapPi(first[1] - last[1]) - first[1]) > Math.PI;
}

/**
 * Whether a latitude and longitude (radians) lie inside a polygon of [latitude, longitude]
 * vertices, by the even-odd rule on the flat latitude-longitude map, edges the shorter way round
 * in longitude. A point on an edge counts.
 */
export function insideRegionPolygon(polygon: readonly (readonly [number, number])[], latitudeRad: number, longitudeRad: number): boolean {
  const ring = unwrapRegionPolygon(polygon);
  // The unwrapped ring may reach past ±π: try the point a turn either way too.
  return [0, TAU, -TAU].some(shift => insideRing(ring, latitudeRad, longitudeRad + shift));
}

function insideRing(ring: readonly (readonly [number, number])[], latitudeRad: number, longitudeRad: number): boolean {
  let inside = false;
  const tolerance = 1e-9;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [latI, lonI] = ring[i]!;
    const [latJ, lonJ] = ring[j]!;
    // On the edge: collinear and between its ends.
    const cross = (lonJ - lonI) * (latitudeRad - latI) - (latJ - latI) * (longitudeRad - lonI);
    if (Math.abs(cross) <= tolerance && longitudeRad >= Math.min(lonI, lonJ) - tolerance && longitudeRad <= Math.max(lonI, lonJ) + tolerance
      && latitudeRad >= Math.min(latI, latJ) - tolerance && latitudeRad <= Math.max(latI, latJ) + tolerance) return true;
    if ((latI > latitudeRad) !== (latJ > latitudeRad) && longitudeRad < lonI + (latitudeRad - latI) / (latJ - latI) * (lonJ - lonI)) inside = !inside;
  }
  return inside;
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
  /**
   * Covered sample runs as flat [first, last, first, last, ...] Unix seconds, one pair per
   * visit, so age of data can be read at any time in the window, not only at its end.
   */
  readonly accessRunsUnixS?: readonly number[];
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
  runsUnixS: number[];
};

// Legacy equal-area grid clamps 1/cos(latitude) so polar cells stay bounded.
const minimumLatitudeCosine = 0.1;
const roundoffFactor = 32 * Number.EPSILON;

function clearsElevationMask(point: GridPoint, satelliteEcefM: Vector3, minimumElevationRad: number, sphere: boolean): boolean {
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
  // On a sphere, a point at or above the horizon plane always has a clear view of it.
  return elevationRad >= minimumElevationRad && (sphere || hasEarthLineOfSight(point.positionEcefM, satelliteEcefM));
}

/**
 * Settles the elevation test from the sine of the elevation alone, on packed numbers, for pairs
 * where that is certain: 1 clear, 0 not, -1 too close to call (the full test then decides). The
 * margin on the sine is a million times the round-off of the full test. A satellite above the
 * horizon plane of a point on the body's surface always has a clear line to it (the body is convex).
 * The kernel's clearsElevationMask does the same.
 */
const SINE_MARGIN = 1e-9;
const NEAR_RANGE_SQUARED_M2 = 1e8;

export function* analyzeCoverage(mission: Mission, options: CoverageOptions, kernel?: CoverageVisibilityKernel): Generator<AnalysisProgress, CoverageResult, void> {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new RangeError("coverage options must be an object");
  const settings = { ...options, ...(options.polygon ? { polygon: options.polygon.map(vertex => [vertex[0], vertex[1]] as const) } : {}) };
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
  if (settings.body !== undefined && settings.body !== "earth" && settings.body !== "moon") throw new RangeError("coverage body must be earth or moon");
  const polygon = settings.polygon;
  if (polygon !== undefined) {
    if (!Array.isArray(polygon) || polygon.length < 3) throw new RangeError("a coverage polygon needs at least three vertices");
    for (const vertex of polygon) {
      if (!Array.isArray(vertex) || vertex.length !== 2) throw new RangeError("coverage polygon vertices are [latitude, longitude] pairs");
      inRange(vertex[0], -Math.PI / 2, Math.PI / 2, "polygon latitude");
      inRange(vertex[1], -Math.PI, Math.PI, "polygon longitude");
    }
    if (regionPolygonCirclesPole(polygon)) throw new RangeError("a coverage polygon may not circle a pole; use a latitude band (the Custom region) instead");
  }
  const lunar = settings.body === "moon";
  const bodyRadiusM = lunar ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M;
  // Body-fixed frame of the grid at a time: ECEF, or the Moon's (built once per time).
  let lunarFrame: ReturnType<typeof moonSurface> | null = null;
  const moonAt = (timeUnixS: number): ReturnType<typeof moonSurface> => {
    if (lunarFrame?.timeUnixS !== timeUnixS) lunarFrame = moonSurface(timeUnixS);
    return lunarFrame;
  };
  const toFixed = (eci: CartesianState<"ECI">): Vector3 => lunar ? moonAt(eci.timeUnixS).toFixed(eci.positionM) : eciToEcef(eci).positionM;
  const toEci = (positionM: Vector3, timeUnixS: number): Vector3 => lunar ? moonAt(timeUnixS).toEci(positionM)
    : ecefToEci({ frame: "ECEF", timeUnixS, positionM, velocityMps: [0, 0, 0] }).positionM;
  // Both are sensor-footprint refinements; geometric visibility regions are wide enough not to alias.
  const swept = useSensors && (settings.sweep === true || settings.wholeCell === true);
  const sweepSteps = settings.sweep === true;
  const marginM = settings.wholeCell === true ? bodyRadiusM * gridStepRad / 2 : 0;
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
      if (polygon && !insideRegionPolygon(polygon, latitudeRad, longitudeRad)) continue;
      const sinLongitude = Math.sin(longitudeRad);
      const cosLongitude = Math.cos(longitudeRad);
      const positionEcefM = lunar ? selenographicToMoonFixed(latitudeRad, longitudeRad, 0, MOON_RADIUS_M) : geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
      points.push({
        latitudeRad, longitudeRad, positionEcefM, radiusM: magnitude(positionEcefM),
        east: [-sinLongitude, cosLongitude, 0],
        north: [-sinLatitude * cosLongitude, -sinLatitude * sinLongitude, cosLatitude],
        up: [cosLatitude * cosLongitude, cosLatitude * sinLongitude, sinLatitude],
        accessCount: 0, maxGapS: 0, totalGapS: 0, gapCount: 0, lastAccessOffsetS: null, previouslyCovered: false, visits: 0, runsUnixS: [],
      });
    }
  }
  const resolveTarget = missionTargetResolver(mission);
  const covered = new Uint8Array(points.length);
  // Only satellites orbiting the grid's body count: Earth satellites map the Earth, lunar ones
  // (and Moon-frame ephemerides such as landers) the Moon.
  const satellites = mission.satellites.filter(satellite => satelliteBody(satellite) === (lunar ? "moon" : "earth"));
  // The WASM kernel knows only range, elevation and cutout constraints; sensors using the
  // lighting, exclusion, rate or expression constraints take the scalar path.
  if (kernel && useSensors && satellites.some(satellite => satellite.sensors.some(hasExtendedConstraints))) kernel = undefined;
  const extended = satellites.some(satellite => satellite.sensors.some(hasExtendedConstraints));
  if (kernel && swept && !kernel.evaluateSwept) kernel = undefined;
  // A lunar grid runs in the kernel too, told the Moon's sphere for its line-of-sight test (a
  // module built before setBodyRadii existed only knows the Earth).
  if (lunar && !kernel?.setBodyRadii) kernel = undefined;
  const packedGrid = !kernel ? packCoverageGrid(points) : null;
  const sineMask = Math.sin(minimumElevationRad);
  const clearSine2 = (sineMask + SINE_MARGIN) ** 2, blockedSine2 = Math.max(0, sineMask - SINE_MARGIN) ** 2;
  if (kernel) {
    kernel.setBodyRadii?.(lunar ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M, lunar ? MOON_RADIUS_M : WGS84_SEMI_MINOR_AXIS_M);
    kernel.prepareGrid(packCoverageGrid(points), points.length);
  }
  type SatelliteState = { satellite: SatelliteAsset; eci: CartesianState<"ECI">; fixedM: Vector3 };
  const stateAt = (timeUnixS: number): SatelliteState[] => satellites.map(satellite => {
    const eci = propagateSatellite(satellite, timeUnixS);
    return { satellite, eci, fixedM: toFixed(eci) };
  });
  const pack = (states: readonly SatelliteState[]): CoverageSampleBuffers => packCoverageSample(states.map(({ satellite, eci }) => ({ asset: satellite, eci })), resolveTarget,
    lunar && states[0] ? moonAt(states[0].eci.timeUnixS) : undefined);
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
          const asset = satellites[satellite]!;
          const mounted = mountedSensors(asset)[sensor]!;
          if (!hasExtendedConstraints(mounted)) return true;
          const atUnixS = timeUnixS + (endS - timeUnixS) * fraction;
          const eci = propagateSatellite(asset, atUnixS);
          return sensorCoversTarget(mounted, eci, toEci(points[point]!.positionEcefM, atUnixS), resolveTarget);
        } : undefined;
        evaluateSweptCoverage(packedGrid!, points.length, sampleA.satellites, sampleB.satellites, sampleA.satelliteCount, sampleA.sensors, sampleB.sensors, covered, minimumElevationRad, marginM, confirm,
          lunar ? [MOON_RADIUS_M, MOON_RADIUS_M] : undefined);
      }
    } else if (kernel) {
      kernel.evaluate(pack(satelliteStates), minimumElevationRad, useSensors, covered);
    } else {
      const grid = packedGrid!;
      const candidates = useSensors ? satelliteStates.filter(({ satellite }) => satellite.sensors.length > 0) : satelliteStates;
      const fixed = new Float64Array(candidates.length * 3);
      candidates.forEach(({ fixedM }, index) => fixed.set(fixedM, index * 3));
      // No satellite is nearer to the ground than the lowest one is high, so a satellite must stand
      // at least this far above a point's horizon plane to clear the mask. Settles most pairs at once.
      const lowestM = candidates.reduce((low, { fixedM }) => Math.min(low, magnitude(fixedM) - bodyRadiusM - 1), Infinity);
      const leastAboveM = lowestM > 0 ? Math.max(0, sineMask - SINE_MARGIN) * lowestM - 1 : -1;
      // A sensor's axes depend on the satellite and the time, not on the point.
      const sensors = candidates.map(({ satellite, eci }) => useSensors ? mountedSensors(satellite).map(sensor => ({ sensor, eci, basis: null as ReturnType<typeof sensorBasis> | null })) : []);
      for (let index = 0; index < points.length; index += 1) {
        const base = index * GRID_POINT_STRIDE;
        const px = grid[base]!, py = grid[base + 1]!, pz = grid[base + 2]!, ux = grid[base + 3]!, uy = grid[base + 4]!, uz = grid[base + 5]!;
        let targetPositionEciM: Vector3 | null = null;
        let seen = false;
        for (let candidate = 0; candidate < candidates.length && !seen; candidate += 1) {
          const dx = fixed[3 * candidate]! - px, dy = fixed[3 * candidate + 1]! - py, dz = fixed[3 * candidate + 2]! - pz;
          const above = dx * ux + dy * uy + dz * uz;
          if (above < leastAboveM) continue;
          const range2 = dx * dx + dy * dy + dz * dz;
          if (range2 > NEAR_RANGE_SQUARED_M2 && above > 0 && above * above < blockedSine2 * range2) continue;
          const certain = range2 > NEAR_RANGE_SQUARED_M2 && above > 0 && above * above > clearSine2 * range2;
          if (!certain && !clearsElevationMask(points[index]!, candidates[candidate]!.fixedM, minimumElevationRad, lunar)) continue;
          if (!useSensors) { seen = true; break; }
          targetPositionEciM ??= toEci(points[index]!.positionEcefM, timeUnixS);
          for (const item of sensors[candidate]!) {
            item.basis ??= sensorBasis(item.sensor, item.eci, resolveTarget);
            if (sensorCoversTarget(item.sensor, item.eci, targetPositionEciM, resolveTarget, undefined, item.basis)) { seen = true; break; }
          }
        }
        covered[index] = seen ? 1 : 0;
      }
    }
    for (let index = 0; index < points.length; index += 1) {
      const isCovered = covered[index] === 1;
      const point = points[index]!;
      if (!isCovered && !point.previouslyCovered) continue;
      if (isCovered) {
        point.accessCount += 1;
        if (!point.previouslyCovered) {
          point.visits += 1;
          point.runsUnixS.push(timeUnixS, timeUnixS);
        } else point.runsUnixS[point.runsUnixS.length - 1] = timeUnixS;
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
    }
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
    accessRunsUnixS: point.runsUnixS,
  }));
  return { options: settings, cells, sampleCount };
}

/**
 * Age of data at a time: seconds since the most recent covered sample at or before it, or null
 * when the point has not been seen yet. Inside a covered run the age is the time since the run's
 * latest sample (under one step). Without access runs, falls back to the last access.
 */
export function ageOfDataAt(cell: CoverageCell, timeUnixS: number, stepS: number): number | null {
  const runs = cell.accessRunsUnixS;
  if (!runs) return cell.lastAccessUnixS === null || timeUnixS < cell.lastAccessUnixS ? null : timeUnixS - cell.lastAccessUnixS;
  // Binary search for the last run that starts at or before the time.
  let low = 0;
  let high = runs.length / 2 - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (runs[middle * 2]! <= timeUnixS) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  if (found < 0) return null;
  const firstS = runs[found * 2]!;
  const lastS = runs[found * 2 + 1]!;
  if (timeUnixS >= lastS) return timeUnixS - lastS;
  return stepS > 0 ? (timeUnixS - firstS) % stepS : 0;
}
