import { HARRIS_PRIESTER_MAX_HEIGHT_M, harrisPriesterDensity } from "../environment/atmosphere.ts";
import { solarIlluminationFractionEarthMoon } from "../environment/eclipse.ts";
import { EGM96 } from "../environment/egm96.ts";
import { MOON_GRAVITY } from "../environment/moon-gravity.ts";
import { moonFixedAxesEci } from "../frames/body-surface.ts";
import { MOON_ROTATION_RATE_RAD_S } from "../environment/moon-orientation.ts";
import { applyMatrix, transpose } from "../frames/earth-orientation.ts";
import { earthAngularVelocityRadS, earthOrientationVersion, eciToEcefMatrix } from "../frames/frames.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { gravityAccelerationEcef, prepareGravityField, type PreparedGravityField } from "../environment/gravity-field.ts";
import { createRkf78Workspace, rkf78Step, type Derivative } from "./integrator.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../environment/moon.ts";
import { orbitalPeriod, propagateTwoBody, validateOrbitalElements } from "./orbit.ts";
import { ASTRONOMICAL_UNIT_M, sunPositionEciM } from "../environment/sun.ts";
import type { CartesianState, CentralBody, NumericalForceModel, OrbitalElements, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";

/**
 * Numerical orbit propagation: Cowell's method with an adaptive RKF7(8)
 * integrator and EGM96 gravity, the Sun as a point mass, the Moon's degree-3 field near it, Harris-Priester drag
 * and cannonball solar radiation pressure with a conical Earth shadow.
 *
 * The rest of the core asks for states at arbitrary times, so each
 * (orbit, force model) pair owns a lazily extended ephemeris: the integrator
 * runs outward from the orbit epoch in both directions, stores every accepted
 * step (position, velocity, acceleration), and queries are answered by
 * quintic Hermite interpolation between neighbouring steps.
 */

export const DEFAULT_NUMERICAL_FORCE_MODEL: NumericalForceModel = Object.freeze({
  gravityDegree: 20,
  gravityOrder: 20,
  sunGravity: true,
  moonGravity: true,
  drag: true,
  solarRadiationPressure: true,
  // GMAT DefaultSC spacecraft properties, so validation runs need no edits.
  massKg: 850,
  dragAreaM2: 15,
  dragCoefficient: 2.2,
  srpAreaM2: 1,
  reflectivityCoefficient: 1.8,
});

export const SUN_GM_M3_S2 = 1.32712440018e20;
export { MOON_GM_M3_S2 };
/** Solar radiation pressure at 1 AU: 1367 W/m² / c. */
export const SOLAR_PRESSURE_AT_1AU_N_M2 = 4.56e-6;
/** Furthest the ephemeris is integrated from the orbit epoch, either direction. */
export const NUMERICAL_SPAN_LIMIT_S = 60 * 86400;
/** Integration stops when geodetic height falls below this (re-entry). */
export const REENTRY_HEIGHT_M = 100e3;

const RELATIVE_TOLERANCE = 1e-11;
const POSITION_TOLERANCE_M = 1e-4;
const VELOCITY_TOLERANCE_MPS = 1e-7;
const MIN_STEP_S = 1e-3;
const EXTEND_CHUNK_S = 6 * 3600;
const NODE_SIZE = 10; // t, r(3), v(3), a(3)

export function validateNumericalForceModel(model: NumericalForceModel): void {
  if (typeof model !== "object" || model === null) throw new TypeError("Force model must be an object");
  if (!Number.isInteger(model.gravityDegree) || model.gravityDegree < 0 || model.gravityDegree > EGM96.maxDegree) throw new RangeError(`Gravity degree must be an integer from 0 to ${EGM96.maxDegree}`);
  if (!Number.isInteger(model.gravityOrder) || model.gravityOrder < 0 || model.gravityOrder > model.gravityDegree) throw new RangeError("Gravity order must be an integer from 0 to the gravity degree");
  for (const key of ["sunGravity", "moonGravity", "drag", "solarRadiationPressure"] as const) {
    if (typeof model[key] !== "boolean") throw new TypeError(`Force model ${key} must be true or false`);
  }
  positive(model.massKg, "massKg");
  if (model.moonGravityDegree !== undefined && (!Number.isInteger(model.moonGravityDegree) || model.moonGravityDegree < 0 || model.moonGravityDegree > MOON_GRAVITY.maxDegree)) {
    throw new RangeError(`Moon gravity degree must be an integer from 0 to ${MOON_GRAVITY.maxDegree}`);
  }
  inRange(model.dragAreaM2, 0, 1e6, "dragAreaM2");
  inRange(model.dragCoefficient, 0, 10, "dragCoefficient");
  inRange(model.srpAreaM2, 0, 1e6, "srpAreaM2");
  inRange(model.reflectivityCoefficient, 0, 2, "reflectivityCoefficient");
}

export interface ForceContext {
  readonly field: PreparedGravityField;
  /** The Moon's field (degree 3), used for its pull on a spacecraft near it. */
  readonly moonField: PreparedGravityField;
  /** The Moon's fixed axes at a recent time, turned about its pole for nearby times. */
  moonAxes?: { readonly timeUnixS: number; readonly x: Vector3; readonly y: Vector3; readonly z: Vector3 };
  readonly model: NumericalForceModel;
  /** Harris-Priester cos^n exponent: 2 for low inclination, 6 above 45°. */
  readonly bulgeExponent: number;
}

export function createForceContext(model: NumericalForceModel, inclinationRad: number): ForceContext {
  validateNumericalForceModel(model);
  return {
    field: prepareGravityField(EGM96, model.gravityDegree, model.gravityOrder),
    moonField: prepareGravityField(MOON_GRAVITY, model.moonGravityDegree ?? MOON_GRAVITY.maxDegree, model.moonGravityDegree ?? MOON_GRAVITY.maxDegree),
    model,
    bulgeExponent: inclinationRad > Math.PI / 4 && inclinationRad < (3 * Math.PI) / 4 ? 6 : 2,
  };
}

/** Total acceleration (m/s², ECI) on a spacecraft at the given ECI state. */
export function numericalAccelerationEci(context: ForceContext, timeUnixS: number, r: Vector3, v: Vector3): Vector3 {
  const { model } = context;
  const toEcef = eciToEcefMatrix(timeUnixS);
  const rEcef = applyMatrix(toEcef, r);
  let [ax, ay, az] = applyMatrix(transpose(toEcef), gravityAccelerationEcef(context.field, rEcef));

  const needSun = model.sunGravity || model.solarRadiationPressure || model.drag;
  const sun = needSun ? sunPositionEciM(timeUnixS) : null;
  if (model.sunGravity && sun) [ax, ay, az] = addThirdBody(ax, ay, az, r, sun, SUN_GM_M3_S2);
  const moon = model.moonGravity || (model.solarRadiationPressure && model.srpAreaM2 > 0) ? moonPositionEciM(timeUnixS) : null;
  if (model.moonGravity && moon) [ax, ay, az] = addMoonGravity(context, timeUnixS, ax, ay, az, r, moon);

  if (model.drag && model.dragAreaM2 > 0 && sun) {
    const heightM = ecefToGeodetic(rEcef).heightM;
    if (heightM < HARRIS_PRIESTER_MAX_HEIGHT_M) {
      const rNorm = Math.hypot(r[0], r[1], r[2]);
      const sunNorm = Math.hypot(sun[0], sun[1], sun[2]);
      const density = harrisPriesterDensity(heightM, [r[0] / rNorm, r[1] / rNorm, r[2] / rNorm], [sun[0] / sunNorm, sun[1] / sunNorm, sun[2] / sunNorm], context.bulgeExponent);
      // Velocity relative to an atmosphere co-rotating with the Earth.
      // Earth's spin axis is ECI z to within precession/nutation; the error is far below the drag model's.
      const omega = earthAngularVelocityRadS(timeUnixS);
      const vx = v[0] + omega * r[1];
      const vy = v[1] - omega * r[0];
      const vz = v[2];
      const speed = Math.hypot(vx, vy, vz);
      const factor = -0.5 * model.dragCoefficient * (model.dragAreaM2 / model.massKg) * density * speed;
      ax += factor * vx;
      ay += factor * vy;
      az += factor * vz;
    }
  }

  if (model.solarRadiationPressure && model.srpAreaM2 > 0 && sun && moon) {
    const dx = r[0] - sun[0];
    const dy = r[1] - sun[1];
    const dz = r[2] - sun[2];
    const distance = Math.hypot(dx, dy, dz);
    const illumination = solarIlluminationFractionEarthMoon(r, sun, moon);
    if (illumination > 0) {
      const ratio = ASTRONOMICAL_UNIT_M / distance;
      const factor = illumination * SOLAR_PRESSURE_AT_1AU_N_M2 * model.reflectivityCoefficient * (model.srpAreaM2 / model.massKg) * ratio * ratio / distance;
      ax += factor * dx;
      ay += factor * dy;
      az += factor * dz;
    }
  }
  return [ax, ay, az];
}

/**
 * Within this distance of the Moon's centre its pull uses the degree-3 field; farther out the
 * field's terms fall below 1e-6 of the point mass (they shrink as (R/r)²) and a point mass serves.
 */
const LUNAR_FIELD_RADIUS_M = 6.6e7;

/** Longest time the Moon's axes are carried by its spin alone before they are recomputed. */
const MOON_AXES_REUSE_S = 600;

/**
 * The Moon's fixed axes in ECI. The full orientation model is costly, so it is evaluated at most
 * every MOON_AXES_REUSE_S and turned about the pole at the mean spin rate in between: over ten
 * minutes the libration and precession terms move the axes by under 1e-6 degrees.
 */
function moonAxesAt(context: ForceContext, timeUnixS: number): readonly [Vector3, Vector3, Vector3] {
  let cached = context.moonAxes;
  if (!cached || Math.abs(timeUnixS - cached.timeUnixS) > MOON_AXES_REUSE_S) {
    const [x, y, z] = moonFixedAxesEci(timeUnixS);
    cached = context.moonAxes = { timeUnixS, x, y, z };
  }
  const angle = MOON_ROTATION_RATE_RAD_S * (timeUnixS - cached.timeUnixS);
  if (angle === 0) return [cached.x, cached.y, cached.z];
  const c = Math.cos(angle), s = Math.sin(angle);
  const { x, y, z } = cached;
  return [
    [x[0] * c + y[0] * s, x[1] * c + y[1] * s, x[2] * c + y[2] * s],
    [y[0] * c - x[0] * s, y[1] * c - x[1] * s, y[2] * c - x[2] * s],
    z,
  ];
}

/**
 * The Moon's pull in the geocentric frame: its direct attraction on the spacecraft (the degree-3
 * field in Moon-fixed axes near the Moon, else a point mass) less its attraction on the Earth.
 */
function addMoonGravity(context: ForceContext, timeUnixS: number, ax: number, ay: number, az: number, r: Vector3, moon: Vector3): Vector3 {
  const rx = r[0] - moon[0], ry = r[1] - moon[1], rz = r[2] - moon[2];
  const distance = Math.hypot(rx, ry, rz);
  if (distance >= LUNAR_FIELD_RADIUS_M || distance === 0 || context.moonField.degree < 2) return addThirdBody(ax, ay, az, r, moon, MOON_GM_M3_S2);
  const [x, y, z] = moonAxesAt(context, timeUnixS);
  const fixed: Vector3 = [rx * x[0] + ry * x[1] + rz * x[2], rx * y[0] + ry * y[1] + rz * y[2], rx * z[0] + ry * z[1] + rz * z[2]];
  const g = gravityAccelerationEcef(context.moonField, fixed);
  const b3 = Math.hypot(moon[0], moon[1], moon[2]) ** 3;
  return [
    ax + g[0] * x[0] + g[1] * y[0] + g[2] * z[0] - MOON_GM_M3_S2 * moon[0] / b3,
    ay + g[0] * x[1] + g[1] * y[1] + g[2] * z[1] - MOON_GM_M3_S2 * moon[1] / b3,
    az + g[0] * x[2] + g[1] * y[2] + g[2] * z[2] - MOON_GM_M3_S2 * moon[2] / b3,
  ];
}

function addThirdBody(ax: number, ay: number, az: number, r: Vector3, body: Vector3, gm: number): Vector3 {
  const dx = body[0] - r[0];
  const dy = body[1] - r[1];
  const dz = body[2] - r[2];
  const d3 = Math.hypot(dx, dy, dz) ** 3;
  const b3 = Math.hypot(body[0], body[1], body[2]) ** 3;
  return [ax + gm * (dx / d3 - body[0] / b3), ay + gm * (dy / d3 - body[1] / b3), az + gm * (dz / d3 - body[2] / b3)];
}

interface Branch {
  readonly direction: 1 | -1;
  /** Packed nodes, NODE_SIZE numbers each, ordered outward from the epoch. */
  nodes: Float64Array;
  count: number;
  stepS: number;
  /** Set when integration can go no further in this direction. */
  stopReason: string | null;
}

function isoTime(timeUnixS: number): string {
  return new Date(timeUnixS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Two-body initial state of the orbit at its epoch, relative to Earth, in ECI. */
export function initialStateEci(orbit: OrbitalElements, centralBody: CentralBody, earthGmM3S2: number): CartesianState<"ECI"> {
  if (centralBody === "earth") return propagateTwoBody(orbit, orbit.epochUnixS, earthGmM3S2);
  const relative = propagateTwoBody(orbit, orbit.epochUnixS, MOON_GM_M3_S2);
  const moon = moonStateEci(orbit.epochUnixS);
  return {
    frame: "ECI", timeUnixS: orbit.epochUnixS,
    positionM: [relative.positionM[0] + moon.positionM[0], relative.positionM[1] + moon.positionM[1], relative.positionM[2] + moon.positionM[2]],
    velocityMps: [relative.velocityMps[0] + moon.velocityMps[0], relative.velocityMps[1] + moon.velocityMps[1], relative.velocityMps[2] + moon.velocityMps[2]],
  };
}

/** Distances beyond which the lunar-impact test is worth evaluating (perigee minus radius, with margin). */
const LUNAR_IMPACT_CHECK_RADIUS_M = 3.4e8;

export class NumericalEphemeris {
  readonly epochUnixS: number;
  readonly centralBody: CentralBody;
  readonly context: ForceContext;
  readonly maxStepS: number;
  /** earthOrientationVersion() at construction; the Earth-fixed gravity field depends on it. */
  readonly frameVersion = earthOrientationVersion();
  private readonly forward: Branch;
  private readonly backward: Branch;
  private readonly derivative: Derivative;
  private readonly work = createRkf78Workspace(6);

  constructor(orbit: OrbitalElements, model: NumericalForceModel, centralBody: CentralBody = "earth") {
    validateOrbitalElements(orbit);
    if (centralBody !== "earth" && centralBody !== "moon") throw new RangeError("Central body must be earth or moon");
    if (centralBody === "moon" && !model.moonGravity) throw new RangeError("Moon-centred orbits need Moon gravity in the force model");
    this.context = createForceContext(model, orbit.inclinationRad);
    this.epochUnixS = orbit.epochUnixS;
    this.centralBody = centralBody;
    const earthGm = this.context.field.gmM3S2;
    const centralGm = centralBody === "moon" ? MOON_GM_M3_S2 : earthGm;
    this.maxStepS = Math.min(orbitalPeriod(orbit.semiMajorAxisM, centralGm) / 40, 600);
    this.derivative = (t, y, out) => {
      const a = numericalAccelerationEci(this.context, t, [y[0]!, y[1]!, y[2]!], [y[3]!, y[4]!, y[5]!]);
      out[0] = y[3]!; out[1] = y[4]!; out[2] = y[5]!;
      out[3] = a[0]; out[4] = a[1]; out[5] = a[2];
    };
    const initial = initialStateEci(orbit, centralBody, earthGm);
    const acceleration = numericalAccelerationEci(this.context, orbit.epochUnixS, initial.positionM, initial.velocityMps);
    const node = new Float64Array(NODE_SIZE * 64);
    node.set([orbit.epochUnixS, ...initial.positionM, ...initial.velocityMps, ...acceleration]);
    this.forward = { direction: 1, nodes: node, count: 1, stepS: this.maxStepS / 8, stopReason: null };
    this.backward = { direction: -1, nodes: node.slice(), count: 1, stepS: this.maxStepS / 8, stopReason: null };
  }

  /** Number of stored integration steps (both directions, epoch counted once). */
  get nodeCount(): number { return this.forward.count + this.backward.count - 1; }

  state(timeUnixS: number): CartesianState<"ECI"> {
    finite(timeUnixS, "timeUnixS");
    const branch = timeUnixS >= this.epochUnixS ? this.forward : this.backward;
    const offset = (timeUnixS - this.epochUnixS) * branch.direction;
    if (offset > NUMERICAL_SPAN_LIMIT_S) {
      throw new RangeError(`Numerical propagation is limited to ${NUMERICAL_SPAN_LIMIT_S / 86400} days from the orbit epoch (${isoTime(this.epochUnixS)}); requested ${isoTime(timeUnixS)}`);
    }
    this.extend(branch, timeUnixS);
    return this.interpolate(branch, timeUnixS);
  }

  private nodeTime(branch: Branch, index: number): number { return branch.nodes[index * NODE_SIZE]!; }

  private extend(branch: Branch, timeUnixS: number): void {
    const dir = branch.direction;
    const lastTime = this.nodeTime(branch, branch.count - 1);
    if ((timeUnixS - lastTime) * dir <= 0) return;
    if (branch.stopReason) throw new RangeError(branch.stopReason);
    const limit = this.epochUnixS + dir * NUMERICAL_SPAN_LIMIT_S;
    const target = (timeUnixS + dir * EXTEND_CHUNK_S - limit) * dir > 0 ? limit : timeUnixS + dir * EXTEND_CHUNK_S;

    const base = (branch.count - 1) * NODE_SIZE;
    let t = branch.nodes[base]!;
    const y = branch.nodes.slice(base + 1, base + 7);
    const k0 = new Float64Array(6);
    k0.set(y.subarray(3, 6), 0);
    k0.set(branch.nodes.subarray(base + 7, base + 10), 3);
    const yNew = new Float64Array(6);
    const err = new Float64Array(6);
    let h = branch.stepS;
    while ((target - t) * dir > 0) {
      const remaining = Math.abs(target - t);
      const step = Math.min(h, remaining);
      rkf78Step(this.derivative, t, y, dir * step, k0, this.work, yNew, err);
      let norm = 0;
      for (let i = 0; i < 6; i++) {
        const tolerance = (i < 3 ? POSITION_TOLERANCE_M : VELOCITY_TOLERANCE_MPS) + RELATIVE_TOLERANCE * Math.max(Math.abs(y[i]!), Math.abs(yNew[i]!));
        norm = Math.max(norm, Math.abs(err[i]!) / tolerance);
      }
      const factor = norm === 0 ? 4 : Math.min(4, Math.max(0.2, 0.9 * norm ** (-1 / 8)));
      if (norm > 1) {
        h = step * factor;
        if (h < MIN_STEP_S) {
          branch.stopReason = `Numerical propagation step size collapsed at ${isoTime(t)}`;
          throw new RangeError(branch.stopReason);
        }
        continue;
      }
      t += dir * step;
      y.set(yNew);
      this.derivative(t, y, k0);
      this.push(branch, t, y, k0);
      if (step === h) h = Math.min(this.maxStepS, step * factor);
      const heightM = this.heightM(t, y);
      if (heightM < REENTRY_HEIGHT_M) {
        branch.stopReason = `Satellite re-entered (height below ${REENTRY_HEIGHT_M / 1000} km) at ${isoTime(t)}; numerical propagation stops there`;
        break;
      }
      if (this.lunarImpact(t, y)) {
        branch.stopReason = `Satellite impacted the Moon at ${isoTime(t)}; numerical propagation stops there`;
        break;
      }
    }
    branch.stepS = h;
    if (branch.stopReason && (timeUnixS - this.nodeTime(branch, branch.count - 1)) * dir > 0) throw new RangeError(branch.stopReason);
  }

  private heightM(timeUnixS: number, y: Float64Array): number {
    const radius = Math.hypot(y[0]!, y[1]!, y[2]!);
    if (radius < 1e6) return -Infinity;
    return ecefToGeodetic(applyMatrix(eciToEcefMatrix(timeUnixS), [y[0]!, y[1]!, y[2]!])).heightM;
  }

  private lunarImpact(timeUnixS: number, y: Float64Array): boolean {
    if (Math.hypot(y[0]!, y[1]!, y[2]!) < LUNAR_IMPACT_CHECK_RADIUS_M) return false;
    const moon = moonPositionEciM(timeUnixS);
    return Math.hypot(y[0]! - moon[0], y[1]! - moon[1], y[2]! - moon[2]) < MOON_RADIUS_M;
  }

  private push(branch: Branch, t: number, y: Float64Array, k: Float64Array): void {
    if ((branch.count + 1) * NODE_SIZE > branch.nodes.length) {
      const grown = new Float64Array(branch.nodes.length * 2);
      grown.set(branch.nodes);
      branch.nodes = grown;
    }
    const base = branch.count * NODE_SIZE;
    branch.nodes[base] = t;
    for (let i = 0; i < 6; i++) branch.nodes[base + 1 + i] = y[i]!;
    for (let i = 0; i < 3; i++) branch.nodes[base + 7 + i] = k[3 + i]!;
    branch.count++;
  }

  private interpolate(branch: Branch, timeUnixS: number): CartesianState<"ECI"> {
    const dir = branch.direction;
    // Largest index whose time is not beyond the request (outward ordering).
    let lo = 0;
    let hi = branch.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.nodeTime(branch, mid) - timeUnixS) * dir <= 0) lo = mid;
      else hi = mid - 1;
    }
    const nodes = branch.nodes;
    const a = lo * NODE_SIZE;
    if (nodes[a] === timeUnixS || lo === branch.count - 1) {
      return { frame: "ECI", timeUnixS, positionM: [nodes[a + 1]!, nodes[a + 2]!, nodes[a + 3]!], velocityMps: [nodes[a + 4]!, nodes[a + 5]!, nodes[a + 6]!] };
    }
    const b = a + NODE_SIZE;
    const t0 = nodes[a]!;
    const h = nodes[b]! - t0;
    const s = (timeUnixS - t0) / h;
    const s2 = s * s;
    const s3 = s2 * s;
    const s4 = s3 * s;
    const s5 = s4 * s;
    // Quintic Hermite basis matching position, velocity and acceleration at both ends.
    const h00 = 1 - 10 * s3 + 15 * s4 - 6 * s5;
    const h01 = 10 * s3 - 15 * s4 + 6 * s5;
    const h10 = s - 6 * s3 + 8 * s4 - 3 * s5;
    const h11 = -4 * s3 + 7 * s4 - 3 * s5;
    const h20 = 0.5 * s2 - 1.5 * s3 + 1.5 * s4 - 0.5 * s5;
    const h21 = 0.5 * s3 - s4 + 0.5 * s5;
    const d00 = -30 * s2 + 60 * s3 - 30 * s4;
    const d10 = 1 - 18 * s2 + 32 * s3 - 15 * s4;
    const d11 = -12 * s2 + 28 * s3 - 15 * s4;
    const d20 = s - 4.5 * s2 + 6 * s3 - 2.5 * s4;
    const d21 = 1.5 * s2 - 4 * s3 + 2.5 * s4;
    const position: number[] = [];
    const velocity: number[] = [];
    for (let i = 0; i < 3; i++) {
      const p0 = nodes[a + 1 + i]!, p1 = nodes[b + 1 + i]!;
      const v0 = nodes[a + 4 + i]!, v1 = nodes[b + 4 + i]!;
      const a0 = nodes[a + 7 + i]!, a1 = nodes[b + 7 + i]!;
      position.push(h00 * p0 + h01 * p1 + h * (h10 * v0 + h11 * v1) + h * h * (h20 * a0 + h21 * a1));
      velocity.push(d00 * (p0 - p1) / h + d10 * v0 + d11 * v1 + h * (d20 * a0 + d21 * a1));
    }
    return { frame: "ECI", timeUnixS, positionM: position as unknown as Vector3, velocityMps: velocity as unknown as Vector3 };
  }
}

// Ephemerides are keyed by object identity first (the common case: the same
// immutable mission objects queried every frame), then by value so that
// cloned missions (undo, workers, reloads) reuse finished integrations.
let byIdentity = new WeakMap<OrbitalElements, WeakMap<NumericalForceModel, NumericalEphemeris>>();
const byValue = new Map<string, NumericalEphemeris>();
const VALUE_CACHE_LIMIT = 256;

function valueKey(orbit: OrbitalElements, model: NumericalForceModel, centralBody: CentralBody): string {
  return JSON.stringify([centralBody, orbit.semiMajorAxisM, orbit.eccentricity, orbit.inclinationRad, orbit.raanRad, orbit.argumentOfPeriapsisRad, orbit.meanAnomalyRad, orbit.epochUnixS,
    model.gravityDegree, model.gravityOrder, model.sunGravity, model.moonGravity, model.moonGravityDegree ?? MOON_GRAVITY.maxDegree, model.drag, model.solarRadiationPressure, model.massKg, model.dragAreaM2, model.dragCoefficient, model.srpAreaM2, model.reflectivityCoefficient]);
}

export function numericalEphemeris(orbit: OrbitalElements, model: NumericalForceModel = DEFAULT_NUMERICAL_FORCE_MODEL, centralBody: CentralBody = "earth"): NumericalEphemeris {
  let models = byIdentity.get(orbit);
  const cached = models?.get(model);
  if (cached && cached.frameVersion === earthOrientationVersion() && cached.centralBody === centralBody) return cached;
  const key = `${earthOrientationVersion()}|${valueKey(orbit, model, centralBody)}`;
  let ephemeris = byValue.get(key);
  if (ephemeris) {
    byValue.delete(key);
  } else {
    ephemeris = new NumericalEphemeris(orbit, model, centralBody);
  }
  byValue.set(key, ephemeris);
  if (byValue.size > VALUE_CACHE_LIMIT) byValue.delete(byValue.keys().next().value!);
  if (!models) { models = new WeakMap(); byIdentity.set(orbit, models); }
  models.set(model, ephemeris);
  return ephemeris;
}

export function clearNumericalEphemerisCache(): void {
  byIdentity = new WeakMap();
  byValue.clear();
}

export function propagateNumerical(satellite: { orbit: OrbitalElements; forceModel?: NumericalForceModel; centralBody?: CentralBody }, timeUnixS: number): CartesianState<"ECI"> {
  return numericalEphemeris(satellite.orbit, satellite.forceModel ?? DEFAULT_NUMERICAL_FORCE_MODEL, satellite.centralBody ?? "earth").state(timeUnixS);
}
