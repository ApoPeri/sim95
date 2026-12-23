// The Moon's orientation: Moon-fixed (selenographic) axes to the core ECI frame.
//
// IAU WGCCRE model for the Moon (Archinal et al. 2011, Table 2): the north pole's right
// ascension and declination and the prime meridian angle W, each with the periodic terms in
// E1 … E13, in the ICRF (J2000). Those are precessed to the mean equator and equinox of date
// (IAU-1976) and passed through meanOfDateVectorToEci, so Moon-fixed points sit on the Moon of
// moonPositionEciM under either Earth orientation model. The model is the mean-Earth/polar-axis
// frame to about 0.01°; TT stands in for TDB
// (they differ by under 2 ms). UTC would not do: its 69 s lag turns the prime meridian by 0.01°, 320 m.
import { DEG_TO_RAD } from "../constants.ts";
import { applyMatrix, multiply, precessionAngles1976, rot1, rot2, rot3, type Matrix3 } from "../frames/earth-orientation.ts";
import { meanOfDateVectorToEci } from "../frames/frames.ts";
import { centuriesSinceJ2000Tt, daysSinceJ2000Tt } from "../frames/time-scales.ts";
import type { Vector3 } from "../types.ts";
import { finite, finiteVector } from "../validation.ts";

/** Mean sidereal rotation rate of the Moon, rad/s (13.17635815°/day). */
export const MOON_ROTATION_RATE_RAD_S = 13.17635815 * DEG_TO_RAD / 86400;

interface LunarAngles { readonly poleRaRad: number; readonly poleDecRad: number; readonly primeMeridianRad: number }

/** Pole right ascension and declination and prime meridian angle (ICRF), IAU 2009. */
export function lunarOrientationAngles(timeUnixS: number): LunarAngles {
  finite(timeUnixS, "timeUnixS");
  const d = daysSinceJ2000Tt(timeUnixS);
  const T = d / 36525;
  const e = (base: number, rate: number): number => (base + rate * d) * DEG_TO_RAD;
  const E1 = e(125.045, -0.0529921), E2 = e(250.089, -0.1059842), E3 = e(260.008, 13.0120009);
  const E4 = e(176.625, 13.3407154), E5 = e(357.529, 0.9856003), E6 = e(311.589, 26.4057084);
  const E7 = e(134.963, 13.0649930), E8 = e(276.617, 0.3287146), E9 = e(34.226, 1.7484877);
  const E10 = e(15.134, -0.1589763), E11 = e(119.743, 0.0036096), E12 = e(239.961, 0.1643573);
  const E13 = e(25.053, 12.9590088);
  const s = Math.sin, c = Math.cos;
  const ra = 269.9949 + 0.0031 * T - 3.8787 * s(E1) - 0.1204 * s(E2) + 0.0700 * s(E3) - 0.0172 * s(E4)
    + 0.0072 * s(E6) - 0.0052 * s(E10) + 0.0043 * s(E13);
  const dec = 66.5392 + 0.0130 * T + 1.5419 * c(E1) + 0.0239 * c(E2) - 0.0278 * c(E3) + 0.0068 * c(E4)
    - 0.0029 * c(E6) + 0.0009 * c(E7) + 0.0008 * c(E10) - 0.0009 * c(E13);
  const w = 38.3213 + 13.17635815 * d - 1.4e-12 * d * d + 3.5610 * s(E1) + 0.1208 * s(E2) - 0.0642 * s(E3)
    + 0.0158 * s(E4) + 0.0252 * s(E5) - 0.0066 * s(E6) - 0.0047 * s(E7) - 0.0046 * s(E8) + 0.0028 * s(E9)
    + 0.0052 * s(E10) + 0.0040 * s(E11) + 0.0019 * s(E12) - 0.0044 * s(E13);
  return { poleRaRad: ra * DEG_TO_RAD, poleDecRad: dec * DEG_TO_RAD, primeMeridianRad: w * DEG_TO_RAD };
}

/** Moon-fixed → mean equator and equinox of date: P(J2000→date) · Rz(α+90°) · Rx(90°−δ) · Rz(W) as vector rotations. */
function moonFixedToMeanOfDateMatrix(timeUnixS: number): Matrix3 {
  const { poleRaRad, poleDecRad, primeMeridianRad } = lunarOrientationAngles(timeUnixS);
  // rot1/rot3 are frame rotations; a vector rotation by +a is rot(−a).
  const bodyToIcrf = multiply(multiply(rot3(-(poleRaRad + Math.PI / 2)), rot1(-(Math.PI / 2 - poleDecRad))), rot3(-primeMeridianRad));
  const { zeta, theta, z } = precessionAngles1976(centuriesSinceJ2000Tt(timeUnixS));
  const icrfToMeanOfDate = multiply(multiply(rot3(-z), rot2(theta)), rot3(-zeta));
  return multiply(icrfToMeanOfDate, bodyToIcrf);
}

/** A Moon-fixed vector (metres, or any unit) in the core ECI axes. */
export function moonFixedVectorToEci(vector: Vector3, timeUnixS: number): Vector3 {
  finiteVector(vector, "vector");
  return meanOfDateVectorToEci(applyMatrix(moonFixedToMeanOfDateMatrix(timeUnixS), vector), timeUnixS);
}

/** The Moon's spin axis (unit vector, north) in the core ECI axes. */
export function moonPoleEci(timeUnixS: number): Vector3 {
  return moonFixedVectorToEci([0, 0, 1], timeUnixS);
}

/**
 * A Moon-centred state given in Moon-fixed axes, turned into Moon-centred ECI axes: position
 * rotated, and velocity rotated plus the Moon's spin ω × r.
 */
export function moonFixedStateToMoonCentredEci(positionM: Vector3, velocityMps: Vector3, timeUnixS: number): { positionM: Vector3; velocityMps: Vector3 } {
  const r = moonFixedVectorToEci(positionM, timeUnixS);
  const v = moonFixedVectorToEci(velocityMps, timeUnixS);
  const w = moonPoleEci(timeUnixS).map(value => value * MOON_ROTATION_RATE_RAD_S) as unknown as Vector3;
  return { positionM: r, velocityMps: [v[0] + w[1] * r[2] - w[2] * r[1], v[1] + w[2] * r[0] - w[0] * r[2], v[2] + w[0] * r[1] - w[1] * r[0]] };
}

/** Moon-fixed position (m) of a selenographic latitude, longitude (east) and height above the mean radius. */
export function selenographicToMoonFixed(latitudeRad: number, longitudeRad: number, heightM: number, radiusM: number): Vector3 {
  const r = radiusM + heightM;
  return [r * Math.cos(latitudeRad) * Math.cos(longitudeRad), r * Math.cos(latitudeRad) * Math.sin(longitudeRad), r * Math.sin(latitudeRad)];
}
