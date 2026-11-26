import { DEG_TO_RAD, EARTH_ROTATION_RAD_S, ROTATION_REFERENCE_ANGLE_RAD, ROTATION_REFERENCE_UNIX_S, TAU } from "../constants.ts";
import { IAU1980_NUTATION } from "./nutation-1980.ts";
import type { Vector3 } from "../types.ts";

/**
 * Earth orientation: the rotation between the core inertial frame ("ECI") and
 * the Earth-fixed frame ("ECEF"), plus the related time scales.
 *
 * Two models implement it:
 *  - SIMPLIFIED_EARTH_ORIENTATION: uniform rotation about a fixed pole
 *    (docs/physics-and-frames.md). Needs no data. ECI is then effectively
 *    the mean equator and equinox of date.
 *  - createIau76Fk5Model(eop): the IAU-76/FK5 reduction (Vallado,
 *    Fundamentals of Astrodynamics, 4th ed., sec. 3.7) with IAU-1980
 *    nutation, IERS celestial-pole offsets, UT1, polar motion and leap
 *    seconds from an Earth-orientation-parameter table. ECI is then GCRF
 *    (FK5 J2000 corrected by dPsi/dEps; frame bias ~20 mas ignored) and ECEF
 *    is ITRF.
 *
 * Matrices are row-major 3×3 and passive: r_ecef = M · r_eci.
 */
export type Matrix3 = readonly [number, number, number, number, number, number, number, number, number];

export interface EarthOrientationModel {
  readonly id: string;
  readonly label: string;
  readonly eop: EopTable | null;
  /** ECI → ECEF rotation (r_ecef = M r_eci) at a UTC instant. */
  eciToEcefMatrix(utcUnixS: number): Matrix3;
  /** Earth rotation rate (rad/s) about the ECEF z axis. */
  angularVelocityRadS(utcUnixS: number): number;
  /** Apparent sidereal angle (rad); for the simplified model, the uniform angle. */
  siderealAngleRad(utcUnixS: number): number;
  /** Mean-equator-and-equinox-of-date → ECI (for analytic Sun/Moon series). */
  meanOfDateToEciMatrix(utcUnixS: number): Matrix3;
  /** TEME (SGP4 output) → ECI. */
  temeToEciMatrix(utcUnixS: number): Matrix3;
  /** Polar motion W: r_PEF = W r_ECEF. Earth's spin is applied in PEF. */
  polarMotionMatrix(utcUnixS: number): Matrix3;
}

const ARCSEC_TO_RAD = Math.PI / 648000;
const MJD_AT_UNIX_EPOCH = 40587;
const JD_AT_UNIX_EPOCH = 2440587.5;
const JD_J2000 = 2451545;
const TT_MINUS_TAI_S = 32.184;
const IDENTITY: Matrix3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

// ---------------------------------------------------------------------------
// Matrix helpers (passive rotations, Vallado's ROT1/ROT2/ROT3).

export function rot1(a: number): Matrix3 { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; }
export function rot2(a: number): Matrix3 { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; }
export function rot3(a: number): Matrix3 { const c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1]; }

export function multiply(a: Matrix3, b: Matrix3): Matrix3 {
  const out = new Array<number>(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) out[i * 3 + j] = a[i * 3]! * b[j]! + a[i * 3 + 1]! * b[3 + j]! + a[i * 3 + 2]! * b[6 + j]!;
  return out as unknown as Matrix3;
}

export function transpose(m: Matrix3): Matrix3 { return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]; }

export function applyMatrix(m: Matrix3, v: Vector3): Vector3 {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}

// ---------------------------------------------------------------------------
// Simplified model.

export function uniformRotationAngle(utcUnixS: number): number {
  const angle = (ROTATION_REFERENCE_ANGLE_RAD + EARTH_ROTATION_RAD_S * (utcUnixS - ROTATION_REFERENCE_UNIX_S)) % TAU;
  const normalized = angle < 0 ? angle + TAU : angle;
  return normalized === 0 || normalized === TAU ? 0 : normalized;
}

export const SIMPLIFIED_EARTH_ORIENTATION: EarthOrientationModel = Object.freeze({
  id: "simplified",
  label: "simplified ECI/ECEF",
  eop: null,
  eciToEcefMatrix: (utcUnixS: number) => rot3(uniformRotationAngle(utcUnixS)),
  angularVelocityRadS: () => EARTH_ROTATION_RAD_S,
  siderealAngleRad: uniformRotationAngle,
  meanOfDateToEciMatrix: () => IDENTITY,
  temeToEciMatrix: () => IDENTITY,
  polarMotionMatrix: () => IDENTITY,
});

// ---------------------------------------------------------------------------
// Earth orientation parameters.

export interface EopTable {
  /** Identifies the table contents (source + span + count); used to skip re-sending to workers. */
  readonly id: string;
  readonly source: string;
  readonly mjd: Float64Array;
  readonly xpArcsec: Float64Array;
  readonly ypArcsec: Float64Array;
  readonly ut1MinusUtcS: Float64Array;
  readonly lodS: Float64Array;
  readonly dPsiArcsec: Float64Array;
  readonly dEpsArcsec: Float64Array;
  readonly taiMinusUtcS: Float64Array;
  /** First MJD whose values are predictions, or null when all are observed. */
  readonly firstPredictedMjd: number | null;
}

export interface EopValues {
  readonly xpRad: number;
  readonly ypRad: number;
  readonly ut1MinusUtcS: number;
  readonly lodS: number;
  readonly dPsiRad: number;
  readonly dEpsRad: number;
  readonly taiMinusUtcS: number;
  readonly status: "observed" | "predicted" | "outside";
}

const EOP_COLUMNS = ["MJD", "X", "Y", "UT1-UTC", "LOD", "DPSI", "DEPS", "DAT"] as const;

/** Parses CelesTrak's EOP CSV (EOP-All.csv / EOP-Last5Years.csv). */
export function parseCelestrakEopCsv(text: string, source = "CelesTrak EOP"): EopTable {
  if (typeof text !== "string") throw new TypeError("EOP data must be text");
  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  const header = (lines[0] ?? "").split(",").map(cell => cell.trim().toUpperCase());
  const index = Object.fromEntries(EOP_COLUMNS.map(name => [name, header.indexOf(name)])) as Record<(typeof EOP_COLUMNS)[number], number>;
  const typeIndex = header.indexOf("DATA_TYPE");
  for (const name of EOP_COLUMNS) if (index[name] < 0) throw new RangeError(`EOP CSV is missing the ${name} column`);
  const rows = lines.length - 1;
  if (rows < 2) throw new RangeError("EOP CSV has fewer than two data rows");
  const make = (): Float64Array => new Float64Array(rows);
  const table = { mjd: make(), xpArcsec: make(), ypArcsec: make(), ut1MinusUtcS: make(), lodS: make(), dPsiArcsec: make(), dEpsArcsec: make(), taiMinusUtcS: make() };
  let firstPredictedMjd: number | null = null;
  for (let row = 0; row < rows; row++) {
    const cells = lines[row + 1]!.split(",");
    const value = (name: (typeof EOP_COLUMNS)[number]): number => {
      const parsed = Number(cells[index[name]]);
      if (!Number.isFinite(parsed)) throw new RangeError(`EOP CSV row ${row + 2}: ${name} is not a number`);
      return parsed;
    };
    table.mjd[row] = value("MJD");
    if (row > 0 && !(table.mjd[row]! > table.mjd[row - 1]!)) throw new RangeError(`EOP CSV row ${row + 2}: MJD is not increasing`);
    table.xpArcsec[row] = value("X");
    table.ypArcsec[row] = value("Y");
    table.ut1MinusUtcS[row] = value("UT1-UTC");
    table.lodS[row] = value("LOD");
    table.dPsiArcsec[row] = value("DPSI");
    table.dEpsArcsec[row] = value("DEPS");
    table.taiMinusUtcS[row] = value("DAT");
    if (firstPredictedMjd === null && typeIndex >= 0 && cells[typeIndex]?.trim().toUpperCase() === "P") firstPredictedMjd = table.mjd[row]!;
  }
  const id = `${source}:${table.mjd[0]}-${table.mjd[rows - 1]}:${rows}:${table.ut1MinusUtcS[rows - 1]}`;
  return { id, source, ...table, firstPredictedMjd };
}

export function mjdToIsoDate(mjd: number): string {
  return new Date((mjd - MJD_AT_UNIX_EPOCH) * 86400000).toISOString().slice(0, 10);
}

/**
 * EOP values at a UTC instant by linear interpolation between daily rows.
 * UT1−UTC is interpolated as UT1−TAI so leap seconds do not smear it; TAI−UTC
 * steps at 0h UTC. Outside the table the nearest row is held (status "outside").
 */
export function interpolateEop(table: EopTable, utcUnixS: number): EopValues {
  const mjd = utcUnixS / 86400 + MJD_AT_UNIX_EPOCH;
  const last = table.mjd.length - 1;
  const pick = (i: number, status: EopValues["status"]): EopValues => ({
    xpRad: table.xpArcsec[i]! * ARCSEC_TO_RAD, ypRad: table.ypArcsec[i]! * ARCSEC_TO_RAD,
    ut1MinusUtcS: table.ut1MinusUtcS[i]!, lodS: table.lodS[i]!,
    dPsiRad: table.dPsiArcsec[i]! * ARCSEC_TO_RAD, dEpsRad: table.dEpsArcsec[i]! * ARCSEC_TO_RAD,
    taiMinusUtcS: table.taiMinusUtcS[i]!, status,
  });
  if (mjd <= table.mjd[0]!) return pick(0, mjd === table.mjd[0] ? "observed" : "outside");
  if (mjd >= table.mjd[last]!) return pick(last, mjd === table.mjd[last] ? "predicted" : "outside");
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (table.mjd[mid]! <= mjd) lo = mid; else hi = mid;
  }
  const f = (mjd - table.mjd[lo]!) / (table.mjd[hi]! - table.mjd[lo]!);
  const lerp = (values: Float64Array): number => values[lo]! + f * (values[hi]! - values[lo]!);
  const dat = table.taiMinusUtcS[lo]!;
  const ut1MinusTai = (table.ut1MinusUtcS[lo]! - table.taiMinusUtcS[lo]!) + f * ((table.ut1MinusUtcS[hi]! - table.taiMinusUtcS[hi]!) - (table.ut1MinusUtcS[lo]! - table.taiMinusUtcS[lo]!));
  const predicted = table.firstPredictedMjd !== null && table.mjd[hi]! >= table.firstPredictedMjd;
  return {
    xpRad: lerp(table.xpArcsec) * ARCSEC_TO_RAD, ypRad: lerp(table.ypArcsec) * ARCSEC_TO_RAD,
    ut1MinusUtcS: ut1MinusTai + dat, lodS: lerp(table.lodS),
    dPsiRad: lerp(table.dPsiArcsec) * ARCSEC_TO_RAD, dEpsRad: lerp(table.dEpsArcsec) * ARCSEC_TO_RAD,
    taiMinusUtcS: dat, status: predicted ? "predicted" : "observed",
  };
}

// ---------------------------------------------------------------------------
// IAU-76/FK5 theory.

/** Julian centuries of TT since J2000 for a UTC instant with TAI−UTC = dat. */
export function julianCenturiesTt(utcUnixS: number, taiMinusUtcS: number): number {
  return ((utcUnixS + taiMinusUtcS + TT_MINUS_TAI_S) / 86400 + JD_AT_UNIX_EPOCH - JD_J2000) / 36525;
}

/** IAU-1976 precession angles ζ, θ, z (rad). */
export function precessionAngles1976(tTt: number): { zeta: number; theta: number; z: number } {
  const t = tTt;
  return {
    zeta: (2306.2181 * t + 0.30188 * t * t + 0.017998 * t ** 3) * ARCSEC_TO_RAD,
    theta: (2004.3109 * t - 0.42665 * t * t - 0.041833 * t ** 3) * ARCSEC_TO_RAD,
    z: (2306.2181 * t + 1.09468 * t * t + 0.018203 * t ** 3) * ARCSEC_TO_RAD,
  };
}

/** Mean obliquity of the ecliptic, IAU 1980 (rad). */
export function meanObliquity1980(tTt: number): number {
  const t = tTt;
  return (84381.448 - 46.815 * t - 0.00059 * t * t + 0.001813 * t ** 3) * ARCSEC_TO_RAD;
}

function fundamental(seconds: number, ratePerCentury: number, revolutions: number, quadratic: number, cubic: number, t: number): number {
  const angle = (seconds + (ratePerCentury + (quadratic + cubic * t) * t) * t) * ARCSEC_TO_RAD + ((revolutions * t) % 1) * TAU;
  return angle % TAU;
}

/** IAU-1980 nutation in longitude and obliquity (rad), plus the Moon's node Ω. */
export function nutation1980(tTt: number): { dPsi: number; dEps: number; omega: number } {
  const t = tTt;
  // Delaunay arguments, as in ERFA eraNut80.
  const l = fundamental(485866.733, 715922.633, 1325, 31.31, 0.064, t);
  const lp = fundamental(1287099.804, 1292581.224, 99, -0.577, -0.012, t);
  const f = fundamental(335778.877, 295263.137, 1342, -13.257, 0.011, t);
  const d = fundamental(1072261.307, 1105601.328, 1236, -6.891, 0.019, t);
  const omega = fundamental(450160.28, -482890.539, -5, 7.455, 0.008, t);
  let dp = 0;
  let de = 0;
  for (let j = IAU1980_NUTATION.length - 1; j >= 0; j--) {
    const [nl, nlp, nf, nd, nom, sp, spt, ce, cet] = IAU1980_NUTATION[j] as [number, number, number, number, number, number, number, number, number];
    const arg = nl * l + nlp * lp + nf * f + nd * d + nom * omega;
    dp += (sp + spt * t) * Math.sin(arg);
    de += (ce + cet * t) * Math.cos(arg);
  }
  const unit = ARCSEC_TO_RAD / 1e4;
  return { dPsi: dp * unit, dEps: de * unit, omega };
}

/** Greenwich mean sidereal time, IAU-1982 (rad), from Julian centuries of UT1. */
export function gmst1982(tUt1: number): number {
  const t = tUt1;
  const seconds = 67310.54841 + (876600 * 3600 + 8640184.812866) * t + 0.093104 * t * t - 6.2e-6 * t ** 3;
  const angle = ((seconds % 86400) / 240) * DEG_TO_RAD;
  return angle < 0 ? angle + TAU : angle;
}

interface NutationNode {
  readonly precession: Matrix3;
  readonly precessionNutation: Matrix3;
  readonly nutationTeme: Matrix3;
  readonly dPsi: number;
  readonly meanEps: number;
  readonly omega: number;
}

/** Exact P·N and related quantities at one UTC instant. */
function nutationNode(eop: EopTable, utcUnixS: number): NutationNode {
  const values = interpolateEop(eop, utcUnixS);
  const tTt = julianCenturiesTt(utcUnixS, values.taiMinusUtcS);
  const { zeta, theta, z } = precessionAngles1976(tTt);
  const precession = multiply(multiply(rot3(zeta), rot2(-theta)), rot3(z));
  const meanEps = meanObliquity1980(tTt);
  const nutation = nutation1980(tTt);
  const dPsi = nutation.dPsi + values.dPsiRad;
  const trueEps = meanEps + nutation.dEps + values.dEpsRad;
  const n = multiply(multiply(rot1(-meanEps), rot3(dPsi)), rot1(trueEps));
  // TEME uses the IAU-1980 nutation without the IERS corrections (Vallado sec. 3.7.4).
  const nTeme = multiply(multiply(rot1(-meanEps), rot3(nutation.dPsi)), rot1(meanEps + nutation.dEps));
  const eqEqTeme = nutation.dPsi * Math.cos(meanEps);
  return {
    precession,
    precessionNutation: multiply(precession, n),
    nutationTeme: multiply(multiply(precession, nTeme), rot3(-eqEqTeme)),
    dPsi, meanEps, omega: nutation.omega,
  };
}

const NODE_SPACING_S = 3600;
const NODE_CACHE_LIMIT = 4096;

/**
 * IAU-76/FK5 model driven by an EOP table. Precession-nutation is evaluated
 * exactly on an hourly grid and interpolated linearly between grid points
 * (error below 1e-10 rad), so per-call cost is a few rotations.
 */
export function createIau76Fk5Model(eop: EopTable): EarthOrientationModel {
  const nodes = new Map<number, NutationNode>();
  const node = (index: number): NutationNode => {
    let cached = nodes.get(index);
    if (!cached) {
      cached = nutationNode(eop, index * NODE_SPACING_S);
      nodes.set(index, cached);
      if (nodes.size > NODE_CACHE_LIMIT) nodes.delete(nodes.keys().next().value!);
    }
    return cached;
  };
  const between = (utcUnixS: number): { a: NutationNode; b: NutationNode; f: number } => {
    const position = utcUnixS / NODE_SPACING_S;
    const index = Math.floor(position);
    return { a: node(index), b: node(index + 1), f: position - index };
  };
  const lerpMatrix = (a: Matrix3, b: Matrix3, f: number): Matrix3 => a.map((value, i) => value + f * (b[i]! - value)) as unknown as Matrix3;

  const gast = (utcUnixS: number, values: EopValues, dPsi: number, meanEps: number, omega: number): number => {
    const tUt1 = ((utcUnixS + values.ut1MinusUtcS) / 86400 + JD_AT_UNIX_EPOCH - JD_J2000) / 36525;
    const eqEq = dPsi * Math.cos(meanEps) + (0.00264 * Math.sin(omega) + 0.000063 * Math.sin(2 * omega)) * ARCSEC_TO_RAD;
    return gmst1982(tUt1) + eqEq;
  };

  return {
    id: `iau76fk5:${eop.id}`,
    label: "IAU-76/FK5 GCRF/ITRF",
    eop,
    eciToEcefMatrix(utcUnixS) {
      const { a, b, f } = between(utcUnixS);
      const values = interpolateEop(eop, utcUnixS);
      const pn = lerpMatrix(a.precessionNutation, b.precessionNutation, f);
      const theta = gast(utcUnixS, values, a.dPsi + f * (b.dPsi - a.dPsi), a.meanEps + f * (b.meanEps - a.meanEps), a.omega + f * (((b.omega - a.omega + 3 * Math.PI) % TAU) - Math.PI));
      // r_GCRF = P N R W r_ITRF with R = ROT3(−GAST), W = ROT1(yp) ROT2(xp).
      const w = multiply(rot1(values.ypRad), rot2(values.xpRad));
      return transpose(multiply(multiply(pn, rot3(-theta)), w));
    },
    angularVelocityRadS(utcUnixS) {
      return 7.292115146706979e-5 * (1 - interpolateEop(eop, utcUnixS).lodS / 86400);
    },
    siderealAngleRad(utcUnixS) {
      const n = nutationNode(eop, utcUnixS);
      const angle = gast(utcUnixS, interpolateEop(eop, utcUnixS), n.dPsi, n.meanEps, n.omega) % TAU;
      return angle < 0 ? angle + TAU : angle;
    },
    meanOfDateToEciMatrix(utcUnixS) {
      const { a, b, f } = between(utcUnixS);
      return lerpMatrix(a.precession, b.precession, f);
    },
    temeToEciMatrix(utcUnixS) {
      const { a, b, f } = between(utcUnixS);
      return lerpMatrix(a.nutationTeme, b.nutationTeme, f);
    },
    polarMotionMatrix(utcUnixS) {
      const values = interpolateEop(eop, utcUnixS);
      return multiply(rot1(values.ypRad), rot2(values.xpRad));
    },
  };
}
