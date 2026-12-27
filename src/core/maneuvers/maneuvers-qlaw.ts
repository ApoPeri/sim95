/**
 * Orbit-averaged Q-law guidance built on the closed-form steering laws of the
 * j2_lowthrust_analytical reference (qlaw-averages.ts).
 *
 * The proximity quotient is Petropoulos' (AIAA 2004-5089 / 2005-6215):
 *
 *   Q = (1 + Wp P) sum_k W_k S_k ((oe_k - oe_T,k) / d_k)^2,   k in {a, e, i, RAAN, omega}
 *
 * with S_a = [1 + ((a - a_T) / (m a_T))^n]^(1/r) (m = 3, n = 4, r = 2) and the periapsis penalty
 * P = exp(k (1 - r_p / r_p,min)). Petropoulos takes d_k as the largest instantaneous rate of each
 * element; here d_k is the largest orbit-AVERAGED rate, which the reference gives in closed form:
 * law A for a, law B for e, the better of laws C/D for i and RAAN, law E for omega. Q is then
 * roughly the squared time-to-go.
 *
 * Guidance is decided once per revolution (or shorter arc). The candidate controls are the five
 * fixed laws with either sign, plus coasting. Each candidate's averaged element rates are known in
 * closed form (or, with the thruster off in eclipse, by exact quadrature over the sunlit arcs), so
 * dQ/dt is a dot product with the gradient of Q; the law and sign that make Q fall fastest are
 * flown. An arc is shortened so no targeted element passes its target. The averaged mean elements
 * are integrated per arc (midpoint rule) with the secular J2 drift of the central body, so a
 * months-long spiral costs one step per revolution.
 *
 * `flyQLawSchedule` re-flies the resulting schedule on the instantaneous (non-averaged) Gauss
 * equations with fixed-step RK4, as the reference's verify.py does, to check the averaged model.
 */
import { EARTH_J2, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { sunDirectionEci } from "../environment/sun.ts";
import type { OrbitalElements, QLawTarget, QLawTolerances, QLawWeights, Vector3 } from "../types.ts";
import { finite, positive } from "../validation.ts";
import {
  averagedLawRates, eccentricFromTrue, gaussRates, QLAW_STEERING_LAWS, secularJ2Rates, steeringAccelerationRtn,
  sunlitWindows, trueFromEccentric, windowedLawRates, windowTimeFraction,
  type AveragedRates, type QLawBody, type QLawSteeringLaw,
} from "./qlaw-averages.ts";

export const STANDARD_GRAVITY = 9.80665;
export const EARTH_QLAW_BODY: QLawBody = { muM3S2: EARTH_MU_M3_S2, radiusM: WGS84_SEMI_MAJOR_AXIS_M, j2: EARTH_J2 };

export type QLawTargetElements = QLawTarget;
export type { QLawTolerances, QLawWeights };

export interface QLawOptions {
  readonly target: QLawTargetElements;
  readonly weights?: QLawWeights;
  readonly tolerances?: QLawTolerances;
  readonly startUnixS: number;
  /** Give up after this long, s. */
  readonly maxDurationS: number;
  readonly thrustN: number;
  readonly ispS: number;
  readonly initialMassKg: number;
  /** Stop when the mass would fall below this (default 0). */
  readonly dryMassKg?: number;
  /** Central body (default Earth with J2). */
  readonly body?: QLawBody;
  /** Thruster off in the body's cylindrical shadow (default true). */
  readonly eclipses?: boolean;
  /** Unit vector from the central body to the Sun, in the frame of the elements (default: Earth ECI). */
  readonly sunDirection?: (timeUnixS: number) => Vector3;
  /** Minimum periapsis radius for the penalty, m (default body radius + 200 km). */
  readonly minPeriapsisRadiusM?: number;
  /** Penalty weight Wp (default 1) and steepness k (default 100). */
  readonly penaltyWeight?: number;
  readonly penaltySteepness?: number;
  /**
   * Relative effectivity cutoff in [0, 1) (default 0.2). Higher values thrust only in the most
   * effective sectors of each revolution: less propellant, longer flight.
   */
  readonly effectivity?: number;
  /** Longest guidance arc, s (default one revolution). */
  readonly maxArcS?: number;
  /** Change the target at the start of each arc (used by the lunar-arrival phasing). */
  readonly retarget?: (timeUnixS: number, elements: OrbitalElements) => QLawTargetElements;
  /** Stop early (counted as converged) when this returns true at an arc boundary. */
  readonly stopWhen?: (timeUnixS: number, elements: OrbitalElements, massKg: number) => boolean;
}

export interface QLawSegment {
  readonly startUnixS: number;
  readonly durationS: number;
  /** Law flown, or null for a coast. */
  readonly law: QLawSteeringLaw | null;
  readonly sign: number;
  /** Acceleration at the start of the arc, m/s^2 (thrust / mass). */
  readonly accelerationMps2: number;
  /** Sunlit eccentric-anomaly windows in which the thruster runs. */
  readonly windows: readonly (readonly [number, number])[];
  /** Mean elements at the start of the arc; M is unwrapped. */
  readonly start: OrbitalElements;
  readonly massStartKg: number;
}

export type QLawStatus = "converged" | "timeLimit" | "propellant" | "invalidOrbit";

export interface QLawResult {
  readonly status: QLawStatus;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly segments: readonly QLawSegment[];
  /** Mean elements at the end (M unwrapped). */
  readonly final: OrbitalElements;
  readonly finalMassKg: number;
  readonly deltaVMps: number;
  readonly propellantKg: number;
  /** Time with the thruster on, s. */
  readonly thrustTimeS: number;
  readonly body: QLawBody;
}

type X = [number, number, number, number, number, number]; // a, e, i, O, w, M

const wrapPi = (x: number): number => ((((x + Math.PI) % TAU) + TAU) % TAU) - Math.PI;
const ELEMENT_KEYS = ["semiMajorAxisM", "eccentricity", "inclinationRad", "raanRad", "argumentOfPeriapsisRad"] as const;
const WEIGHT_KEYS = ["semiMajorAxis", "eccentricity", "inclination", "raan", "argumentOfPeriapsis"] as const;
const DEFAULT_TOLERANCES = [1000, 1e-3, 1e-3, 1e-3, 1e-2];

export interface QLawSettings {
  target: number[];
  weights: number[];
  tolerances: number[];
  rpMin: number;
  wp: number;
  k: number;
}

function toX(el: OrbitalElements): X {
  return [el.semiMajorAxisM, el.eccentricity, el.inclinationRad, el.raanRad, el.argumentOfPeriapsisRad, el.meanAnomalyRad];
}

function fromX(x: X, epochUnixS: number): OrbitalElements {
  return { semiMajorAxisM: x[0], eccentricity: x[1], inclinationRad: x[2], raanRad: x[3], argumentOfPeriapsisRad: x[4], meanAnomalyRad: x[5], epochUnixS };
}

export function resolveQLawSettings(target: QLawTargetElements, weights: QLawWeights | undefined, tolerances: QLawTolerances | undefined, rpMin: number, wp = 1, k = 100): QLawSettings {
  const t = ELEMENT_KEYS.map(key => target[key]);
  const w = WEIGHT_KEYS.map((key, j) => {
    const given = weights?.[key];
    if (given !== undefined) {
      if (!(given >= 0) || !Number.isFinite(given)) throw new RangeError(`Q-law weight ${key} must be a non-negative number`);
      if (given > 0 && t[j] === undefined) throw new RangeError(`Q-law weight ${key} is set but the target has no ${ELEMENT_KEYS[j]}`);
      return given;
    }
    return t[j] === undefined ? 0 : 1;
  });
  if (!w.some(v => v > 0)) throw new RangeError("Q-law target must set at least one element with a positive weight");
  const tol = ELEMENT_KEYS.map((key, j) => tolerances?.[key] ?? DEFAULT_TOLERANCES[j]!);
  tol.forEach((v, j) => positive(v, `Q-law tolerance ${ELEMENT_KEYS[j]}`));
  return { target: t.map(v => v ?? 0), weights: w, tolerances: tol, rpMin, wp, k };
}

/** Largest averaged rate of each element at acceleration f: [a, e, i, RAAN, omega]. */
export function qLawMaxRates(x: readonly number[], f: number, mu: number): number[] {
  const [a, e, i, , w] = x as X;
  const A = averagedLawRates("A", a, e, i, w, f, mu);
  const B = averagedLawRates("B", a, e, i, w, f, mu);
  const C = averagedLawRates("C", a, e, i, w, f, mu);
  const D = averagedLawRates("D", a, e, i, w, f, mu);
  const E = averagedLawRates("E", a, e, i, w, f, mu);
  return [Math.abs(A[0]), Math.abs(B[1]), Math.max(Math.abs(C[2]), Math.abs(D[2])), Math.max(Math.abs(C[3]), Math.abs(D[3])), Math.abs(E[4])];
}

/** The proximity quotient Q for mean elements x = [a, e, i, RAAN, omega]. */
export function qLawValue(x: readonly number[], f: number, mu: number, s: QLawSettings): number {
  const d = qLawMaxRates(x, f, mu);
  const a = x[0]!;
  let sum = 0;
  for (let k = 0; k < 5; k++) {
    if (!(s.weights[k]! > 0)) continue;
    const err = k >= 3 ? wrapPi(x[k]! - s.target[k]!) : x[k]! - s.target[k]!;
    const scale = k === 0 ? Math.sqrt(1 + ((a - s.target[0]!) / (3 * s.target[0]!)) ** 4) : 1;
    sum += s.weights[k]! * scale * (err / Math.max(d[k]!, 1e-30)) ** 2;
  }
  const rp = a * (1 - x[1]!);
  return (1 + s.wp * Math.exp(s.k * (1 - rp / s.rpMin))) * sum;
}

/** Central-difference gradient of Q in [a, e, i, RAAN, omega]. */
export function qLawGradient(x: readonly number[], f: number, mu: number, s: QLawSettings): number[] {
  const g: number[] = [];
  for (let k = 0; k < 5; k++) {
    const h = k === 0 ? Math.max(1, Math.abs(x[0]!) * 1e-7) : k === 1 ? Math.min(1e-7, x[1]! / 4) : 1e-7;
    const xp = [...x];
    const xm = [...x];
    xp[k]! += h;
    xm[k]! -= h;
    g.push((qLawValue(xp, f, mu, s) - qLawValue(xm, f, mu, s)) / (2 * h));
  }
  return g;
}

export interface QLawChoice {
  readonly law: QLawSteeringLaw | null;
  readonly sign: number;
  /** dQ/dt of the chosen law (thrust part), <= 0. */
  readonly dQdt: number;
  /** Averaged thrust-part rates of the chosen law with its sign. */
  readonly rates: AveragedRates;
  /** Eccentric-anomaly windows in which the chosen law thrusts. */
  readonly windows: [number, number][];
  readonly q: number;
}

export const QLAW_SECTORS = 12;

function isFull(windows: readonly (readonly [number, number])[]): boolean {
  return windows.length === 1 && windows[0]![0] === 0 && windows[0]![1] === TAU;
}

/** Sunlit pieces of each of the QLAW_SECTORS equal eccentric-anomaly sectors. */
function sectorPieces(windows: readonly (readonly [number, number])[]): [number, number][][] {
  const out: [number, number][][] = [];
  for (let j = 0; j < QLAW_SECTORS; j++) {
    const lo = j * TAU / QLAW_SECTORS;
    const hi = (j + 1) * TAU / QLAW_SECTORS;
    const pieces: [number, number][] = [];
    for (const [a, b] of windows) { const p = Math.max(a, lo); const q = Math.min(b, hi); if (q - p > 1e-12) pieces.push([p, q]); }
    out.push(pieces);
  }
  return out;
}

function mergeWindows(pieces: [number, number][]): [number, number][] {
  const sorted = [...pieces].sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const p of sorted) {
    const last = out.at(-1);
    if (last && p[0] <= last[1] + 1e-12) last[1] = Math.max(last[1], p[1]); else out.push([p[0], p[1]]);
  }
  return out;
}

/**
 * Choose the law, sign and thrust sectors that make Q fall fastest. Each revolution is split into
 * QLAW_SECTORS eccentric-anomaly sectors (intersected with the sunlit windows); a law thrusts only
 * in the sectors where it lowers Q, and, with an effectivity cutoff eta > 0, only in those whose
 * rate of decrease per unit thrust time is within the top (1 - eta) of that law's range
 * (Petropoulos' relative effectivity, applied per sector). When every sector of a fully lit
 * revolution qualifies, the reference's full-revolution closed forms are used.
 */
export function chooseQLawControl(x: readonly number[], f: number, mu: number, s: QLawSettings, windows: readonly (readonly [number, number])[], effectivity = 0): QLawChoice {
  const q = qLawValue(x, f, mu, s);
  const g = qLawGradient(x, f, mu, s);
  let best: QLawChoice = { law: null, sign: 0, dQdt: 0, rates: [0, 0, 0, 0, 0, 0], windows: [], q };
  if (windows.length === 0) return best;
  const [a, e, i, , w] = x as X;
  const sectors = sectorPieces(windows);
  const sectorTime = sectors.map(p => windowTimeFraction(e, p));
  for (const law of QLAW_STEERING_LAWS) {
    const rates = sectors.map(p => (p.length ? windowedLawRates(law, a, e, i, w, f, mu, p) : null));
    const dq = rates.map(r => (r ? g.reduce((sum, gk, k) => sum + gk * r[k]!, 0) : 0));
    for (const sign of [1, -1]) {
      // Rate of decrease of Q per unit thrust time in each sector.
      const perTime = dq.map((v, j) => (sectorTime[j]! > 0 ? sign * v / sectorTime[j]! : Infinity));
      const usable = perTime.filter(Number.isFinite);
      if (!usable.length) continue;
      const lo = Math.min(...usable);
      const hi = Math.max(...usable);
      const keep = perTime.map(v => Number.isFinite(v) && v < 0 && (hi - lo <= 0 || (hi - v) / (hi - lo) >= effectivity));
      let total = 0;
      for (let j = 0; j < QLAW_SECTORS; j++) if (keep[j]) total += sign * dq[j]!;
      if (!Number.isFinite(total) || !(total < best.dQdt)) continue;
      best = { law, sign, dQdt: total, rates: best.rates, windows: mergeWindows(sectors.flatMap((p, j) => (keep[j] ? p : []))), q };
    }
  }
  if (best.law === null) return best;
  const rates = isFull(best.windows) ? averagedLawRates(best.law, a, e, i, w, f, mu) : windowedLawRates(best.law, a, e, i, w, f, mu, best.windows);
  return { ...best, rates: rates.map(v => v * best.sign) as AveragedRates };
}

export function qLawConverged(x: readonly number[], s: QLawSettings): boolean {
  for (let k = 0; k < 5; k++) {
    if (!(s.weights[k]! > 0)) continue;
    const err = k >= 3 ? wrapPi(x[k]! - s.target[k]!) : x[k]! - s.target[k]!;
    if (Math.abs(err) > s.tolerances[k]!) return false;
  }
  return true;
}

/** Keep classical elements in their domain: e > 0 and 0 < i < pi, flipping angles to match. */
function normalise(x: X): X {
  const y = [...x] as X;
  if (y[1] < 0) { y[1] = -y[1]; y[4] += Math.PI; y[5] += Math.PI; }
  y[1] = Math.max(y[1], 1e-6);
  if (y[2] < 0) { y[2] = -y[2]; y[3] += Math.PI; y[4] += Math.PI; }
  if (y[2] > Math.PI) { y[2] = TAU - y[2]; y[3] += Math.PI; y[4] += Math.PI; }
  y[2] = Math.min(Math.max(y[2], 1e-6), Math.PI - 1e-6);
  return y;
}

function averagedDerivative(x: X, law: QLawSteeringLaw | null, sign: number, f: number, windows: readonly (readonly [number, number])[], body: QLawBody): X {
  const [a, e, i, , w] = x;
  const j = secularJ2Rates(a, e, i, body);
  const out: X = [0, 0, 0, j[0], j[1], j[2]];
  if (law !== null && f > 0 && windows.length) {
    const full = windows.length === 1 && windows[0]![0] === 0 && windows[0]![1] === TAU;
    const r = full ? averagedLawRates(law, a, e, i, w, f, body.muM3S2) : windowedLawRates(law, a, e, i, w, f, body.muM3S2, windows);
    for (let k = 0; k < 6; k++) out[k]! += sign * r[k]!;
  }
  return out;
}

/**
 * Fly an orbit-averaged Q-law from `initial` (mean elements of the central body) toward the
 * target. Returns the arc schedule, the averaged end state and the propellant used.
 */
export function solveQLaw(initial: OrbitalElements, options: QLawOptions): QLawResult {
  const body = options.body ?? EARTH_QLAW_BODY;
  finite(options.startUnixS, "startUnixS");
  positive(options.maxDurationS, "maxDurationS");
  positive(options.thrustN, "thrustN");
  positive(options.ispS, "ispS");
  positive(options.initialMassKg, "initialMassKg");
  const dry = options.dryMassKg ?? 0;
  const mdot = options.thrustN / (options.ispS * STANDARD_GRAVITY);
  const startRp = initial.semiMajorAxisM * (1 - initial.eccentricity);
  const targetRp = options.target.semiMajorAxisM !== undefined ? options.target.semiMajorAxisM * (1 - (options.target.eccentricity ?? initial.eccentricity)) : Infinity;
  const defaultClearance = Math.min(200e3, 0.5 * Math.max(0, Math.min(startRp, targetRp) - body.radiusM));
  const rpMin = options.minPeriapsisRadiusM ?? body.radiusM + defaultClearance;
  let settings = resolveQLawSettings(options.target, options.weights, options.tolerances, rpMin, options.penaltyWeight, options.penaltySteepness);
  const eclipses = options.eclipses ?? true;
  const sunDir = options.sunDirection ?? sunDirectionEci;
  const end = options.startUnixS + options.maxDurationS;
  const mu = body.muM3S2;

  let t = options.startUnixS;
  let x = normalise(toX(initial));
  let mass = options.initialMassKg;
  let thrustTime = 0;
  const segments: QLawSegment[] = [];
  let status: QLawStatus = "timeLimit";
  const maxSegments = 2_000_000;

  while (segments.length < maxSegments) {
    if (!(x[0] > 0) || !(x[1] < 1) || x.some(v => !Number.isFinite(v)) || x[0] * (1 - x[1]) <= body.radiusM) { status = "invalidOrbit"; break; }
    if (options.retarget) settings = resolveQLawSettings(options.retarget(t, fromX(x, t)), options.weights, options.tolerances, rpMin, options.penaltyWeight, options.penaltySteepness);
    if (qLawConverged(x, settings) || options.stopWhen?.(t, fromX(x, t), mass)) { status = "converged"; break; }
    if (t >= end - 1e-6) { status = "timeLimit"; break; }
    const n = Math.sqrt(mu / x[0] ** 3);
    const period = TAU / n;
    const f = options.thrustN / mass;
    const windows = eclipses ? sunlitWindows(x[0], x[1], x[2], x[3], x[4], sunDir(t + period / 2), body.radiusM) : [[0, TAU] as [number, number]];
    const choice = chooseQLawControl(x, f, mu, settings, windows, options.effectivity ?? 0.2);
    let dt = Math.min(period, options.maxArcS ?? period, end - t);
    if (choice.law !== null) {
      // Shorten the arc so no targeted element overshoots its target.
      for (let k = 0; k < 5; k++) {
        if (!(settings.weights[k]! > 0)) continue;
        const err = k >= 3 ? wrapPi(x[k]! - settings.target[k]!) : x[k]! - settings.target[k]!;
        const rate = choice.rates[k]!;
        if (Math.abs(err) > 0.5 * settings.tolerances[k]! && err * rate < 0) dt = Math.min(dt, Math.max(1, Math.abs(err / rate)));
      }
    }
    const thrustWindows = choice.windows;
    const duty = choice.law === null ? 0 : windowTimeFraction(x[1], thrustWindows);
    if (choice.law !== null && mass - mdot * dt * duty < dry) { status = "propellant"; break; }
    segments.push({
      startUnixS: t, durationS: dt, law: choice.law, sign: choice.sign, accelerationMps2: choice.law === null ? 0 : f,
      windows: thrustWindows, start: fromX(x, t), massStartKg: mass,
    });
    // Midpoint rule on the averaged equations; acceleration at the mid-arc mass.
    const mMid = mass - mdot * duty * dt / 2;
    const k1 = averagedDerivative(x, choice.law, choice.sign, options.thrustN / mass, thrustWindows, body);
    const xm = x.map((v, j) => v + dt / 2 * k1[j]!) as X;
    const k2 = averagedDerivative(xm, choice.law, choice.sign, options.thrustN / mMid, thrustWindows, body);
    x = normalise(x.map((v, j) => v + dt * k2[j]!) as X);
    mass -= mdot * duty * dt;
    thrustTime += duty * dt;
    t += dt;
  }
  const propellant = options.initialMassKg - mass;
  return {
    status, startUnixS: options.startUnixS, endUnixS: t, segments, final: fromX(x, t), finalMassKg: mass,
    deltaVMps: options.ispS * STANDARD_GRAVITY * Math.log(options.initialMassKg / mass), propellantKg: propellant, thrustTimeS: thrustTime, body,
  };
}

/** Mean elements of an averaged Q-law result at time t (linear between arc boundaries). */
export function qLawElementsAt(result: QLawResult, timeUnixS: number): OrbitalElements {
  const segs = result.segments;
  if (!segs.length || timeUnixS >= result.endUnixS) return { ...result.final, epochUnixS: timeUnixS, meanAnomalyRad: result.final.meanAnomalyRad + Math.sqrt(result.body.muM3S2 / result.final.semiMajorAxisM ** 3) * (timeUnixS - result.endUnixS) };
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segs[mid]!.startUnixS <= timeUnixS) lo = mid; else hi = mid - 1;
  }
  const s = segs[lo]!;
  const next = lo + 1 < segs.length ? segs[lo + 1]!.start : result.final;
  const u = Math.min(1, Math.max(0, (timeUnixS - s.startUnixS) / s.durationS));
  const a0 = toX(s.start);
  const a1 = toX(next);
  const y = a0.map((v, j) => v + u * (a1[j]! - v)) as X;
  return fromX(y, timeUnixS);
}

/** Mass at time t along an averaged Q-law result. */
export function qLawMassAt(result: QLawResult, timeUnixS: number): number {
  const segs = result.segments;
  if (!segs.length || timeUnixS <= result.startUnixS) return segs[0]?.massStartKg ?? result.finalMassKg;
  if (timeUnixS >= result.endUnixS) return result.finalMassKg;
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segs[mid]!.startUnixS <= timeUnixS) lo = mid; else hi = mid - 1;
  }
  const s = segs[lo]!;
  const m1 = lo + 1 < segs.length ? segs[lo + 1]!.massStartKg : result.finalMassKg;
  return s.massStartKg + (m1 - s.massStartKg) * (timeUnixS - s.startUnixS) / s.durationS;
}

/**
 * Thrust-on intervals of an averaged result: each arc's sunlit windows mapped to time with the
 * arc's mean motion and starting mean anomaly.
 */
export function qLawThrustIntervals(result: QLawResult): { startUnixS: number; endUnixS: number; law: QLawSteeringLaw }[] {
  const out: { startUnixS: number; endUnixS: number; law: QLawSteeringLaw }[] = [];
  const mu = result.body.muM3S2;
  for (const s of result.segments) {
    if (s.law === null) continue;
    const e = s.start.eccentricity;
    const n = Math.sqrt(mu / s.start.semiMajorAxisM ** 3);
    const t0 = s.startUnixS;
    const t1 = s.startUnixS + s.durationS;
    const full = s.windows.length === 1 && s.windows[0]![0] === 0 && s.windows[0]![1] === TAU;
    if (full) { out.push({ startUnixS: t0, endUnixS: t1, law: s.law }); continue; }
    const M0 = s.start.meanAnomalyRad;
    const revStart = Math.floor(M0 / TAU) * TAU;
    for (let rev = revStart; rev - M0 < n * s.durationS; rev += TAU) {
      for (const [lo, hi] of s.windows) {
        const ta = t0 + (rev + lo - e * Math.sin(lo) - M0) / n;
        const tb = t0 + (rev + hi - e * Math.sin(hi) - M0) / n;
        const a = Math.max(ta, t0);
        const b = Math.min(tb, t1);
        if (b > a) out.push({ startUnixS: a, endUnixS: b, law: s.law });
      }
    }
  }
  return out;
}

/**
 * Fly the schedule of an averaged result on the instantaneous Gauss equations (osculating
 * elements, fixed-step RK4, secular J2), as the reference's verify.py does. The thruster runs
 * only while the osculating eccentric anomaly is inside the arc's sunlit windows. Returns the
 * osculating elements at the end of the schedule.
 */
export function flyQLawSchedule(result: QLawResult, stepS = 30): OrbitalElements {
  positive(stepS, "stepS");
  const body = result.body;
  const mu = body.muM3S2;
  const segs = result.segments;
  if (!segs.length) return result.final;
  let x = toX(segs[0]!.start);
  for (const s of segs) {
    const n = Math.max(1, Math.ceil(s.durationS / stepS));
    const h = s.durationS / n;
    const deriv = (y: X): X => {
      const [a, e, i, , w, M] = y;
      const j = secularJ2Rates(a, e, i, body);
      const out: X = [0, 0, 0, j[0], j[1], j[2]];
      if (s.law === null) return out;
      const Mw = ((M % TAU) + TAU) % TAU;
      let E = Mw;
      for (let it = 0; it < 30; it++) { const d = (E - e * Math.sin(E) - Mw) / (1 - e * Math.cos(E)); E -= d; if (Math.abs(d) < 1e-14) break; }
      const on = s.windows.some(([lo, hi]) => E >= lo && E <= hi);
      if (!on) return out;
      const nu = trueFromEccentric(E, e);
      const r = gaussRates(a, e, i, w, nu, steeringAccelerationRtn(s.law, s.sign, s.accelerationMps2, nu, w), mu);
      for (let k = 0; k < 6; k++) out[k]! += r[k]!;
      return out;
    };
    for (let step = 0; step < n; step++) {
      const k1 = deriv(x);
      const k2 = deriv(x.map((v, j) => v + h / 2 * k1[j]!) as X);
      const k3 = deriv(x.map((v, j) => v + h / 2 * k2[j]!) as X);
      const k4 = deriv(x.map((v, j) => v + h * k3[j]!) as X);
      x = x.map((v, j) => v + h / 6 * (k1[j]! + 2 * k2[j]! + 2 * k3[j]! + k4[j]!)) as X;
    }
  }
  return fromX(x, result.endUnixS);
}

export { eccentricFromTrue };
