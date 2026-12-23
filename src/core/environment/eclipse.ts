import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { MOON_RADIUS_M } from "./moon.ts";
import type { Vector3 } from "../types.ts";

export const SUN_RADIUS_M = 6.96e8;

/**
 * Fraction of the solar disc visible from a satellite with Earth as the only
 * occulting body, using the conical (umbra/penumbra) model of Montenbruck &
 * Gill (2000), sec. 3.4.2. Earth is a sphere of the WGS84 equatorial radius.
 * Returns 1 in full sunlight, 0 in umbra, and a value between in penumbra or
 * annular eclipse. Positions are geocentric and in the same frame (metres).
 */
export function solarIlluminationFraction(satelliteM: Vector3, sunM: Vector3, occultingRadiusM = WGS84_SEMI_MAJOR_AXIS_M): number {
  const sx = sunM[0] - satelliteM[0];
  const sy = sunM[1] - satelliteM[1];
  const sz = sunM[2] - satelliteM[2];
  const sunDistance = Math.hypot(sx, sy, sz);
  const satDistance = Math.hypot(satelliteM[0], satelliteM[1], satelliteM[2]);
  if (satDistance <= occultingRadiusM) return 0;
  const a = Math.asin(Math.min(1, SUN_RADIUS_M / sunDistance));
  const b = Math.asin(occultingRadiusM / satDistance);
  const cosC = -(satelliteM[0] * sx + satelliteM[1] * sy + satelliteM[2] * sz) / (satDistance * sunDistance);
  const c = Math.acos(Math.max(-1, Math.min(1, cosC)));
  if (c >= a + b) return 1;
  if (c <= b - a) return 0;
  if (c <= a - b) return 1 - (b * b) / (a * a);
  const x = (c * c + a * a - b * b) / (2 * c);
  const y = Math.sqrt(Math.max(0, a * a - x * x));
  const area = a * a * Math.acos(Math.max(-1, Math.min(1, x / a)))
    + b * b * Math.acos(Math.max(-1, Math.min(1, (c - x) / b)))
    - c * y;
  return Math.max(0, Math.min(1, 1 - area / (Math.PI * a * a)));
}

/**
 * Illuminated fraction with both Earth and the Moon as occulting spheres.
 * Each body's conical shadow is evaluated on its own and the smaller fraction
 * is kept; simultaneous partial occultation by both is not combined, which
 * only matters in rare alignments. Positions are geocentric ECI (m).
 */
export function solarIlluminationFractionEarthMoon(satelliteM: Vector3, sunM: Vector3, moonM: Vector3): number {
  const earth = solarIlluminationFraction(satelliteM, sunM);
  if (earth === 0) return 0;
  const moon = solarIlluminationFraction(
    [satelliteM[0] - moonM[0], satelliteM[1] - moonM[1], satelliteM[2] - moonM[2]],
    [sunM[0] - moonM[0], sunM[1] - moonM[1], sunM[2] - moonM[2]],
    MOON_RADIUS_M,
  );
  return Math.min(earth, moon);
}

/**
 * Radii of the Earth's umbra and penumbra (m) at `distanceM` behind it, for a Sun `sunDistanceM`
 * away. The Earth counts as 2 % larger, for the air that also blocks sunlight (Danjon's rule).
 */
export function earthShadowRadiiM(distanceM: number, sunDistanceM: number): { readonly umbraM: number; readonly penumbraM: number } {
  const earth = WGS84_SEMI_MAJOR_AXIS_M * 1.02;
  return { umbraM: earth - distanceM * (SUN_RADIUS_M - earth) / sunDistanceM, penumbraM: earth + distanceM * (SUN_RADIUS_M + earth) / sunDistanceM };
}
