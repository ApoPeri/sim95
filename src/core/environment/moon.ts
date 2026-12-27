import { DEG_TO_RAD } from "../constants.ts";
import { meanObliquity1980 } from "../frames/earth-orientation.ts";
import { earthOrientationVersion, meanOfDateVectorToEci } from "../frames/frames.ts";
import { centuriesSinceJ2000Tt } from "../frames/time-scales.ts";
import { MOON_DISTANCE_MEAN_M, MOON_DISTANCE_TERMS, MOON_LATITUDE_EXTRA, MOON_LATITUDE_TERMS, MOON_LONGITUDE_EXTRA, MOON_LONGITUDE_TERMS } from "./ephemeris-series.ts";
import type { CartesianState, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";


/** Lunar gravitational parameter (DE430 value, rounded as in Montenbruck & Gill). */
export const MOON_GM_M3_S2 = 4.9028e12;
/** IAU mean lunar radius. */
export const MOON_RADIUS_M = 1737400;
/** Half-width of the central difference used for the Moon's velocity. */
const VELOCITY_DIFFERENCE_S = 30;

/**
 * Geocentric Moon position (m) in the core ECI frame. The series has the classical form of
 * Meeus (Astronomical Algorithms, ch. 47; Chapront's ELP-2000/82 arguments) with its amplitudes
 * fitted to JPL DE440 over 1900-2100 (ephemeris-series.ts): about 2″ rms in longitude and
 * 4 km rms in position (17 km at worst). It gives the mean ecliptic and equinox of date in TT,
 * turned to the mean equator of date by the IAU-1980 obliquity and then into ECI.
 */
export function moonPositionEciM(timeUnixS: number): Vector3 {
  finite(timeUnixS, "timeUnixS");
  const version = earthOrientationVersion();
  if (version !== recentVersion) { recentTimes.fill(Number.NaN); recentVersion = version; }
  timeBits[0] = timeUnixS;
  const slot = Math.imul(timeWords[0]! ^ Math.imul(timeWords[1]!, 0x9e3779b1), 0x85ebca6b) >>> (32 - RECENT_BITS);
  if (recentTimes[slot] === timeUnixS) return recentPositions[slot]!;
  const t = centuriesSinceJ2000Tt(timeUnixS);
  const t2 = t * t, t3 = t2 * t, t4 = t3 * t;
  const deg = DEG_TO_RAD;
  const lp = (218.3164477 + 481267.88123421 * t - 0.0015786 * t2 + t3 / 538841 - t4 / 65194000) * deg;
  const d = (297.8501921 + 445267.1114034 * t - 0.0018819 * t2 + t3 / 545868 - t4 / 113065000) * deg;
  const m = (357.5291092 + 35999.0502909 * t - 0.0001536 * t2 + t3 / 24490000) * deg;
  const mp = (134.9633964 + 477198.8675055 * t + 0.0087414 * t2 + t3 / 69699 - t4 / 14712000) * deg;
  const f = (93.2720950 + 483202.0175233 * t - 0.0036539 * t2 - t3 / 3526000 + t4 / 863310000) * deg;
  const a1 = (119.75 + 131.849 * t) * deg, a2 = (53.09 + 479264.290 * t) * deg, a3 = (313.45 + 481266.484 * t) * deg;
  const e = 1 - 0.002516 * t - 0.0000074 * t2;
  fillPowers(dPowers, d);
  fillPowers(mPowers, m);
  fillPowers(mpPowers, mp);
  fillPowers(fPowers, f);
  fillProducts(SOLAR, dPowers, mPowers);
  fillProducts(LUNAR, mpPowers, fPowers);
  const eFactor = [1, e, e * e];
  const longitudeTerms = sumTerms(LONGITUDE_SERIES, eFactor, true);
  const latitudeTerms = sumTerms(LATITUDE_SERIES, eFactor, true);
  const distanceTerms = sumTerms(DISTANCE_SERIES, eFactor, false);
  const [c0, c1, c2, sA1, cA1, sLF, cLF, sA2, cA2] = MOON_LONGITUDE_EXTRA;
  const longitudeArcsec = longitudeTerms + c0 + c1 * t + c2 * t2 + sA1 * Math.sin(a1) + cA1 * Math.cos(a1)
    + sLF * Math.sin(lp - f) + cLF * Math.cos(lp - f) + sA2 * Math.sin(a2) + cA2 * Math.cos(a2);
  const [b0, bL, bA3, bA1mF, bA1pF, bLmMp, bLpMp] = MOON_LATITUDE_EXTRA;
  const latitudeArcsec = latitudeTerms + b0 + bL * Math.sin(lp) + bA3 * Math.sin(a3) + bA1mF * Math.sin(a1 - f)
    + bA1pF * Math.sin(a1 + f) + bLmMp * Math.sin(lp - mp) + bLpMp * Math.sin(lp + mp);
  const longitudeRad = lp + longitudeArcsec * ARCSEC_TO_RAD;
  const latitudeRad = latitudeArcsec * ARCSEC_TO_RAD;
  const distanceM = MOON_DISTANCE_MEAN_M + distanceTerms;
  const obliquityRad = meanObliquity1980(t);
  const cb = Math.cos(latitudeRad);
  const xe = distanceM * cb * Math.cos(longitudeRad);
  const ye = distanceM * cb * Math.sin(longitudeRad);
  const ze = distanceM * Math.sin(latitudeRad);
  const ce = Math.cos(obliquityRad);
  const se = Math.sin(obliquityRad);
  const position = meanOfDateVectorToEci([xe, ce * ye - se * ze, se * ye + ce * ze], timeUnixS);
  recentTimes[slot] = timeUnixS;
  recentPositions[slot] = position;
  return position;
}

const ARCSEC_TO_RAD = DEG_TO_RAD / 3600;
const MAX_MULTIPLE = 8;
const POWERS = 2 * MAX_MULTIPLE + 1;
// cos and sin of k·angle for k = −8 … 8, interleaved.
const dPowers = new Float64Array(2 * POWERS);
const mPowers = new Float64Array(2 * POWERS);
const mpPowers = new Float64Array(2 * POWERS);
const fPowers = new Float64Array(2 * POWERS);
// Times asked for before, each in the slot its bits point to: a frame asks for the same ones often,
// and planning a flight to the Moon goes over the same hours again and again.
const RECENT_BITS = 14;
const recentTimes = new Float64Array(2 ** RECENT_BITS).fill(Number.NaN);
const recentPositions: Vector3[] = new Array<Vector3>(2 ** RECENT_BITS);
const timeBits = new Float64Array(1), timeWords = new Uint32Array(timeBits.buffer);
let recentVersion = -1;

function fillPowers(out: Float64Array, angle: number): void {
  const c = Math.cos(angle), s = Math.sin(angle);
  out[2 * MAX_MULTIPLE] = 1;
  out[2 * MAX_MULTIPLE + 1] = 0;
  for (let k = 1; k <= MAX_MULTIPLE; k++) {
    const pc = out[2 * (MAX_MULTIPLE + k - 1)]!, ps = out[2 * (MAX_MULTIPLE + k - 1) + 1]!;
    const nc = pc * c - ps * s, ns = ps * c + pc * s;
    out[2 * (MAX_MULTIPLE + k)] = nc;
    out[2 * (MAX_MULTIPLE + k) + 1] = ns;
    out[2 * (MAX_MULTIPLE - k)] = nc;
    out[2 * (MAX_MULTIPLE - k) + 1] = -ns;
  }
}

/** Products of two of the four powers that the terms use, as places in the power tables, and their values at the time in hand. */
interface Products { readonly at: Int32Array; readonly value: Float64Array }
const solarProducts: number[] = [], lunarProducts: number[] = [];

/** A series table as typed arrays: which two products each term is of, |m|, and its amplitude. */
interface Series { readonly at: Int32Array; readonly amplitude: Float64Array }

function series(terms: readonly number[]): Series {
  const count = terms.length / 5;
  const at = new Int32Array(count * 3), amplitude = new Float64Array(count);
  const place = (products: number[], first: number, second: number): number => {
    const a = 2 * (MAX_MULTIPLE + first), b = 2 * (MAX_MULTIPLE + second);
    for (let k = 0; k < products.length; k += 2) if (products[k] === a && products[k + 1] === b) return k;
    return products.push(a, b) - 2;
  };
  for (let i = 0; i < count; i += 1) {
    at[3 * i] = place(solarProducts, terms[5 * i]!, terms[5 * i + 1]!);
    at[3 * i + 1] = place(lunarProducts, terms[5 * i + 2]!, terms[5 * i + 3]!);
    at[3 * i + 2] = Math.abs(terms[5 * i + 1]!);
    amplitude[i] = terms[5 * i + 4]!;
  }
  return { at, amplitude };
}

const LONGITUDE_SERIES = series(MOON_LONGITUDE_TERMS), LATITUDE_SERIES = series(MOON_LATITUDE_TERMS), DISTANCE_SERIES = series(MOON_DISTANCE_TERMS);

const SOLAR: Products = { at: Int32Array.from(solarProducts), value: new Float64Array(solarProducts.length) };
const LUNAR: Products = { at: Int32Array.from(lunarProducts), value: new Float64Array(lunarProducts.length) };

/** Complex products of two power tables: the 255 terms need only a few dozen between them. */
function fillProducts({ at, value }: Products, first: Float64Array, second: Float64Array): void {
  for (let k = 0; k < at.length; k += 2) {
    const a = at[k]!, b = at[k + 1]!;
    value[k] = first[a]! * second[b]! - first[a + 1]! * second[b + 1]!;
    value[k + 1] = first[a]! * second[b + 1]! + first[a + 1]! * second[b]!;
  }
}

/** Σ amplitude · E^|m| · sin (or cos) of (d·D + m·M + mp·M' + f·F), from the products. */
function sumTerms({ at, amplitude }: Series, eFactor: readonly number[], sine: boolean): number {
  const solar = SOLAR.value, lunar = LUNAR.value;
  let sum = 0;
  for (let term = 0, i = 0; term < amplitude.length; term += 1, i += 3) {
    const ab = at[i]!, cd = at[i + 1]!;
    const value = sine ? solar[ab]! * lunar[cd + 1]! + solar[ab + 1]! * lunar[cd]! : solar[ab]! * lunar[cd]! - solar[ab + 1]! * lunar[cd + 1]!;
    sum += amplitude[term]! * eFactor[at[i + 2]!]! * value;
  }
  return sum;
}

/**
 * Geocentric Moon state in the core ECI frame. The velocity is the central
 * difference of moonPositionEciM over ±30 s, so it is consistent with the
 * modelled Moon (truncation error ~1e-6 m/s) rather than with the real one.
 */
export function moonStateEci(timeUnixS: number): CartesianState<"ECI"> {
  const positionM = moonPositionEciM(timeUnixS);
  const after = moonPositionEciM(timeUnixS + VELOCITY_DIFFERENCE_S);
  const before = moonPositionEciM(timeUnixS - VELOCITY_DIFFERENCE_S);
  const scale = 1 / (2 * VELOCITY_DIFFERENCE_S);
  return {
    frame: "ECI", timeUnixS, positionM,
    velocityMps: [(after[0] - before[0]) * scale, (after[1] - before[1]) * scale, (after[2] - before[2]) * scale],
  };
}
