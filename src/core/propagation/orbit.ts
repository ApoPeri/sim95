import { propagateEphemeris, type SatelliteEphemeris } from "./ephemeris.ts";
import { EARTH_J2, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { propagateNumerical } from "./numerical-propagator.ts";
import { propagateManeuveredSatellite } from "../maneuvers/propulsion.ts";
import { propagateSgp4 } from "./sgp4.ts";
import type { CartesianState, CentralBody, Maneuver, NumericalForceModel, OrbitalElements, OrbitPropagator, PropulsionSystem, TleElements, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";

function validateEccentricity(eccentricity: number): void {
  inRange(eccentricity, 0, 1, "eccentricity");
  if (eccentricity === 1) throw new RangeError("Only elliptical orbits (eccentricity < 1) are supported");
}

export function validateOrbitalElements(elements: OrbitalElements): void {
  positive(elements.semiMajorAxisM, "semiMajorAxisM");
  validateEccentricity(elements.eccentricity);
  inRange(elements.inclinationRad, 0, Math.PI, "inclinationRad");
  finite(elements.raanRad, "raanRad");
  finite(elements.argumentOfPeriapsisRad, "argumentOfPeriapsisRad");
  finite(elements.meanAnomalyRad, "meanAnomalyRad");
  finite(elements.epochUnixS, "epochUnixS");
}

export function orbitalPeriod(semiMajorAxisM: number, mu = EARTH_MU_M3_S2): number {
  positive(semiMajorAxisM, "semiMajorAxisM");
  positive(mu, "mu");
  const period = TAU * Math.sqrt(semiMajorAxisM / mu) * semiMajorAxisM;
  positive(period, "orbital period");
  return period;
}

function eccentricMinusSine(eccentric: number): number {
  if (Math.abs(eccentric) >= 0.01) return eccentric - Math.sin(eccentric);
  const squared = eccentric * eccentric;
  return eccentric * squared * (1 / 6 - squared * (1 / 120 - squared * (1 / 5040 - squared / 362880)));
}

export function solveKepler(meanAnomalyRad: number, eccentricity: number): number {
  finite(meanAnomalyRad, "meanAnomalyRad");
  validateEccentricity(eccentricity);
  let mean = meanAnomalyRad % TAU;
  if (mean > Math.PI) mean -= TAU;
  if (mean < -Math.PI) mean += TAU;
  if (mean === 0 || eccentricity === 0) return mean;
  const sign = Math.sign(mean);
  mean = Math.abs(mean);
  let lower = 0;
  let upper = Math.PI;
  let eccentric = eccentricity < 0.8 ? mean : Math.min(Math.PI, Math.cbrt(6 * mean));
  for (let iteration = 0; iteration < 100; iteration++) {
    const residual = (1 - eccentricity) * eccentric + eccentricity * eccentricMinusSine(eccentric) - mean;
    if (residual === 0) return sign * eccentric;
    if (residual < 0) lower = eccentric;
    else upper = eccentric;
    const derivative = 1 - eccentricity + 2 * eccentricity * Math.sin(eccentric / 2) ** 2;
    const candidate = eccentric - residual / derivative;
    const next = candidate > lower && candidate < upper ? candidate : (lower + upper) / 2;
    if (Math.abs(next - eccentric) <= 4 * Number.EPSILON * Math.max(Math.abs(eccentric), 1e-12)) {
      return sign * next;
    }
    eccentric = next;
  }
  throw new RangeError("Kepler solver did not converge");
}

function stateFromElements(elements: OrbitalElements, raanRad: number, argumentOfPeriapsisRad: number, meanAnomalyRad: number, timeUnixS: number, mu: number): CartesianState<"ECI"> {
  const eccentric = solveKepler(meanAnomalyRad, elements.eccentricity);
  const e = elements.eccentricity;
  const a = elements.semiMajorAxisM;
  const sinE = Math.sin(eccentric);
  const halfSineSquared = Math.sin(eccentric / 2) ** 2;
  const beta = Math.sqrt((1 - e) * (1 + e));
  const radiusFactor = 1 - e + 2 * e * halfSineSquared;
  const speedFactor = Math.sqrt(mu / a) / radiusFactor;
  const cO = Math.cos(raanRad % TAU);
  const sO = Math.sin(raanRad % TAU);
  const cw = Math.cos(argumentOfPeriapsisRad % TAU);
  const sw = Math.sin(argumentOfPeriapsisRad % TAU);
  const ci = Math.cos(elements.inclinationRad);
  const si = Math.sin(elements.inclinationRad);
  const p: Vector3 = [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si];
  const q: Vector3 = [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si];
  const rotate = (x: number, y: number): Vector3 => [p[0] * x + q[0] * y, p[1] * x + q[1] * y, p[2] * x + q[2] * y];
  const positionM = rotate(a * (1 - e - 2 * halfSineSquared), a * beta * sinE);
  const velocityMps = rotate(-speedFactor * sinE, speedFactor * beta * Math.cos(eccentric));
  finiteVector(positionM, "positionM");
  finiteVector(velocityMps, "velocityMps");
  return { frame: "ECI", timeUnixS, positionM, velocityMps };
}

export function propagateTwoBody(elements: OrbitalElements, timeUnixS: number, mu = EARTH_MU_M3_S2): CartesianState<"ECI"> {
  validateOrbitalElements(elements);
  finite(timeUnixS, "timeUnixS");
  const period = orbitalPeriod(elements.semiMajorAxisM, mu);
  const elapsedS = timeUnixS - elements.epochUnixS;
  finite(elapsedS, "elapsed time");
  const mean = elements.meanAnomalyRad % TAU + TAU * ((elapsedS % period) / period);
  return stateFromElements(elements, elements.raanRad, elements.argumentOfPeriapsisRad, mean, timeUnixS, mu);
}

export function propagateJ2(elements: OrbitalElements, timeUnixS: number, mu = EARTH_MU_M3_S2): CartesianState<"ECI"> {
  validateOrbitalElements(elements);
  finite(timeUnixS, "timeUnixS");
  const elapsedS = timeUnixS - elements.epochUnixS;
  finite(elapsedS, "elapsed time");
  const a = elements.semiMajorAxisM;
  const e = elements.eccentricity;
  const i = elements.inclinationRad;
  const n0 = Math.sqrt(mu / a ** 3);
  const p = a * (1 - e * e);
  const j2s = (n0 * WGS84_SEMI_MAJOR_AXIS_M ** 2 * EARTH_J2) / (p * p);
  const sinI = Math.sin(i);
  const raan = elements.raanRad - 1.5 * j2s * Math.cos(i) * elapsedS;
  const argp = elements.argumentOfPeriapsisRad + 0.75 * j2s * (4 - 5 * sinI * sinI) * elapsedS;
  const mean = elements.meanAnomalyRad + (n0 + 0.75 * j2s * Math.sqrt(1 - e * e) * (2 - 3 * sinI * sinI)) * elapsedS;
  return stateFromElements(elements, raan, argp, mean, timeUnixS, mu);
}

/**
 * Classical elements from an inertial state (inverse of `propagateTwoBody` at epoch).
 * Equatorial orbits use RAAN = 0; circular orbits use omega = 0, so the anomaly then
 * carries the argument of latitude (or true longitude).
 */
export function elementsFromState(state: CartesianState<"ECI">, mu = EARTH_MU_M3_S2): OrbitalElements {
  finiteVector(state.positionM, "positionM");
  finiteVector(state.velocityMps, "velocityMps");
  positive(mu, "mu");
  const r = state.positionM;
  const v = state.velocityMps;
  const rn = Math.hypot(...r);
  const v2 = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
  const rv = r[0] * v[0] + r[1] * v[1] + r[2] * v[2];
  const h: Vector3 = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
  const hn = Math.hypot(...h);
  positive(hn, "angular momentum");
  const energyInv = 2 / rn - v2 / mu;
  positive(energyInv, "orbit energy (bound orbit required)");
  const a = 1 / energyInv;
  const eVec = r.map((x, k) => ((v2 - mu / rn) * x - rv * v[k]!) / mu) as unknown as Vector3;
  const e = Math.hypot(...eVec);
  if (e >= 1) throw new RangeError("Only elliptical orbits (eccentricity < 1) are supported");
  const hHat = h.map((x) => x / hn) as unknown as Vector3;
  const inclination = Math.acos(Math.max(-1, Math.min(1, hHat[2])));
  const equatorial = Math.hypot(hHat[0], hHat[1]) < 1e-12;
  const raan = equatorial ? 0 : Math.atan2(hHat[0], -hHat[1]);
  const nHat: Vector3 = [Math.cos(raan), Math.sin(raan), 0];
  const mHat: Vector3 = [hHat[1] * nHat[2] - hHat[2] * nHat[1], hHat[2] * nHat[0] - hHat[0] * nHat[2], hHat[0] * nHat[1] - hHat[1] * nHat[0]];
  const along = (x: Vector3, u: Vector3): number => x[0] * u[0] + x[1] * u[1] + x[2] * u[2];
  const latitudeArg = Math.atan2(along(r, mHat), along(r, nHat));
  const circular = e < 1e-12;
  const argp = circular ? 0 : Math.atan2(along(eVec, mHat), along(eVec, nHat));
  const nu = latitudeArg - argp;
  const ecc = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2));
  const wrapPositive = (x: number): number => ((x % TAU) + TAU) % TAU;
  return {
    semiMajorAxisM: a,
    eccentricity: e,
    inclinationRad: inclination,
    raanRad: wrapPositive(raan),
    argumentOfPeriapsisRad: wrapPositive(argp),
    meanAnomalyRad: wrapPositive(ecc - e * Math.sin(ecc)),
    epochUnixS: state.timeUnixS,
  };
}

/**
 * Single propagation entry point. TLE satellites always use SGP4. "numerical"
 * integrates the satellite's force model (EGM96 gravity, so `mu` is ignored).
 */
export function propagateSatellite(satellite: { orbit: OrbitalElements; ephemeris?: SatelliteEphemeris; propagator?: OrbitPropagator; centralBody?: CentralBody; forceModel?: NumericalForceModel; tle?: TleElements; propulsion?: PropulsionSystem; maneuvers?: readonly Maneuver[] }, timeUnixS: number, mu = EARTH_MU_M3_S2): CartesianState<"ECI"> {
  if (satellite.ephemeris) return propagateEphemeris(satellite.ephemeris, timeUnixS);
  if (satellite.tle) return propagateSgp4(satellite.tle, timeUnixS);
  if (satellite.propagator === "numerical") return propagateNumerical(satellite, timeUnixS);
  if (satellite.centralBody === "moon") throw new RangeError("Moon-centred satellites need the numerical propagator");
  if (satellite.maneuvers?.length) return propagateManeuveredSatellite(satellite, timeUnixS);
  return satellite.propagator === "twoBody" ? propagateTwoBody(satellite.orbit, timeUnixS, mu) : propagateJ2(satellite.orbit, timeUnixS, mu);
}
