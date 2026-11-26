import { EARTH_MU_M3_S2 } from "../constants.ts";
import { createRkf78Workspace, rkf78Step, type Derivative } from "../propagation/integrator.ts";
import { MOON_GM_M3_S2, moonStateEci } from "./moon.ts";
import type { CartesianState, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";

/**
 * Circular restricted three-body problem (CR3BP) for the Earth–Moon system,
 * and the instantaneous Earth–Moon rotating (synodic) frame that ties it to
 * the core ECI frame.
 *
 * Nondimensional units: length = Earth–Moon distance, mass = Earth + Moon,
 * time = 1/mean motion. The barycentre is the origin, Earth sits at (−μ, 0, 0)
 * and the Moon at (1 − μ, 0, 0); the frame rotates about +z. Szebehely,
 * Theory of Orbits (1967), ch. 1; Koon, Lo, Marsden & Ross, Dynamical
 * Systems, the Three-Body Problem and Space Mission Design (2011), ch. 2.
 *
 * The synodic frame built from the modelled Moon is "instantaneous": at each
 * time its x axis points from Earth to the Moon, z along the Moon's orbital
 * angular momentum, and it rotates at |h|/|r|² about z. Converting a real
 * (ephemeris) state into CR3BP units also scales by the instantaneous
 * distance, so the conversion is exact as geometry but the CR3BP equations
 * are only an approximation of the real, eccentric, Sun-perturbed motion.
 */

/** Earth–Moon mass ratio μ = GM_Moon / (GM_Earth + GM_Moon). */
export const EARTH_MOON_MU = MOON_GM_M3_S2 / (EARTH_MU_M3_S2 + MOON_GM_M3_S2);

/** Nondimensional synodic state [x, y, z, ẋ, ẏ, ż]. */
export type Cr3bpState = readonly [number, number, number, number, number, number];

export interface LagrangePoints {
  readonly L1: Vector3;
  readonly L2: Vector3;
  readonly L3: Vector3;
  readonly L4: Vector3;
  readonly L5: Vector3;
}
export type LagrangePointName = keyof LagrangePoints;
export const LAGRANGE_POINT_NAMES: readonly LagrangePointName[] = ["L1", "L2", "L3", "L4", "L5"];

function validateMu(mu: number): void {
  inRange(mu, Number.MIN_VALUE, 0.5, "mu");
}

/** CR3BP equations of motion in the synodic frame, for the RKF7(8) integrator. */
export function cr3bpDerivative(mu = EARTH_MOON_MU): Derivative {
  validateMu(mu);
  return (_t, y, out) => {
    const x = y[0]!, yy = y[1]!, z = y[2]!, vx = y[3]!, vy = y[4]!;
    const dx1 = x + mu, dx2 = x - 1 + mu;
    const r1 = Math.hypot(dx1, yy, z), r2 = Math.hypot(dx2, yy, z);
    const c1 = (1 - mu) / (r1 * r1 * r1), c2 = mu / (r2 * r2 * r2);
    out[0] = vx; out[1] = vy; out[2] = y[5]!;
    out[3] = 2 * vy + x - c1 * dx1 - c2 * dx2;
    out[4] = -2 * vx + yy - c1 * yy - c2 * yy;
    out[5] = -c1 * z - c2 * z;
  };
}

/** Effective (pseudo-)potential Ω = (x² + y²)/2 + (1 − μ)/r1 + μ/r2. */
export function cr3bpEffectivePotential(position: Vector3, mu = EARTH_MOON_MU): number {
  const [x, y, z] = position;
  const r1 = Math.hypot(x + mu, y, z);
  const r2 = Math.hypot(x - 1 + mu, y, z);
  return 0.5 * (x * x + y * y) + (1 - mu) / r1 + mu / r2;
}

/** Jacobi constant C = 2Ω − v², conserved along CR3BP trajectories. */
export function jacobiConstant(state: Cr3bpState, mu = EARTH_MOON_MU): number {
  const [x, y, z, vx, vy, vz] = state;
  return 2 * cr3bpEffectivePotential([x, y, z], mu) - (vx * vx + vy * vy + vz * vz);
}

/** Collinear-point condition dΩ/dx = 0 on the x axis. */
function collinearResidual(x: number, mu: number): { f: number; df: number } {
  const d1 = x + mu, d2 = x - 1 + mu;
  const a1 = Math.abs(d1), a2 = Math.abs(d2);
  return {
    f: x - (1 - mu) * d1 / (a1 * a1 * a1) - mu * d2 / (a2 * a2 * a2),
    df: 1 + 2 * (1 - mu) / (a1 * a1 * a1) + 2 * mu / (a2 * a2 * a2),
  };
}

function solveCollinear(guess: number, mu: number): number {
  let x = guess;
  for (let i = 0; i < 50; i++) {
    const { f, df } = collinearResidual(x, mu);
    const step = f / df;
    x -= step;
    if (Math.abs(step) < 1e-15) return x;
  }
  throw new RangeError("Lagrange point iteration did not converge");
}

/** The five libration points in nondimensional synodic coordinates. */
export function lagrangePoints(mu = EARTH_MOON_MU): LagrangePoints {
  validateMu(mu);
  const hill = Math.cbrt(mu / 3);
  return {
    L1: [solveCollinear(1 - mu - hill, mu), 0, 0],
    L2: [solveCollinear(1 - mu + hill, mu), 0, 0],
    L3: [solveCollinear(-1 - (5 / 12) * mu, mu), 0, 0],
    L4: [0.5 - mu, Math.sqrt(3) / 2, 0],
    L5: [0.5 - mu, -Math.sqrt(3) / 2, 0],
  };
}

export interface Cr3bpSample {
  readonly t: number;
  readonly state: Cr3bpState;
}

/**
 * Integrates the CR3BP with adaptive RKF7(8) from t = 0 to `duration`
 * (nondimensional, either sign). Returns every accepted step, starting with
 * the initial state. Stops early, with `collided` set, inside either primary.
 */
export function propagateCr3bp(initial: Cr3bpState, duration: number, options: { mu?: number; tolerance?: number; maxStep?: number; collisionRadius?: number } = {}): { readonly samples: readonly Cr3bpSample[]; readonly collided: boolean } {
  initial.forEach((value, i) => finite(value, `initial[${i}]`));
  finite(duration, "duration");
  const mu = options.mu ?? EARTH_MOON_MU;
  const tolerance = options.tolerance ?? 1e-12;
  const maxStep = options.maxStep ?? 0.05;
  const collisionRadius = options.collisionRadius ?? 1e-3;
  positive(tolerance, "tolerance");
  positive(maxStep, "maxStep");
  const f = cr3bpDerivative(mu);
  const work = createRkf78Workspace(6);
  const y = Float64Array.from(initial);
  const k0 = new Float64Array(6), yNew = new Float64Array(6), err = new Float64Array(6);
  const dir = duration < 0 ? -1 : 1;
  const samples: Cr3bpSample[] = [{ t: 0, state: [...initial] as unknown as Cr3bpState }];
  let t = 0;
  let h = Math.min(maxStep, 1e-3);
  f(t, y, k0);
  while (Math.abs(duration - t) > 0) {
    const step = Math.min(h, Math.abs(duration - t));
    rkf78Step(f, t, y, dir * step, k0, work, yNew, err);
    let norm = 0;
    for (let i = 0; i < 6; i++) norm = Math.max(norm, Math.abs(err[i]!) / (tolerance * (1 + Math.max(Math.abs(y[i]!), Math.abs(yNew[i]!)))));
    const factor = norm === 0 ? 4 : Math.min(4, Math.max(0.2, 0.9 * norm ** (-1 / 8)));
    if (norm > 1) {
      h = step * factor;
      if (h < 1e-14) throw new RangeError("CR3BP step size collapsed");
      continue;
    }
    t = Math.abs(duration - t) === step ? duration : t + dir * step;
    y.set(yNew);
    f(t, y, k0);
    samples.push({ t, state: [...y] as unknown as Cr3bpState });
    h = Math.min(maxStep, step * factor);
    if (Math.hypot(y[0]! + mu, y[1]!, y[2]!) < collisionRadius || Math.hypot(y[0]! - 1 + mu, y[1]!, y[2]!) < collisionRadius) return { samples, collided: true };
  }
  return { samples, collided: false };
}

// ---------------------------------------------------------------------------
// Instantaneous Earth–Moon rotating frame

export interface EarthMoonFrame {
  readonly timeUnixS: number;
  /** Barycentre position and velocity in ECI. */
  readonly originM: Vector3;
  readonly originVelocityMps: Vector3;
  /** Rotating-frame axes expressed in ECI (rows of the ECI→rotating matrix). */
  readonly xAxis: Vector3;
  readonly yAxis: Vector3;
  readonly zAxis: Vector3;
  /** Instantaneous rotation rate about zAxis (rad/s). */
  readonly omegaRadS: number;
  /** Instantaneous Earth–Moon distance (m): the CR3BP length unit. */
  readonly distanceM: number;
  readonly mu: number;
}

const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector3, b: Vector3): Vector3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

let frameCache: EarthMoonFrame | null = null;

export function earthMoonFrame(timeUnixS: number): EarthMoonFrame {
  finite(timeUnixS, "timeUnixS");
  if (frameCache && frameCache.timeUnixS === timeUnixS) return frameCache;
  const moon = moonStateEci(timeUnixS);
  const r = moon.positionM, v = moon.velocityMps;
  const distanceM = Math.hypot(r[0], r[1], r[2]);
  const h = cross(r, v);
  const hn = Math.hypot(h[0], h[1], h[2]);
  const xAxis: Vector3 = [r[0] / distanceM, r[1] / distanceM, r[2] / distanceM];
  const zAxis: Vector3 = [h[0] / hn, h[1] / hn, h[2] / hn];
  const mu = EARTH_MOON_MU;
  frameCache = {
    timeUnixS, xAxis, zAxis, yAxis: cross(zAxis, xAxis),
    originM: [mu * r[0], mu * r[1], mu * r[2]],
    originVelocityMps: [mu * v[0], mu * v[1], mu * v[2]],
    omegaRadS: hn / (distanceM * distanceM),
    distanceM, mu,
  };
  return frameCache;
}

/** ECI state → dimensional Earth–Moon rotating state (m, m/s, barycentric axes of earthMoonFrame). */
export function eciToEarthMoonRotating(state: CartesianState<"ECI">): { readonly positionM: Vector3; readonly velocityMps: Vector3 } {
  finiteVector(state.positionM, "positionM");
  finiteVector(state.velocityMps, "velocityMps");
  const frame = earthMoonFrame(state.timeUnixS);
  const rel: Vector3 = [state.positionM[0] - frame.originM[0], state.positionM[1] - frame.originM[1], state.positionM[2] - frame.originM[2]];
  const omega: Vector3 = [frame.zAxis[0] * frame.omegaRadS, frame.zAxis[1] * frame.omegaRadS, frame.zAxis[2] * frame.omegaRadS];
  const spin = cross(omega, rel);
  const vRel: Vector3 = [
    state.velocityMps[0] - frame.originVelocityMps[0] - spin[0],
    state.velocityMps[1] - frame.originVelocityMps[1] - spin[1],
    state.velocityMps[2] - frame.originVelocityMps[2] - spin[2],
  ];
  return {
    positionM: [dot(frame.xAxis, rel), dot(frame.yAxis, rel), dot(frame.zAxis, rel)],
    velocityMps: [dot(frame.xAxis, vRel), dot(frame.yAxis, vRel), dot(frame.zAxis, vRel)],
  };
}

/** Rotating-frame position only (m, barycentric); cheaper for drawing. */
export function eciPositionToEarthMoonRotating(positionM: Vector3, timeUnixS: number): Vector3 {
  const frame = earthMoonFrame(timeUnixS);
  const rel: Vector3 = [positionM[0] - frame.originM[0], positionM[1] - frame.originM[1], positionM[2] - frame.originM[2]];
  return [dot(frame.xAxis, rel), dot(frame.yAxis, rel), dot(frame.zAxis, rel)];
}

/** Dimensional rotating state (m, m/s, barycentric) → ECI at the given time. */
export function earthMoonRotatingToEci(rotating: { readonly positionM: Vector3; readonly velocityMps: Vector3 }, timeUnixS: number): CartesianState<"ECI"> {
  finiteVector(rotating.positionM, "positionM");
  finiteVector(rotating.velocityMps, "velocityMps");
  const frame = earthMoonFrame(timeUnixS);
  const toEci = (v: Vector3): Vector3 => [
    frame.xAxis[0] * v[0] + frame.yAxis[0] * v[1] + frame.zAxis[0] * v[2],
    frame.xAxis[1] * v[0] + frame.yAxis[1] * v[1] + frame.zAxis[1] * v[2],
    frame.xAxis[2] * v[0] + frame.yAxis[2] * v[1] + frame.zAxis[2] * v[2],
  ];
  const rel = toEci(rotating.positionM);
  const vRot = toEci(rotating.velocityMps);
  const omega: Vector3 = [frame.zAxis[0] * frame.omegaRadS, frame.zAxis[1] * frame.omegaRadS, frame.zAxis[2] * frame.omegaRadS];
  const spin = cross(omega, rel);
  return {
    frame: "ECI", timeUnixS,
    positionM: [rel[0] + frame.originM[0], rel[1] + frame.originM[1], rel[2] + frame.originM[2]],
    velocityMps: [vRot[0] + spin[0] + frame.originVelocityMps[0], vRot[1] + spin[1] + frame.originVelocityMps[1], vRot[2] + spin[2] + frame.originVelocityMps[2]],
  };
}

/** ECI state → nondimensional CR3BP state using the instantaneous frame. */
export function eciToCr3bp(state: CartesianState<"ECI">): Cr3bpState {
  const frame = earthMoonFrame(state.timeUnixS);
  const { positionM: r, velocityMps: v } = eciToEarthMoonRotating(state);
  const l = frame.distanceM, s = frame.distanceM * frame.omegaRadS;
  return [r[0] / l, r[1] / l, r[2] / l, v[0] / s, v[1] / s, v[2] / s];
}

/** Nondimensional CR3BP state → ECI using the instantaneous frame at timeUnixS. */
export function cr3bpToEci(state: Cr3bpState, timeUnixS: number): CartesianState<"ECI"> {
  state.forEach((value, i) => finite(value, `state[${i}]`));
  const frame = earthMoonFrame(timeUnixS);
  const l = frame.distanceM, s = frame.distanceM * frame.omegaRadS;
  return earthMoonRotatingToEci({ positionM: [state[0] * l, state[1] * l, state[2] * l], velocityMps: [state[3] * s, state[4] * s, state[5] * s] }, timeUnixS);
}

/** Libration points in ECI (m) at the given time, scaled to the instantaneous distance. */
export function lagrangePointsEci(timeUnixS: number): Record<LagrangePointName, Vector3> {
  const points = lagrangePoints(EARTH_MOON_MU);
  const out = {} as Record<LagrangePointName, Vector3>;
  for (const name of LAGRANGE_POINT_NAMES) out[name] = cr3bpToEci([...points[name], 0, 0, 0], timeUnixS).positionM;
  return out;
}
