const WGS84_SEMI_MAJOR_AXIS_M: f64 = 6378137.0;
const WGS84_SEMI_MINOR_AXIS_M: f64 = WGS84_SEMI_MAJOR_AXIS_M * (1.0 - 1.0 / 298.257223563);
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
  const fx = ax / WGS84_SEMI_MAJOR_AXIS_M;
  const fy = ay / WGS84_SEMI_MAJOR_AXIS_M;
  const fz = az / WGS84_SEMI_MINOR_AXIS_M;
  const sx = bx / WGS84_SEMI_MAJOR_AXIS_M;
  const sy = by / WGS84_SEMI_MAJOR_AXIS_M;
  const sz = bz / WGS84_SEMI_MINOR_AXIS_M;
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
  if (dx * readF64(grid, base + 3) + dy * readF64(grid, base + 4) + dz * readF64(grid, base + 5) < -1.0) return false;
  const rangeM = Math.sqrt(dx * dx + dy * dy + dz * dz);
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
  for (let point = 0; point < pointCount; point++) {
    let visible = false;
    for (let satellite = 0; satellite < satelliteCount && !visible; satellite++) {
      const offset = satellite * SATELLITE_STRIDE;
      const sensorCount = <i32>readF64(satellites, offset + 4);
      if (useSensors && sensorCount == 0) continue;
      const sx = readF64(satellites, offset);
      const sy = readF64(satellites, offset + 1);
      const sz = readF64(satellites, offset + 2);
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
