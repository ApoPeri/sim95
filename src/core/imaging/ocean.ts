import { inRange } from "../validation.ts";
import { fbm, MATERIAL, valueNoise, type SceneObject, type SyntheticScene } from "./scene.ts";

/**
 * Sea surface for the imaging simulators: wind waves, ship wakes and foam.
 *
 * The wave spectrum and the ship-wave solver are ported to TypeScript from Truth Tracks
 * (https://github.com/noiseinspacechannel/Truth-Tracks, `TruthOceanSpectrum.h` and
 * `tools/ocean_mesh/wake_fft.py`), Copyright (c) 2026 The Truth Tracks authors, MIT License;
 * the licence text is in docs/third-party-notices.md. Changes here: typed-array FFTs that
 * carry two real fields at a time, a short-wave cut-off at the image's own resolution, and a
 * fuller hull form.
 *
 * Wind waves are a linear deep-water JONSWAP sea with cos² spreading, summed from four
 * periodic tiles whose incommensurate sizes hide the repeat. A wake is the steady linear
 * wave field of a moving pressure patch with the hull's displacement, so the 19.5° Kelvin
 * wedge and the transverse waves come out of the dispersion relation. Foam, the turbulent
 * wake and whitecap placement are appearance models, not hydrodynamics. Shallow water,
 * breaking, currents, and reflection from banks are left out.
 */

const GRAVITY = 9.80665;

// --- FFT -----------------------------------------------------------------------------------

/** In-place radix-2 complex FFT of `n` points at `offset` with `stride`. `sign` is −1 forward, +1 inverse (unnormalised). */
class Fft {
  private readonly reverse: Uint32Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly lineRe: Float64Array;
  private readonly lineIm: Float64Array;
  readonly n: number;

  constructor(n: number) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new RangeError("FFT size must be a power of two");
    this.n = n;
    this.reverse = new Uint32Array(n);
    for (let i = 1; i < n; i += 1) this.reverse[i] = (this.reverse[i >> 1]! >> 1) | ((i & 1) ? n >> 1 : 0);
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i += 1) { this.cos[i] = Math.cos(2 * Math.PI * i / n); this.sin[i] = Math.sin(2 * Math.PI * i / n); }
    this.lineRe = new Float64Array(n);
    this.lineIm = new Float64Array(n);
  }

  private line(re: Float64Array, im: Float64Array, offset: number, stride: number, sign: number): void {
    const { n, reverse, cos, sin, lineRe, lineIm } = this;
    for (let i = 0; i < n; i += 1) { const from = offset + reverse[i]! * stride; lineRe[i] = re[from]!; lineIm[i] = im[from]!; }
    for (let half = 1; half < n; half *= 2) {
      const step = n / (2 * half);
      for (let start = 0; start < n; start += 2 * half) {
        for (let j = 0; j < half; j += 1) {
          const wr = cos[j * step]!, wi = sign * sin[j * step]!;
          const a = start + j, b = a + half;
          const br = lineRe[b]! * wr - lineIm[b]! * wi, bi = lineRe[b]! * wi + lineIm[b]! * wr;
          lineRe[b] = lineRe[a]! - br; lineIm[b] = lineIm[a]! - bi;
          lineRe[a] = lineRe[a]! + br; lineIm[a] = lineIm[a]! + bi;
        }
      }
    }
    for (let i = 0; i < n; i += 1) { const to = offset + i * stride; re[to] = lineRe[i]!; im[to] = lineIm[i]!; }
  }

  transform2d(re: Float64Array, im: Float64Array, sign: -1 | 1): void {
    for (let row = 0; row < this.n; row += 1) this.line(re, im, row * this.n, 1, sign);
    for (let col = 0; col < this.n; col += 1) this.line(re, im, col, this.n, sign);
  }
}

// --- Wind waves ----------------------------------------------------------------------------

/** Tile sizes, m. */
const CASCADE_LENGTHS_M = [47.3, 211.7, 947.9, 4273.1] as const;
const CASCADE_GRID = 128;

export interface Swell { /** Significant height, m. */ readonly heightM: number; readonly wavelengthM: number; readonly fromRad: number }
/** Spread of a swell's wavelengths, as a logarithm, and of its directions, rad. */
const SWELL_SPREAD = 0.16, SWELL_FAN_RAD = 0.17;

export interface SeaStateOptions {
  /** Wind speed at 10 m, m/s. */
  readonly windSpeedMS: number;
  /** Direction the wind blows from, clockwise from north. */
  readonly windFromRad: number;
  /** Distance of open water upwind, m. */
  readonly fetchM: number;
  readonly seed: number;
  /** Time, s: the waves travel. */
  readonly timeS?: number;
  /** Waves shorter than this are left to the unresolved slope variance, m. */
  readonly minWavelengthM?: number;
  /** Long waves from a storm far off, with a direction of their own. */
  readonly swell?: Swell;
}

export interface SeaState {
  /** Significant wave height of the whole spectrum the tiles carry, m. */
  readonly significantHeightM: number;
  readonly peakWavelengthM: number;
  /** Mean-square slope carried by the tiles. */
  readonly slopeVariance: number;
  /** Per tile: height, east slope, north slope. */
  readonly tiles: readonly { readonly lengthM: number; readonly height: Float32Array; readonly slopeE: Float32Array; readonly slopeN: Float32Array }[];
}

function hash(value: number): number {
  value >>>= 0;
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}
const uniform = (key: number): number => (hash(key) + 0.5) / 4294967296;

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function cascadeWindow(k: number, lengthM: number): number {
  const lo = 4 * Math.PI / lengthM, hi = 2 * Math.PI * (CASCADE_GRID / 4) / lengthM;
  if (k <= lo || k >= hi) return 0;
  const x = Math.log(k), a = Math.log(lo), b = Math.log(hi), width = 0.15 * (b - a);
  return smooth(a, a + width, x) * (1 - smooth(b - width, b, x));
}

/** Peak angular frequency, Phillips level and peak enhancement of a fetch-limited sea. */
export function jonswapPeak(windSpeedMS: number, fetchM: number): { omega: number; alpha: number; gamma: number } {
  const omega = 22 * Math.cbrt(GRAVITY ** 2 / (windSpeedMS * fetchM));
  const fullyDeveloped = 0.13 * 2 * Math.PI * GRAVITY / windSpeedMS;
  if (omega < fullyDeveloped) return { omega: fullyDeveloped, alpha: 0.0081, gamma: 1 };
  return { omega, alpha: 0.076 * (windSpeedMS ** 2 / (fetchM * GRAVITY)) ** 0.22, gamma: 3.3 };
}

/** A realisation of a wind sea on periodic tiles. */
export function seaState(options: SeaStateOptions): SeaState {
  inRange(options.windSpeedMS, 0, 60, "windSpeedMS");
  inRange(options.fetchM, 100, 1e6, "fetchM");
  const wind = Math.min(35, options.windSpeedMS), time = options.timeS ?? 0;
  if (wind < 0.25) return { significantHeightM: 0, peakWavelengthM: 0, slopeVariance: 0, tiles: [] };
  const peak = jonswapPeak(wind, options.fetchM);
  // Direction the waves travel, counter-clockwise from east.
  const travel = -Math.PI / 2 - options.windFromRad;
  const windE = Math.cos(travel), windN = Math.sin(travel);
  const kMax = 2 * Math.PI / Math.max(0.1, options.minWavelengthM ?? 0.1), { swell } = options, swellTravel = swell ? -Math.PI / 2 - swell.fromRad : 0;
  const n = CASCADE_GRID, fft = new Fft(n);
  let variance = 0, slopeVariance = 0;
  const tiles = CASCADE_LENGTHS_M.map((lengthM, cascade) => {
    const dk = 2 * Math.PI / lengthM;
    const h0Re = new Float64Array(n * n), h0Im = new Float64Array(n * n);
    let any = false;
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        if (x === n / 2 || y === n / 2) continue;
        const kx = (x < n / 2 ? x : x - n) * dk, ky = (y < n / 2 ? y : y - n) * dk;
        const k = Math.hypot(kx, ky);
        if (k === 0 || k > kMax) continue;
        const cosine = (kx * windE + ky * windN) / k;
        const window = cascadeWindow(k, lengthM);
        if (window === 0 || cosine <= 0 && !swell) continue;
        let windows = 0;
        for (const other of CASCADE_LENGTHS_M) windows += cascadeWindow(k, other);
        const omega = Math.sqrt(GRAVITY * k);
        const sigma = omega <= peak.omega ? 0.07 : 0.09;
        const enhancement = peak.gamma ** Math.exp(-0.5 * ((omega - peak.omega) / (sigma * peak.omega)) ** 2);
        const density = peak.alpha * GRAVITY ** 2 / omega ** 5 * Math.exp(-1.25 * (peak.omega / omega) ** 4) * enhancement;
        let energy = cosine <= 0 ? 0 : density * 2 / Math.PI * cosine * cosine * GRAVITY / (2 * omega * k) * dk * dk * window / windows;
        if (swell) {
          const off = Math.atan2(ky, kx) - swellTravel, turn = Math.atan2(Math.sin(off), Math.cos(off)) / SWELL_FAN_RAD, long = Math.log(k * swell.wavelengthM / (2 * Math.PI)) / SWELL_SPREAD;
          energy += (swell.heightM / 4) ** 2 * Math.exp(-0.5 * (long * long + turn * turn)) / (2 * Math.PI * SWELL_SPREAD * SWELL_FAN_RAD * k * k) * dk * dk * window / windows;
        }
        if (energy === 0) continue;
        const key = options.seed ^ hash(Math.imul(cascade, 0xa511e9b3) + y * n + x);
        const radius = Math.sqrt(-2 * Math.log(uniform(key))) * Math.sqrt(energy / 4), angle = 2 * Math.PI * uniform(key ^ 0x9e3779b9);
        h0Re[y * n + x] = radius * Math.cos(angle); h0Im[y * n + x] = radius * Math.sin(angle);
        variance += energy; slopeVariance += energy * k * k;
        any = true;
      }
    }
    const height = new Float32Array(n * n), slopeE = new Float32Array(n * n), slopeN = new Float32Array(n * n);
    if (!any) return { lengthM, height, slopeE, slopeN };
    // Two transforms carry three real fields: height alone, and slopeE + i·slopeN.
    const aRe = new Float64Array(n * n), aIm = new Float64Array(n * n), bRe = new Float64Array(n * n), bIm = new Float64Array(n * n);
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        const index = y * n + x, opposite = ((n - y) % n) * n + (n - x) % n;
        const kx = (x < n / 2 ? x : x - n) * dk, ky = (y < n / 2 ? y : y - n) * dk;
        const phase = Math.sqrt(GRAVITY * Math.hypot(kx, ky)) * time;
        const c = Math.cos(phase), s = -Math.sin(phase);
        // H = h0(k) e^{-iωt} + conj(h0(-k)) e^{+iωt}
        const re = h0Re[index]! * c - h0Im[index]! * s + h0Re[opposite]! * c - h0Im[opposite]! * s;
        const im = h0Re[index]! * s + h0Im[index]! * c - h0Re[opposite]! * s - h0Im[opposite]! * c;
        aRe[index] = re; aIm[index] = im;
        // i·kx·H + i·(i·ky·H) = (−kx·Im − ky·Re) + i(kx·Re − ky·Im)
        bRe[index] = -kx * im - ky * re; bIm[index] = kx * re - ky * im;
      }
    }
    fft.transform2d(aRe, aIm, 1);
    fft.transform2d(bRe, bIm, 1);
    for (let index = 0; index < n * n; index += 1) { height[index] = aRe[index]!; slopeE[index] = bRe[index]!; slopeN[index] = bIm[index]!; }
    return { lengthM, height, slopeE, slopeN };
  });
  return { significantHeightM: 4 * Math.sqrt(variance), peakWavelengthM: 2 * Math.PI * GRAVITY / peak.omega ** 2, slopeVariance, tiles };
}

// --- Ship wakes ----------------------------------------------------------------------------

export interface ShipWakeOptions {
  readonly lengthM: number;
  readonly beamM: number;
  readonly draftM: number;
  readonly speedMS: number;
  /** Side of the square solution, m. */
  readonly extentM: number;
  /** Grid points per side, a power of two. */
  readonly grid?: number;
}

export interface ShipWake {
  readonly grid: number;
  readonly cellM: number;
  /** Elevation, m, and its slopes along and to the left of the ship's heading. Row by across (starboard to port), column by along (astern to ahead). */
  readonly height: Float32Array;
  readonly slopeAlong: Float32Array;
  readonly slopePort: Float32Array;
  /** Column of the ship's centre. */
  readonly centreColumn: number;
}

const wakeCache = new Map<string, ShipWake>();

/** Steady linear waves of a ship at constant speed in deep water (moving pressure patch). */
export function shipWake(options: ShipWakeOptions): ShipWake {
  const n = options.grid ?? 512;
  const key = [options.lengthM, options.beamM, options.draftM, options.speedMS, options.extentM, n].join("|");
  const cached = wakeCache.get(key);
  if (cached) return cached;
  const cell = options.extentM / n, area = cell * cell;
  const U = Math.max(0.1, options.speedMS);
  const centreColumn = Math.round(n * 0.78);
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  // Local draft: full amidships, tapering over the entrance and run, scaled to a block coefficient of 0.7.
  const taper = Math.min(options.lengthM / 2, 1.6 * options.beamM);
  let sum = 0;
  for (let y = 0; y < n; y += 1) {
    const across = Math.abs((y - n / 2) * cell) / options.beamM;
    if (across >= 0.5) continue;
    for (let x = 0; x < n; x += 1) {
      const end = options.lengthM / 2 - Math.abs((x - centreColumn) * cell);
      if (end <= 0) continue;
      const value = Math.cos(Math.PI * across) ** 2 * Math.sin(Math.PI / 2 * Math.min(1, end / taper)) ** 2;
      re[y * n + x] = value; sum += value;
    }
  }
  const scale = sum > 0 ? 0.7 * options.lengthM * options.beamM * options.draftM / (sum * area) : 0;
  for (let index = 0; index < n * n; index += 1) re[index]! *= scale;
  const fft = new Fft(n);
  fft.transform2d(re, im, -1);
  const damping = 0.05 * GRAVITY / U, dk = 2 * Math.PI / options.extentM;
  const sRe = new Float64Array(n * n), sIm = new Float64Array(n * n);
  // Waves shorter than four cells are not represented.
  const cutoff = 2 * Math.PI / (4 * cell);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const index = y * n + x;
      const kx = (x < n / 2 ? x : x - n) * dk, ky = (y < n / 2 ? y : y - n) * dk, k = Math.hypot(kx, ky);
      if (k === 0 || x === n / 2 || y === n / 2) { re[index] = 0; im[index] = 0; continue; }
      const dr = GRAVITY * k - U * U * kx * kx, di = -damping * U * kx, d2 = dr * dr + di * di;
      const gain = -k * GRAVITY / d2 * Math.exp(-((k / cutoff) ** 4)) / (n * n);
      const zr = gain * (re[index]! * dr + im[index]! * di), zi = gain * (im[index]! * dr - re[index]! * di);
      re[index] = zr; im[index] = zi;
      sRe[index] = -kx * zi - ky * zr; sIm[index] = kx * zr - ky * zi;
    }
  }
  fft.transform2d(re, im, 1);
  fft.transform2d(sRe, sIm, 1);
  const wake: ShipWake = { grid: n, cellM: cell, centreColumn, height: Float32Array.from(re), slopeAlong: Float32Array.from(sRe), slopePort: Float32Array.from(sIm) };
  // A handful of ships at a time; the solution does not depend on the clock.
  if (wakeCache.size >= 12) wakeCache.clear();
  wakeCache.set(key, wake);
  return wake;
}

// --- The water in a scene ------------------------------------------------------------------

export interface WaterOptions {
  readonly windSpeedMS: number;
  readonly windFromRad?: number | undefined;
  readonly fetchM?: number | undefined;
  readonly timeS?: number | undefined;
}

/** Slopes and foam per scene cell (zero away from water). */
export interface WaterField {
  readonly slopeE: Float32Array;
  readonly slopeN: Float32Array;
  /** Fraction of the cell under foam, 0–1. */
  readonly foam: Float32Array;
  /** Roughness of the unresolved short waves relative to the open sea, 0–1: under 1 where a ship has smoothed them. */
  readonly roughness: Float32Array;
  /** Mean-square slope of the waves the grid resolves. */
  readonly resolvedSlopeVariance: number;
  readonly significantHeightM: number;
}

export const DEFAULT_WIND_FROM_RAD = 300 * Math.PI / 180;
/** Open water upwind for each kind of scene, m. */
const DEFAULT_FETCH_M: Readonly<Record<SyntheticScene["kind"], number>> = { canal: 1500, port: 12_000, urban: 300, rural: 300, map: 3000 };
/** Steepest slope a linear wave is drawn with. */
const MAX_WAKE_SLOPE = 0.3;

const fieldCache = new WeakMap<SyntheticScene, { key: string; field: WaterField | null }>();

/** Waves, wakes and foam on a scene's water at a time, or null when it has none. */
export function waterField(scene: SyntheticScene, options: WaterOptions): WaterField | null {
  const windFromRad = options.windFromRad ?? DEFAULT_WIND_FROM_RAD, fetchM = options.fetchM ?? DEFAULT_FETCH_M[scene.kind], timeS = options.timeS ?? 0;
  const key = [options.windSpeedMS, windFromRad, fetchM, timeS].join("|");
  const cached = fieldCache.get(scene);
  if (cached?.key === key) return cached.field;
  const field = scene.material.includes(MATERIAL.water) ? buildWaterField(scene, options.windSpeedMS, windFromRad, fetchM, timeS) : null;
  fieldCache.set(scene, { key, field });
  return field;
}

/** Open sea: wind that has blown over it for so far, and the swell that is nearly always there. */
const OPEN_FETCH_M = 250_000, SWELL_HEIGHT_M = 1.5, SWELL_WAVELENGTH_M = 135, SWELL_OFF_WIND_RAD = -0.9;
/** The pieces of a picture share a sea: the last few are kept. */
const seas = new Map<string, SeaState>();

function sharedSea(options: SeaStateOptions): SeaState {
  const key = JSON.stringify(options), known = seas.get(key);
  if (known) return known;
  const made = seaState(options);
  if (seas.size >= 6) seas.delete(seas.keys().next().value!);
  seas.set(key, made);
  return made;
}

function buildWaterField(scene: SyntheticScene, windSpeedMS: number, windFromRad: number, fetchM: number, timeS: number): WaterField {
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, grid = CASCADE_GRID, { openSea } = scene;
  let openSum = 0, waterCells = 0, sheltered = false;
  for (let index = 0; index < n * n; index += 1) if (scene.material[index] === MATERIAL.water) { const open = openSea?.[index] ?? 0; openSum += open; waterCells += 1; if (open < 1) sheltered = true; }
  const common = { windSpeedMS, windFromRad, seed: scene.seed * 7919 + 5, timeS, minWavelengthM: 3 * cell }, openShare = openSum / Math.max(1, waterCells);
  const near = sheltered ? sharedSea({ ...common, fetchM }) : null, far = openSum > 0 ? sharedSea({ ...common, fetchM: Math.max(fetchM, OPEN_FETCH_M), swell: { heightM: SWELL_HEIGHT_M, wavelengthM: SWELL_WAVELENGTH_M, fromRad: windFromRad + SWELL_OFF_WIND_RAD } }) : null;
  const slopeE = new Float32Array(n * n), slopeN = new Float32Array(n * n), foam = new Float32Array(n * n), roughness = new Float32Array(n * n).fill(1);
  // Whitecap cover (Monahan & O'Muircheartaigh 1980), placed on the highest, steepest crests. A light breeze breaks hardly any.
  const whitecaps = Math.min(0.2, 3.84e-6 * windSpeedMS ** 3.41) * smooth(4, 8, windSpeedMS);
  const breaking = whitecaps > 2e-4 ? new Float32Array(n * n).fill(-1e9) : null;
  const downE = -Math.sin(windFromRad), downN = -Math.cos(windFromRad);
  const [anchorE, anchorN] = scene.anchorM ?? [0, 0];
  const layers = ([[near, false], [far, true]] as const).flatMap(([sea, open]) => sea ? sea.tiles.filter(tile => tile.slopeE.some(value => value !== 0)).map(tile => ({ tile, open, crest: Math.max(0.02, sea.significantHeightM / 4) })) : []);
  for (let iy = 0; iy < n; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix;
      if (scene.material[index] !== MATERIAL.water) continue;
      const e = (ix + 0.5) * cell - half + anchorE, nn = (iy + 0.5) * cell - half + anchorN, open = openSea?.[index] ?? 0;
      let height = 0, sE = 0, sN = 0;
      for (const { tile, open: far, crest } of layers) {
        const share = far ? open : 1 - open;
        if (share === 0) continue;
        const gx = e / tile.lengthM * grid, gy = nn / tile.lengthM * grid;
        const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, mask = grid - 1;
        const a = (y0 & mask) * grid + (x0 & mask), b = (y0 & mask) * grid + ((x0 + 1) & mask);
        const c = ((y0 + 1) & mask) * grid + (x0 & mask), d = ((y0 + 1) & mask) * grid + ((x0 + 1) & mask);
        const wa = share * (1 - fx) * (1 - fy), wb = share * fx * (1 - fy), wc = share * (1 - fx) * fy, wd = share * fx * fy;
        height += (wa * tile.height[a]! + wb * tile.height[b]! + wc * tile.height[c]! + wd * tile.height[d]!) / crest;
        sE += wa * tile.slopeE[a]! + wb * tile.slopeE[b]! + wc * tile.slopeE[c]! + wd * tile.slopeE[d]!;
        sN += wa * tile.slopeN[a]! + wb * tile.slopeN[b]! + wc * tile.slopeN[c]! + wd * tile.slopeN[d]!;
      }
      slopeE[index] = sE; slopeN[index] = sN;
      const down = e * downE + nn * downN, across = e * downN - nn * downE;
      // Gusts: patches of rougher and smoother water some tens of metres across, and out at sea long streaks down the wind.
      const patch = open < 1 ? 0.7 + 0.6 * fbm(e, nn, 130, scene.seed + 61, 3) : 1, streaks = open > 0 ? 0.76 + 0.3 * fbm(down / 5, across, 90, scene.seed + 66, 3) + 0.18 * fbm(down / 2, across, 1400, scene.seed + 67, 2) : 1;
      roughness[index] = patch + (streaks - patch) * open;
      if (breaking) {
        // A breaker is a short length of crest, across the wind, and they come in groups.
        const line = valueNoise(down / 3.2, across / 9, scene.seed + 62), group = valueNoise(down / 60, across / 38, scene.seed + 68);
        breaking[index] = 0.45 * line + 0.22 * height + 0.13 * group + 0.3 * valueNoise(e / 1.7, nn / 1.7, scene.seed + 65);
      }
    }
  }
  if (breaking) {
    // The highest share of the water breaks, so the cover is right whatever the sea looks like.
    const sample: number[] = [];
    for (let index = 0; index < breaking.length; index += 7) if (breaking[index]! > -1e8) sample.push(breaking[index]!);
    sample.sort((a, b) => a - b);
    const at = (share: number) => sample[Math.min(sample.length - 1, Math.max(0, Math.floor((1 - share) * sample.length)))] ?? Infinity;
    // Cells larger than a breaker are only partly under it: more of them, and none of them white.
    const part = Math.min(1, 2.2 / cell), start = at(Math.min(0.5, 2.2 * whitecaps / part)), full = Math.max(start + 1e-3, at(0.25 * whitecaps / part));
    for (let index = 0; index < breaking.length; index += 1) if (breaking[index]! > start) foam[index] = 0.8 * part * smooth(start, full, breaking[index]!);
  }
  for (const object of scene.objects) if (object.kind === "ship" && (object.speedMS ?? 0) > 0.5) addWake(scene, object, slopeE, slopeN, foam, roughness);
  const mean = (of: (sea: SeaState) => number) => (near ? of(near) * (far ? 1 - openShare : 1) : 0) + (far ? of(far) * (near ? openShare : 1) : 0);
  return { slopeE, slopeN, foam, roughness, resolvedSlopeVariance: mean(sea => sea.slopeVariance), significantHeightM: mean(sea => sea.significantHeightM) };
}

function addWake(scene: SyntheticScene, ship: SceneObject, slopeE: Float32Array, slopeN: Float32Array, foam: Float32Array, roughness: Float32Array): void {
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, speed = ship.speedMS!;
  // Far enough that the wake leaves the patch before the periodic solution wraps round.
  const wake = shipWake({ lengthM: ship.lengthM, beamM: ship.widthM, draftM: ship.draftM ?? 0.3 * ship.widthM, speedMS: speed, extentM: Math.min(1400, Math.max(300, scene.sizeM * 1.2, ship.lengthM * 2.5)) });
  const sinH = Math.sin(ship.headingRad), cosH = Math.cos(ship.headingRad), m = wake.grid;
  for (let iy = 0; iy < n; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix;
      if (scene.material[index] !== MATERIAL.water) continue;
      const de = (ix + 0.5) * cell - half - ship.eastM, dn = (iy + 0.5) * cell - half - ship.northM;
      const along = de * sinH + dn * cosH, port = dn * sinH - de * cosH;
      const gx = along / wake.cellM + wake.centreColumn, gy = port / wake.cellM + m / 2;
      if (gx >= 1 && gy >= 1 && gx < m - 2 && gy < m - 2) {
        const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, at = y0 * m + x0;
        const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
        // Fade toward the solution's edge, where the periodic images would show.
        const fade = smooth(0, m * 0.12, gx) * smooth(0, m * 0.08, Math.min(gy, m - gy));
        let sa = fade * (wa * wake.slopeAlong[at]! + wb * wake.slopeAlong[at + 1]! + wc * wake.slopeAlong[at + m]! + wd * wake.slopeAlong[at + m + 1]!);
        let sp = fade * (wa * wake.slopePort[at]! + wb * wake.slopePort[at + 1]! + wc * wake.slopePort[at + m]! + wd * wake.slopePort[at + m + 1]!);
        const steep = Math.hypot(sa, sp);
        if (steep > MAX_WAKE_SLOPE) { sa *= MAX_WAKE_SLOPE / steep; sp *= MAX_WAKE_SLOPE / steep; }
        slopeE[index]! += sa * sinH - sp * cosH;
        slopeN[index]! += sa * cosH + sp * sinH;
      }
      // Propeller wash: aerated behind the stern, then a long smoothed track that slowly widens.
      const astern = -along - ship.lengthM / 2;
      if (astern > -2) {
        const distance = Math.max(0, astern) + 1;
        const width = ship.widthM * (0.32 + 0.2 * (distance / ship.widthM) ** 0.4);
        const core = Math.exp(-((port / width) ** 2));
        if (core > 0.01) {
          const churn = fbm(along + 31, port * 2 + 17, 9, scene.seed + 63, 3);
          const wash = core * Math.exp(-distance / (18 * speed)) * Math.min(1, speed / 6);
          foam[index] = Math.min(1, foam[index]! + wash * Math.max(0, 2.6 * churn - 0.75));
          roughness[index]! *= 1 - 0.7 * core * Math.exp(-distance / (120 * speed));
        }
      }
      // Bow wave and the foam line it leaves along the hull.
      const abaftBow = ship.lengthM / 2 - along;
      if (abaftBow > -3 && abaftBow < ship.lengthM * 1.1) {
        const hullEdge = ship.widthM / 2 * Math.min(1, Math.max(0, abaftBow) / (1.1 * ship.widthM));
        const off = Math.abs(port) - hullEdge - 0.06 * Math.max(0, abaftBow) - 0.5;
        const line = Math.exp(-((off / (0.8 + 0.05 * ship.widthM)) ** 2)) * Math.exp(-Math.max(0, abaftBow) / (0.35 * ship.lengthM)) * Math.min(1, (speed / 9) ** 2);
        if (line > 0.02) foam[index] = Math.min(1, foam[index]! + 1.3 * line * (0.4 + 0.9 * valueNoise(along / 3, port / 1.5, scene.seed + 64)));
      }
    }
  }
}
