// The rays that draw a sensor's cap, many at once. A constellation's caps take tens of thousands
// of rays a frame, so this is `sensorRayEnd` written out flat: the same arithmetic on typed
// arrays, with nothing allocated per ray. tests/unit/cap-rays.test.ts holds the two together.
import { WGS84_SEMI_MAJOR_AXIS_M as A, WGS84_SEMI_MINOR_AXIS_M as B } from "../constants.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import type { SensorGeometry, Vector3 } from "../types.ts";
import { boundaryDirection, cutoutDirection, MINIMUM_SPACE_BEAM_M, rayRadiusRoundoffFactor, sensorAzimuthCovered, type SensorSurfaces } from "./sensors.ts";

/** What a ray ended on. */
export const RAY_SPACE = 0, RAY_EARTH = 1, RAY_MOON = 2;

/** Directions of a cap's points in the sensor's own axes, ring by ring from its inner edge (ring 0). */
export interface CapGrid {
  /** (rings + 1) × samples directions, three values each. */
  readonly directions: Float64Array;
  /** 1 at azimuths the sensor covers nothing at (between an axe blade's lobes). */
  readonly empty: Uint8Array;
}

const grids = new WeakMap<SensorGeometry, { readonly holeRad: number; readonly samples: number; readonly byRings: Map<number, CapGrid> }>();

/** A cap's grid; worked out once for each geometry, since it only turns with the sensor. */
export function capGrid(geometry: SensorGeometry, holeRad: number, samples: number, rings: number): CapGrid {
  let known = grids.get(geometry);
  if (!known || known.holeRad !== holeRad || known.samples !== samples) { known = { holeRad, samples, byRings: new Map() }; grids.set(geometry, known); }
  const made = known.byRings.get(rings);
  if (made) return made;
  const directions = new Float64Array((rings + 1) * samples * 3), empty = new Uint8Array(samples);
  for (let index = 0; index < samples; index += 1) {
    const outer = boundaryDirection(geometry, index / samples), inner: Vector3 = holeRad > 0 ? cutoutDirection(outer, holeRad) : [0, 0, 1];
    empty[index] = sensorAzimuthCovered(geometry, index / samples) ? 0 : 1;
    for (let ring = 0; ring <= rings; ring += 1) {
      const t = ring / rings, at = (ring * samples + index) * 3;
      for (let axis = 0; axis < 3; axis += 1) directions[at + axis] = inner[axis]! * (1 - t) + outer[axis]! * t;
    }
  }
  const grid = { directions, empty };
  known.byRings.set(rings, grid);
  return grid;
}

/**
 * Casts rays `first` up to `count` from `originM`, their directions given in `basis`, and writes where each
 * ends (as `sensorRayEnd` says) into `points` and what it ended on into `bodies`.
 */
export function castCapRays(originM: Vector3, basis: { readonly x: Vector3; readonly y: Vector3; readonly z: Vector3 }, directions: Float64Array, count: number, surfaces: SensorSurfaces, points: Float64Array, bodies: Uint8Array, first = 0): void {
  const [px, py, pz] = originM, [xx, xy, xz] = basis.x, [yx, yy, yz] = basis.y, [zx, zy, zz] = basis.z;
  if (!Number.isFinite(px + py + pz)) throw new RangeError("originM must be finite");
  const moon = surfaces.moon?.positionM ?? null, aboutMoon = surfaces.centralBody === "moon" ? moon : null;
  // The ray's origin with the Earth scaled to a unit sphere.
  const ox = px / A, oy = py / A, oz = pz / B, originRadius = Math.sqrt(ox * ox + oy * oy + oz * oz);
  const roundoff = rayRadiusRoundoffFactor * Math.max(1, originRadius);
  if (roundoff >= 1) throw new RangeError("ray roundoff is too large to resolve Earth intersection");
  const onSurface = Math.abs(originRadius - 1) <= roundoff, constant = (originRadius - 1) * (originRadius + 1);
  const mx = moon ? px - moon[0] : 0, my = moon ? py - moon[1] : 0, mz = moon ? pz - moon[2] : 0;
  const moonConstant = mx * mx + my * my + mz * mz - MOON_RADIUS_M * MOON_RADIUS_M;
  // How far a ray that meets nothing is drawn.
  const radius = aboutMoon ? Math.hypot(px - aboutMoon[0], py - aboutMoon[1], pz - aboutMoon[2]) : Math.hypot(px, py, pz), bodyRadius = aboutMoon ? MOON_RADIUS_M : A;
  const beam = Math.max(Math.sqrt(Math.max(0, radius * radius - bodyRadius * bodyRadius)), MINIMUM_SPACE_BEAM_M * bodyRadius / A);

  for (let ray = first, at = first * 3; ray < count; ray += 1, at += 3) {
    const a = directions[at]!, b = directions[at + 1]!, c = directions[at + 2]!;
    let dx = xx * a + yx * b + zx * c, dy = xy * a + yy * b + zy * c, dz = xz * a + yz * b + zz * c;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(length > 0 && length < Infinity)) throw new RangeError("ray direction must be a finite nonzero vector");
    dx /= length; dy /= length; dz /= length;
    let body = RAY_SPACE, hx = 0, hy = 0, hz = 0;
    if (onSurface) { body = RAY_EARTH; hx = ox; hy = oy; hz = oz; }
    else {
      const sx0 = dx / A, sy0 = dy / A, sz0 = dz / B, scaled = Math.sqrt(sx0 * sx0 + sy0 * sy0 + sz0 * sz0), sx = sx0 / scaled, sy = sy0 / scaled, sz = sz0 / scaled;
      const projection = ox * sx + oy * sy + oz * sz;
      const cx = oy * sz - oz * sy, cy = oz * sx - ox * sz, cz = ox * sy - oy * sx, closest = Math.sqrt(cx * cx + cy * cy + cz * cz);
      if (closest <= 1 + roundoff) {
        const half = Math.sqrt(Math.max(0, (1 - closest) * (1 + closest))), stable = -projection - (projection >= 0 ? half : -half), other = constant / stable;
        const near = projection >= 0 ? stable : other, far = projection >= 0 ? other : stable;
        if (!(far < 0)) {
          const offset = near >= 0 ? -half : half;
          body = RAY_EARTH;
          hx = sy * cz - sz * cy + sx * offset; hy = sz * cx - sx * cz + sy * offset; hz = sx * cy - sy * cx + sz * offset;
        }
      }
    }
    if (body === RAY_EARTH) { const size = Math.sqrt(hx * hx + hy * hy + hz * hz); hx = hx / size * A; hy = hy / size * A; hz = hz / size * B; }
    if (moon) {
      const along = mx * dx + my * dy + mz * dz, discriminant = along * along - moonConstant;
      if (discriminant >= 0) {
        const root = Math.sqrt(discriminant), near = -along - root, distance = near >= 0 ? near : root - along;
        if (distance >= 0 && (body === RAY_SPACE || distance * distance < (hx - px) ** 2 + (hy - py) ** 2 + (hz - pz) ** 2)) { body = RAY_MOON; hx = px + dx * distance; hy = py + dy * distance; hz = pz + dz * distance; }
      }
    }
    if (body === RAY_SPACE) { hx = px + dx * beam; hy = py + dy * beam; hz = pz + dz * beam; }
    points[at] = hx; points[at + 1] = hy; points[at + 2] = hz;
    bodies[ray] = body;
  }
}
