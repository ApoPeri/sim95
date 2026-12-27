// Satellites flown from a table of positions: trajectories computed elsewhere (GMAT, STK, a
// script, another simulator) shown and analysed like any other satellite.
//
// Rows are [t, x, y, z] or [t, x, y, z, vx, vy, vz], with t in seconds after the table's
// epochUnixS, positions in metres and velocities in m/s, in the table's frame:
//   ECI   Earth-centred inertial (the simulator's own frame)
//   ECEF  Earth-fixed (launch vehicles, aircraft, anything tied to the ground)
//   MOON  Moon-centred, with ECI axes
//   MOON_FIXED  Moon-centred and Moon-fixed (selenographic axes: landers, rovers, surface sites)
// Between rows: Lagrange interpolation over the nearest degree+1 rows (the default; accurate
// at minutes between rows), cubic Hermite on rows' positions and velocities, or linear. Outside
// the table an ECI or MOON trajectory coasts on a two-body orbit from its end state, and an
// ECEF or MOON_FIXED one stays where it is on its body.
import { EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { ecefToEci } from "../frames/frames.ts";
import { MOON_GM_M3_S2, moonStateEci } from "../environment/moon.ts";
import { moonFixedStateToMoonCentredEci } from "../environment/moon-orientation.ts";
import { elementsFromState, propagateTwoBody } from "./orbit.ts";
import type { CartesianState, OrbitalElements, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";

export const EPHEMERIS_FRAMES = ["ECI", "ECEF", "MOON", "MOON_FIXED"] as const;
export type EphemerisFrame = typeof EPHEMERIS_FRAMES[number];
export const EPHEMERIS_INTERPOLATIONS = ["lagrange", "hermite", "linear"] as const;
export const MAX_EPHEMERIS_POINTS = 200_000;

export interface SatelliteEphemeris {
  /** Defaults to "ECI". */
  readonly frame?: EphemerisFrame;
  /** Time of t = 0 in the rows, UTC Unix seconds. */
  readonly epochUnixS: number;
  /** Defaults to "lagrange". "hermite" needs velocities and suits closely spaced rows. */
  readonly interpolation?: typeof EPHEMERIS_INTERPOLATIONS[number];
  /** Lagrange polynomial degree, 1 to 15; defaults to 7. */
  readonly degree?: number;
  /** Rows of [t, x, y, z] or [t, x, y, z, vx, vy, vz]; t strictly increasing. */
  readonly points: readonly (readonly number[])[];
}

export function validateEphemeris(ephemeris: SatelliteEphemeris, where = "ephemeris"): void {
  if (typeof ephemeris !== "object" || ephemeris === null || Array.isArray(ephemeris)) throw new TypeError(`${where} must be an object`);
  if (ephemeris.frame !== undefined && !(EPHEMERIS_FRAMES as readonly string[]).includes(ephemeris.frame)) throw new RangeError(`${where} frame must be one of ${EPHEMERIS_FRAMES.join(", ")}`);
  finite(ephemeris.epochUnixS, `${where} epochUnixS`);
  if (ephemeris.interpolation !== undefined && !(EPHEMERIS_INTERPOLATIONS as readonly string[]).includes(ephemeris.interpolation)) throw new RangeError(`${where} interpolation must be one of ${EPHEMERIS_INTERPOLATIONS.join(", ")}`);
  if (ephemeris.degree !== undefined && (!Number.isInteger(ephemeris.degree) || ephemeris.degree < 1 || ephemeris.degree > 15)) throw new RangeError(`${where} degree must be a whole number from 1 to 15`);
  const points = ephemeris.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > MAX_EPHEMERIS_POINTS) throw new RangeError(`${where} points must be an array of 2 to ${MAX_EPHEMERIS_POINTS} rows`);
  const width = Array.isArray(points[0]) ? points[0].length : 0;
  if (width !== 4 && width !== 7) throw new RangeError(`${where} rows must be [t, x, y, z] or [t, x, y, z, vx, vy, vz]`);
  if (ephemeris.interpolation === "hermite" && width !== 7) throw new RangeError(`${where}: hermite interpolation needs velocities in every row`);
  let previous = -Infinity;
  for (let index = 0; index < points.length; index += 1) {
    const row = points[index]!;
    if (!Array.isArray(row) || row.length !== width) throw new RangeError(`${where} row ${index} must have ${width} numbers like the first row`);
    for (const value of row) if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${where} row ${index} holds a value that is not a finite number`);
    if (row[0]! <= previous) throw new RangeError(`${where} row ${index}: times must strictly increase`);
    previous = row[0]!;
  }
}

/** First and last covered times, UTC Unix seconds. */
export function ephemerisSpan(ephemeris: SatelliteEphemeris): { readonly startUnixS: number; readonly endUnixS: number } {
  return { startUnixS: ephemeris.epochUnixS + ephemeris.points[0]![0]!, endUnixS: ephemeris.epochUnixS + ephemeris.points[ephemeris.points.length - 1]![0]! };
}

/** Index of the last row at or before t (clamped to 0 .. length-2). */
function segmentIndex(points: readonly (readonly number[])[], t: number): number {
  let low = 0, high = points.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (points[middle]![0]! <= t) low = middle; else high = middle - 1;
  }
  return low;
}

/** (t − tₙ) / (tⱼ − tₙ) for each of the rows interpolated over: degree + 1 at most. */
const ratios = new Float64Array(16);

/** Interpolated state in the table's own frame, at t seconds after the table epoch (inside the table). */
function interpolate(ephemeris: SatelliteEphemeris, t: number): { positionM: Vector3; velocityMps: Vector3 } {
  const points = ephemeris.points;
  const method = ephemeris.interpolation ?? "lagrange";
  const index = segmentIndex(points, t);
  const a = points[index]!, b = points[index + 1]!;
  const dt = b[0]! - a[0]!;
  if (method === "linear") {
    const u = (t - a[0]!) / dt;
    const position = [1, 2, 3].map(k => a[k]! + (b[k]! - a[k]!) * u) as unknown as Vector3;
    const velocity = [1, 2, 3].map(k => (b[k]! - a[k]!) / dt) as unknown as Vector3;
    return { positionM: position, velocityMps: velocity };
  }
  if (method === "hermite") {
    const u = (t - a[0]!) / dt;
    const h00 = 2 * u ** 3 - 3 * u ** 2 + 1, h10 = u ** 3 - 2 * u ** 2 + u, h01 = -2 * u ** 3 + 3 * u ** 2, h11 = u ** 3 - u ** 2;
    const d00 = (6 * u ** 2 - 6 * u) / dt, d10 = 3 * u ** 2 - 4 * u + 1, d01 = (-6 * u ** 2 + 6 * u) / dt, d11 = 3 * u ** 2 - 2 * u;
    const position = [0, 1, 2].map(k => h00 * a[k + 1]! + h10 * dt * a[k + 4]! + h01 * b[k + 1]! + h11 * dt * b[k + 4]!) as unknown as Vector3;
    const velocity = [0, 1, 2].map(k => d00 * a[k + 1]! + d10 * a[k + 4]! + d01 * b[k + 1]! + d11 * b[k + 4]!) as unknown as Vector3;
    return { positionM: position, velocityMps: velocity };
  }
  // Lagrange over the degree+1 rows nearest t, with its derivative for velocity.
  const count = Math.min(points.length, (ephemeris.degree ?? 7) + 1);
  const first = Math.max(0, Math.min(points.length - count, index - Math.floor((count - 1) / 2)));
  let x = 0, y = 0, z = 0, vx = 0, vy = 0, vz = 0;
  for (let j = 0; j < count; j += 1) {
    const row = points[first + j]!, tj = row[0]!;
    let weight = 1, derivative = 0;
    for (let m = 0; m < count; m += 1) {
      if (m === j) continue;
      const tm = points[first + m]![0]!;
      weight *= ratios[m] = (t - tm) / (tj - tm);
    }
    for (let m = 0; m < count; m += 1) {
      if (m === j) continue;
      let term = 1 / (tj - points[first + m]![0]!);
      for (let n = 0; n < count; n += 1) if (n !== j && n !== m) term *= ratios[n]!;
      derivative += term;
    }
    x += weight * row[1]!; y += weight * row[2]!; z += weight * row[3]!;
    vx += derivative * row[1]!; vy += derivative * row[2]!; vz += derivative * row[3]!;
  }
  return { positionM: [x, y, z], velocityMps: [vx, vy, vz] };
}

/** The satellite's ECI state at a time, from its table (see the notes at the top of this file). */
export function propagateEphemeris(ephemeris: SatelliteEphemeris, timeUnixS: number): CartesianState<"ECI"> {
  const frame = ephemeris.frame ?? "ECI";
  const points = ephemeris.points;
  const t = timeUnixS - ephemeris.epochUnixS;
  const t0 = points[0]![0]!, t1 = points[points.length - 1]![0]!;
  if (frame === "ECEF" || frame === "MOON_FIXED") {
    // Body-fixed tables hold their end rows outside the table: the object rests where it is.
    const local = t < t0 ? { positionM: points[0]!.slice(1, 4) as unknown as Vector3, velocityMps: [0, 0, 0] as Vector3 }
      : t > t1 ? { positionM: points[points.length - 1]!.slice(1, 4) as unknown as Vector3, velocityMps: [0, 0, 0] as Vector3 }
      : interpolate(ephemeris, t);
    if (frame === "ECEF") return ecefToEci({ frame: "ECEF", timeUnixS, ...local });
    const relative = moonFixedStateToMoonCentredEci(local.positionM, local.velocityMps, timeUnixS);
    const moon = moonStateEci(timeUnixS);
    return {
      frame: "ECI", timeUnixS,
      positionM: [relative.positionM[0] + moon.positionM[0], relative.positionM[1] + moon.positionM[1], relative.positionM[2] + moon.positionM[2]],
      velocityMps: [relative.velocityMps[0] + moon.velocityMps[0], relative.velocityMps[1] + moon.velocityMps[1], relative.velocityMps[2] + moon.velocityMps[2]],
    };
  }
  const mu = frame === "MOON" ? MOON_GM_M3_S2 : EARTH_MU_M3_S2;
  let local: { positionM: Vector3; velocityMps: Vector3 };
  if (t >= t0 && t <= t1) local = interpolate(ephemeris, t);
  else {
    const edge = t < t0 ? t0 : t1;
    // Start the coast from the end row itself, with its own velocity when it has one.
    const row = points[t < t0 ? 0 : points.length - 1]!;
    const end = row.length === 7 ? { positionM: row.slice(1, 4) as unknown as Vector3, velocityMps: row.slice(4, 7) as unknown as Vector3 } : interpolate(ephemeris, edge);
    local = coast(end, ephemeris.epochUnixS + edge, timeUnixS, mu);
  }
  if (frame === "ECI") return { frame: "ECI", timeUnixS, ...local };
  const moon = moonStateEci(timeUnixS);
  return {
    frame: "ECI", timeUnixS,
    positionM: [local.positionM[0] + moon.positionM[0], local.positionM[1] + moon.positionM[1], local.positionM[2] + moon.positionM[2]],
    velocityMps: [local.velocityMps[0] + moon.velocityMps[0], local.velocityMps[1] + moon.velocityMps[1], local.velocityMps[2] + moon.velocityMps[2]],
  };
}

/** Two-body coast from a state; a hyperbolic or degenerate state keeps its velocity instead. */
function coast(state: { positionM: Vector3; velocityMps: Vector3 }, fromUnixS: number, toUnixS: number, mu: number): { positionM: Vector3; velocityMps: Vector3 } {
  try {
    const elements = elementsFromState({ frame: "ECI", timeUnixS: fromUnixS, ...state }, mu);
    if (elements.eccentricity < 1 && elements.semiMajorAxisM > 0) {
      const next = propagateTwoBody(elements, toUnixS, mu);
      return { positionM: next.positionM, velocityMps: next.velocityMps };
    }
  } catch { /* straight line below */ }
  const dt = toUnixS - fromUnixS;
  return { positionM: [state.positionM[0] + state.velocityMps[0] * dt, state.positionM[1] + state.velocityMps[1] * dt, state.positionM[2] + state.velocityMps[2] * dt], velocityMps: state.velocityMps };
}

/**
 * Orbital elements to stand in for a table-driven satellite wherever the app needs elements
 * (the properties panel, the orbit-line signature): the osculating orbit at the first row, or a
 * circular orbit at that radius when the first state is not an ellipse.
 */
export function ephemerisDisplayOrbit(ephemeris: SatelliteEphemeris): OrbitalElements {
  const start = ephemerisSpan(ephemeris).startUnixS;
  const state = propagateEphemeris(ephemeris, start);
  try {
    const elements = elementsFromState(state);
    if (elements.eccentricity < 0.99 && elements.semiMajorAxisM > 0 && Object.values(elements).every(Number.isFinite)) return elements;
  } catch { /* circular stand-in below */ }
  const r = Math.max(Math.hypot(...state.positionM), WGS84_SEMI_MAJOR_AXIS_M * 0.5);
  const radial = state.positionM.map(value => value / Math.hypot(...state.positionM)) as unknown as Vector3;
  let along: Vector3 = [-radial[1], radial[0], 0];
  const v = state.velocityMps;
  const vRadial = v[0] * radial[0] + v[1] * radial[1] + v[2] * radial[2];
  const tangential: Vector3 = [v[0] - vRadial * radial[0], v[1] - vRadial * radial[1], v[2] - vRadial * radial[2]];
  if (Math.hypot(...tangential) > 1e-6) along = tangential;
  if (Math.hypot(...along) < 1e-9) along = [0, 1, 0];
  const speed = Math.sqrt(EARTH_MU_M3_S2 / r) / Math.hypot(...along);
  const position = radial.map(value => value * r) as unknown as Vector3;
  return elementsFromState({ frame: "ECI", timeUnixS: start, positionM: position, velocityMps: along.map(value => value * speed) as unknown as Vector3 });
}
