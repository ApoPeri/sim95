// Earth, Moon and Sun point-mass gravity in geocentric ECI: the numerical propagator's force model
// at gravity degree 0, without drag or radiation pressure. The Moon and Sun terms are third-body
// (indirect) accelerations, since the frame's origin is the accelerating Earth.
import { EARTH_MU_M3_S2 } from "../constants.ts";
import { MOON_GM_M3_S2, moonPositionEciM } from "./moon.ts";
import { SUN_GM_M3_S2 } from "../propagation/numerical-propagator.ts";
import { sunPositionEciM } from "./sun.ts";
import type { Vector3 } from "../types.ts";

/** Writes the acceleration at position `r` (first three entries) into `out[offset..offset+2]`. */
export function pointMassAccelerationInto(r: ArrayLike<number>, moonM: Vector3, sunM: Vector3, out: Float64Array, offset: number): void {
  const rx = r[0]!, ry = r[1]!, rz = r[2]!;
  const r3 = Math.hypot(rx, ry, rz) ** 3;
  let ax = -EARTH_MU_M3_S2 * rx / r3, ay = -EARTH_MU_M3_S2 * ry / r3, az = -EARTH_MU_M3_S2 * rz / r3;
  for (let index = 0; index < 2; index += 1) {
    const body = index === 0 ? moonM : sunM, gm = index === 0 ? MOON_GM_M3_S2 : SUN_GM_M3_S2;
    const dx = body[0] - rx, dy = body[1] - ry, dz = body[2] - rz;
    const d3 = Math.hypot(dx, dy, dz) ** 3;
    const b3 = Math.hypot(body[0], body[1], body[2]) ** 3;
    ax += gm * (dx / d3 - body[0] / b3);
    ay += gm * (dy / d3 - body[1] / b3);
    az += gm * (dz / d3 - body[2] / b3);
  }
  out[offset] = ax; out[offset + 1] = ay; out[offset + 2] = az;
}

/** Earth, Moon and Sun point-mass acceleration at an ECI position (m/s²). */
export function pointMassAccelerationEci(timeUnixS: number, positionM: Vector3): Vector3 {
  const out = new Float64Array(3);
  pointMassAccelerationInto(positionM, moonPositionEciM(timeUnixS), sunPositionEciM(timeUnixS), out, 0);
  return [out[0]!, out[1]!, out[2]!];
}
