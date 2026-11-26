import type { GravityFieldCoefficients } from "./egm96.ts";
import type { Vector3 } from "../types.ts";

/**
 * Spherical-harmonic gravity in the Earth-fixed frame using the Cunningham
 * V/W recursion (Montenbruck & Gill, Satellite Orbits, 2000, sec. 3.2.4).
 * Coefficients are unnormalized once per field and degree/order limit.
 */
export interface PreparedGravityField {
  readonly gmM3S2: number;
  readonly radiusM: number;
  readonly degree: number;
  readonly order: number;
  /** Unnormalized C[n][m], S[n][m] for n ≤ degree, m ≤ min(n, order). */
  readonly c: readonly Float64Array[];
  readonly s: readonly Float64Array[];
  /** V/W scratch sized (degree + 2) × (degree + 2). */
  readonly v: Float64Array[];
  readonly w: Float64Array[];
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let k = 2; k <= n; k++) sum += Math.log(k);
  return sum;
}

/** Ratio between unnormalized and fully normalized coefficients: C̄ = C / N. */
export function normalizationFactor(n: number, m: number): number {
  const delta = m === 0 ? 1 : 2;
  return Math.sqrt(delta * (2 * n + 1) * Math.exp(logFactorial(n - m) - logFactorial(n + m)));
}

export function prepareGravityField(field: GravityFieldCoefficients, degree: number, order: number): PreparedGravityField {
  if (!Number.isInteger(degree) || degree < 0 || degree > field.maxDegree) throw new RangeError(`Gravity degree must be an integer from 0 to ${field.maxDegree}`);
  if (!Number.isInteger(order) || order < 0 || order > degree) throw new RangeError("Gravity order must be an integer from 0 to the degree");
  const c: Float64Array[] = [];
  const s: Float64Array[] = [];
  for (let n = 0; n <= degree; n++) {
    c.push(new Float64Array(n + 1));
    s.push(new Float64Array(n + 1));
    for (let m = 0; m <= Math.min(n, order); m++) {
      const index = (n * (n + 1)) / 2 + m;
      const factor = normalizationFactor(n, m);
      c[n]![m] = field.normalizedC[index]! * factor;
      s[n]![m] = field.normalizedS[index]! * factor;
    }
  }
  const size = degree + 2;
  const v = Array.from({ length: size + 1 }, () => new Float64Array(size + 1));
  const w = Array.from({ length: size + 1 }, () => new Float64Array(size + 1));
  return { gmM3S2: field.gmM3S2, radiusM: field.radiusM, degree, order, c, s, v, w };
}

/** Gravitational acceleration (m/s², Earth-fixed) including the central term. */
export function gravityAccelerationEcef(field: PreparedGravityField, positionM: Vector3): Vector3 {
  const [x, y, z] = positionM;
  const r2 = x * x + y * y + z * z;
  const R = field.radiusM;
  const rho = R * R / r2;
  const x0 = R * x / r2;
  const y0 = R * y / r2;
  const z0 = R * z / r2;
  const nMax = field.degree + 1;
  const mMax = Math.min(field.order + 1, nMax);
  const { v, w } = field;

  // Zonal column m = 0, then sectoral seeds and tesseral columns.
  v[0]![0] = R / Math.sqrt(r2);
  w[0]![0] = 0;
  v[1]![0] = z0 * v[0]![0]!;
  w[1]![0] = 0;
  for (let n = 2; n <= nMax; n++) {
    v[n]![0] = ((2 * n - 1) * z0 * v[n - 1]![0]! - (n - 1) * rho * v[n - 2]![0]!) / n;
    w[n]![0] = 0;
  }
  for (let m = 1; m <= mMax; m++) {
    const vPrev = v[m - 1]![m - 1]!;
    const wPrev = w[m - 1]![m - 1]!;
    v[m]![m] = (2 * m - 1) * (x0 * vPrev - y0 * wPrev);
    w[m]![m] = (2 * m - 1) * (x0 * wPrev + y0 * vPrev);
    if (m < nMax) {
      v[m + 1]![m] = (2 * m + 1) * z0 * v[m]![m]!;
      w[m + 1]![m] = (2 * m + 1) * z0 * w[m]![m]!;
    }
    for (let n = m + 2; n <= nMax; n++) {
      v[n]![m] = ((2 * n - 1) * z0 * v[n - 1]![m]! - (n + m - 1) * rho * v[n - 2]![m]!) / (n - m);
      w[n]![m] = ((2 * n - 1) * z0 * w[n - 1]![m]! - (n + m - 1) * rho * w[n - 2]![m]!) / (n - m);
    }
  }

  let ax = 0;
  let ay = 0;
  let az = 0;
  for (let n = 0; n <= field.degree; n++) {
    const cRow = field.c[n]!;
    const sRow = field.s[n]!;
    const vn = v[n + 1]!;
    const wn = w[n + 1]!;
    const c0 = cRow[0]!;
    ax -= c0 * vn[1]!;
    ay -= c0 * wn[1]!;
    az += (n + 1) * (-c0 * vn[0]!);
    for (let m = 1; m <= Math.min(n, field.order); m++) {
      const cnm = cRow[m]!;
      const snm = sRow[m]!;
      const fac = 0.5 * (n - m + 1) * (n - m + 2);
      ax += 0.5 * (-cnm * vn[m + 1]! - snm * wn[m + 1]!) + fac * (cnm * vn[m - 1]! + snm * wn[m - 1]!);
      ay += 0.5 * (-cnm * wn[m + 1]! + snm * vn[m + 1]!) + fac * (-cnm * wn[m - 1]! + snm * vn[m - 1]!);
      az += (n - m + 1) * (-cnm * vn[m]! - snm * wn[m]!);
    }
  }
  const scale = field.gmM3S2 / (R * R);
  return [ax * scale, ay * scale, az * scale];
}
