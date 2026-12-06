/**
 * Closed-form low-thrust transfer between elliptical orbits under J2, targeting all
 * six mean elements (a, e, i, RAAN, omega, M) at a fixed arrival time.
 *
 * Sequence: wait to periapsis -> [B, C, A] -> coast (law-E apse rotation inside the
 * coast) -> [C, A] ending at the arrival time. Every thrust arc lasts an integer number
 * of revolutions with a constant, throttled acceleration f_k <= f.
 *
 * Steering laws (RTN, constant |f|):
 *   A  transverse:                    f_t = s f                      (changes a; e a^(3/4) conserved)
 *   B  perpendicular to apse line:    f_r = s f sin nu, f_t = s f cos nu   (changes e)
 *   C  out-of-plane bang-bang:        f_n = s f sgn(cos u)          (changes i)
 *   E  along +/- periapsis direction: f_r = s f cos nu, f_t = -s f sin nu  (rotates omega)
 *
 * Solution:
 *   1. Linear model: with arc durations fixed, the RAAN, omega and M conditions at the
 *      arrival time are linear in z = (dn, di, dw) of the drift orbit; K z = b is solved
 *      by Cramer's rule.
 *   2. Explicit chain: the transfer is evaluated with exact closed-form segment formulas
 *      (exact J2 rate integrals along each arc, exact law-A mean-motion integral, O(e^2)
 *      law-C coupling, short-period a/e offsets at each arc boundary). Its residual
 *      corrects z once: z <- z - K^-1 r. No iteration to convergence.
 *
 * Elements are mean elements with the same secular J2 model as `propagateJ2`.
 * Ported from the j2_lowthrust_analytical reference implementation (closed_form.py).
 */
import { EARTH_J2, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { solveKepler, validateOrbitalElements } from "../propagation/orbit.ts";
import type { OrbitalElements, Vector3 } from "../types.ts";
import { finite, positive } from "../validation.ts";

const MU = EARTH_MU_M3_S2;
const RE = WGS84_SEMI_MAJOR_AXIS_M;
const J2 = EARTH_J2;
const K_J2 = J2 * RE * RE;

type V3 = [number, number, number];
type M3 = [V3, V3, V3];
/** Mean elements as a tuple: [a, e, i, RAAN, omega, M]. Angles are not wrapped. */
type El = [number, number, number, number, number, number];

export type LowThrustLaw = "A" | "B" | "C" | "E";
export type LowThrustArc = "B" | "C" | "A" | "E" | "C3" | "A3";

// ---------------------------------------------------------------- small math helpers
const mod = (x: number, m: number): number => ((x % m) + m) % m;
const wrap = (x: number): number => mod(x + Math.PI, TAU) - Math.PI;
const nOfA = (a: number): number => Math.sqrt(MU / a ** 3);
const aOfN = (n: number): number => Math.cbrt(MU / (n * n));
const sgn = (x: number): number => (x > 0 ? 1 : -1);
const eccAnom = (M: number, e: number): number => solveKepler(M, e);

const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scl3 = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const matVec = (m: M3, v: V3): V3 => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];

function det3(m: M3): number {
  return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
}

/** Cramer's rule for a 3x3 system. Non-finite output for a singular matrix. */
function solve3(m: M3, b: V3): V3 {
  const d = det3(m);
  const col = (j: number): number => {
    const r = m.map((row, k) => row.map((v, c) => (c === j ? b[k]! : v))) as M3;
    return det3(r) / d;
  };
  return [col(0), col(1), col(2)];
}

/** Gauss hypergeometric 2F1(a, b; c; z) by its power series, for 0 <= z < 1. */
export function hyp2f1(a: number, b: number, c: number, z: number): number {
  if (!Number.isFinite(z) || z >= 1 || z <= -1) return Number.NaN;
  let term = 1;
  let sum = 1;
  for (let k = 0; k < 100000; k++) {
    term *= ((a + k) * (b + k)) / ((c + k) * (k + 1)) * z;
    sum += term;
    if (Math.abs(term) <= 1e-17 * Math.abs(sum)) return sum;
  }
  return Number.NaN;
}

// ---------------------------------------------------------------- J2 secular rates
/** Mean-element J2 secular rates (dRAAN/dt, domega/dt, dM/dt including n), rad/s. */
export function j2SecularRates(a: number, e: number, i: number): V3 {
  const n = nOfA(a);
  const p = a * (1 - e * e);
  const k = J2 * (RE / p) ** 2;
  const c = Math.cos(i);
  return [
    -1.5 * n * k * c,
    0.75 * n * k * (5 * c * c - 1),
    n * (1 + 0.75 * k * Math.sqrt(1 - e * e) * (3 * c * c - 1)),
  ];
}

// ---------------------------------------------------------------- closed-form delta-V
/** Law A delta-V from a1 to a2 (e a^(3/4) conserved). */
export function lawADeltaV(a1: number, e1: number, a2: number): number {
  const e2 = e1 * (a1 / a2) ** 0.75;
  const G = (a: number, e: number): number => Math.sqrt(MU / a) * hyp2f1(1 / 3, 1 / 2, 4 / 3, e * e);
  return Math.abs(G(a2, e2) - G(a1, e1));
}

/** Exact integral of n over a law-A arc of duration t (constant acceleration). */
function nIntegralA(a1: number, e1: number, a2: number, t: number): number {
  if (a1 === a2) return nOfA(a1) * t;
  const e2 = e1 * (a1 / a2) ** 0.75;
  const H = (a: number, e: number): number => (MU / a) ** 2 / 4 * hyp2f1(4 / 3, 1 / 2, 7 / 3, e * e);
  return Math.abs(H(a2, e2) - H(a1, e1)) * t / (lawADeltaV(a1, e1, a2) * MU);
}

/** Law B delta-V from e1 to e2 at constant a. */
export function lawBDeltaV(a: number, e1: number, e2: number): number {
  return 2 / 3 * Math.sqrt(MU / a) * Math.abs(Math.asin(e2) - Math.asin(e1));
}

/** Law C delta-V for an inclination change di at constant (a, e), omega-averaged. */
export function lawCDeltaV(a: number, e: number, di: number): number {
  const h = Math.sqrt(MU * a * (1 - e * e));
  return Math.abs(di) * h / (a * 2 / Math.PI * (1 + e * e / 2));
}

/** Law E delta-V for an apse-line rotation dw. */
export function lawEDeltaV(a: number, e: number, dw: number): number {
  return 2 / 3 * e * Math.sqrt(MU / a) * Math.abs(dw) / Math.sqrt(1 - e * e);
}

/** Short-period part of a (osculating - mean), zero mean over M. */
function spA(law: LowThrustLaw, s: number, a: number, e: number, M: number, f: number): number {
  if (law === "C" || s === 0 || f === 0) return 0;
  const E = eccAnom(M, e);
  const n = nOfA(a);
  const h = Math.sqrt(MU * a * (1 - e * e));
  const c = 2 * a * a * f * s / (h * n);
  if (law === "A") return c * (1 - e * e) * e * Math.sin(E);
  if (law === "B") return c * (1 - e * e) * Math.sin(E);
  return c * Math.sqrt(1 - e * e) * (Math.cos(E) + e / 2);
}

/** Short-period part of e for law A (osculating - mean), closed form in E. */
function spEA(s: number, a: number, e: number, M: number, f: number): number {
  if (s === 0 || f === 0) return 0;
  const E = eccAnom(M, e);
  const h = Math.sqrt(MU * a * (1 - e * e));
  return f * s * a / (h * nOfA(a)) * ((2 - 3.5 * e ** 2 + 1.5 * e ** 4) * Math.sin(E)
    - e / 4 * (1 - e * e) * Math.sin(2 * E));
}

// ---------------------------------------------------------------- J2 integrals along arcs
// Each returns (dRAAN, domega, dM_J) where dM_J excludes the Keplerian n contribution.
function j2Coast(a: number, e: number, i: number, t: number): V3 {
  const Q = nOfA(a) / (a * (1 - e * e)) ** 2;
  const c = Math.cos(i);
  const b = Math.sqrt(1 - e * e);
  return [-1.5 * K_J2 * c * Q * t, 0.75 * K_J2 * (5 * c * c - 1) * Q * t, 0.75 * K_J2 * (3 * c * c - 1) * Q * b * t];
}

/** Law B: a, i constant; asin(e) linear in time. */
function j2ArcB(a: number, e1: number, e2: number, i: number, t: number): V3 {
  const th1 = Math.asin(e1);
  const th2 = Math.asin(e2);
  if (Math.abs(th2 - th1) < 1e-14) return j2Coast(a, e1, i, t);
  const F4 = (th: number): number => Math.tan(th) + Math.tan(th) ** 3 / 3;
  const F3 = (th: number): number => 0.5 * (Math.tan(th) / Math.cos(th) + Math.log(1 / Math.cos(th) + Math.tan(th)));
  const base = Math.sqrt(MU) * a ** -3.5;
  const Qint = base * t * (F4(th2) - F4(th1)) / (th2 - th1);
  const QBint = base * t * (F3(th2) - F3(th1)) / (th2 - th1);
  const c = Math.cos(i);
  return [-1.5 * K_J2 * c * Qint, 0.75 * K_J2 * (5 * c * c - 1) * Qint, 0.75 * K_J2 * (3 * c * c - 1) * QBint];
}

/** Law C: a, e constant; i linear in time. */
function j2ArcC(a: number, e: number, i1: number, i2: number, t: number): V3 {
  if (Math.abs(i2 - i1) < 1e-14) return j2Coast(a, e, i1, t);
  const Q = nOfA(a) / (a * (1 - e * e)) ** 2;
  const b = Math.sqrt(1 - e * e);
  const d = i2 - i1;
  const Ic = t * (Math.sin(i2) - Math.sin(i1)) / d;
  const Ic2 = t * (d / 2 + (Math.sin(2 * i2) - Math.sin(2 * i1)) / 4) / d;
  return [-1.5 * K_J2 * Q * Ic, 0.75 * K_J2 * Q * (5 * Ic2 - t), 0.75 * K_J2 * Q * b * (3 * Ic2 - t)];
}

/** Law A: v = sqrt(mu/a), dt = dv / (f beta), e = k v^(3/2), f = dvA / t. */
function j2ArcA(a1: number, e1: number, a2: number, i: number, t: number, dvA: number): V3 {
  const v1 = Math.sqrt(MU / a1);
  const v2 = Math.sqrt(MU / a2);
  if (Math.abs(v2 - v1) < 1e-12) return j2Coast(a1, e1, i, t);
  const k2 = e1 * e1 / v1 ** 3;
  const fk = dvA / t;
  const F = (v: number, b: number): number => v ** 8 / 8 * hyp2f1(b, 8 / 3, 11 / 3, k2 * v ** 3);
  const Qint = Math.abs(F(v2, 2.5) - F(v1, 2.5)) / (MU ** 3 * fk);
  const QBint = Math.abs(F(v2, 2.0) - F(v1, 2.0)) / (MU ** 3 * fk);
  const c = Math.cos(i);
  return [-1.5 * K_J2 * c * Qint, 0.75 * K_J2 * (5 * c * c - 1) * Qint, 0.75 * K_J2 * (3 * c * c - 1) * QBint];
}

// ---------------------------------------------------------------- linear model
function linearRates(af: number, ef: number, inc: number): { nf: number; R: V3; J: M3 } {
  const nf = nOfA(af);
  const p = af * (1 - ef ** 2);
  const k = J2 * (RE / p) ** 2;
  const c = Math.cos(inc);
  const s = Math.sin(inc);
  const b = Math.sqrt(1 - ef ** 2);
  const Od = -1.5 * nf * k * c;
  const wd = 0.75 * nf * k * (5 * c * c - 1);
  const MJ = 0.75 * nf * k * b * (3 * c * c - 1);
  const g = 1 - ef ** 2;
  return {
    nf,
    R: [Od, wd, nf + MJ],
    J: [
      [7 / 3 * Od / nf, 4 * ef / g * Od, 1.5 * nf * k * s],
      [7 / 3 * wd / nf, 4 * ef / g * wd, -7.5 * nf * k * c * s],
      [1 + 7 / 3 * MJ / nf, 3 * ef / g * MJ, -4.5 * nf * k * b * c * s],
    ],
  };
}

type Durations = [number, number, number, number, number]; // B, C, A, C3, A3
type Revs = Record<LowThrustArc, number>;
const ARC_KEYS = ["B", "C", "A", "E", "C3", "A3"] as const;
const DUR_KEYS = ["B", "C", "A", "C3", "A3"] as const;

interface RawSegment { law: LowThrustLaw | null; sign: number; durationS: number; accelerationMps2: number }

interface ChainResult {
  segs: RawSegment[];
  thr: Partial<Record<LowThrustArc, number>>;
  states: El[];
  t2: number;
  tE: number;
  wait: number;
  eBExact: number;
  final: El;
  res: V3;
  dv: number;
}

interface Solution {
  z: V3;
  z0: V3;
  durs: Durations;
  Nrev: Revs;
  dv: number;
  res: V3;
  res0: V3;
  segs: RawSegment[];
  states: El[];
  t2: number;
  throttle: Partial<Record<LowThrustArc, number>>;
  feasible: boolean;
  final: El;
}

class ClosedFormTransfer {
  readonly nf: number;
  readonly R: V3;
  readonly J: M3;
  readonly n0: number;
  readonly kE: number;
  readonly tau0: number;
  readonly S0: V3;
  readonly xT: El;
  readonly eB: number;
  private eBChain: number;
  readonly x0: El;
  readonly xt0: El;
  readonly T: number;
  readonly f: number;

  constructor(x0: El, xt0: El, T: number, f: number) {
    this.x0 = x0;
    this.xt0 = xt0;
    this.T = T;
    this.f = f;
    const [a0, e0, i0, , , M0] = x0;
    const [af, ef, inc] = xt0;
    const lin = linearRates(af, ef, inc);
    this.nf = lin.nf;
    this.R = lin.R;
    this.J = lin.J;
    this.n0 = nOfA(a0);
    const b = Math.sqrt(1 - ef ** 2);
    this.kE = (b * b + 2 * ef * ef) / b; // law E: dM = -kE * dw
    this.tau0 = mod(-M0, TAU) / j2SecularRates(a0, e0, i0)[2]; // wait until periapsis
    this.S0 = [this.n0 - this.nf, e0 - ef, i0 - inc];
    this.xT = [af, ef, inc, xt0[3] + this.R[0] * T, xt0[4] + this.R[1] * T, xt0[5] + this.R[2] * T];
    this.eB = ef * (af / a0) ** 0.75;
    this.eBChain = this.eB;
  }

  // -- linear model --
  private shapes(z: V3): { S0: V3; SB: V3; SC: V3; Sd: V3; SC3: V3 } {
    const [dn, di] = z;
    const ef = this.xt0[1];
    const S0 = this.S0;
    return {
      S0,
      SB: [S0[0], this.eB - ef, S0[2]],
      SC: [S0[0], this.eB - ef, di],
      Sd: [dn, ef * dn / (2 * this.nf), di],
      SC3: [dn, ef * dn / (2 * this.nf), 0],
    };
  }

  private linResidual(z: V3, durs: Durations, J: M3): V3 {
    const [tB, tC, tA, tC3, tA3] = durs;
    const { S0, SB, SC, Sd, SC3 } = this.shapes(z);
    const t2 = this.T - this.tau0 - (tB + tC + tA + tC3 + tA3);
    const avg = (a: V3, b: V3, t: number): V3 => scl3(matVec(J, add3(a, b)), t / 2);
    let acc = scl3(matVec(J, S0), this.tau0);
    acc = add3(acc, avg(S0, SB, tB));
    acc = add3(acc, avg(SB, SC, tC));
    acc = add3(acc, avg(SC, Sd, tA));
    acc = add3(acc, scl3(matVec(J, Sd), t2));
    acc = add3(acc, avg(Sd, SC3, tC3));
    acc = add3(acc, avg(SC3, [0, 0, 0], tA3));
    acc = add3(acc, [0, z[2], -this.kE * z[2]]);
    const { x0, xt0 } = this;
    return add3([x0[3] - xt0[3], x0[4] - xt0[4], x0[5] - xt0[5]], acc);
  }

  private linMatrix(durs: Durations, J: M3): { K: M3; r0: V3 } {
    const r0 = this.linResidual([0, 0, 0], durs, J);
    const cols = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as V3[]).map((u) => sub3(this.linResidual(u, durs, J), r0));
    const K = [0, 1, 2].map((r) => [cols[0]![r]!, cols[1]![r]!, cols[2]![r]!]) as M3;
    return { K, r0 };
  }

  // -- explicit chain (exact closed-form segment formulas) --
  private chain(z: V3, durs: Durations, Nrev: Revs): ChainResult {
    let [a0, e0, i0, O, w, M] = this.x0;
    const [af, ef, inc] = this.xt0;
    const [dn, di, dw] = z;
    const ad = aOfN(this.nf + dn);
    const id = inc + di;
    const [tB, tC, tA, tC3, tA3] = durs;
    const segs: RawSegment[] = [];
    const thr: Partial<Record<LowThrustArc, number>> = {};
    const states: El[] = [];

    // wait to periapsis (coast)
    const r0 = j2SecularRates(a0, e0, i0);
    O += r0[0] * this.tau0;
    w += r0[1] * this.tau0;
    M += r0[2] * this.tau0;
    segs.push({ law: null, sign: 0, durationS: this.tau0, accelerationMps2: 0 });
    let a = a0;
    let e = e0;
    let i = i0;
    states.push([a, e, i, O, w, M]);

    const eB = this.eBChain;

    // --- B ---
    if (tB > 0) {
      const s = sgn(eB - e);
      const fk = lawBDeltaV(a, e, eB) / tB;
      const am = a - spA("B", s, a, e, M, fk);
      const jr = j2ArcB(am, e, eB, i, tB);
      O += jr[0];
      w += jr[1];
      M += nOfA(am) * tB + jr[2];
      e = eB;
      a = am + spA("B", s, am, e, M, fk);
      segs.push({ law: "B", sign: s, durationS: tB, accelerationMps2: fk });
      thr.B = fk;
      states.push([a, e, i, O, w, M]);
    }
    // --- C ---
    if (tC > 0) {
      const c = this.arcC(a, e, i, id, O, w, M, tC);
      [O, w, M] = [c.O, c.w, c.M];
      i = id;
      segs.push({ law: "C", sign: c.s, durationS: tC, accelerationMps2: c.fk });
      thr.C = c.fk;
      states.push([a, e, i, O, w, M]);
    }
    // --- A (to osculating ad) ---
    const A1 = this.arcA(a, e, i, ad, O, w, M, tA);
    [a, e, O, w, M] = [A1.a, A1.e, A1.O, A1.w, A1.M];
    segs.push({ law: "A", sign: A1.s, durationS: tA, accelerationMps2: A1.fk });
    thr.A = A1.fk;
    states.push([a, e, i, O, w, M]);
    const eD = e - A1.spee; // mean e on the drift orbit

    // --- coast with law E inside ---
    const t2 = this.T - this.tau0 - (tB + tC + tA + tC3 + tA3);
    const Md = j2SecularRates(ad, eD, id)[2];
    const Estar = Math.acos(-eD / 2);
    const wait = mod(Estar - eD * Math.sin(Estar) - M, TAU) / Md;
    const bd = Math.sqrt(1 - eD * eD);
    const kEd = (bd * bd + 2 * eD * eD) / bd; // law E phase shift at the drift e
    const tE = Nrev.E ? (TAU * Nrev.E + kEd * dw) / Md : 0;
    const fE = tE > 0 ? lawEDeltaV(ad, eD, dw) / tE : 0;
    const rd = j2SecularRates(ad, eD, id);
    O += rd[0] * t2;
    w += rd[1] * t2 + dw;
    M += rd[2] * t2 - kEd * dw;
    segs.push(
      { law: null, sign: 0, durationS: wait, accelerationMps2: 0 },
      { law: "E", sign: -sgn(dw), durationS: tE, accelerationMps2: fE },
      { law: null, sign: 0, durationS: t2 - wait - tE, accelerationMps2: 0 },
    );
    thr.E = fE;
    states.push([ad, eD, id, O, w, M]);

    // --- C3 ---
    if (tC3 > 0) {
      const c = this.arcC(a, e, i, inc, O, w, M, tC3);
      [O, w, M] = [c.O, c.w, c.M];
      i = inc;
      segs.push({ law: "C", sign: c.s, durationS: tC3, accelerationMps2: c.fk });
      thr.C3 = c.fk;
      states.push([a, e, i, O, w, M]);
    }
    // --- A3 (to osculating af) ---
    const A3 = this.arcA(a, e, i, af, O, w, M, tA3);
    [a, e, O, w, M] = [A3.a, A3.e, A3.O, A3.w, A3.M];
    segs.push({ law: "A", sign: A3.s, durationS: tA3, accelerationMps2: A3.fk });
    thr.A3 = A3.fk;
    states.push([a, e, i, O, w, M]);

    // eB that makes the final osculating e exact (law A conserves e_mean * a_mean^(3/4))
    const eBExact = ((ef - A3.spee) * (A3.ame / A3.ams) ** 0.75 + A3.spes - A1.spee)
      * (A1.ame / A1.ams) ** 0.75 + A1.spes;
    const final: El = [a, e, i, O, w, M];
    const xT = this.xT;
    const res: V3 = [wrap(O - xT[3]), wrap(w - xT[4]), wrap(M - xT[5])];
    const dv = lawBDeltaV(a0, e0, eB) + lawCDeltaV(a0, eB, id - i0) + lawADeltaV(A1.ams, eB, A1.ame)
      + lawEDeltaV(ad, eD, dw) + lawCDeltaV(ad, eD, inc - id) + lawADeltaV(A3.ams, eD, A3.ame);
    return { segs, thr, states, t2, tE, wait, eBExact, final, res, dv };
  }

  /** Law C, omega(t) = w + wdot t, O(e^2) Fourier form of the averaged rates. */
  private arcC(a: number, e: number, i1: number, i2: number, O: number, w: number, M: number, t: number) {
    const s = i2 > i1 ? 1 : -1;
    const h = Math.sqrt(MU * a * (1 - e * e));
    const imid = (i1 + i2) / 2;
    const jr = j2ArcC(a, e, i1, i2, t);
    const wdot = jr[1] / t;
    const we = w + wdot * t;
    let Ic: number;
    let Is: number;
    if (Math.abs(wdot * t) > 1e-9) {
      Ic = (Math.sin(2 * we) - Math.sin(2 * w)) / (2 * wdot);
      Is = (Math.cos(2 * w) - Math.cos(2 * we)) / (2 * wdot);
    } else {
      Ic = Math.cos(2 * w) * t;
      Is = Math.sin(2 * w) * t;
    }
    const fk = Math.abs(i2 - i1) / ((a / h) * (2 / Math.PI) * ((1 + e * e / 2) * t + e * e * Ic));
    const dO = s * fk * a / (h * Math.sin(imid)) * (4 * e * e / Math.PI) * Is;
    return { O: O + jr[0] + dO, w: w + jr[1] - Math.cos(imid) * dO, M: M + nOfA(a) * t + jr[2], fk, s };
  }

  /** Law A ending at osculating aTgt. Mean/osculating offsets of a and e at both ends;
   *  the end phase is predicted with the nominal acceleration (single pass). */
  private arcA(aOsc: number, eOsc: number, i: number, aTgt: number, O: number, w: number, M: number, t: number) {
    if (t <= 0) return { a: aOsc, e: eOsc, O, w, M, fk: 0, s: 0, ams: aOsc, ame: aOsc, spes: 0, spee: 0 };
    const s = aTgt > aOsc ? 1 : -1;
    const f0 = lawADeltaV(aOsc, eOsc, aTgt) / t; // nominal acceleration
    const ams = aOsc - spA("A", s, aOsc, eOsc, M, f0);
    const spes = spEA(s, aOsc, eOsc, M, f0);
    const ems = eOsc - spes;
    const dv0 = lawADeltaV(ams, ems, aTgt);
    const e0e = ems * (ams / aTgt) ** 0.75;
    const MEnd0 = M + nIntegralA(ams, ems, aTgt, t) + j2ArcA(ams, ems, aTgt, i, t, dv0)[2];
    const ame = aTgt - spA("A", s, aTgt, e0e, MEnd0, f0);
    const dvk = lawADeltaV(ams, ems, ame);
    const fk = dvk / t;
    const eme = ems * (ams / ame) ** 0.75;
    const jr = j2ArcA(ams, ems, ame, i, t, dvk);
    const M2 = M + nIntegralA(ams, ems, ame, t) + jr[2];
    const spee = spEA(s, aTgt, eme, M2, fk);
    return { a: aTgt, e: eme + spee, O: O + jr[0], w: w + jr[1], M: M2, fk, s, ams, ame, spes, spee };
  }

  // -- durations --
  private periods(z: V3): Revs {
    const { S0, SB, SC, Sd, SC3 } = this.shapes(z);
    const P = (S: V3): number => TAU / add3(this.R, matVec(this.J, S))[2];
    return {
      B: P(scl3(add3(S0, SB), 0.5)), C: P(scl3(add3(SB, SC), 0.5)), A: P(scl3(add3(SC, Sd), 0.5)),
      E: P(Sd), C3: P(scl3(add3(Sd, SC3), 0.5)), A3: P(scl3(SC3, 0.5)),
    };
  }

  private nominalDv(z: V3): Revs {
    const [dn, di, dw] = z;
    const [a0, e0, i0] = this.x0;
    const [af, ef, inc] = this.xt0;
    const ad = aOfN(this.nf + dn);
    const ed = ef * (1 + dn / (2 * this.nf));
    return {
      B: lawBDeltaV(a0, e0, this.eB), C: lawCDeltaV(a0, this.eB, inc + di - i0),
      A: lawADeltaV(a0, this.eB, ad), E: lawEDeltaV(ad, ed, dw),
      C3: lawCDeltaV(ad, ed, -di), A3: lawADeltaV(ad, ed, af),
    };
  }

  private solveLin(K: M3, r: V3, zPrev: V3 | null, N: number): V3 {
    if (zPrev === null) {
      const rhs: V3 = [-wrap(r[0]), -wrap(r[1]), -r[2]];
      rhs[2] += TAU * N - TAU * Math.round(r[2] / TAU);
      let best: V3 | null = null;
      for (const kw of [-1, 0, 1]) {
        const z = solve3(K, add3(rhs, [0, TAU * kw, 0]));
        if (best === null || Math.abs(z[2]) < Math.abs(best[2])) best = z;
      }
      return best!;
    }
    return add3(zPrev, solve3(K, scl3(r, -1)));
  }

  /** z0 = linear solution with integer-revolution arc durations; z = z0 - K^-1 r(z0). */
  solve(N: number, margin = 1): Solution {
    const f = this.f;
    let dv = this.nominalDv([0, 0, 0]);
    let durs = DUR_KEYS.map((k) => dv[k] / f) as Durations;
    let { K, r0 } = this.linMatrix(durs, this.J);
    const zEst = this.solveLin(K, r0, null, N); // duration estimate
    dv = this.nominalDv(zEst);
    const P = this.periods(zEst);
    const Nrev = Object.fromEntries(ARC_KEYS.map((k) => [k, dv[k] > 1e-9 ? Math.ceil(dv[k] / f / P[k]) + margin : 0])) as Revs;
    durs = DUR_KEYS.map((k) => Nrev[k] * P[k]) as Durations;
    const t2 = this.T - this.tau0 - durs.reduce((x, y) => x + y, 0);
    if (Nrev.E) Nrev.E = Math.max(Nrev.E, Math.trunc((t2 - 3 * P.E) / P.E)); // law E spread over the coast
    ({ K, r0 } = this.linMatrix(durs, this.J));
    const z0 = this.solveLin(K, r0, null, N); // closed-form linear solution
    this.eBChain = this.eB;
    const ch0 = this.chain(z0, durs, Nrev); // closed-form residual at z0
    // sensitivity matrix with the J2 rate partials taken on the drift orbit of z0
    const ad0 = aOfN(this.nf + z0[0]);
    const Jd = linearRates(ad0, this.xt0[1] * (1 + z0[0] / (2 * this.nf)), this.xt0[2] + z0[1]).J;
    const Kd = this.linMatrix(durs, Jd).K;
    const z = this.solveLin(Kd, ch0.res, z0, N); // perturbation correction
    this.eBChain = ch0.eBExact;
    const ch = this.chain(z, durs, Nrev);
    const thrValues = Object.values(ch.thr);
    const feasible = Math.max(...thrValues) <= f * (1 + 1e-12) && ch.t2 > ch.tE + ch.wait;
    return {
      z, z0, durs, Nrev, dv: ch.dv, res: ch.res, res0: ch0.res, segs: ch.segs, states: ch.states,
      t2: ch.t2, throttle: ch.thr, feasible, final: ch.final,
    };
  }
}

function solutionIsFinite(sol: Solution): boolean {
  return [...sol.z, sol.dv, ...sol.res, sol.t2, ...Object.values(sol.throttle)].every(Number.isFinite)
    && sol.segs.every((s) => Number.isFinite(s.durationS) && s.durationS >= 0 && Number.isFinite(s.accelerationMps2));
}

// ---------------------------------------------------------------- public API
export interface LowThrustSegment {
  /** Steering law, or null for a coast. */
  readonly law: LowThrustLaw | null;
  /** +1/-1 thrust direction sign for the law (0 for coasts). */
  readonly sign: number;
  readonly startUnixS: number;
  readonly durationS: number;
  /** Constant (throttled) acceleration magnitude during the arc, m/s^2. */
  readonly accelerationMps2: number;
}

export interface LowThrustTransferOptions {
  /** Arrival (rendezvous) time; all six target mean elements are matched here. */
  readonly arrivalUnixS: number;
  /** Maximum available thrust acceleration, m/s^2. */
  readonly maxAccelerationMps2: number;
  /** Departure time; defaults to the chaser epoch. */
  readonly departureUnixS?: number;
  /** Inclusive range of extra mean-anomaly revolutions searched. Default [-60, 60]. */
  readonly branchRange?: readonly [number, number];
  /** Extra revolutions added to each thrust arc beyond the minimum. Default 1. */
  readonly marginRevolutions?: number;
}

export interface LowThrustTransfer {
  readonly departureUnixS: number;
  readonly arrivalUnixS: number;
  readonly maxAccelerationMps2: number;
  /** Chaser mean elements at departure (J2 secular propagation from its epoch). */
  readonly initial: OrbitalElements;
  /** Target mean elements at arrival. */
  readonly targetAtArrival: OrbitalElements;
  /** Elements predicted at arrival by the closed-form chain. */
  readonly predictedFinal: OrbitalElements;
  readonly deltaVMps: number;
  readonly segments: readonly LowThrustSegment[];
  readonly revolutions: Readonly<Record<LowThrustArc, number>>;
  /** Acceleration actually used on each arc, m/s^2 (<= maxAccelerationMps2). */
  readonly arcAccelerationMps2: Readonly<Partial<Record<LowThrustArc, number>>>;
  readonly drift: {
    readonly semiMajorAxisM: number;
    readonly inclinationRad: number;
    readonly apseRotationRad: number;
    readonly coastS: number;
  };
  /** Closed-form model residual at arrival (RAAN, omega, M), rad. */
  readonly modelResidualRad: Vector3;
  /** Mean-anomaly branch (extra revolutions) of the selected solution. */
  readonly branch: number;
}

function toTuple(el: OrbitalElements): El {
  return [el.semiMajorAxisM, el.eccentricity, el.inclinationRad, el.raanRad, el.argumentOfPeriapsisRad, el.meanAnomalyRad];
}

function fromTuple(x: El, epochUnixS: number): OrbitalElements {
  return {
    semiMajorAxisM: x[0], eccentricity: x[1], inclinationRad: x[2],
    raanRad: mod(x[3], TAU), argumentOfPeriapsisRad: mod(x[4], TAU), meanAnomalyRad: mod(x[5], TAU), epochUnixS,
  };
}

/** Advance mean elements with the secular J2 rates (same model as `propagateJ2`). */
export function propagateMeanElementsJ2(el: OrbitalElements, timeUnixS: number): OrbitalElements {
  const dt = timeUnixS - el.epochUnixS;
  const r = j2SecularRates(el.semiMajorAxisM, el.eccentricity, el.inclinationRad);
  return {
    ...el,
    raanRad: el.raanRad + r[0] * dt,
    argumentOfPeriapsisRad: el.argumentOfPeriapsisRad + r[1] * dt,
    meanAnomalyRad: el.meanAnomalyRad + r[2] * dt,
    epochUnixS: timeUnixS,
  };
}

/**
 * Solve the closed-form J2 low-thrust rendezvous between two elliptical orbits.
 * Searches the mean-anomaly branches and returns the feasible branch with least
 * delta-V, or null when no branch is feasible for the given time and acceleration.
 */
export function solveLowThrustTransfer(chaser: OrbitalElements, target: OrbitalElements, options: LowThrustTransferOptions): LowThrustTransfer | null {
  validateOrbitalElements(chaser);
  validateOrbitalElements(target);
  const f = options.maxAccelerationMps2;
  positive(f, "maxAccelerationMps2");
  const dep = options.departureUnixS ?? chaser.epochUnixS;
  finite(dep, "departureUnixS");
  const T = options.arrivalUnixS - dep;
  positive(T, "transfer duration");
  for (const [name, el] of [["chaser", chaser], ["target", target]] as const) {
    if (el.eccentricity <= 0) throw new RangeError(`${name} orbit must be elliptical (eccentricity > 0)`);
    if (Math.sin(el.inclinationRad) < 1e-3) throw new RangeError(`${name} orbit must not be equatorial`);
  }
  const x0 = toTuple(propagateMeanElementsJ2(chaser, dep));
  const xt0 = toTuple(propagateMeanElementsJ2(target, dep));
  const [nMin, nMax] = options.branchRange ?? [-60, 60];
  const margins = options.marginRevolutions !== undefined ? [options.marginRevolutions] : [1, 0];
  const tr = new ClosedFormTransfer(x0, xt0, T, f);
  let best: (Solution & { N: number }) | null = null;
  for (const margin of margins) {
    for (let N = nMin; N <= nMax; N++) {
      let sol: Solution;
      try {
        sol = tr.solve(N, margin);
      } catch (error) {
        if (error instanceof RangeError) continue; // domain error on this branch
        throw error;
      }
      if (sol.feasible && solutionIsFinite(sol) && (best === null || sol.dv < best.dv)) best = { ...sol, N };
    }
    if (best !== null) break;
  }
  if (best === null) return null;
  let t = dep;
  const segments = best.segs.map((s) => {
    const seg = { ...s, startUnixS: t };
    t += s.durationS;
    return seg;
  });
  return {
    departureUnixS: dep,
    arrivalUnixS: options.arrivalUnixS,
    maxAccelerationMps2: f,
    initial: fromTuple(x0, dep),
    targetAtArrival: fromTuple(tr.xT, options.arrivalUnixS),
    predictedFinal: fromTuple(best.final, options.arrivalUnixS),
    deltaVMps: best.dv,
    segments,
    revolutions: best.Nrev,
    arcAccelerationMps2: best.throttle,
    drift: {
      semiMajorAxisM: aOfN(tr.nf + best.z[0]),
      inclinationRad: xt0[2] + best.z[1],
      apseRotationRad: best.z[2],
      coastS: best.t2,
    },
    modelResidualRad: best.res,
    branch: best.N,
  };
}

export interface LowThrustEstimate {
  /** Lower-bound Δv for the shape and plane change (excluding phasing and apse rotation), m/s. */
  readonly deltaVMps: number;
  /** Rough minimum transfer duration including thrust arcs and coast, s. */
  readonly minDurationS: number;
  /** Non-null when the orbits lie outside the closed-form solver's domain. */
  readonly domainError: string | null;
}

/** Fast analytical estimate of Δv, minimum window, and domain validity for a closed-form low-thrust transfer. */
export function estimateLowThrustTransfer(chaser: OrbitalElements, target: OrbitalElements, maxAccelerationMps2: number): LowThrustEstimate {
  for (const [name, el] of [["chaser", chaser], ["target", target]] as const) {
    if (el.eccentricity <= 0) return { deltaVMps: 0, minDurationS: 0, domainError: `${name} orbit must be elliptical (e > 0); use Q-law or nudge e ≥ 0.001` };
    if (Math.sin(el.inclinationRad) < 1e-3) return { deltaVMps: 0, minDurationS: 0, domainError: `${name} orbit must not be equatorial (i > 0.1°); use Q-law or raise inclination` };
  }
  const [a0, e0, i0] = [chaser.semiMajorAxisM, chaser.eccentricity, chaser.inclinationRad];
  const [af, ef, inc] = [target.semiMajorAxisM, target.eccentricity, target.inclinationRad];
  const eB = ef * (af / a0) ** 0.75;
  if (!(eB < 1)) return { deltaVMps: 0, minDurationS: 0, domainError: "semi-major axis and eccentricity jump is too large for the closed-form solver; use Q-law instead" };
  const dv = lawBDeltaV(a0, e0, eB) + lawCDeltaV(a0, eB, inc - i0) + lawADeltaV(a0, eB, af);
  const period = TAU / nOfA(Math.min(a0, af));
  const f = Math.max(maxAccelerationMps2, 1e-12);
  const minDurationS = Math.max(1.5 * dv / f + 12 * period, 8 * period);
  return { deltaVMps: dv, minDurationS, domainError: null };
}

export interface LowThrustDurationSearchOptions {
  readonly maxAccelerationMps2: number;
  readonly departureUnixS?: number;
  readonly minDurationS?: number;
  readonly maxDurationS?: number;
}

/**
 * Find a short feasible closed-form transfer window. A geometric ladder of durations, starting
 * near the analytical lower bound, brackets the first feasible window; bisection then narrows it
 * to within about 2%, and the result gets a 5% margin (feasibility switches on sharply with
 * duration, so the bare minimum is fragile). A 50% longer window is taken instead only when it
 * is at least 15% cheaper in Δv. Returns null if no window up to `maxDurationS` (default 365 d) works.
 */
export function findFeasibleLowThrustTransfer(chaser: OrbitalElements, target: OrbitalElements, options: LowThrustDurationSearchOptions): LowThrustTransfer | null {
  const est = estimateLowThrustTransfer(chaser, target, options.maxAccelerationMps2);
  if (est.domainError) return null;
  const dep = options.departureUnixS ?? chaser.epochUnixS;
  const maxD = options.maxDurationS ?? 365 * 86400;
  const minD = Math.max(options.minDurationS ?? 3600, 60);
  const solveAt = (d: number): LowThrustTransfer | null =>
    solveLowThrustTransfer(chaser, target, { departureUnixS: dep, arrivalUnixS: dep + d, maxAccelerationMps2: options.maxAccelerationMps2 });

  let lo = Math.min(maxD, Math.max(minD, 0.5 * est.minDurationS));
  let found = solveAt(lo);
  let hi = lo;
  if (!found) {
    while (hi < maxD) {
      lo = hi;
      hi = Math.min(maxD, hi * 1.5);
      found = solveAt(hi);
      if (found) break;
    }
    if (!found) return null;
    // Bisect between the last infeasible and the first feasible duration.
    while (hi - lo > Math.max(3600, 0.02 * hi)) {
      const mid = 0.5 * (lo + hi);
      const tr = solveAt(mid);
      if (tr) { hi = mid; found = tr; } else lo = mid;
    }
  }
  let best = found;
  const padded = Math.min(maxD, hi * 1.05);
  if (padded > hi) {
    const tr = solveAt(padded);
    if (tr) best = tr;
  }
  const base = best.arrivalUnixS - dep;
  if (base * 1.5 <= maxD) {
    const tr = solveAt(base * 1.5);
    if (tr && tr.deltaVMps < 0.85 * best.deltaVMps) best = tr;
  }
  return best;
}

// ---------------------------------------------------------------- steering and numerical flight
function trueAnomalyFromMean(M: number, e: number): number {
  const E = eccAnom(M, e);
  return 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
}

/** Instantaneous thrust acceleration (radial, transverse, normal), m/s^2, for a law. */
export function lowThrustAccelerationRtn(law: LowThrustLaw, sign: number, accelerationMps2: number, trueAnomalyRad: number, argumentOfPeriapsisRad: number): Vector3 {
  const f = sign * accelerationMps2;
  const nu = trueAnomalyRad;
  switch (law) {
    case "A": return [0, f, 0];
    case "B": return [f * Math.sin(nu), f * Math.cos(nu), 0];
    case "C": return [0, 0, f * (Math.cos(argumentOfPeriapsisRad + nu) >= 0 ? 1 : -1)];
    case "E": return [f * Math.cos(nu), -f * Math.sin(nu), 0];
  }
}

/** Gauss variational equations with thrust plus secular J2 rates. */
function gaussDerivative(x: El, law: LowThrustLaw, s: number, f: number): El {
  const [a, e, i, , w, M] = x;
  const nu = trueAnomalyFromMean(mod(M, TAU), e);
  const u = w + nu;
  const p = a * (1 - e * e);
  const h = Math.sqrt(MU * p);
  const r = p / (1 + e * Math.cos(nu));
  const [fr, ft, fn] = lowThrustAccelerationRtn(law, s, f, nu, w);
  const sn = Math.sin(nu);
  const cn = Math.cos(nu);
  const [jO, jw, jM] = j2SecularRates(a, e, i);
  const da = 2 * a * a / h * (e * sn * fr + p / r * ft);
  const de = (p * sn * fr + ((p + r) * cn + r * e) * ft) / h;
  const di = r * Math.cos(u) / h * fn;
  const dO = r * Math.sin(u) / (h * Math.sin(i)) * fn;
  const dw = (-p * cn * fr + (p + r) * sn * ft) / (h * e) - r * Math.sin(u) * Math.cos(i) / (h * Math.sin(i)) * fn;
  const dM = Math.sqrt(1 - e * e) / (h * e) * ((p * cn - 2 * r * e) * fr - (p + r) * sn * ft);
  return [da, de, di, dO + jO, dw + jw, dM + jM];
}

function advance(x: El, seg: RawSegment, dt: number, stepS: number): El {
  if (dt <= 0) return x;
  if (seg.law === null || seg.accelerationMps2 === 0) {
    const r = j2SecularRates(x[0], x[1], x[2]);
    return [x[0], x[1], x[2], x[3] + r[0] * dt, x[4] + r[1] * dt, x[5] + r[2] * dt];
  }
  const law = seg.law;
  const n = Math.max(1, Math.ceil(dt / stepS));
  const hh = dt / n;
  let y = x;
  const axpy = (base: El, k: El, c: number): El => base.map((v, j) => v + c * k[j]!) as El;
  for (let step = 0; step < n; step++) {
    const k1 = gaussDerivative(y, law, seg.sign, seg.accelerationMps2);
    const k2 = gaussDerivative(axpy(y, k1, hh / 2), law, seg.sign, seg.accelerationMps2);
    const k3 = gaussDerivative(axpy(y, k2, hh / 2), law, seg.sign, seg.accelerationMps2);
    const k4 = gaussDerivative(axpy(y, k3, hh), law, seg.sign, seg.accelerationMps2);
    y = y.map((v, j) => v + hh / 6 * (k1[j]! + 2 * k2[j]! + 2 * k3[j]! + k4[j]!)) as El;
  }
  return y;
}

/**
 * Fly a low-thrust schedule numerically: fixed-step RK4 on the instantaneous
 * (non-averaged) Gauss equations with the steering laws, plus secular J2 rates.
 * Returns the mean elements at each requested time (any order, within the transfer).
 */
export function propagateLowThrustTransfer(transfer: LowThrustTransfer, timesUnixS: readonly number[], stepS = 30): OrbitalElements[] {
  positive(stepS, "stepS");
  const order = timesUnixS.map((t, k) => [t, k] as const).sort((p, q) => p[0] - q[0]);
  const out: OrbitalElements[] = new Array(timesUnixS.length);
  let x = toTuple(transfer.initial);
  let t = transfer.departureUnixS;
  let segIndex = 0;
  for (const [time, k] of order) {
    finite(time, "timeUnixS");
    if (time < transfer.departureUnixS || time > transfer.arrivalUnixS + 1e-6) {
      throw new RangeError("time must lie within the transfer window");
    }
    while (t < time) {
      const seg = transfer.segments[segIndex];
      if (seg === undefined) break;
      const segEnd = seg.startUnixS + seg.durationS;
      const until = Math.min(segEnd, time);
      x = advance(x, seg, until - t, stepS);
      t = until;
      if (t >= segEnd) segIndex++;
    }
    out[k] = fromTuple(x, time);
  }
  return out;
}
