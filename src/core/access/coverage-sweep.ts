// Swept sensor coverage: whether a sensor's footprint passed over a grid point at any time
// between two samples, not only at the sample instants. A narrow footprint (an imager a few
// tens of kilometres long, crossing the ground at 7 km/s) slips between samples taken every few
// seconds, which leaves a patchwork of points that were never "seen". Here each step is swept:
//
//   1. The point is projected into the sensor's image plane (tangent coordinates along/forward,
//      across/forward) at both ends of the step. Over a step the satellite's motion is close to
//      a straight line, so the projected point moves close to linearly between the two.
//   2. The part of the step when that moving point is inside the footprint's outline (rectangle,
//      or circle for cones and axe blades) is solved for exactly.
//   3. A few times in that interval are confirmed with the full test (every angle, cutout,
//      range, elevation and line-of-sight constraint) with the satellite and sensor axes
//      interpolated across the step.
//
// A cell margin widens every footprint by a ground distance at the point's range, so a grid
// point stands for its whole cell: it counts as seen when any part of the cell is.
//
// This file is the reference for the swept path of the WebAssembly kernel
// (src/wasm/assembly/coverage-visibility.ts, evaluateSwept): the two must stay line for line
// alike so that they agree exactly.
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { GRID_POINT_STRIDE, SATELLITE_STRIDE, SENSOR_SHAPE_AXE_BLADE, SENSOR_SHAPE_RECTANGULAR, SENSOR_STRIDE } from "./coverage-kernel.ts";

const ROUNDOFF = 32 * Number.EPSILON;

/** Confirms a candidate the geometry accepted (for constraints only the scalar path knows). */
export type SweepConfirm = (satellite: number, sensor: number, fraction: number, point: number) => boolean;

// The body the grid lies on, as an ellipsoid's equatorial and polar radii: the Earth unless
// evaluateSweptCoverage is given another body (the Moon's sphere for a lunar grid).
let bodyEquatorialM = WGS84_SEMI_MAJOR_AXIS_M;
let bodyPolarM = WGS84_SEMI_MINOR_AXIS_M;

function hasEarthLineOfSight(ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean {
  const fx = ax / bodyEquatorialM, fy = ay / bodyEquatorialM, fz = az / bodyPolarM;
  const sx = bx / bodyEquatorialM, sy = by / bodyEquatorialM, sz = bz / bodyPolarM;
  const firstRadius = Math.sqrt(fx * fx + fy * fy + fz * fz);
  const secondRadius = Math.sqrt(sx * sx + sy * sy + sz * sz);
  const minimumClearRadius = 1.0 - ROUNDOFF;
  if (firstRadius < minimumClearRadius || secondRadius < minimumClearRadius) return false;
  const dx = sx - fx, dy = sy - fy, dz = sz - fz;
  const segmentLength = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (segmentLength === 0.0) return true;
  const ux = dx / segmentLength, uy = dy / segmentLength, uz = dz / segmentLength;
  const closestDistance = Math.max(0.0, Math.min(segmentLength, -(fx * ux + fy * uy + fz * uz)));
  if (closestDistance === 0.0 || closestDistance === segmentLength) return true;
  const closestRadiusRoundoff = ROUNDOFF * Math.max(1.0, Math.max(firstRadius, secondRadius));
  if (closestRadiusRoundoff >= 1.0) return false;
  const cx = fx + ux * closestDistance, cy = fy + uy * closestDistance, cz = fz + uz * closestDistance;
  return Math.sqrt(cx * cx + cy * cy + cz * cz) >= 1.0 - closestRadiusRoundoff;
}

/** Elevation of a satellite at (sx, sy, sz) seen from grid point `point` is at least the mask. */
function clearsElevationMask(grid: Float64Array, point: number, sx: number, sy: number, sz: number, minimumElevationRad: number): boolean {
  const base = point * GRID_POINT_STRIDE;
  const px = grid[base]!, py = grid[base + 1]!, pz = grid[base + 2]!;
  const dx = sx - px, dy = sy - py, dz = sz - pz;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(rangeM > 0.0)) return false;
  const sineElevation = (dx * grid[base + 3]! + dy * grid[base + 4]! + dz * grid[base + 5]!) / rangeM;
  return sineElevation >= Math.sin(minimumElevationRad) - ROUNDOFF && hasEarthLineOfSight(px, py, pz, sx, sy, sz);
}

/** The interval of s in [lo, hi] where |p0 + s·dp| <= half; returns [lo, hi] narrowed, or null. */
function slab(p0: number, dp: number, half: number, lo: number, hi: number): [number, number] | null {
  if (Math.abs(dp) < 1e-15) return Math.abs(p0) <= half ? [lo, hi] : null;
  let a = (-half - p0) / dp, b = (half - p0) / dp;
  if (a > b) { const t = a; a = b; b = t; }
  const from = Math.max(lo, a), to = Math.min(hi, b);
  return from <= to ? [from, to] : null;
}

/**
 * Full sensor test at fraction `s` of the step, with the satellite position and sensor axes
 * interpolated between the two samples and every footprint widened by `marginM` on the ground.
 */
function coversAt(grid: Float64Array, point: number, satA: Float64Array, satB: Float64Array, satellite: number,
  sensA: Float64Array, sensB: Float64Array, sensor: number, s: number, marginM: number, minimumElevationRad: number): boolean {
  const o = satellite * SATELLITE_STRIDE;
  const sx = satA[o]! + (satB[o]! - satA[o]!) * s;
  const sy = satA[o + 1]! + (satB[o + 1]! - satA[o + 1]!) * s;
  const sz = satA[o + 2]! + (satB[o + 2]! - satA[o + 2]!) * s;
  if (!clearsElevationMask(grid, point, sx, sy, sz, minimumElevationRad)) return false;
  const base = point * GRID_POINT_STRIDE;
  const px = grid[base]!, py = grid[base + 1]!, pz = grid[base + 2]!;
  const dx = px - sx, dy = py - sy, dz = pz - sz;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(rangeM > 0.0)) return false;
  const k = sensor * SENSOR_STRIDE;
  // Interpolated axes, each renormalised; z is the boresight.
  const axis = (offset: number): [number, number, number] => {
    const x = sensA[k + offset]! + (sensB[k + offset]! - sensA[k + offset]!) * s;
    const y = sensA[k + offset + 1]! + (sensB[k + offset + 1]! - sensA[k + offset + 1]!) * s;
    const z = sensA[k + offset + 2]! + (sensB[k + offset + 2]! - sensA[k + offset + 2]!) * s;
    const length = Math.sqrt(x * x + y * y + z * z);
    return [x / length, y / length, z / length];
  };
  const ax = axis(4), cx = axis(7), fx = axis(10);
  const forwardM = dx * fx[0] + dy * fx[1] + dz * fx[2];
  if (forwardM <= 0.0) return false;
  const alongM = dx * ax[0] + dy * ax[1] + dz * ax[2];
  const acrossM = dx * cx[0] + dy * cx[1] + dz * cx[2];
  // Tangent-plane coordinates, and the cell margin in the same units.
  const tx = alongM / forwardM, ty = acrossM / forwardM;
  const m = marginM / forwardM;
  const rho = Math.sqrt(tx * tx + ty * ty);
  const shape = sensA[k]!;
  const p1 = sensA[k + 1]!, p2 = sensA[k + 2]!, p3 = sensA[k + 3]!;
  let within: boolean;
  if (shape === SENSOR_SHAPE_RECTANGULAR) {
    within = Math.abs(tx) <= Math.tan(p1 + ROUNDOFF) + m && Math.abs(ty) <= Math.tan(p2 + ROUNDOFF) + m;
  } else if (shape === SENSOR_SHAPE_AXE_BLADE) {
    const lobeDistance = Math.abs(Math.abs(Math.atan2(ty, tx)) - Math.PI / 2.0);
    within = lobeDistance <= p2 / 2.0 + ROUNDOFF + Math.atan2(m, Math.max(rho, 1e-12))
      && rho <= Math.tan(p1 + ROUNDOFF) + m
      && rho >= Math.tan(Math.max(0.0, p3 - ROUNDOFF)) - m;
  } else {
    within = rho <= Math.tan(p1 + ROUNDOFF) + m;
  }
  if (!within || !hasEarthLineOfSight(sx, sy, sz, px, py, pz)) return false;
  if (sensA[k + 13]! === 0.0) return true;
  const cutoutRad = sensA[k + 14]!;
  if (cutoutRad > 0.0 && rho <= Math.tan(cutoutRad + ROUNDOFF) - m) return false;
  const minimumRangeM = sensA[k + 15]!, maximumRangeM = sensA[k + 16]!;
  if (minimumRangeM > 0.0 && rangeM < minimumRangeM - marginM) return false;
  if (maximumRangeM > 0.0 && rangeM > maximumRangeM + marginM) return false;
  const sensorMinimumElevationRad = sensA[k + 17]!;
  if (sensorMinimumElevationRad > 0.0) {
    const sineElevation = (-dx * grid[base + 3]! - dy * grid[base + 4]! - dz * grid[base + 5]!) / rangeM;
    if (sineElevation < Math.sin(sensorMinimumElevationRad)) return false;
  }
  return true;
}

/** Whether `sensor` saw `point` at any time in the step; the fraction it did, or -1. */
function sweptSensor(grid: Float64Array, point: number, satA: Float64Array, satB: Float64Array, satellite: number,
  sensA: Float64Array, sensB: Float64Array, sensor: number, marginM: number, minimumElevationRad: number): number {
  const base = point * GRID_POINT_STRIDE;
  const px = grid[base]!, py = grid[base + 1]!, pz = grid[base + 2]!;
  const o = satellite * SATELLITE_STRIDE;
  const k = sensor * SENSOR_STRIDE;
  // Image-plane position of the point at each end of the step.
  const project = (sat: Float64Array, sens: Float64Array): [number, number, number] => {
    const dx = px - sat[o]!, dy = py - sat[o + 1]!, dz = pz - sat[o + 2]!;
    const forward = dx * sens[k + 10]! + dy * sens[k + 11]! + dz * sens[k + 12]!;
    return [(dx * sens[k + 4]! + dy * sens[k + 5]! + dz * sens[k + 6]!) / forward, (dx * sens[k + 7]! + dy * sens[k + 8]! + dz * sens[k + 9]!) / forward, forward];
  };
  const [x0, y0, z0] = project(satA, sensA);
  const [x1, y1, z1] = project(satB, sensB);
  if (z0 <= 0.0 && z1 <= 0.0) return -1;
  // Behind the sensor at one end: the projection is not continuous there, so test that end alone.
  if (z0 <= 0.0 || z1 <= 0.0) {
    const s = z0 > 0.0 ? 0.0 : 1.0;
    return coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad) ? s : -1;
  }
  const m = marginM / Math.min(z0, z1);
  const shape = sensA[k]!;
  let lo = 0.0, hi = 1.0;
  const dxp = x1 - x0, dyp = y1 - y0;
  if (shape === SENSOR_SHAPE_RECTANGULAR) {
    const along = slab(x0, dxp, Math.tan(sensA[k + 1]! + ROUNDOFF) + m, lo, hi);
    if (along === null) return -1;
    const across = slab(y0, dyp, Math.tan(sensA[k + 2]! + ROUNDOFF) + m, along[0], along[1]);
    if (across === null) return -1;
    lo = across[0]; hi = across[1];
  } else {
    // Inside the circle |q0 + s·dq| <= r.
    const r = Math.tan(sensA[k + 1]! + ROUNDOFF) + m;
    const a = dxp * dxp + dyp * dyp;
    const b = 2.0 * (x0 * dxp + y0 * dyp);
    const c = x0 * x0 + y0 * y0 - r * r;
    if (a < 1e-30) {
      if (c > 0.0) return -1;
    } else {
      const discriminant = b * b - 4.0 * a * c;
      if (discriminant < 0.0) return -1;
      const root = Math.sqrt(discriminant);
      lo = Math.max(0.0, (-b - root) / (2.0 * a));
      hi = Math.min(1.0, (-b + root) / (2.0 * a));
      if (lo > hi) return -1;
    }
  }
  // Candidates: the middle of the interval, near each end (for annular footprints, whose middle
  // is the hole), and where the point crosses the across-track line (an axe blade's lobes).
  const span = hi - lo;
  const candidates = [lo + 0.5 * span, lo + 0.15 * span, hi - 0.15 * span, lo, hi];
  for (let index = 0; index < 5; index += 1) {
    const s = candidates[index]!;
    if (coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad)) return s;
  }
  if (shape === SENSOR_SHAPE_AXE_BLADE && Math.abs(dxp) > 1e-15) {
    const s = -x0 / dxp;
    if (s >= lo && s <= hi && coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad)) return s;
  }
  return -1;
}

/**
 * Marks each grid point that any sensor saw at some time between sample A and sample B (packed
 * as by packCoverageSample, the same satellites in the same order). `marginM` widens every
 * footprint on the ground (0 for points; half a cell for whole cells). `bodyRadiiM` is the
 * body the grid lies on, for line-of-sight tests: the WGS84 Earth by default.
 */
export function evaluateSweptCoverage(grid: Float64Array, pointCount: number, satA: Float64Array, satB: Float64Array, satelliteCount: number,
  sensA: Float64Array, sensB: Float64Array, covered: Uint8Array, minimumElevationRad: number, marginM: number, confirm?: SweepConfirm,
  bodyRadiiM: readonly [number, number] = [WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M]): void {
  [bodyEquatorialM, bodyPolarM] = bodyRadiiM;
  try {
    sweepPoints(grid, pointCount, satA, satB, satelliteCount, sensA, sensB, covered, minimumElevationRad, marginM, confirm);
  } finally {
    bodyEquatorialM = WGS84_SEMI_MAJOR_AXIS_M;
    bodyPolarM = WGS84_SEMI_MINOR_AXIS_M;
  }
}

function sweepPoints(grid: Float64Array, pointCount: number, satA: Float64Array, satB: Float64Array, satelliteCount: number,
  sensA: Float64Array, sensB: Float64Array, covered: Uint8Array, minimumElevationRad: number, marginM: number, confirm?: SweepConfirm): void {
  for (let point = 0; point < pointCount; point += 1) {
    const base = point * GRID_POINT_STRIDE;
    const px = grid[base]!, py = grid[base + 1]!, pz = grid[base + 2]!;
    const ux = grid[base + 3]!, uy = grid[base + 4]!, uz = grid[base + 5]!;
    let visible = false;
    for (let satellite = 0; satellite < satelliteCount && !visible; satellite += 1) {
      const o = satellite * SATELLITE_STRIDE;
      const sensorCount = satA[o + 4]!;
      if (sensorCount === 0) continue;
      // Below the point's horizon plane by more than a metre at both ends of the step: it
      // cannot have been above the (non-negative) mask in between.
      if ((satA[o]! - px) * ux + (satA[o + 1]! - py) * uy + (satA[o + 2]! - pz) * uz < -1.0
        && (satB[o]! - px) * ux + (satB[o + 1]! - py) * uy + (satB[o + 2]! - pz) * uz < -1.0) continue;
      const first = satA[o + 3]!;
      for (let sensor = first; sensor < first + sensorCount; sensor += 1) {
        const s = sweptSensor(grid, point, satA, satB, satellite, sensA, sensB, sensor, marginM, minimumElevationRad);
        if (s >= 0.0 && (!confirm || confirm(satellite, sensor - first, s, point))) { visible = true; break; }
      }
    }
    covered[point] = visible ? 1 : 0;
  }
}
