// A crewed free-return flight from Kennedy around the Moon and back, flown here from first
// principles so the scenario can carry it as an ephemeris table: a guided two-stage ascent from
// Pad 39A, a parking orbit, a finite translunar-injection burn, a coast past the lunar far side
// under Earth (with J2), Moon and Sun gravity, and a lifting entry into the ocean.
// Used by tools/generate/make-free-return-scenario.ts.
import { DEG_TO_RAD, EARTH_J2, EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { SUN_GM_M3_S2 } from "../../src/core/propagation/numerical-propagator.ts";
import { ecefVectorToEci, eciVectorToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import type { Vector3 } from "../../src/core/types.ts";

const deg = DEG_TO_RAD;
const g0 = 9.80665;
const RE = WGS84_SEMI_MAJOR_AXIS_M;

export type State = { t: number; r: Vector3; v: Vector3 };
export type Row = [number, number, number, number, number, number, number];

const add = (a: Vector3, b: Vector3, k = 1): Vector3 => [a[0] + k * b[0], a[1] + k * b[1], a[2] + k * b[2]];
const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vector3, k: number): Vector3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector3, b: Vector3): Vector3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vector3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vector3): Vector3 => scale(a, 1 / norm(a));
const rotZ = (a: Vector3, angle: number): Vector3 => {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [c * a[0] - s * a[1], s * a[0] + c * a[1], a[2]];
};

// Moon and Sun positions are smooth over minutes: cache them on a 60 s grid, interpolated
// quadratically, which keeps the search fast and stays within metres of the series.
const bodyCache = new Map<number, [Vector3, Vector3]>();
function bodiesAt(t: number): [Vector3, Vector3] {
  const k = Math.round(t / 60);
  const at = (i: number): [Vector3, Vector3] => {
    let hit = bodyCache.get(i);
    if (!hit) { hit = [moonPositionEciM(i * 60), sunPositionEciM(i * 60)]; bodyCache.set(i, hit); }
    return hit;
  };
  const u = t / 60 - k;
  const [m0, s0] = at(k - 1), [m1, s1] = at(k), [m2, s2] = at(k + 1);
  const q = (a: Vector3, b: Vector3, c: Vector3): Vector3 => [0, 1, 2].map(i => b[i]! + u * (c[i]! - a[i]!) / 2 + u * u * (a[i]! - 2 * b[i]! + c[i]!) / 2) as unknown as Vector3;
  return [q(m0, m1, m2), q(s0, s1, s2)];
}

/** Earth point mass + J2, optionally Moon and Sun as third bodies. */
function gravity(t: number, r: Vector3, thirdBodies: boolean): Vector3 {
  const rn = norm(r), r2 = rn * rn;
  const k = -EARTH_MU_M3_S2 / (r2 * rn);
  const zr = (r[2] * r[2]) / r2;
  const j = 1.5 * EARTH_J2 * (RE * RE) / r2;
  let a: Vector3 = [k * r[0] * (1 + j * (1 - 5 * zr)), k * r[1] * (1 + j * (1 - 5 * zr)), k * r[2] * (1 + j * (3 - 5 * zr))];
  if (thirdBodies) {
    const [moon, sun] = bodiesAt(t);
    for (const [body, gm] of [[moon, MOON_GM_M3_S2], [sun, SUN_GM_M3_S2]] as const) {
      const d = sub(body, r);
      a = add(a, add(scale(d, 1 / norm(d) ** 3), scale(body, -1 / norm(body) ** 3)), gm);
    }
  }
  return a;
}

type Accel = (t: number, r: Vector3, v: Vector3) => Vector3;
function rk4(s: State, dt: number, f: Accel): State {
  const { t, r, v } = s;
  const a1 = f(t, r, v);
  const r2 = add(r, v, dt / 2), v2 = add(v, a1, dt / 2);
  const a2 = f(t + dt / 2, r2, v2);
  const r3 = add(r, v2, dt / 2), v3 = add(v, a2, dt / 2);
  const a3 = f(t + dt / 2, r3, v3);
  const r4 = add(r, v3, dt), v4 = add(v, a3, dt);
  const a4 = f(t + dt, r4, v4);
  return {
    t: t + dt,
    r: [0, 1, 2].map(i => r[i]! + dt / 6 * (v[i]! + 2 * v2[i]! + 2 * v3[i]! + v4[i]!)) as unknown as Vector3,
    v: [0, 1, 2].map(i => v[i]! + dt / 6 * (a1[i]! + 2 * a2[i]! + 2 * a3[i]! + a4[i]!)) as unknown as Vector3,
  };
}

const earthSpin = (r: Vector3): Vector3 => [-EARTH_ROTATION_RAD_S * r[1], EARTH_ROTATION_RAD_S * r[0], 0];
const altitude = (s: State): number => ecefToGeodetic(eciVectorToEcef(s.r, s.t)).heightM;

// Launch Complex 39A. The trajectory point is the vehicle's centre: 49 m (half its 98 m) above
// the 15 m pad deck at lift-off.
export const PAD = { latitudeRad: 28.6083 * deg, longitudeRad: -80.6041 * deg, heightM: 15 };
export const VEHICLE_HALF_LENGTH_M = 49;

// --- Ascent --------------------------------------------------------------------------------------
// A heavy-lift two-stage vehicle, reduced to its acceleration history: a core stage and boosters
// (thrust-to-weight 1.45 at liftoff, rising as propellant burns) for 128 s, a 4 s coast to
// separation, then a hydrogen upper stage flown by a closed-loop altitude/rate law that ends with
// a circular 185 km parking orbit. Drag is left out.
export const ASCENT = {
  azimuthDeg: 72,
  targetAltitudeM: 185e3,
  stage1S: 128, separationS: 4,
};

export interface Ascent { rows: Row[]; insertion: State; meco: number; events: { label: string; t: number }[] }

export function flyAscent(launchUnixS: number): Ascent {
  const padEcef = geodeticToEcef({ ...PAD, heightM: PAD.heightM + VEHICLE_HALF_LENGTH_M });
  const r0 = ecefVectorToEci(padEcef, launchUnixS);
  let s: State = { t: launchUnixS, r: r0, v: earthSpin(r0) };
  const up0 = unit(r0);
  const north0 = unit(sub([0, 0, 1], scale(up0, up0[2])));
  const east0 = cross(north0, up0);
  const az = ASCENT.azimuthDeg * deg;
  const heading0 = add(scale(north0, Math.cos(az)), east0, Math.sin(az));
  const rows: Row[] = [];
  const events: { label: string; t: number }[] = [];
  const record = (st: State) => rows.push(row(st));
  record(s);
  const dt = 0.05;
  let nextRecord = 1;
  let maxQ = { q: 0, t: launchUnixS };
  for (;;) {
    const e = s.t - launchUnixS;
    const up = unit(s.r);
    const vRel = sub(s.v, earthSpin(s.r));
    let thrustAccel = 0;
    let dir: Vector3 = up;
    if (e < ASCENT.stage1S) {
      // Stage 1: lift-off, a vertical rise to clear the tower, a pitch kick, then a gravity turn
      // along the air-relative velocity.
      thrustAccel = g0 * (1.45 + 1.9 * (e / ASCENT.stage1S) ** 1.6);
      if (e < 8) dir = up;
      else if (e < 20) {
        const kick = 4.2 * deg * (e - 8) / 12;
        dir = add(scale(up, Math.cos(kick)), heading0, Math.sin(kick));
      } else {
        dir = unit(vRel);
        if (dot(dir, up) > Math.cos(4.2 * deg)) dir = add(scale(up, Math.cos(4.2 * deg)), heading0, Math.sin(4.2 * deg));
      }
    } else if (e < ASCENT.stage1S + ASCENT.separationS) {
      thrustAccel = 0;
    } else {
      // Upper stage: thrust 0.62 g at ignition rising to about 2.9 g. Pitch above the local
      // horizontal is set so the vertical acceleration tracks a damped approach to target height.
      const e2 = e - ASCENT.stage1S - ASCENT.separationS;
      thrustAccel = g0 * 0.62 / (1 - e2 / 560);
      const rn = norm(s.r);
      const vr = dot(s.v, up);
      const vh = sub(s.v, scale(up, vr));
      const horizontal = unit(vh);
      const h = rn - RE;
      const desiredVertical = 1e-4 * (ASCENT.targetAltitudeM - h) - 0.02 * vr;
      const need = desiredVertical + EARTH_MU_M3_S2 / (rn * rn) - dot(vh, vh) / rn;
      const sinPitch = Math.max(-0.5, Math.min(0.9, need / thrustAccel));
      dir = add(scale(horizontal, Math.sqrt(1 - sinPitch * sinPitch)), up, sinPitch);
      const vCirc = Math.sqrt(EARTH_MU_M3_S2 / rn);
      if (norm(vh) >= vCirc) {
        record(s);
        events.push({ label: `Max-Q, ${(maxQ.q / 1000).toFixed(0)} kPa`, t: maxQ.t });
        events.push({ label: "Orbit insertion", t: s.t });
        return { rows, insertion: s, meco: launchUnixS + ASCENT.stage1S, events };
      }
      if (e2 > 520) throw new Error(`ascent did not reach orbit: h ${(h / 1e3).toFixed(0)} km, vh ${norm(vh).toFixed(0)} m/s`);
    }
    const q = 0.5 * 1.225 * Math.exp(-(norm(s.r) - RE) / 7200) * dot(vRel, vRel);
    if (q > maxQ.q) maxQ = { q, t: s.t };
    const thrust = scale(dir, thrustAccel);
    s = rk4(s, dt, (t, r) => add(gravity(t, r, false), thrust));
    if (s.t - launchUnixS >= nextRecord - 1e-9) { record(s); nextRecord += s.t - launchUnixS < 200 ? 1 : 2; }
    if (ecefToGeodetic(eciVectorToEcef(s.r, s.t)).heightM < -10) throw new Error("ascent hit the ground");
  }
}

export function row(s: State): Row {
  const r = (x: number, d: number) => Math.round(x * d) / d;
  return [r(s.t, 1000), r(s.r[0], 1), r(s.r[1], 1), r(s.r[2], 1), r(s.v[0], 1000), r(s.v[1], 1000), r(s.v[2], 1000)];
}

/** The state `shiftS` later in launch time: the same flight, turned with the Earth. */
export function shifted(s: State, shiftS: number): State {
  const a = EARTH_ROTATION_RAD_S * shiftS;
  return { t: s.t + shiftS, r: rotZ(s.r, a), v: rotZ(s.v, a) };
}

// --- Coasts and burns ------------------------------------------------------------------------------
const coastStep = (s: State): number => {
  const [moon] = bodiesAt(s.t);
  const d = Math.min(norm(s.r), norm(sub(s.r, moon)));
  return Math.max(0.5, Math.min(300, 0.02 * d / Math.max(norm(s.v), 300)));
};

export function coast(s: State, untilT: number, thirdBodies: boolean, onStep?: (s: State) => boolean | void, stepScale = 1): State {
  while (s.t < untilT - 1e-9) {
    const dt = Math.min(coastStep(s) * stepScale, untilT - s.t);
    s = rk4(s, dt, (t, r) => gravity(t, r, thirdBodies));
    if (onStep?.(s) === true) break;
  }
  return s;
}

// Translunar injection: the upper stage's 110 kN engine (Isp 462 s) on a 58 t stack, burning
// prograde for `burnS` seconds.
export const TLI = { thrustN: 110e3, ispS: 462, massKg: 58_000 };
export function tliBurn(s: State, burnS: number, onStep?: (s: State) => void): { end: State; deltaVMps: number } {
  const mdot = TLI.thrustN / (TLI.ispS * g0);
  const t0 = s.t;
  const dt = 1;
  while (s.t < t0 + burnS - 1e-9) {
    const h = Math.min(dt, t0 + burnS - s.t);
    s = rk4(s, h, (t, r, v) => add(gravity(t, r, true), scale(unit(v), TLI.thrustN / (TLI.massKg - mdot * (t - t0)))));
    onStep?.(s);
  }
  return { end: s, deltaVMps: TLI.ispS * g0 * Math.log(TLI.massKg / (TLI.massKg - mdot * burnS)) };
}

export interface FlybyResult {
  periluneT: number; periluneAltM: number; periluneRel: Vector3;
  returnPerigeeAltM: number; returnT: number;
  /** Out-of-plane distance of perilune from the Moon's orbit plane, m. */
  periluneOutOfPlaneM: number;
}

/** Coast from the end of TLI to the return perigee (vacuum), measuring the flyby. */
export function measureFlyby(s: State, stepScale = 1): FlybyResult {
  let best = { d: Infinity, t: 0, rel: [0, 0, 0] as Vector3, moonV: [0, 0, 0] as Vector3 };
  let passed = false;
  let perigee = { h: Infinity, t: 0 };
  let prevR = norm(s.r);
  coast(s, s.t + 12 * 86400, true, st => {
    const [moon] = bodiesAt(st.t);
    const rel = sub(st.r, moon);
    const d = norm(rel);
    if (!passed) {
      if (d < best.d) best = { d, t: st.t, rel, moonV: sub(bodiesAt(st.t + 60)[0], moon) };
      else if (d > best.d + 20_000e3) passed = true;
      return;
    }
    const rn = norm(st.r);
    if (rn - RE < perigee.h) perigee = { h: rn - RE, t: st.t };
    if (rn > prevR && rn < 60_000e3) return true; // past perigee
    prevR = rn;
  }, stepScale);
  const [moon] = bodiesAt(best.t);
  const normal = unit(cross(moon, best.moonV));
  return {
    periluneT: best.t, periluneAltM: best.d - MOON_RADIUS_M, periluneRel: best.rel,
    returnPerigeeAltM: passed ? perigee.h : Infinity, returnT: perigee.t,
    periluneOutOfPlaneM: dot(best.rel, normal),
  };
}

// --- Entry ---------------------------------------------------------------------------------------
// A capsule (9.3 t, 5 m heat shield, Cd 1.3, lift-to-drag 0.25) in an exponential atmosphere
// turning with the Earth; drogues, then mains, open below 9 km once it is subsonic.
export function flyEntry(s: State, onStep: (s: State, phase: string) => void): { splash: State; events: { label: string; t: number }[] } {
  const massKg = 9300;
  const beta = massKg / (1.3 * Math.PI * 2.5 * 2.5);
  const events: { label: string; t: number }[] = [];
  let chuteT = 0, interfaceLogged = false;
  // Canopy drag area: drogues at deployment, then three mains reefed open over a minute (m²).
  const canopy = (t: number): number => chuteT === 0 ? 0 : 40 + 960 * Math.min(1, Math.max(0, (t - chuteT - 20) / 60)) ** 2;
  const accel = (t: number, r: Vector3, v: Vector3): Vector3 => {
    const vr = sub(v, earthSpin(r));
    const h = norm(r) - RE;
    const rho = 1.225 * Math.exp(-Math.max(h, 0) / 7200);
    const sp = norm(vr);
    const along = unit(vr);
    const up = unit(r);
    const liftDir = unit(sub(up, scale(along, dot(up, along))));
    const drag = 0.5 * rho * sp * sp * (1 / beta + canopy(t) / massKg);
    // Bank control, reduced to one rule: lift up while descending; rolled to half lift-down once
    // the capsule starts to climb, so the entry skips gently instead of leaving the atmosphere.
    const climbing = dot(vr, up) > 0;
    const lift = chuteT === 0 ? (climbing ? -0.5 : 1) * 0.25 * 0.5 * rho * sp * sp / beta : 0;
    return add(add(gravity(t, r, false), along, -drag), liftDir, lift);
  };
  for (;;) {
    const h = altitude(s);
    const speed = norm(sub(s.v, earthSpin(s.r)));
    if (!interfaceLogged && h < 121.9e3) { interfaceLogged = true; events.push({ label: "Entry interface", t: s.t }); }
    if (chuteT === 0 && h < 9000 && speed < 220) { chuteT = s.t; events.push({ label: "Parachutes deploy", t: s.t }); }
    if (h > 1000e3) throw new Error("the capsule missed the atmosphere: re-solve the free return (--solve)");
    if (h <= 0) { events.push({ label: "Splashdown", t: s.t }); return { splash: s, events }; }
    s = rk4(s, chuteT ? 0.5 : 0.05, accel);
    onStep(s, chuteT ? "chutes" : "entry");
  }
}

export const peakEntryG = (rows: Row[]): number => {
  let peak = 0;
  for (let i = 1; i < rows.length; i++) {
    const dt = rows[i]![0] - rows[i - 1]![0];
    if (dt <= 0) continue;
    const dv = Math.hypot(rows[i]![4] - rows[i - 1]![4], rows[i]![5] - rows[i - 1]![5], rows[i]![6] - rows[i - 1]![6]);
    peak = Math.max(peak, dv / dt / g0);
  }
  return peak;
};

export { add, sub, scale, dot, cross, norm, unit, altitude, bodiesAt, rk4, gravity, earthSpin };
