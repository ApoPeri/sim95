/**
 * Runge-Kutta-Fehlberg 7(8) embedded pair (E. Fehlberg, NASA TR R-287, 1968):
 * 13 stages, advancing with the 8th-order solution (local extrapolation) and
 * using the 7th/8th-order difference as the error estimate. Coefficients are
 * the exact rationals from the report; tests check every row sum and the
 * observed order of convergence.
 */

export const RKF78_C: readonly number[] = [0, 2 / 27, 1 / 9, 1 / 6, 5 / 12, 1 / 2, 5 / 6, 1 / 6, 2 / 3, 1 / 3, 1, 0, 1];

export const RKF78_A: readonly (readonly number[])[] = [
  [],
  [2 / 27],
  [1 / 36, 1 / 12],
  [1 / 24, 0, 1 / 8],
  [5 / 12, 0, -25 / 16, 25 / 16],
  [1 / 20, 0, 0, 1 / 4, 1 / 5],
  [-25 / 108, 0, 0, 125 / 108, -65 / 27, 125 / 54],
  [31 / 300, 0, 0, 0, 61 / 225, -2 / 9, 13 / 900],
  [2, 0, 0, -53 / 6, 704 / 45, -107 / 9, 67 / 90, 3],
  [-91 / 108, 0, 0, 23 / 108, -976 / 135, 311 / 54, -19 / 60, 17 / 6, -1 / 12],
  [2383 / 4100, 0, 0, -341 / 164, 4496 / 1025, -301 / 82, 2133 / 4100, 45 / 82, 45 / 164, 18 / 41],
  [3 / 205, 0, 0, 0, 0, -6 / 41, -3 / 205, -3 / 41, 3 / 41, 6 / 41, 0],
  [-1777 / 4100, 0, 0, -341 / 164, 4496 / 1025, -289 / 82, 2193 / 4100, 51 / 82, 33 / 164, 12 / 41, 0, 1],
];

/** 8th-order weights. */
export const RKF78_B8: readonly number[] = [0, 0, 0, 0, 0, 34 / 105, 9 / 35, 9 / 35, 9 / 280, 9 / 280, 0, 41 / 840, 41 / 840];
/** 7th-order weights. */
export const RKF78_B7: readonly number[] = [41 / 840, 0, 0, 0, 0, 34 / 105, 9 / 35, 9 / 35, 9 / 280, 9 / 280, 41 / 840, 0, 0];

export type Derivative = (t: number, y: Float64Array, out: Float64Array) => void;

export interface Rkf78Workspace {
  readonly k: Float64Array[];
  readonly stage: Float64Array;
}

export function createRkf78Workspace(size: number): Rkf78Workspace {
  return { k: Array.from({ length: 13 }, () => new Float64Array(size)), stage: new Float64Array(size) };
}

/**
 * One RKF7(8) step of size h from (t, y). `k0` must already hold f(t, y)
 * (it is reused as stage 1, and as the node acceleration by callers).
 * Writes the 8th-order result into yOut and the error estimate into errOut.
 */
export function rkf78Step(f: Derivative, t: number, y: Float64Array, h: number, k0: Float64Array, work: Rkf78Workspace, yOut: Float64Array, errOut: Float64Array): void {
  const { k, stage } = work;
  const n = y.length;
  k[0]!.set(k0);
  for (let s = 1; s < 13; s++) {
    const row = RKF78_A[s]!;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < s; j++) {
        const a = row[j]!;
        if (a !== 0) sum += a * k[j]![i]!;
      }
      stage[i] = y[i]! + h * sum;
    }
    f(t + RKF78_C[s]! * h, stage, k[s]!);
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let s = 0; s < 13; s++) {
      const b = RKF78_B8[s]!;
      if (b !== 0) sum += b * k[s]![i]!;
    }
    yOut[i] = y[i]! + h * sum;
    // b7 − b8 = 41/840 (k1 + k11 − k12 − k13)
    errOut[i] = h * (41 / 840) * (k[0]![i]! + k[10]![i]! - k[11]![i]! - k[12]![i]!);
  }
}
