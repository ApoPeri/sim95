const WGS84_SEMI_MAJOR_AXIS_M: f64 = 6378137.0;
const WGS84_SEMI_MINOR_AXIS_M: f64 = WGS84_SEMI_MAJOR_AXIS_M * (1.0 - 1.0 / 298.257223563);
// The body the grid lies on, for line-of-sight tests: the WGS84 Earth unless setBodyRadii
// names another (the Moon's sphere for a lunar grid).
let bodyEquatorialM: f64 = WGS84_SEMI_MAJOR_AXIS_M;
let bodyPolarM: f64 = WGS84_SEMI_MINOR_AXIS_M;

export function setBodyRadii(equatorialM: f64, polarM: f64): void {
  bodyEquatorialM = equatorialM;
  bodyPolarM = polarM;
}
const ROUNDOFF: f64 = 32.0 * f64.EPSILON;

const GRID_POINT_STRIDE: i32 = 13;
const SATELLITE_STRIDE: i32 = 5;
const SENSOR_STRIDE: i32 = 18;

const SENSOR_SHAPE_RECTANGULAR: f64 = 1.0;
const SENSOR_SHAPE_AXE_BLADE: f64 = 2.0;

export function reserve(bytes: i32): usize {
  const base = __heap_base;
  const required = base + <usize>bytes;
  const available = (<usize>memory.size()) << 16;
  if (required > available) {
    const pages = <i32>((required - available + 0xffff) >>> 16);
    if (memory.grow(pages) < 0) return 0;
  }
  return base;
}

function readF64(pointer: usize, index: i32): f64 {
  return load<f64>(pointer + ((<usize>index) << 3));
}

function hasEarthLineOfSight(ax: f64, ay: f64, az: f64, bx: f64, by: f64, bz: f64): bool {
  const fx = ax / bodyEquatorialM;
  const fy = ay / bodyEquatorialM;
  const fz = az / bodyPolarM;
  const sx = bx / bodyEquatorialM;
  const sy = by / bodyEquatorialM;
  const sz = bz / bodyPolarM;
  const firstRadius = Math.sqrt(fx * fx + fy * fy + fz * fz);
  const secondRadius = Math.sqrt(sx * sx + sy * sy + sz * sz);
  const minimumClearRadius = 1.0 - ROUNDOFF;
  if (firstRadius < minimumClearRadius || secondRadius < minimumClearRadius) return false;
  const dx = sx - fx;
  const dy = sy - fy;
  const dz = sz - fz;
  const segmentLength = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (segmentLength == 0.0) return true;
  const ux = dx / segmentLength;
  const uy = dy / segmentLength;
  const uz = dz / segmentLength;
  const closestDistance = Math.max(0.0, Math.min(segmentLength, -(fx * ux + fy * uy + fz * uz)));
  if (closestDistance == 0.0 || closestDistance == segmentLength) return true;
  const closestRadiusRoundoff = ROUNDOFF * Math.max(1.0, Math.max(firstRadius, secondRadius));
  if (closestRadiusRoundoff >= 1.0) return false;
  const cx = fx + ux * closestDistance;
  const cy = fy + uy * closestDistance;
  const cz = fz + uz * closestDistance;
  return Math.sqrt(cx * cx + cy * cy + cz * cz) >= 1.0 - closestRadiusRoundoff;
}

const SINE_MARGIN: f64 = 1e-9;
const NEAR_RANGE_SQUARED_M2: f64 = 1e8;
let clearSine2: f64 = 0.0;
let blockedSine2: f64 = 0.0;

function clearsElevationMask(grid: usize, point: i32, sx: f64, sy: f64, sz: f64, minimumElevationRad: f64): bool {
  const base = point * GRID_POINT_STRIDE;
  const px = readF64(grid, base);
  const py = readF64(grid, base + 1);
  const pz = readF64(grid, base + 2);
  const dx = sx - px;
  const dy = sy - py;
  const dz = sz - pz;
  // Below the point's horizon plane by more than a metre: the elevation is negative, and masks are
  // never below zero, so the full test (and its line-of-sight check) can be skipped. Round-off in
  // the full test is far below a metre, so this changes no result.
  const above = dx * readF64(grid, base + 3) + dy * readF64(grid, base + 4) + dz * readF64(grid, base + 5);
  if (above < -1.0) return false;
  // Settled by the sine of the elevation alone unless it is within a hair of the mask (see
  // SINE_MARGIN in src/core/access/coverage.ts); above the horizon plane the line is clear.
  const range2 = dx * dx + dy * dy + dz * dz;
  if (range2 > NEAR_RANGE_SQUARED_M2 && above > 0.0) {
    if (above * above < blockedSine2 * range2) return false;
    if (above * above > clearSine2 * range2) return true;
  }
  const rangeM = Math.sqrt(range2);
  if (!(rangeM > 0.0)) return false;
  const nx = dx / rangeM;
  const ny = dy / rangeM;
  const nz = dz / rangeM;
  const up = nx * readF64(grid, base + 3) + ny * readF64(grid, base + 4) + nz * readF64(grid, base + 5);
  const east = nx * readF64(grid, base + 6) + ny * readF64(grid, base + 7) + nz * readF64(grid, base + 8);
  const north = nx * readF64(grid, base + 9) + ny * readF64(grid, base + 10) + nz * readF64(grid, base + 11);
  const horizontal = Math.hypot(east, north);
  const satelliteRadius = Math.sqrt(sx * sx + sy * sy + sz * sz);
  const tolerance = ROUNDOFF * Math.max(rangeM, Math.max(readF64(grid, base + 12), satelliteRadius)) / rangeM;
  let elevationRad: f64;
  if (horizontal <= tolerance) elevationRad = up < 0.0 ? -Math.PI / 2.0 : up > 0.0 ? Math.PI / 2.0 : 0.0;
  else if (Math.abs(up) <= tolerance) elevationRad = 0.0;
  else elevationRad = Math.atan2(up, horizontal);
  return elevationRad >= minimumElevationRad && hasEarthLineOfSight(px, py, pz, sx, sy, sz);
}

function sensorCoversPoint(grid: usize, point: i32, sensors: usize, sensor: i32, sx: f64, sy: f64, sz: f64): bool {
  const base = point * GRID_POINT_STRIDE;
  const px = readF64(grid, base);
  const py = readF64(grid, base + 1);
  const pz = readF64(grid, base + 2);
  const s = sensor * SENSOR_STRIDE;
  const dx = px - sx;
  const dy = py - sy;
  const dz = pz - sz;
  if (dx == 0.0 && dy == 0.0 && dz == 0.0) return false;
  const maximum = Math.max(Math.abs(dx), Math.max(Math.abs(dy), Math.abs(dz)));
  const qx = dx / maximum;
  const qy = dy / maximum;
  const qz = dz / maximum;
  const inverseLength = 1.0 / Math.sqrt(qx * qx + qy * qy + qz * qz);
  const ux = qx * inverseLength;
  const uy = qy * inverseLength;
  const uz = qz * inverseLength;
  const forward = ux * readF64(sensors, s + 10) + uy * readF64(sensors, s + 11) + uz * readF64(sensors, s + 12);
  if (forward <= 0.0) return false;
  const along = ux * readF64(sensors, s + 4) + uy * readF64(sensors, s + 5) + uz * readF64(sensors, s + 6);
  const across = ux * readF64(sensors, s + 7) + uy * readF64(sensors, s + 8) + uz * readF64(sensors, s + 9);
  const offBoresightRad = Math.atan2(Math.hypot(along, across), forward);
  const shape = readF64(sensors, s);
  let withinAngles: bool;
  if (shape == SENSOR_SHAPE_RECTANGULAR) {
    withinAngles = Math.atan2(Math.abs(along), forward) <= readF64(sensors, s + 1) + ROUNDOFF
      && Math.atan2(Math.abs(across), forward) <= readF64(sensors, s + 2) + ROUNDOFF;
  } else if (shape == SENSOR_SHAPE_AXE_BLADE) {
    const azimuth = Math.atan2(across, along);
    const lobeDistance = Math.abs(Math.abs(azimuth) - Math.PI / 2.0);
    // Annular blade lobes: inside the lobe's azimuth width, outside the central cutout and
    // inside the outer half angle. Mirrors sensorCoversTarget in src/core/sensors/sensors.ts.
    withinAngles = lobeDistance <= readF64(sensors, s + 2) / 2.0 + ROUNDOFF
      && offBoresightRad <= readF64(sensors, s + 1) + ROUNDOFF
      && offBoresightRad >= readF64(sensors, s + 3) - ROUNDOFF;
  } else {
    withinAngles = offBoresightRad <= readF64(sensors, s + 1) + ROUNDOFF;
  }
  if (!withinAngles || !hasEarthLineOfSight(sx, sy, sz, px, py, pz)) return false;
  if (readF64(sensors, s + 13) == 0.0) return true;
  const innerCutoutRad = readF64(sensors, s + 14);
  if (innerCutoutRad > 0.0 && offBoresightRad <= innerCutoutRad + ROUNDOFF) return false;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const minimumRangeM = readF64(sensors, s + 15);
  const maximumRangeM = readF64(sensors, s + 16);
  if (minimumRangeM > 0.0 && rangeM < minimumRangeM) return false;
  if (maximumRangeM > 0.0 && rangeM > maximumRangeM) return false;
  const minimumElevationRad = readF64(sensors, s + 17);
  if (minimumElevationRad > 0.0) {
    const sineElevation = (-dx * readF64(grid, base + 3) - dy * readF64(grid, base + 4) - dz * readF64(grid, base + 5)) / rangeM;
    if (sineElevation < Math.sin(minimumElevationRad)) return false;
  }
  return true;
}

export function evaluate(grid: usize, pointCount: i32, satellites: usize, satelliteCount: i32, sensors: usize, covered: usize, minimumElevationRad: f64, useSensors: bool): void {
  const sineMask = Math.sin(minimumElevationRad);
  clearSine2 = (sineMask + SINE_MARGIN) * (sineMask + SINE_MARGIN);
  const blocked = Math.max(0.0, sineMask - SINE_MARGIN);
  blockedSine2 = blocked * blocked;
  // No satellite is nearer to the ground than the lowest one is high, so a satellite must stand at
  // least this far above a point's horizon plane to clear the mask. Settles most pairs at once.
  let lowestM: f64 = Infinity;
  for (let satellite = 0; satellite < satelliteCount; satellite++) {
    const offset = satellite * SATELLITE_STRIDE;
    const sx = readF64(satellites, offset), sy = readF64(satellites, offset + 1), sz = readF64(satellites, offset + 2);
    lowestM = Math.min(lowestM, Math.sqrt(sx * sx + sy * sy + sz * sz) - bodyEquatorialM - 1.0);
  }
  const leastAboveM = lowestM > 0.0 ? blocked * lowestM - 1.0 : -1.0;
  for (let point = 0; point < pointCount; point++) {
    let visible = false;
    const base = point * GRID_POINT_STRIDE;
    const ux = readF64(grid, base + 3), uy = readF64(grid, base + 4), uz = readF64(grid, base + 5);
    const least = leastAboveM + readF64(grid, base) * ux + readF64(grid, base + 1) * uy + readF64(grid, base + 2) * uz;
    for (let satellite = 0; satellite < satelliteCount && !visible; satellite++) {
      const offset = satellite * SATELLITE_STRIDE;
      const sx = readF64(satellites, offset);
      const sy = readF64(satellites, offset + 1);
      const sz = readF64(satellites, offset + 2);
      if (sx * ux + sy * uy + sz * uz < least) continue;
      const sensorCount = <i32>readF64(satellites, offset + 4);
      if (useSensors && sensorCount == 0) continue;
      if (!clearsElevationMask(grid, point, sx, sy, sz, minimumElevationRad)) continue;
      if (!useSensors) {
        visible = true;
        break;
      }
      const firstSensor = <i32>readF64(satellites, offset + 3);
      for (let sensor = firstSensor; sensor < firstSensor + sensorCount; sensor++) {
        if (sensorCoversPoint(grid, point, sensors, sensor, sx, sy, sz)) {
          visible = true;
          break;
        }
      }
    }
    store<u8>(covered + <usize>point, visible ? 1 : 0);
  }
}

// ---------------------------------------------------------------------------------------------
// Swept sensor coverage between two samples. Mirrors src/core/access/coverage-sweep.ts line for
// line (see there for the method); the two must agree exactly.

const SWEEP_SENSOR_SHAPE_RECTANGULAR: f64 = 1.0;

function sweptClearsMask(grid: usize, point: i32, sx: f64, sy: f64, sz: f64, minimumElevationRad: f64): bool {
  const base = point * GRID_POINT_STRIDE;
  const px = readF64(grid, base);
  const py = readF64(grid, base + 1);
  const pz = readF64(grid, base + 2);
  const dx = sx - px;
  const dy = sy - py;
  const dz = sz - pz;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(rangeM > 0.0)) return false;
  const sineElevation = (dx * readF64(grid, base + 3) + dy * readF64(grid, base + 4) + dz * readF64(grid, base + 5)) / rangeM;
  return sineElevation >= Math.sin(minimumElevationRad) - ROUNDOFF && hasEarthLineOfSight(px, py, pz, sx, sy, sz);
}

// Scratch for an interpolated, renormalised sensor axis.
let axisX: f64 = 0.0;
let axisY: f64 = 0.0;
let axisZ: f64 = 0.0;

function interpolatedAxis(sensA: usize, sensB: usize, k: i32, offset: i32, s: f64): void {
  const a0 = readF64(sensA, k + offset);
  const a1 = readF64(sensA, k + offset + 1);
  const a2 = readF64(sensA, k + offset + 2);
  const x = a0 + (readF64(sensB, k + offset) - a0) * s;
  const y = a1 + (readF64(sensB, k + offset + 1) - a1) * s;
  const z = a2 + (readF64(sensB, k + offset + 2) - a2) * s;
  const length = Math.sqrt(x * x + y * y + z * z);
  axisX = x / length;
  axisY = y / length;
  axisZ = z / length;
}

function coversAt(grid: usize, point: i32, satA: usize, satB: usize, satellite: i32, sensA: usize, sensB: usize, sensor: i32, s: f64, marginM: f64, minimumElevationRad: f64): bool {
  const o = satellite * SATELLITE_STRIDE;
  const sa0 = readF64(satA, o);
  const sa1 = readF64(satA, o + 1);
  const sa2 = readF64(satA, o + 2);
  const sx = sa0 + (readF64(satB, o) - sa0) * s;
  const sy = sa1 + (readF64(satB, o + 1) - sa1) * s;
  const sz = sa2 + (readF64(satB, o + 2) - sa2) * s;
  if (!sweptClearsMask(grid, point, sx, sy, sz, minimumElevationRad)) return false;
  const base = point * GRID_POINT_STRIDE;
  const px = readF64(grid, base);
  const py = readF64(grid, base + 1);
  const pz = readF64(grid, base + 2);
  const dx = px - sx;
  const dy = py - sy;
  const dz = pz - sz;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(rangeM > 0.0)) return false;
  const k = sensor * SENSOR_STRIDE;
  interpolatedAxis(sensA, sensB, k, 4, s);
  const alongM = dx * axisX + dy * axisY + dz * axisZ;
  interpolatedAxis(sensA, sensB, k, 7, s);
  const acrossM = dx * axisX + dy * axisY + dz * axisZ;
  interpolatedAxis(sensA, sensB, k, 10, s);
  const forwardM = dx * axisX + dy * axisY + dz * axisZ;
  if (forwardM <= 0.0) return false;
  const tx = alongM / forwardM;
  const ty = acrossM / forwardM;
  const m = marginM / forwardM;
  const rho = Math.sqrt(tx * tx + ty * ty);
  const shape = readF64(sensA, k);
  const p1 = readF64(sensA, k + 1);
  const p2 = readF64(sensA, k + 2);
  const p3 = readF64(sensA, k + 3);
  let within: bool;
  if (shape == SWEEP_SENSOR_SHAPE_RECTANGULAR) {
    within = Math.abs(tx) <= Math.tan(p1 + ROUNDOFF) + m && Math.abs(ty) <= Math.tan(p2 + ROUNDOFF) + m;
  } else if (shape == SENSOR_SHAPE_AXE_BLADE) {
    const lobeDistance = Math.abs(Math.abs(Math.atan2(ty, tx)) - Math.PI / 2.0);
    within = lobeDistance <= p2 / 2.0 + ROUNDOFF + Math.atan2(m, Math.max(rho, 1e-12))
      && rho <= Math.tan(p1 + ROUNDOFF) + m
      && rho >= Math.tan(Math.max(0.0, p3 - ROUNDOFF)) - m;
  } else {
    within = rho <= Math.tan(p1 + ROUNDOFF) + m;
  }
  if (!within || !hasEarthLineOfSight(sx, sy, sz, px, py, pz)) return false;
  if (readF64(sensA, k + 13) == 0.0) return true;
  const cutoutRad = readF64(sensA, k + 14);
  if (cutoutRad > 0.0 && rho <= Math.tan(cutoutRad + ROUNDOFF) - m) return false;
  const minimumRangeM = readF64(sensA, k + 15);
  const maximumRangeM = readF64(sensA, k + 16);
  if (minimumRangeM > 0.0 && rangeM < minimumRangeM - marginM) return false;
  if (maximumRangeM > 0.0 && rangeM > maximumRangeM + marginM) return false;
  const sensorMinimumElevationRad = readF64(sensA, k + 17);
  if (sensorMinimumElevationRad > 0.0) {
    const sineElevation = (-dx * readF64(grid, base + 3) - dy * readF64(grid, base + 4) - dz * readF64(grid, base + 5)) / rangeM;
    if (sineElevation < Math.sin(sensorMinimumElevationRad)) return false;
  }
  return true;
}

// Scratch for an image-plane projection and a slab interval.
let projX: f64 = 0.0;
let projY: f64 = 0.0;
let projZ: f64 = 0.0;
let slabLo: f64 = 0.0;
let slabHi: f64 = 0.0;

function project(px: f64, py: f64, pz: f64, sat: usize, o: i32, sens: usize, k: i32): void {
  const dx = px - readF64(sat, o);
  const dy = py - readF64(sat, o + 1);
  const dz = pz - readF64(sat, o + 2);
  const forward = dx * readF64(sens, k + 10) + dy * readF64(sens, k + 11) + dz * readF64(sens, k + 12);
  projX = (dx * readF64(sens, k + 4) + dy * readF64(sens, k + 5) + dz * readF64(sens, k + 6)) / forward;
  projY = (dx * readF64(sens, k + 7) + dy * readF64(sens, k + 8) + dz * readF64(sens, k + 9)) / forward;
  projZ = forward;
}

function slab(p0: f64, dp: f64, half: f64, lo: f64, hi: f64): bool {
  if (Math.abs(dp) < 1e-15) {
    if (Math.abs(p0) <= half) { slabLo = lo; slabHi = hi; return true; }
    return false;
  }
  let a = (-half - p0) / dp;
  let b = (half - p0) / dp;
  if (a > b) { const t = a; a = b; b = t; }
  const from = Math.max(lo, a);
  const to = Math.min(hi, b);
  if (from <= to) { slabLo = from; slabHi = to; return true; }
  return false;
}

function sweptSensor(grid: usize, point: i32, satA: usize, satB: usize, satellite: i32, sensA: usize, sensB: usize, sensor: i32, marginM: f64, minimumElevationRad: f64): f64 {
  const base = point * GRID_POINT_STRIDE;
  const px = readF64(grid, base);
  const py = readF64(grid, base + 1);
  const pz = readF64(grid, base + 2);
  const o = satellite * SATELLITE_STRIDE;
  const k = sensor * SENSOR_STRIDE;
  project(px, py, pz, satA, o, sensA, k);
  const x0 = projX;
  const y0 = projY;
  const z0 = projZ;
  project(px, py, pz, satB, o, sensB, k);
  const x1 = projX;
  const y1 = projY;
  const z1 = projZ;
  if (z0 <= 0.0 && z1 <= 0.0) return -1.0;
  if (z0 <= 0.0 || z1 <= 0.0) {
    const s = z0 > 0.0 ? 0.0 : 1.0;
    return coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad) ? s : -1.0;
  }
  const m = marginM / Math.min(z0, z1);
  const shape = readF64(sensA, k);
  let lo: f64 = 0.0;
  let hi: f64 = 1.0;
  const dxp = x1 - x0;
  const dyp = y1 - y0;
  if (shape == SWEEP_SENSOR_SHAPE_RECTANGULAR) {
    if (!slab(x0, dxp, Math.tan(readF64(sensA, k + 1) + ROUNDOFF) + m, lo, hi)) return -1.0;
    if (!slab(y0, dyp, Math.tan(readF64(sensA, k + 2) + ROUNDOFF) + m, slabLo, slabHi)) return -1.0;
    lo = slabLo;
    hi = slabHi;
  } else {
    const r = Math.tan(readF64(sensA, k + 1) + ROUNDOFF) + m;
    const a = dxp * dxp + dyp * dyp;
    const b = 2.0 * (x0 * dxp + y0 * dyp);
    const c = x0 * x0 + y0 * y0 - r * r;
    if (a < 1e-30) {
      if (c > 0.0) return -1.0;
    } else {
      const discriminant = b * b - 4.0 * a * c;
      if (discriminant < 0.0) return -1.0;
      const root = Math.sqrt(discriminant);
      lo = Math.max(0.0, (-b - root) / (2.0 * a));
      hi = Math.min(1.0, (-b + root) / (2.0 * a));
      if (lo > hi) return -1.0;
    }
  }
  const span = hi - lo;
  for (let index = 0; index < 5; index++) {
    const s = index == 0 ? lo + 0.5 * span : index == 1 ? lo + 0.15 * span : index == 2 ? hi - 0.15 * span : index == 3 ? lo : hi;
    if (coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad)) return s;
  }
  if (shape == SENSOR_SHAPE_AXE_BLADE && Math.abs(dxp) > 1e-15) {
    const s = -x0 / dxp;
    if (s >= lo && s <= hi && coversAt(grid, point, satA, satB, satellite, sensA, sensB, sensor, s, marginM, minimumElevationRad)) return s;
  }
  return -1.0;
}

export function evaluateSwept(grid: usize, pointCount: i32, satA: usize, satB: usize, satelliteCount: i32, sensA: usize, sensB: usize, covered: usize, minimumElevationRad: f64, marginM: f64): void {
  for (let point = 0; point < pointCount; point++) {
    const base = point * GRID_POINT_STRIDE;
    const px = readF64(grid, base);
    const py = readF64(grid, base + 1);
    const pz = readF64(grid, base + 2);
    const ux = readF64(grid, base + 3);
    const uy = readF64(grid, base + 4);
    const uz = readF64(grid, base + 5);
    let visible = false;
    for (let satellite = 0; satellite < satelliteCount && !visible; satellite++) {
      const o = satellite * SATELLITE_STRIDE;
      const sensorCount = <i32>readF64(satA, o + 4);
      if (sensorCount == 0) continue;
      if ((readF64(satA, o) - px) * ux + (readF64(satA, o + 1) - py) * uy + (readF64(satA, o + 2) - pz) * uz < -1.0
        && (readF64(satB, o) - px) * ux + (readF64(satB, o + 1) - py) * uy + (readF64(satB, o + 2) - pz) * uz < -1.0) continue;
      const first = <i32>readF64(satA, o + 3);
      for (let sensor = first; sensor < first + sensorCount; sensor++) {
        if (sweptSensor(grid, point, satA, satB, satellite, sensA, sensB, sensor, marginM, minimumElevationRad) >= 0.0) {
          visible = true;
          break;
        }
      }
    }
    store<u8>(covered + <usize>point, visible ? 1 : 0);
  }
}
