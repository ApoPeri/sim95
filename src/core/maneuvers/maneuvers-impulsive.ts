/**
 * Impulsive (instantaneous delta-V) maneuvers between elliptical orbits.
 *
 *  - `applyImpulse`: add a delta-V (RTN) to an orbit at a time, returning new elements.
 *  - `coplanarApsisTransfer`: analytical two-impulse transfer between arbitrary coplanar
 *    ellipses (any a, e, omega) through a 180-degree transfer ellipse whose apsides sit
 *    at the two burn points. Shape change only; no phasing.
 *  - `planeChangeManeuver`: single impulse at the line of intersection of the two
 *    orbit planes, rotating the plane to a target (i, RAAN) while keeping a and e.
 *  - `solveLambert` / `lambertTransfer` / `searchLambertTransfer`: two-impulse rendezvous
 *    with all six elements matched at a fixed arrival time (zero-revolution Lambert arc).
 *
 * Burn frames: R = radial (r-hat), N = orbit normal (h-hat), T = N x R, taken on the
 * pre-burn orbit for departure burns and on the post-burn orbit for arrival burns.
 * The transfer arcs are two-body; with the J2 propagator the end states include J2
 * secular drift but the coast between burns does not.
 */
import { EARTH_MU_M3_S2, TAU } from "../constants.ts";
import { elementsFromState, propagateJ2, propagateTwoBody, validateOrbitalElements } from "../propagation/orbit.ts";
import type { CartesianState, OrbitalElements, Vector3 } from "../types.ts";
import { finite, finiteVector, positive } from "../validation.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

export type ImpulsivePropagator = "j2" | "twoBody";

export interface ImpulsiveBurn {
  readonly timeUnixS: number;
  /** Delta-V in the local radial / transverse / normal frame, m/s. */
  readonly deltaVRtnMps: Vector3;
  readonly deltaVEciMps: Vector3;
  readonly magnitudeMps: number;
}

export interface RtnBasis {
  readonly radial: Vector3;
  readonly transverse: Vector3;
  readonly normal: Vector3;
}

const mod = (x: number, m: number): number => ((x % m) + m) % m;
const unit = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));

function propagate(elements: OrbitalElements, timeUnixS: number, propagator: ImpulsivePropagator, mu: number): CartesianState<"ECI"> {
  return propagator === "twoBody" ? propagateTwoBody(elements, timeUnixS, mu) : propagateJ2(elements, timeUnixS, mu);
}

export function rtnBasis(state: CartesianState<"ECI">): RtnBasis {
  const radial = unit(state.positionM);
  const normal = unit(cross(state.positionM, state.velocityMps));
  return { radial, normal, transverse: cross(normal, radial) };
}

export function rtnToEci(basis: RtnBasis, rtn: Vector3): Vector3 {
  return add(add(scale(basis.radial, rtn[0]), scale(basis.transverse, rtn[1])), scale(basis.normal, rtn[2]));
}

export function eciToRtn(basis: RtnBasis, eci: Vector3): Vector3 {
  return [dot(eci, basis.radial), dot(eci, basis.transverse), dot(eci, basis.normal)];
}

function makeBurn(timeUnixS: number, basis: RtnBasis, deltaVRtnMps: Vector3): ImpulsiveBurn {
  return { timeUnixS, deltaVRtnMps, deltaVEciMps: rtnToEci(basis, deltaVRtnMps), magnitudeMps: magnitude(deltaVRtnMps) };
}

export interface ImpulseOptions {
  readonly propagator?: ImpulsivePropagator;
  readonly mu?: number;
}

/**
 * Apply an RTN delta-V at `timeUnixS`. Returns the post-burn elements with epoch at the
 * burn. With the J2 propagator the pre-burn elements are treated as the repo's mean
 * elements (secular drift applied up to the burn), and the result is again mean elements.
 */
export function applyImpulse(elements: OrbitalElements, timeUnixS: number, deltaVRtnMps: Vector3, options: ImpulseOptions = {}): OrbitalElements {
  finiteVector(deltaVRtnMps, "deltaVRtnMps");
  const mu = options.mu ?? EARTH_MU_M3_S2;
  const state = propagate(elements, timeUnixS, options.propagator ?? "j2", mu);
  const dv = rtnToEci(rtnBasis(state), deltaVRtnMps);
  return elementsFromState({ ...state, velocityMps: add(state.velocityMps, dv) }, mu);
}

// ---------------------------------------------------------------- geometry helpers
function perifocal(el: OrbitalElements): { P: Vector3; Q: Vector3; W: Vector3 } {
  const cO = Math.cos(el.raanRad);
  const sO = Math.sin(el.raanRad);
  const cw = Math.cos(el.argumentOfPeriapsisRad);
  const sw = Math.sin(el.argumentOfPeriapsisRad);
  const ci = Math.cos(el.inclinationRad);
  const si = Math.sin(el.inclinationRad);
  return {
    P: [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si],
    Q: [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si],
    W: [sO * si, -cO * si, ci],
  };
}

function trueAnomalyOfDirection(el: OrbitalElements, direction: Vector3): number {
  const { P, Q } = perifocal(el);
  return Math.atan2(dot(direction, Q), dot(direction, P));
}

function meanFromTrue(nu: number, e: number): number {
  const E = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2));
  return E - e * Math.sin(E);
}

/** Next two-body time, at or after `afterUnixS`, when the orbit reaches true anomaly `nu`. */
export function nextTimeAtTrueAnomaly(el: OrbitalElements, trueAnomalyRad: number, afterUnixS: number, mu = EARTH_MU_M3_S2): number {
  const n = Math.sqrt(mu / el.semiMajorAxisM ** 3);
  const meanNow = el.meanAnomalyRad + n * (afterUnixS - el.epochUnixS);
  return afterUnixS + mod(meanFromTrue(trueAnomalyRad, el.eccentricity) - meanNow, TAU) / n;
}

const radiusAt = (el: OrbitalElements, nu: number): number =>
  el.semiMajorAxisM * (1 - el.eccentricity ** 2) / (1 + el.eccentricity * Math.cos(nu));

/** (radial, transverse) velocity components at true anomaly nu. */
function velocityRt(el: OrbitalElements, nu: number, mu: number): [number, number] {
  const k = Math.sqrt(mu / (el.semiMajorAxisM * (1 - el.eccentricity ** 2)));
  return [k * el.eccentricity * Math.sin(nu), k * (1 + el.eccentricity * Math.cos(nu))];
}

// ---------------------------------------------------------------- coplanar transfer
export interface CoplanarTransfer {
  readonly departureTrueAnomalyRad: number;
  readonly arrivalTrueAnomalyRad: number;
  readonly transferSemiMajorAxisM: number;
  readonly transferEccentricity: number;
  readonly transferTimeS: number;
  readonly departureBurn: ImpulsiveBurn;
  readonly arrivalBurn: ImpulsiveBurn;
  readonly totalDeltaVMps: number;
  /** Elements on the transfer ellipse just after the departure burn (two-body). */
  readonly transferOrbit: OrbitalElements;
}

/**
 * Two-impulse transfer between coplanar ellipses of any size, shape and apse
 * orientation. The burn points are 180 degrees apart and are the apsides of the
 * transfer ellipse; one of them is an apsis of the departure or arrival orbit.
 * The four candidates (chaser periapsis/apoapsis, target periapsis/apoapsis) are
 * evaluated in closed form and the cheapest is returned. For coaxial ellipses this is
 * the generalized Hohmann transfer; for circles it is exactly Hohmann. The departure
 * time is the chaser's next two-body passage through the burn point after its epoch.
 */
export function coplanarApsisTransfer(from: OrbitalElements, to: OrbitalElements, mu = EARTH_MU_M3_S2, planeToleranceRad = 1e-6): CoplanarTransfer {
  validateOrbitalElements(from);
  validateOrbitalElements(to);
  positive(mu, "mu");
  const pf = perifocal(from);
  const pt = perifocal(to);
  const planeAngle = Math.acos(Math.max(-1, Math.min(1, dot(pf.W, pt.W))));
  if (planeAngle > planeToleranceRad) throw new RangeError("orbits are not coplanar; use planeChangeManeuver first");

  const candidates: Array<[number, number]> = [];
  for (const nu1 of [0, Math.PI]) {
    const d = rotateInPlane(pf, nu1);
    candidates.push([nu1, trueAnomalyOfDirection(to, scale(d, -1))]);
  }
  for (const nu2 of [0, Math.PI]) {
    const d = rotateInPlane(pt, nu2);
    candidates.push([trueAnomalyOfDirection(from, scale(d, -1)), nu2]);
  }

  let best: { nu1: number; nu2: number; dv1: Vector3; dv2: Vector3; at: number; r1: number; r2: number; total: number } | null = null;
  for (const [nu1, nu2] of candidates) {
    const r1 = radiusAt(from, nu1);
    const r2 = radiusAt(to, nu2);
    const at = (r1 + r2) / 2;
    const vT1 = Math.sqrt(mu * (2 / r1 - 1 / at));
    const vT2 = Math.sqrt(mu * (2 / r2 - 1 / at));
    const [vr1, vt1] = velocityRt(from, nu1, mu);
    const [vr2, vt2] = velocityRt(to, nu2, mu);
    const dv1: Vector3 = [-vr1, vT1 - vt1, 0];
    const dv2: Vector3 = [vr2, vt2 - vT2, 0];
    const total = magnitude(dv1) + magnitude(dv2);
    if (best === null || total < best.total) best = { nu1, nu2, dv1, dv2, at, r1, r2, total };
  }
  const b = best!;
  const transferTimeS = Math.PI * Math.sqrt(b.at ** 3 / mu);
  const tDep = nextTimeAtTrueAnomaly(from, b.nu1, from.epochUnixS, mu);
  const depState = propagateTwoBody(from, tDep, mu);
  const depBasis = rtnBasis(depState);
  const transferOrbit = elementsFromState({ ...depState, velocityMps: add(depState.velocityMps, rtnToEci(depBasis, b.dv1)) }, mu);
  const arrState = propagateTwoBody(transferOrbit, tDep + transferTimeS, mu);
  return {
    departureTrueAnomalyRad: mod(b.nu1, TAU),
    arrivalTrueAnomalyRad: mod(b.nu2, TAU),
    transferSemiMajorAxisM: b.at,
    transferEccentricity: Math.abs(b.r2 - b.r1) / (b.r1 + b.r2),
    transferTimeS,
    departureBurn: makeBurn(tDep, depBasis, b.dv1),
    arrivalBurn: makeBurn(tDep + transferTimeS, rtnBasis(arrState), b.dv2),
    totalDeltaVMps: b.total,
    transferOrbit,
  };
}

function rotateInPlane(p: { P: Vector3; Q: Vector3 }, nu: number): Vector3 {
  return add(scale(p.P, Math.cos(nu)), scale(p.Q, Math.sin(nu)));
}

// ---------------------------------------------------------------- plane change
export interface PlaneChangeManeuver {
  /** Angle between the initial and final orbit planes. */
  readonly planeRotationRad: number;
  readonly trueAnomalyRad: number;
  readonly burn: ImpulsiveBurn;
  /** Post-burn elements (two-body), epoch at the burn. */
  readonly resultingOrbit: OrbitalElements;
}

/**
 * Single-impulse plane change to (inclination, RAAN) at the line of intersection of the
 * two planes. Of the two intersection points the one at larger radius (lower speed) is
 * used. The radial velocity is kept and the transverse velocity rotated, so
 * |dV| = 2 v_t sin(theta / 2); a and e are unchanged.
 */
export function planeChangeManeuver(from: OrbitalElements, inclinationRad: number, raanRad: number, mu = EARTH_MU_M3_S2): PlaneChangeManeuver {
  validateOrbitalElements(from);
  finite(inclinationRad, "inclinationRad");
  finite(raanRad, "raanRad");
  const pf = perifocal(from);
  const h1 = pf.W;
  const h2: Vector3 = [Math.sin(raanRad) * Math.sin(inclinationRad), -Math.cos(raanRad) * Math.sin(inclinationRad), Math.cos(inclinationRad)];
  const axis = cross(h1, h2);
  const theta = Math.atan2(magnitude(axis), dot(h1, h2));
  const sameLine = magnitude(axis) < 1e-14;
  if (sameLine && dot(h1, h2) > 0) {
    const state = propagateTwoBody(from, from.epochUnixS, mu);
    return { planeRotationRad: 0, trueAnomalyRad: mod(trueAnomalyOfDirection(from, state.positionM), TAU), burn: makeBurn(from.epochUnixS, rtnBasis(state), [0, 0, 0]), resultingOrbit: from };
  }
  // A reversal (180°) can be flown about any line in the plane: take the line of apsides, so the burn is at apoapsis.
  const d = sameLine ? pf.P : unit(axis);
  const nuA = trueAnomalyOfDirection(from, d);
  const nuB = trueAnomalyOfDirection(from, scale(d, -1));
  const nu = radiusAt(from, nuA) >= radiusAt(from, nuB) ? nuA : nuB;
  const [, vt] = velocityRt(from, nu, mu);
  const rHat = rotateInPlane(pf, nu);
  const t1 = cross(h1, rHat);
  const t2 = cross(h2, rHat);
  const dvRtn: Vector3 = [0, vt * (dot(t2, t1) - 1), vt * dot(t2, h1)];
  const time = nextTimeAtTrueAnomaly(from, nu, from.epochUnixS, mu);
  const state = propagateTwoBody(from, time, mu);
  const basis = rtnBasis(state);
  const burn = makeBurn(time, basis, dvRtn);
  return {
    planeRotationRad: theta,
    trueAnomalyRad: mod(nu, TAU),
    burn,
    resultingOrbit: elementsFromState({ ...state, velocityMps: add(state.velocityMps, burn.deltaVEciMps) }, mu),
  };
}

// ---------------------------------------------------------------- Lambert
function stumpffC(z: number): number {
  if (z > 1e-3) return (1 - Math.cos(Math.sqrt(z))) / z;
  if (z < -1e-3) return (Math.cosh(Math.sqrt(-z)) - 1) / -z;
  return 1 / 2 - z / 24 + z * z / 720 - z ** 3 / 40320;
}

function stumpffS(z: number): number {
  if (z > 1e-3) {
    const s = Math.sqrt(z);
    return (s - Math.sin(s)) / s ** 3;
  }
  if (z < -1e-3) {
    const s = Math.sqrt(-z);
    return (Math.sinh(s) - s) / s ** 3;
  }
  return 1 / 6 - z / 120 + z * z / 5040 - z ** 3 / 362880;
}

export interface LambertOptions {
  readonly mu?: number;
  /** Reference orbit normal: the transfer goes the way (short or long) that is prograde about it. Default +Z. */
  readonly normal?: Vector3;
}

/**
 * Zero-revolution Lambert problem (universal variables, bracketed bisection).
 * Returns the transfer velocities at r1 and r2.
 */
export function solveLambert(r1: Vector3, r2: Vector3, timeOfFlightS: number, options: LambertOptions = {}): { v1Mps: Vector3; v2Mps: Vector3 } {
  finiteVector(r1, "r1");
  finiteVector(r2, "r2");
  positive(timeOfFlightS, "timeOfFlightS");
  const mu = options.mu ?? EARTH_MU_M3_S2;
  const normal = options.normal ?? [0, 0, 1];
  const r1n = magnitude(r1);
  const r2n = magnitude(r2);
  const c12 = cross(r1, r2);
  let dtheta = Math.acos(Math.max(-1, Math.min(1, dot(r1, r2) / (r1n * r2n))));
  if (dot(c12, normal) < 0) dtheta = TAU - dtheta;
  const A = Math.sin(dtheta) * Math.sqrt(r1n * r2n / (1 - Math.cos(dtheta)));
  if (!Number.isFinite(A) || Math.abs(A) < 1e-9 * Math.sqrt(r1n * r2n)) {
    throw new RangeError("Lambert geometry is degenerate (transfer angle 0 or 180 degrees)");
  }
  const sqrtMuT = Math.sqrt(mu) * timeOfFlightS;
  const y = (z: number): number => r1n + r2n + A * (z * stumpffS(z) - 1) / Math.sqrt(stumpffC(z));
  const G = (z: number): number => {
    const yz = y(z);
    if (yz < 0) return Number.NEGATIVE_INFINITY;
    return (yz / stumpffC(z)) ** 1.5 * stumpffS(z) + A * Math.sqrt(yz) - sqrtMuT;
  };
  let lo = -4 * Math.PI ** 2;
  while (G(lo) > 0) {
    lo *= 2;
    if (lo < -4e5) throw new RangeError("Lambert time of flight too short");
  }
  let hi = 4 * Math.PI ** 2 * (1 - 1e-12);
  for (let k = 0; k < 300 && hi - lo > 1e-14 * Math.max(1, Math.abs(lo)); k++) {
    const mid = (lo + hi) / 2;
    if (G(mid) > 0) hi = mid;
    else lo = mid;
  }
  const z = (lo + hi) / 2;
  const yz = y(z);
  const f = 1 - yz / r1n;
  const g = A * Math.sqrt(yz / mu);
  const gdot = 1 - yz / r2n;
  const v1Mps = scale(subtract(r2, scale(r1, f)), 1 / g);
  const v2Mps = scale(subtract(scale(r2, gdot), r1), 1 / g);
  finiteVector(v1Mps, "Lambert v1");
  finiteVector(v2Mps, "Lambert v2");
  return { v1Mps, v2Mps };
}

export interface LambertTransfer {
  readonly departureBurn: ImpulsiveBurn;
  readonly arrivalBurn: ImpulsiveBurn;
  readonly totalDeltaVMps: number;
  /** Elements on the transfer arc just after the departure burn. */
  readonly transferOrbit: OrbitalElements;
}

/**
 * Two-impulse rendezvous: leave the chaser orbit at `departureUnixS` and arrive on the
 * target (position and velocity, so all six elements) at `arrivalUnixS`. The transfer
 * direction follows the chaser's sense of motion.
 */
export function lambertTransfer(chaser: OrbitalElements, target: OrbitalElements, departureUnixS: number, arrivalUnixS: number, options: ImpulseOptions = {}): LambertTransfer {
  const mu = options.mu ?? EARTH_MU_M3_S2;
  const propagator = options.propagator ?? "j2";
  const s1 = propagate(chaser, departureUnixS, propagator, mu);
  const s2 = propagate(target, arrivalUnixS, propagator, mu);
  const { v1Mps, v2Mps } = solveLambert(s1.positionM, s2.positionM, arrivalUnixS - departureUnixS, {
    mu, normal: cross(s1.positionM, s1.velocityMps),
  });
  const dep = subtract(v1Mps, s1.velocityMps);
  const arr = subtract(s2.velocityMps, v2Mps);
  const depBasis = rtnBasis(s1);
  const arrBasis = rtnBasis(s2);
  const departureBurn = makeBurn(departureUnixS, depBasis, eciToRtn(depBasis, dep));
  const arrivalBurn = makeBurn(arrivalUnixS, arrBasis, eciToRtn(arrBasis, arr));
  return {
    departureBurn,
    arrivalBurn,
    totalDeltaVMps: departureBurn.magnitudeMps + arrivalBurn.magnitudeMps,
    transferOrbit: elementsFromState({ ...s1, velocityMps: v1Mps }, mu),
  };
}

export interface LambertSearchOptions extends ImpulseOptions {
  readonly departureStartUnixS: number;
  readonly departureEndUnixS: number;
  readonly minTimeOfFlightS: number;
  readonly maxTimeOfFlightS: number;
  readonly departureSteps?: number;
  readonly timeOfFlightSteps?: number;
}

/** Grid search over departure time and time of flight for the least total delta-V. */
export function searchLambertTransfer(chaser: OrbitalElements, target: OrbitalElements, options: LambertSearchOptions): (LambertTransfer & { departureUnixS: number; arrivalUnixS: number }) | null {
  const nd = options.departureSteps ?? 48;
  const nt = options.timeOfFlightSteps ?? 48;
  positive(options.minTimeOfFlightS, "minTimeOfFlightS");
  if (options.maxTimeOfFlightS < options.minTimeOfFlightS) throw new RangeError("maxTimeOfFlightS must be >= minTimeOfFlightS");
  if (options.departureEndUnixS < options.departureStartUnixS) throw new RangeError("departureEndUnixS must be >= departureStartUnixS");
  let best: (LambertTransfer & { departureUnixS: number; arrivalUnixS: number }) | null = null;
  for (let a = 0; a <= nd; a++) {
    const dep = options.departureStartUnixS + (options.departureEndUnixS - options.departureStartUnixS) * a / Math.max(1, nd);
    for (let b = 0; b <= nt; b++) {
      const tof = options.minTimeOfFlightS + (options.maxTimeOfFlightS - options.minTimeOfFlightS) * b / Math.max(1, nt);
      let sol: LambertTransfer;
      try {
        sol = lambertTransfer(chaser, target, dep, dep + tof, options);
      } catch (error) {
        if (error instanceof RangeError) continue;
        throw error;
      }
      if (best === null || sol.totalDeltaVMps < best.totalDeltaVMps) best = { ...sol, departureUnixS: dep, arrivalUnixS: dep + tof };
    }
  }
  return best;
}
