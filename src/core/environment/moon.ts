import { DEG_TO_RAD, ROTATION_REFERENCE_UNIX_S } from "../constants.ts";
import { meanOfDateVectorToEci } from "../frames/frames.ts";
import type { CartesianState, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";

const arcsecToDeg = 1 / 3600;

/** Lunar gravitational parameter (DE430 value, rounded as in Montenbruck & Gill). */
export const MOON_GM_M3_S2 = 4.9028e12;
/** IAU mean lunar radius. */
export const MOON_RADIUS_M = 1737400;
/** Half-width of the central difference used for the Moon's velocity. */
const VELOCITY_DIFFERENCE_S = 30;

/**
 * Geocentric Moon position (m) in the core ECI frame (equator and equinox of
 * date) from the truncated lunar series in Montenbruck & Gill, Satellite
 * Orbits (2000), sec. 3.3.2. Accuracy is a few arcminutes and a few hundred
 * kilometres, which is ample for a third-body perturbation. UTC is used in
 * place of TT (the ~1 minute difference moves the Moon by about 0.01°).
 */
export function moonPositionEciM(timeUnixS: number): Vector3 {
  finite(timeUnixS, "timeUnixS");
  const t = (timeUnixS - ROTATION_REFERENCE_UNIX_S) / (86400 * 36525);
  const deg = DEG_TO_RAD;
  const l0 = 218.31617 + 481267.88088 * t;
  const l = (134.96292 + 477198.86753 * t) * deg;
  const lp = (357.52543 + 35999.04944 * t) * deg;
  const f = (93.27283 + 483202.01873 * t) * deg;
  const d = (297.85027 + 445267.11135 * t) * deg;
  const dLongitudeArcsec =
    22640 * Math.sin(l) + 769 * Math.sin(2 * l)
    - 4586 * Math.sin(l - 2 * d) + 2370 * Math.sin(2 * d)
    - 668 * Math.sin(lp) - 412 * Math.sin(2 * f)
    - 212 * Math.sin(2 * l - 2 * d) - 206 * Math.sin(l + lp - 2 * d)
    + 192 * Math.sin(l + 2 * d) - 165 * Math.sin(lp - 2 * d)
    + 148 * Math.sin(l - lp) - 125 * Math.sin(d)
    - 110 * Math.sin(l + lp) - 55 * Math.sin(2 * f - 2 * d);
  const longitudeRad = (l0 + dLongitudeArcsec * arcsecToDeg) * deg;
  const s = f + (dLongitudeArcsec + 412 * Math.sin(2 * f) + 541 * Math.sin(lp)) * arcsecToDeg * deg;
  const h = f - 2 * d;
  const nArcsec =
    -526 * Math.sin(h) + 44 * Math.sin(l + h) - 31 * Math.sin(-l + h)
    - 23 * Math.sin(lp + h) + 11 * Math.sin(-lp + h)
    - 25 * Math.sin(-2 * l + f) + 21 * Math.sin(-l + f);
  const latitudeRad = (18520 * Math.sin(s) + nArcsec) * arcsecToDeg * deg;
  const distanceM = 1000 * (385000
    - 20905 * Math.cos(l) - 3699 * Math.cos(2 * d - l) - 2956 * Math.cos(2 * d)
    - 570 * Math.cos(2 * l) + 246 * Math.cos(2 * l - 2 * d) - 205 * Math.cos(lp - 2 * d)
    - 171 * Math.cos(l + 2 * d) - 152 * Math.cos(l + lp - 2 * d));
  const obliquityRad = (23.43929111 - 0.0130042 * t) * deg;
  const cb = Math.cos(latitudeRad);
  const xe = distanceM * cb * Math.cos(longitudeRad);
  const ye = distanceM * cb * Math.sin(longitudeRad);
  const ze = distanceM * Math.sin(latitudeRad);
  const ce = Math.cos(obliquityRad);
  const se = Math.sin(obliquityRad);
  return meanOfDateVectorToEci([xe, ce * ye - se * ze, se * ye + ce * ze], timeUnixS);
}

/**
 * Geocentric Moon state in the core ECI frame. The velocity is the central
 * difference of moonPositionEciM over ±30 s, so it is consistent with the
 * modelled Moon (truncation error ~1e-6 m/s) rather than with the real one.
 */
export function moonStateEci(timeUnixS: number): CartesianState<"ECI"> {
  const positionM = moonPositionEciM(timeUnixS);
  const after = moonPositionEciM(timeUnixS + VELOCITY_DIFFERENCE_S);
  const before = moonPositionEciM(timeUnixS - VELOCITY_DIFFERENCE_S);
  const scale = 1 / (2 * VELOCITY_DIFFERENCE_S);
  return {
    frame: "ECI", timeUnixS, positionM,
    velocityMps: [(after[0] - before[0]) * scale, (after[1] - before[1]) * scale, (after[2] - before[2]) * scale],
  };
}
