/**
 * Orbit-averaged rates of the five fixed low-thrust steering laws (RTN frame, constant |f|),
 * ported from the j2_lowthrust_analytical reference (averages.py, solver.py law E), with the
 * central body as a parameter so the same rates serve Earth and Moon orbits.
 *
 *   A  transverse:                     f_t = s f                      (a, e)
 *   B  perpendicular to the apse line: f_r = s f sin nu, f_t = s f cos nu   (e)
 *   C  out-of-plane, inclination:      f_n = s f sgn(cos u)          (i, RAAN, omega)
 *   D  out-of-plane, node:             f_n = s f sgn(sin u)          (i, RAAN, omega)
 *   E  along +/- the periapsis line:   f_r = s f cos nu, f_t = -s f sin nu  (omega)
 *
 * Full-revolution averages are the reference's closed forms. When the thruster is off for part
 * of the revolution (eclipse), the average over the sunlit eccentric-anomaly windows is taken by
 * Gauss-Legendre quadrature of the instantaneous Gauss equations, split at the law C/D switch
 * points so every piece is smooth; on a full revolution it reproduces the closed forms to ~1e-14.
 */
import { TAU } from "../constants.ts";
import type { Vector3 } from "../types.ts";

export type QLawSteeringLaw = "A" | "B" | "C" | "D" | "E";
export const QLAW_STEERING_LAWS: readonly QLawSteeringLaw[] = ["A", "B", "C", "D", "E"];

/** A central body for the averaged model. */
export interface QLawBody {
  readonly muM3S2: number;
  readonly radiusM: number;
  /** Zonal J2 for secular drift (0 to ignore). */
  readonly j2: number;
}

/** Averaged element rates [a, e, i, RAAN, omega, M-thrust-part] for s = +1. */
export type AveragedRates = [number, number, number, number, number, number];

// ---------------------------------------------------------------- closed forms (averages.py)
export function averagedRatesA(a: number, e: number, f: number, mu: number): [number, number] {
  const b = Math.sqrt(1 - e * e);
  return [2 * f * Math.sqrt(a ** 3 / mu) * b, -1.5 * f * e * b * Math.sqrt(a / mu)];
}

export function averagedRatesB(a: number, e: number, f: number, mu: number): [number, number] {
  const b = Math.sqrt(1 - e * e);
  return [0, 1.5 * f * b * Math.sqrt(a / mu)];
}

/** Law E (solver.py rates_E): [d omega/dt, dM/dt thrust part], s = +1 (thrust toward periapsis). */
export function averagedRatesE(a: number, e: number, f: number, mu: number): [number, number] {
  const b = Math.sqrt(1 - e * e);
  const g = Math.sqrt(a / mu) * f;
  return [-1.5 * b * g / e, g * (1.5 * b * b + 3 * e * e) / e];
}

type Sinusoid = [number, number, number]; // S(E) = R cos(E + th) - k

function sinusoidX(e: number, w: number): Sinusoid {
  const b = Math.sqrt(1 - e * e);
  return [Math.hypot(Math.cos(w), b * Math.sin(w)), Math.atan2(b * Math.sin(w), Math.cos(w)), e * Math.cos(w)];
}

function sinusoidY(e: number, w: number): Sinusoid {
  const b = Math.sqrt(1 - e * e);
  const Bm = Math.hypot(b * Math.cos(w), Math.sin(w));
  const psi = Math.atan2(Math.sin(w), b * Math.cos(w));
  return [Bm, psi - Math.PI / 2, e * Math.sin(w)];
}

/** Antiderivative of (1 - e cos E)(R cos(E + th) - k) dE. */
function antiderivativeF(E: number, R: number, th: number, k: number, e: number): number {
  return R * Math.sin(E + th) - k * E - e * R * (Math.sin(2 * E + th) / 4 + E * Math.cos(th) / 2) + e * k * Math.sin(E);
}

/** (1/2pi) * integral over E of (1 - e cos E) G(E) sgn(H(E)) dE, closed form. */
function avgRhoGSgnH(G: Sinusoid, H: Sinusoid, e: number): number {
  const [RG, thG, kG] = G;
  const [RH, thH, kH] = H;
  const al = Math.acos(kH / RH);
  const lo = -al - thH;
  const hi = al - thH;
  const pos = antiderivativeF(hi, RG, thG, kG, e) - antiderivativeF(lo, RG, thG, kG, e);
  const full = TAU * (-kG - e * RG * Math.cos(thG) / 2);
  return (2 * pos - full) / TAU;
}

/** Law C: [di/dt, dRAAN/dt, domega/dt] for s = +1. */
export function averagedRatesC(a: number, e: number, i: number, w: number, f: number, mu: number): Vector3 {
  const h = Math.sqrt(mu * a * (1 - e * e));
  const X = sinusoidX(e, w);
  const Y = sinusoidY(e, w);
  const di = f * a / h * avgRhoGSgnH(X, X, e);
  const dO = f * a / (h * Math.sin(i)) * avgRhoGSgnH(Y, X, e);
  return [di, dO, -Math.cos(i) * dO];
}

/** Law D: [di/dt, dRAAN/dt, domega/dt] for s = +1. */
export function averagedRatesD(a: number, e: number, i: number, w: number, f: number, mu: number): Vector3 {
  const h = Math.sqrt(mu * a * (1 - e * e));
  const X = sinusoidX(e, w);
  const Y = sinusoidY(e, w);
  const di = f * a / h * avgRhoGSgnH(X, Y, e);
  const dO = f * a / (h * Math.sin(i)) * avgRhoGSgnH(Y, Y, e);
  return [di, dO, -Math.cos(i) * dO];
}

/** Secular J2 rates of the mean elements [dRAAN, domega, dM] (averages.py j2_rates). */
export function secularJ2Rates(a: number, e: number, i: number, body: QLawBody): Vector3 {
  const n = Math.sqrt(body.muM3S2 / a ** 3);
  const p = a * (1 - e * e);
  const k = body.j2 * (body.radiusM / p) ** 2;
  const c = Math.cos(i);
  return [-1.5 * n * k * c, 0.75 * n * k * (5 * c * c - 1), n * (1 + 0.75 * k * Math.sqrt(1 - e * e) * (3 * c * c - 1))];
}

/** Full-revolution averaged rates of one law for s = +1, closed form. */
export function averagedLawRates(law: QLawSteeringLaw, a: number, e: number, i: number, w: number, f: number, mu: number): AveragedRates {
  switch (law) {
    case "A": { const [da, de] = averagedRatesA(a, e, f, mu); return [da, de, 0, 0, 0, 0]; }
    case "B": { const [da, de] = averagedRatesB(a, e, f, mu); return [da, de, 0, 0, 0, 0]; }
    case "C": { const [di, dO, dw] = averagedRatesC(a, e, i, w, f, mu); return [0, 0, di, dO, dw, 0]; }
    case "D": { const [di, dO, dw] = averagedRatesD(a, e, i, w, f, mu); return [0, 0, di, dO, dw, 0]; }
    case "E": { const [dw, dM] = averagedRatesE(a, e, f, mu); return [0, 0, 0, 0, dw, dM]; }
  }
}

// ---------------------------------------------------------------- instantaneous laws
/** Thrust acceleration (radial, transverse, normal) of a law at true anomaly nu. */
export function steeringAccelerationRtn(law: QLawSteeringLaw, sign: number, f: number, nu: number, w: number): Vector3 {
  const g = sign * f;
  switch (law) {
    case "A": return [0, g, 0];
    case "B": return [g * Math.sin(nu), g * Math.cos(nu), 0];
    case "C": return [0, 0, g * (Math.cos(w + nu) >= 0 ? 1 : -1)];
    case "D": return [0, 0, g * (Math.sin(w + nu) >= 0 ? 1 : -1)];
    case "E": return [g * Math.cos(nu), -g * Math.sin(nu), 0];
  }
}

/** Gauss variational equations (verify.py): rates of [a, e, i, RAAN, omega, M] for an RTN acceleration. */
export function gaussRates(a: number, e: number, i: number, w: number, nu: number, acc: Vector3, mu: number): AveragedRates {
  const [fr, ft, fn] = acc;
  const p = a * (1 - e * e);
  const h = Math.sqrt(mu * p);
  const r = p / (1 + e * Math.cos(nu));
  const u = w + nu;
  const sn = Math.sin(nu);
  const cn = Math.cos(nu);
  const si = Math.sin(i);
  return [
    2 * a * a / h * (e * sn * fr + p / r * ft),
    (p * sn * fr + ((p + r) * cn + r * e) * ft) / h,
    r * Math.cos(u) / h * fn,
    r * Math.sin(u) / (h * si) * fn,
    (-p * cn * fr + (p + r) * sn * ft) / (h * e) - r * Math.sin(u) * Math.cos(i) / (h * si) * fn,
    Math.sqrt(1 - e * e) / (h * e) * ((p * cn - 2 * r * e) * fr - (p + r) * sn * ft),
  ];
}

export function trueFromEccentric(E: number, e: number): number {
  return 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
}

export function eccentricFromTrue(nu: number, e: number): number {
  return 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2));
}

// 16-point Gauss-Legendre nodes and weights on [-1, 1].
const GL_X = [-0.9894009349916499, -0.9445750230732326, -0.8656312023878318, -0.7554044083550030, -0.6178762444026438, -0.4580167776572274, -0.2816035507792589, -0.0950125098376374,
  0.0950125098376374, 0.2816035507792589, 0.4580167776572274, 0.6178762444026438, 0.7554044083550030, 0.8656312023878318, 0.9445750230732326, 0.9894009349916499];
const GL_W = [0.0271524594117541, 0.0622535239386479, 0.0951585116824928, 0.1246289712555339, 0.1495959888165767, 0.1691565193950025, 0.1826034150449236, 0.1894506104550685,
  0.1894506104550685, 0.1826034150449236, 0.1691565193950025, 0.1495959888165767, 0.1246289712555339, 0.0951585116824928, 0.0622535239386479, 0.0271524594117541];

/** The quadrature points of a stretch of the orbit, by eccentric anomaly: sine and cosine of its half, its cosine, and the weight. */
interface Nodes { readonly hi: number; readonly values: Float64Array }
/** What the laws need there: sine and cosine of the true anomaly, the anomaly itself, the weight; and for those that thrust across the orbit, cosine and sine of the argument of latitude. */
interface Stretch { readonly hi: number; readonly points: Float64Array; across: Float64Array | null }
// The laws are compared over the same stretches of one orbit, and most stretches are the same whole
// sectors on every orbit. Both are keyed by where the stretch starts; the second is for one orbit.
const nodesFrom = new Map<number, Nodes>(), stretchesFrom = new Map<number, Stretch>();
let stretchesE = NaN, stretchesW = NaN;

function nodesOf(lo: number, hi: number): Float64Array {
  const known = nodesFrom.get(lo);
  if (known?.hi === hi) return known.values;
  const span = hi - lo, pieces = Math.max(1, Math.ceil(span / (Math.PI / 4))), len = span / pieces, half = len / 2, values = new Float64Array(pieces * 64);
  for (let piece = 0, at = 0; piece < pieces; piece++) {
    const mid = lo + (piece + 0.5) * len;
    for (let q = 0; q < 16; q++, at += 4) {
      const E = mid + half * GL_X[q]!;
      values[at] = Math.sin(E / 2); values[at + 1] = Math.cos(E / 2); values[at + 2] = Math.cos(E); values[at + 3] = half * GL_W[q]!;
    }
  }
  if (nodesFrom.size > 256) nodesFrom.clear();
  nodesFrom.set(lo, { hi, values });
  return values;
}

function stretch(lo: number, hi: number, e: number, w: number): Stretch {
  if (stretchesE !== e || stretchesW !== w || stretchesFrom.size > 64) { stretchesFrom.clear(); stretchesE = e; stretchesW = w; }
  const known = stretchesFrom.get(lo);
  if (known?.hi === hi) return known;
  const nodes = nodesOf(lo, hi), points = new Float64Array(nodes.length), far = Math.sqrt(1 + e), near = Math.sqrt(1 - e);
  for (let at = 0; at < nodes.length; at += 4) {
    // `trueFromEccentric`
    const nu = 2 * Math.atan2(far * nodes[at]!, near * nodes[at + 1]!);
    points[at] = Math.sin(nu); points[at + 1] = Math.cos(nu); points[at + 2] = nu;
    points[at + 3] = nodes[at + 3]! * (1 - e * nodes[at + 2]!) / TAU;
  }
  const made: Stretch = { hi, points, across: null };
  stretchesFrom.set(lo, made);
  return made;
}

/** Cosine and sine of the argument of latitude at the points of a stretch. */
function latitudes(of: Stretch, w: number): Float64Array {
  if (of.across) return of.across;
  const { points } = of, across = of.across = new Float64Array(points.length / 2);
  for (let at = 0; at < points.length; at += 4) { const u = w + points[at + 2]!; across[at / 2] = Math.cos(u); across[at / 2 + 1] = Math.sin(u); }
  return across;
}

/**
 * Averaged rates of a law (s = +1) over a full revolution with the thruster on only inside the
 * given eccentric-anomaly windows [E1, E2] (E2 > E1, within one 2pi span). Quadrature split at the
 * C/D switch points and into pieces no longer than pi/4.
 */
export function windowedLawRates(law: QLawSteeringLaw, a: number, e: number, i: number, w: number, f: number, mu: number, windows: readonly (readonly [number, number])[]): AveragedRates {
  const breaks: number[] = [];
  if (law === "C" || law === "D") {
    // cos u = 0 (C) or sin u = 0 (D): u = w + nu at the two switch points.
    const base = law === "C" ? Math.PI / 2 : 0;
    for (const u of [base, base + Math.PI]) breaks.push(eccentricFromTrue(u - w, e));
  }
  // `gaussRates` of `steeringAccelerationRtn`, with what stays the same over the orbit worked out once.
  const p = a * (1 - e * e), h = Math.sqrt(mu * p), si = Math.sin(i), ci = Math.cos(i), root = Math.sqrt(1 - e * e), across = law === "C" || law === "D";
  const out: AveragedRates = [0, 0, 0, 0, 0, 0];
  for (const [lo, hi] of windows) {
    const cuts = [lo, hi];
    for (const b of breaks) for (let k = -2; k <= 2; k++) { const x = b + k * TAU; if (x > lo && x < hi) cuts.push(x); }
    cuts.sort((x, y) => x - y);
    for (let c = 0; c + 1 < cuts.length; c++) {
      const part = stretch(cuts[c]!, cuts[c + 1]!, e, w), { points } = part;
      if (across) {
        const u = latitudes(part, w);
        for (let at = 0; at < points.length; at += 4) {
          const cu = u[at / 2]!, su = u[at / 2 + 1]!, weight = points[at + 3]!, r = p / (1 + e * points[at + 1]!), fn = f * ((law === "C" ? cu : su) >= 0 ? 1 : -1);
          out[2] += weight * (r * cu / h * fn);
          out[3] += weight * (r * su / (h * si) * fn);
          out[4] += weight * -(r * su * ci / (h * si) * fn);
        }
      } else for (let at = 0; at < points.length; at += 4) {
        const sn = points[at]!, cn = points[at + 1]!, weight = points[at + 3]!, r = p / (1 + e * cn);
        const fr = law === "A" ? 0 : law === "B" ? f * sn : f * cn, ft = law === "A" ? f : law === "B" ? f * cn : -f * sn;
        out[0] += weight * (2 * a * a / h * (e * sn * fr + p / r * ft));
        out[1] += weight * ((p * sn * fr + ((p + r) * cn + r * e) * ft) / h);
        out[4] += weight * ((-p * cn * fr + (p + r) * sn * ft) / (h * e));
        out[5] += weight * (root / (h * e) * ((p * cn - 2 * r * e) * fr - (p + r) * sn * ft));
      }
    }
  }
  return out;
}

/** Fraction of the orbital period spent inside the eccentric-anomaly windows. */
export function windowTimeFraction(e: number, windows: readonly (readonly [number, number])[]): number {
  let sum = 0;
  for (const [lo, hi] of windows) sum += (hi - e * Math.sin(hi)) - (lo - e * Math.sin(lo));
  return sum / TAU;
}

/**
 * Sunlit eccentric-anomaly windows of one revolution, with a cylindrical shadow of radius
 * `bodyRadiusM` behind the central body. `sunUnit` is the unit vector from the body to the Sun in
 * the frame of the elements. Returns [[0, 2pi]] when the whole revolution is lit.
 */
export function sunlitWindows(a: number, e: number, i: number, raan: number, w: number, sunUnit: Vector3, bodyRadiusM: number): [number, number][] {
  const cO = Math.cos(raan), sO = Math.sin(raan), cw = Math.cos(w), sw = Math.sin(w), ci = Math.cos(i), si = Math.sin(i);
  const P: Vector3 = [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si];
  const Q: Vector3 = [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si];
  const b = Math.sqrt(1 - e * e);
  const sP = P[0] * sunUnit[0] + P[1] * sunUnit[1] + P[2] * sunUnit[2];
  const sQ = Q[0] * sunUnit[0] + Q[1] * sunUnit[1] + Q[2] * sunUnit[2];
  // Shadow function: positive when lit. r = a[(cosE - e) P + b sinE Q].
  const lit = (E: number): number => {
    const x = a * (Math.cos(E) - e);
    const y = a * b * Math.sin(E);
    const along = x * sP + y * sQ;
    if (along >= 0) return 1;
    const r2 = x * x + y * y;
    return Math.sqrt(Math.max(0, r2 - along * along)) - bodyRadiusM;
  };
  const N = 72;
  const values = Array.from({ length: N + 1 }, (_, k) => lit(k * TAU / N));
  const crossings: number[] = [];
  for (let k = 0; k < N; k++) {
    if ((values[k]! > 0) !== (values[k + 1]! > 0)) {
      let lo = k * TAU / N;
      let hi = (k + 1) * TAU / N;
      const loLit = values[k]! > 0;
      for (let it = 0; it < 40; it++) {
        const mid = (lo + hi) / 2;
        if ((lit(mid) > 0) === loLit) lo = mid; else hi = mid;
      }
      crossings.push((lo + hi) / 2);
    }
  }
  if (crossings.length === 0) return values[0]! > 0 ? [[0, TAU]] : [];
  // Build lit intervals from the crossings, starting at a crossing into sunlight.
  const out: [number, number][] = [];
  const startLit = values[0]! > 0;
  let cursor = 0;
  let inLit = startLit;
  for (const c of crossings) {
    if (inLit) out.push([cursor, c]);
    cursor = c;
    inLit = !inLit;
  }
  if (inLit) out.push([cursor, TAU]);
  return out.filter(([lo, hi]) => hi - lo > 1e-9);
}
