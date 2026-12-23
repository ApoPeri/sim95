// Lunar elevation, recovered from the slope map the Moon is already shaded with (LOLA slopes,
// moon-normal.jpg): the least-squares surface whose east and north slopes match the map, solved
// exactly on the sphere. A Fourier transform in longitude splits it into one tridiagonal system
// in latitude per wavenumber. Takes a few seconds, so it runs in a worker (lunar-relief-worker.ts).
import { MOON_RADIUS_M } from "../../core/environment/moon.ts";

export const RELIEF_WIDTH = 4096;
export const RELIEF_HEIGHT = 2048;
/** Heights the 16-bit range stands for, m above the mean sphere. */
export const RELIEF_MIN_M = -11_000, RELIEF_MAX_M = 11_000;

export class LunarRelief {
  /** Rows from north to south, columns from 180° W eastwards. */
  readonly heights: Uint16Array;
  readonly width: number;
  readonly height: number;
  constructor(heights: Uint16Array, width = RELIEF_WIDTH, height = RELIEF_HEIGHT) {
    this.heights = heights;
    this.width = width;
    this.height = height;
  }

  /** Height above the mean sphere, m, blended between grid points. */
  heightM(latitudeRad: number, longitudeRad: number): number {
    const { width, height } = this;
    const x = (((longitudeRad / (2 * Math.PI) + 0.5) * width - 0.5) % width + width) % width;
    const y = Math.min(height - 1.001, Math.max(0, (0.5 - latitudeRad / Math.PI) * height - 0.5));
    const column = Math.floor(x), row = Math.floor(y), u = x - column, v = y - row;
    const at = (c: number, r: number): number => this.heights[r * width + c % width]!;
    const value = (at(column, row) * (1 - u) + at(column + 1, row) * u) * (1 - v) + (at(column, row + 1) * (1 - u) + at(column + 1, row + 1) * u) * v;
    return RELIEF_MIN_M + value / 65535 * (RELIEF_MAX_M - RELIEF_MIN_M);
  }
}

/** Heights from an RGBA slope map (red east, green north, blue up), rows from north to south. */
export function solveRelief(rgba: Uint8ClampedArray, width: number, height: number): Uint16Array {
  const cos = Float64Array.from({ length: width / 2 }, (_, i) => Math.cos(2 * Math.PI * i / width));
  const sin = Float64Array.from({ length: width / 2 }, (_, i) => Math.sin(2 * Math.PI * i / width));
  /** In-place radix-2 transform of one row. */
  const fft = (re: Float64Array, im: Float64Array, inverse: boolean): void => {
    for (let i = 1, j = 0; i < width; i += 1) {
      let bit = width >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { const r = re[i]!, m = im[i]!; re[i] = re[j]!; im[i] = im[j]!; re[j] = r; im[j] = m; }
    }
    for (let size = 2; size <= width; size *= 2) {
      const half = size / 2, stride = width / size;
      for (let start = 0; start < width; start += size) for (let k = 0; k < half; k += 1) {
        const c = cos[k * stride]!, s = inverse ? sin[k * stride]! : -sin[k * stride]!, a = start + k, b = a + half;
        const x = re[b]! * c - im[b]! * s, y = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - x; im[b] = im[a]! - y; re[a]! += x; im[a]! += y;
      }
    }
  };
  const grid = (): Float64Array[] => Array.from({ length: height }, () => new Float64Array(width));
  const step = Math.PI / height, latitude = (row: number): number => Math.PI / 2 - (row + 0.5) * step;

  // Slopes, metres per metre: normal = (−dh/dE, −dh/dN, 1) / length.
  const east = grid(), north = grid(), eastIm = grid(), northIm = grid();
  for (let row = 0; row < height; row += 1) {
    let mean = 0;
    for (let column = 0; column < width; column += 1) {
      const at = (row * width + column) * 4, up = Math.max(0.2, rgba[at + 2]! / 127.5 - 1);
      east[row]![column] = -(rgba[at]! / 127.5 - 1) / up;
      north[row]![column] = -(rgba[at + 1]! / 127.5 - 1) / up;
      mean += east[row]![column]! / width;
    }
    for (let column = 0; column < width; column += 1) east[row]![column]! -= mean; // a closed circle climbs nowhere
    fft(east[row]!, eastIm[row]!, false);
    fft(north[row]!, northIm[row]!, false);
  }

  // Minimise ∫ |∇h − slope|² cosφ. Per wavenumber: −k²/cosφ·h + d/dφ(cosφ dh/dφ) = ik·east + d/dφ(cosφ north), all × R.
  const re = grid(), im = grid();
  const upper = new Float64Array(height), diagonal = new Float64Array(height), rightRe = new Float64Array(height), rightIm = new Float64Array(height);
  for (let k = 0; k < width; k += 1) {
    const wave = k <= width / 2 ? k : k - width, slope = Math.sin(wave * step) / step; // the map took central differences
    for (let row = 0; row < height; row += 1) {
      const c = Math.cos(latitude(row));
      const above = row > 0 ? Math.cos(latitude(row) + step / 2) : 0, below = row < height - 1 ? Math.cos(latitude(row) - step / 2) : 0;
      // 8-bit slopes drift over long distances, so relief wider than about 1,000 km is damped out. The
      // extra k² term fixes the checkerboard mode, which central differences cannot see.
      diagonal[row] = -(above + below) / step ** 2 - slope * slope / c - (wave * wave - slope * slope) * 0.25 / c - 120 * c;
      upper[row] = below / step ** 2;
      const climb = (part: readonly Float64Array[]): number => ((row > 0 ? above * (part[row - 1]![k]! + part[row]![k]!) / 2 : 0) - (row < height - 1 ? below * (part[row]![k]! + part[row + 1]![k]!) / 2 : 0)) / step;
      rightRe[row] = MOON_RADIUS_M * (-slope * eastIm[row]![k]! + climb(north));
      rightIm[row] = MOON_RADIUS_M * (slope * east[row]![k]! + climb(northIm));
    }
    // Thomas algorithm; the matrix is symmetric, so a row's lower entry is the last row's upper.
    for (let row = 1; row < height; row += 1) {
      const factor = upper[row - 1]! / diagonal[row - 1]!;
      diagonal[row]! -= factor * upper[row - 1]!;
      rightRe[row]! -= factor * rightRe[row - 1]!;
      rightIm[row]! -= factor * rightIm[row - 1]!;
    }
    let x = 0, y = 0;
    for (let row = height - 1; row >= 0; row -= 1) {
      const next = row < height - 1 ? upper[row]! : 0;
      x = (rightRe[row]! - next * x) / diagonal[row]!;
      y = (rightIm[row]! - next * y) / diagonal[row]!;
      re[row]![k] = x;
      im[row]![k] = y;
    }
  }
  let sum = 0, weight = 0;
  for (let row = 0; row < height; row += 1) {
    fft(re[row]!, im[row]!, true);
    const c = Math.cos(latitude(row));
    for (let column = 0; column < width; column += 1) { re[row]![column]! /= width; sum += re[row]![column]! * c; weight += c; }
  }
  const heights = new Uint16Array(width * height), mean = sum / weight;
  for (let row = 0; row < height; row += 1) for (let column = 0; column < width; column += 1) {
    const share = (re[row]![column]! - mean - RELIEF_MIN_M) / (RELIEF_MAX_M - RELIEF_MIN_M);
    heights[row * width + column] = Math.round(Math.min(1, Math.max(0, share)) * 65535);
  }
  return heights;
}
