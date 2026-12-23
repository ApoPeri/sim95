// Orbit editing by direct manipulation: the geometry of an orbit's handles (periapsis,
// apoapsis, ascending node, inclination knob, the satellite itself) and the element
// changes that dragging each one makes.
//
// Handles are drawn on the osculating orbit at the display time (`OrbitShape`), which is
// where the satellite actually flies. A drag changes that shape; the change is then carried
// over to the satellite's stored epoch elements as a difference, so a J2-drifted or
// manoeuvred orbit moves the way the handle did. Positions are in ECI axes relative to the
// central body's centre, in metres.
import { EARTH_J2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { CartesianState, OrbitalElements, SatelliteAsset, Vector3 } from "../types.ts";
import { elementsFromState } from "./orbit.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";

export type OrbitHandle = "periapsis" | "apoapsis" | "node" | "inclination" | "satellite";

/** The osculating orbit at display time; trueAnomalyRad places the satellite on it. */
export interface OrbitShape {
  readonly semiMajorAxisM: number;
  readonly eccentricity: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly argumentOfPeriapsisRad: number;
  readonly trueAnomalyRad: number;
}

/** Limits the edit keeps to: periapsis above the surface, a bound orbit inside the body's reach. */
export interface OrbitEditLimits {
  readonly bodyRadiusM: number;
  readonly maxSemiMajorAxisM: number;
}

/** Lowest periapsis an edit moves an orbit to, above the mean surface. */
export const MIN_EDIT_PERIAPSIS_ALTITUDE_M = 100_000;
export const MAX_EDIT_ECCENTRICITY = 0.95;

const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const wrapPositive = (rad: number): number => ((rad % TAU) + TAU) % TAU;
const wrapSigned = (rad: number): number => Math.atan2(Math.sin(rad), Math.cos(rad));
const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

/**
 * The osculating shape of a state relative to the central body. `wasCircular`: how the same
 * orbit was last shown, when it is drawn frame after frame (see showsAsCircular).
 */
export function orbitShapeFromState(state: CartesianState<"ECI">, mu: number, wasCircular?: boolean): OrbitShape {
  const elements = elementsFromState(state, mu);
  const e = elements.eccentricity;
  const E = solveKeplerSimple(elements.meanAnomalyRad, e);
  const nu = 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
  const shape = {
    semiMajorAxisM: elements.semiMajorAxisM, eccentricity: e, inclinationRad: elements.inclinationRad,
    raanRad: elements.raanRad, argumentOfPeriapsisRad: elements.argumentOfPeriapsisRad, trueAnomalyRad: wrapPositive(nu),
  };
  // A circular orbit has no periapsis: its argument is a convention (0, on the node). Put
  // the apse handles where they don't cover the node or the inclination knob; the
  // satellite keeps its place (argument of latitude).
  if (!showsAsCircular(e, wasCircular)) return shape;
  const u = shape.argumentOfPeriapsisRad + shape.trueAnomalyRad;
  return { ...shape, argumentOfPeriapsisRad: CIRCULAR_DISPLAY_ARGP_RAD, trueAnomalyRad: wrapPositive(u - CIRCULAR_DISPLAY_ARGP_RAD) };
}

/** Below this an orbit counts as circular, with periapsis placed for display. */
export const CIRCULAR_ECCENTRICITY = 1e-4;
/**
 * Whether to place periapsis for display. A numerically flown near-circular orbit's eccentricity
 * wanders across any one threshold, and its apse handles would jump each time; so an orbit
 * already shown one way keeps it until it is well past the threshold.
 */
export function showsAsCircular(eccentricity: number, was?: boolean): boolean {
  return eccentricity < (was === undefined ? CIRCULAR_ECCENTRICITY : was ? 1.5 * CIRCULAR_ECCENTRICITY : 0.2 * CIRCULAR_ECCENTRICITY);
}
const CIRCULAR_DISPLAY_ARGP_RAD = 225 * Math.PI / 180;

function solveKeplerSimple(mean: number, e: number): number {
  let E = e < 0.8 ? mean : Math.PI;
  for (let k = 0; k < 50; k++) {
    const step = (E - e * Math.sin(E) - mean) / (1 - e * Math.cos(E));
    E -= step;
    if (Math.abs(step) < 1e-13) break;
  }
  return E;
}

/** Orbit-plane axes: P toward periapsis, Q 90° ahead in the direction of motion, W the orbit normal, N the ascending node. */
export function orbitAxes(shape: Pick<OrbitShape, "inclinationRad" | "raanRad" | "argumentOfPeriapsisRad">): { P: Vector3; Q: Vector3; W: Vector3; N: Vector3 } {
  const cO = Math.cos(shape.raanRad), sO = Math.sin(shape.raanRad);
  const cw = Math.cos(shape.argumentOfPeriapsisRad), sw = Math.sin(shape.argumentOfPeriapsisRad);
  const ci = Math.cos(shape.inclinationRad), si = Math.sin(shape.inclinationRad);
  return {
    P: [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si],
    Q: [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si],
    W: [sO * si, -cO * si, ci],
    N: [cO, sO, 0],
  };
}

/** Radius at a true anomaly. */
export function conicRadius(shape: Pick<OrbitShape, "semiMajorAxisM" | "eccentricity">, trueAnomalyRad: number): number {
  const e = shape.eccentricity;
  return shape.semiMajorAxisM * (1 - e * e) / (1 + e * Math.cos(trueAnomalyRad));
}

/** A point on the orbit at a true anomaly. */
export function conicPoint(shape: Omit<OrbitShape, "trueAnomalyRad">, trueAnomalyRad: number): Vector3 {
  const { P, Q } = orbitAxes(shape);
  const r = conicRadius(shape, trueAnomalyRad);
  const c = r * Math.cos(trueAnomalyRad), s = r * Math.sin(trueAnomalyRad);
  return [P[0] * c + Q[0] * s, P[1] * c + Q[1] * s, P[2] * c + Q[2] * s];
}

/** Where each handle sits. The node and inclination knob ride on the orbit at argument of latitude 0° and 90°. */
export function handlePosition(shape: OrbitShape, handle: OrbitHandle): Vector3 {
  const w = shape.argumentOfPeriapsisRad;
  switch (handle) {
    case "periapsis": return conicPoint(shape, 0);
    case "apoapsis": return conicPoint(shape, Math.PI);
    case "node": return conicPoint(shape, -w);
    case "inclination": return conicPoint(shape, Math.PI / 2 - w);
    case "satellite": return conicPoint(shape, shape.trueAnomalyRad);
  }
}

/** The plane a handle is dragged in, through the body centre: its normal. */
export function dragPlaneNormal(shape: OrbitShape, handle: OrbitHandle): Vector3 {
  if (handle === "node") return [0, 0, 1];
  // The inclination knob swings about the line of nodes.
  if (handle === "inclination") return orbitAxes(shape).N;
  return orbitAxes(shape).W;
}

/**
 * The shape after dragging a handle to `point` (on its drag plane, relative to the centre).
 * Periapsis and apoapsis move freely in the orbit plane: the direction turns the apse line
 * (argument of periapsis), the distance sets that apse with the other one held. The node
 * turns the plane about the pole (RAAN); the knob tilts it about the line of nodes
 * (inclination); the satellite slides along the orbit (true anomaly).
 */
export function dragShape(shape: OrbitShape, handle: OrbitHandle, point: Vector3, limits: OrbitEditLimits): OrbitShape {
  const { P, Q, N } = orbitAxes(shape);
  const inPlane = Math.atan2(dot(point, Q), dot(point, P));
  const distance = Math.hypot(dot(point, P), dot(point, Q));
  const rp = shape.semiMajorAxisM * (1 - shape.eccentricity);
  const ra = shape.semiMajorAxisM * (1 + shape.eccentricity);
  const floor = Math.min(rp, limits.bodyRadiusM + MIN_EDIT_PERIAPSIS_ALTITUDE_M);
  const maxApse = 2 * Math.max(limits.maxSemiMajorAxisM, shape.semiMajorAxisM) - floor;
  const apses = (periapsis: number, apoapsis: number): Pick<OrbitShape, "semiMajorAxisM" | "eccentricity"> => {
    const a = (periapsis + apoapsis) / 2;
    const e = (apoapsis - periapsis) / (apoapsis + periapsis);
    // Very eccentric orbits keep their periapsis and give up apoapsis.
    const maxE = Math.max(MAX_EDIT_ECCENTRICITY, shape.eccentricity);
    if (e <= maxE) return { semiMajorAxisM: a, eccentricity: e };
    return { semiMajorAxisM: periapsis / (1 - maxE), eccentricity: maxE };
  };
  switch (handle) {
    case "periapsis": {
      const periapsis = clamp(distance, floor, ra);
      return { ...shape, ...apses(periapsis, ra), argumentOfPeriapsisRad: wrapPositive(shape.argumentOfPeriapsisRad + inPlane), trueAnomalyRad: wrapPositive(shape.trueAnomalyRad - inPlane) };
    }
    case "apoapsis": {
      const apoapsis = clamp(distance, rp, maxApse);
      const turn = wrapSigned(inPlane - Math.PI);
      return { ...shape, ...apses(rp, apoapsis), argumentOfPeriapsisRad: wrapPositive(shape.argumentOfPeriapsisRad + turn), trueAnomalyRad: wrapPositive(shape.trueAnomalyRad - turn) };
    }
    case "node":
      // The node handle sits on the orbit at argument of latitude 0°, along the node line.
      return { ...shape, raanRad: wrapPositive(Math.atan2(point[1], point[0])) };
    case "inclination": {
      const e1: Vector3 = [-N[1], N[0], 0];
      const tilt = Math.atan2(point[2], dot(point, e1));
      return { ...shape, inclinationRad: clamp(tilt < -Math.PI / 2 ? Math.PI : tilt, 0, Math.PI) };
    }
    case "satellite":
      return { ...shape, trueAnomalyRad: wrapPositive(shape.trueAnomalyRad + wrapSigned(inPlane - shape.trueAnomalyRad)) };
  }
}

/** Mean anomaly from true anomaly. */
export function meanFromTrue(trueAnomalyRad: number, eccentricity: number): number {
  const e = eccentricity;
  const E = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(trueAnomalyRad / 2), Math.sqrt(1 + e) * Math.cos(trueAnomalyRad / 2));
  return E - e * Math.sin(E);
}

/**
 * The epoch elements after a drag: the change from `from` to `to` (two shapes at display
 * time) added onto `orbit`, kept valid for the body.
 */
export function applyShapeChange(orbit: OrbitalElements, from: OrbitShape, to: OrbitShape, limits: OrbitEditLimits): OrbitalElements {
  const meanChange = wrapSigned(meanFromTrue(to.trueAnomalyRad, to.eccentricity) - meanFromTrue(from.trueAnomalyRad, from.eccentricity));
  const floor = Math.min(orbit.semiMajorAxisM * (1 - orbit.eccentricity), limits.bodyRadiusM + MIN_EDIT_PERIAPSIS_ALTITUDE_M);
  const maxE = Math.max(MAX_EDIT_ECCENTRICITY, orbit.eccentricity);
  let a = clamp(orbit.semiMajorAxisM + (to.semiMajorAxisM - from.semiMajorAxisM), floor, Math.max(limits.maxSemiMajorAxisM, orbit.semiMajorAxisM));
  let e = clamp(orbit.eccentricity + (to.eccentricity - from.eccentricity), 0, maxE);
  if (a * (1 - e) < floor) e = Math.max(0, 1 - floor / a);
  if (e > maxE) { e = maxE; a = Math.max(a, floor / (1 - maxE)); }
  return {
    ...orbit,
    semiMajorAxisM: a,
    eccentricity: e,
    inclinationRad: clamp(orbit.inclinationRad + (to.inclinationRad - from.inclinationRad), 0, Math.PI),
    raanRad: wrapPositive(orbit.raanRad + wrapSigned(to.raanRad - from.raanRad)),
    argumentOfPeriapsisRad: wrapPositive(orbit.argumentOfPeriapsisRad + wrapSigned(to.argumentOfPeriapsisRad - from.argumentOfPeriapsisRad)),
    meanAnomalyRad: wrapPositive(orbit.meanAnomalyRad + meanChange),
  };
}

/** One keyboard step on a handle: ←/→ turn its angle, ↑/↓ raise or lower an apse. */
export function nudgeShape(shape: OrbitShape, handle: OrbitHandle, direction: "left" | "right" | "up" | "down", fine: boolean, limits: OrbitEditLimits): OrbitShape {
  const angle = (fine ? 0.1 : 1) * Math.PI / 180 * (direction === "right" || direction === "up" ? 1 : -1);
  const radial = direction === "up" || direction === "down";
  if (radial && (handle === "periapsis" || handle === "apoapsis")) {
    const r = conicRadius(shape, handle === "periapsis" ? 0 : Math.PI);
    const scale = 1 + (fine ? 0.0005 : 0.005) * (direction === "up" ? 1 : -1);
    const along = handle === "periapsis" ? 0 : Math.PI;
    return dragShape(shape, handle, inPlanePoint(shape, along, r * scale), limits);
  }
  if (radial) return shape;
  switch (handle) {
    case "periapsis": case "apoapsis":
      return { ...shape, argumentOfPeriapsisRad: wrapPositive(shape.argumentOfPeriapsisRad + angle), trueAnomalyRad: wrapPositive(shape.trueAnomalyRad - angle) };
    case "node": return { ...shape, raanRad: wrapPositive(shape.raanRad + angle) };
    case "inclination": return { ...shape, inclinationRad: clamp(shape.inclinationRad + angle, 0, Math.PI) };
    case "satellite": return { ...shape, trueAnomalyRad: wrapPositive(shape.trueAnomalyRad + angle) };
  }
}

function inPlanePoint(shape: OrbitShape, trueAnomalyRad: number, radiusM: number): Vector3 {
  const { P, Q } = orbitAxes(shape);
  const c = radiusM * Math.cos(trueAnomalyRad), s = radiusM * Math.sin(trueAnomalyRad);
  return [P[0] * c + Q[0] * s, P[1] * c + Q[1] * s, P[2] * c + Q[2] * s];
}

/**
 * Where a pointer ray drags a handle on its plane (through the origin, with `normal`).
 * Seen nearly edge-on, a ray–plane hit runs off toward infinity with tiny pointer moves, so
 * below GRAZING_COSINE the ray instead meets a plane facing the viewer through `anchor` (the
 * handle where the drag began), and that point is dropped onto the drag plane. The handle
 * then follows the pointer smoothly at any viewing angle.
 */
export function dragPlanePoint(origin: Vector3, direction: Vector3, normal: Vector3, anchor: Vector3): Vector3 | null {
  const length = Math.hypot(...direction);
  if (!(length > 0)) return null;
  const d: Vector3 = [direction[0] / length, direction[1] / length, direction[2] / length];
  if (Math.abs(dot(d, normal)) >= GRAZING_COSINE) return rayPlanePoint(origin, d, normal);
  const toAnchor: Vector3 = [anchor[0] - origin[0], anchor[1] - origin[1], anchor[2] - origin[2]];
  const t = dot(toAnchor, d);
  if (t <= 0) return null;
  const hit: Vector3 = [origin[0] + d[0] * t, origin[1] + d[1] * t, origin[2] + d[2] * t];
  const off = dot(hit, normal);
  return [hit[0] - normal[0] * off, hit[1] - normal[1] * off, hit[2] - normal[2] * off];
}
const GRAZING_COSINE = 0.35;

/** Ray (origin, direction) meets the plane through the origin with this normal; null when edge-on or behind. */
export function rayPlanePoint(origin: Vector3, direction: Vector3, normal: Vector3): Vector3 | null {
  const denom = dot(direction, normal);
  if (Math.abs(denom) < 1e-6 * Math.hypot(...direction)) return null;
  const t = -dot(origin, normal) / denom;
  if (t <= 0) return null;
  return [origin[0] + direction[0] * t, origin[1] + direction[1] * t, origin[2] + direction[2] * t];
}

/**
 * The epoch elements that fly `to` at `timeUnixS`. Two-body and J2 satellites (and a TLE
 * satellite, which flies J2 once its elements are edited) are solved exactly by running
 * the propagator's secular rates back to the epoch. Numerically flown, Moon-centred or
 * manoeuvring satellites take the change from `from` to `to` added to their epoch elements.
 */
export function epochElementsForShape(satellite: Pick<SatelliteAsset, "orbit" | "propagator" | "centralBody" | "maneuvers">, from: OrbitShape, to: OrbitShape, timeUnixS: number, mu: number, limits: OrbitEditLimits): OrbitalElements {
  const orbit = satellite.orbit;
  if (satellite.propagator === "numerical" || satellite.centralBody === "moon" || satellite.maneuvers?.length) return applyShapeChange(orbit, from, to, limits);
  const a = to.semiMajorAxisM, e = to.eccentricity, i = to.inclinationRad;
  const dt = timeUnixS - orbit.epochUnixS;
  const n = Math.sqrt(mu / a ** 3);
  const mean = meanFromTrue(to.trueAnomalyRad, e);
  if (satellite.propagator === "twoBody") {
    return { ...orbit, semiMajorAxisM: a, eccentricity: e, inclinationRad: i, raanRad: wrapPositive(to.raanRad), argumentOfPeriapsisRad: wrapPositive(to.argumentOfPeriapsisRad), meanAnomalyRad: wrapPositive(mean - n * dt) };
  }
  // propagateJ2's secular rates, run backwards.
  const p = a * (1 - e * e);
  const j2s = n * WGS84_SEMI_MAJOR_AXIS_M ** 2 * EARTH_J2 / (p * p);
  const sin2 = Math.sin(i) ** 2;
  return {
    ...orbit, semiMajorAxisM: a, eccentricity: e, inclinationRad: i,
    raanRad: wrapPositive(to.raanRad + 1.5 * j2s * Math.cos(i) * dt),
    argumentOfPeriapsisRad: wrapPositive(to.argumentOfPeriapsisRad - 0.75 * j2s * (4 - 5 * sin2) * dt),
    meanAnomalyRad: wrapPositive(mean - (n + 0.75 * j2s * Math.sqrt(1 - e * e) * (2 - 3 * sin2)) * dt),
  };
}

/** What a handle drag changes, as differences to add to every member of a constellation. */
export interface ElementChange {
  readonly semiMajorAxisM: number;
  readonly eccentricity: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly argumentOfPeriapsisRad: number;
  readonly meanAnomalyRad: number;
  /** For members that start circular: the argument of periapsis they take on (their own is a convention). */
  readonly circularArgumentOfPeriapsisRad: number;
}

/** The change one handle makes, from `from` to `to`, keeping to that handle's own elements. */
export function handleChange(handle: OrbitHandle, from: OrbitShape, to: OrbitShape): ElementChange {
  const zero: ElementChange = { semiMajorAxisM: 0, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, circularArgumentOfPeriapsisRad: to.argumentOfPeriapsisRad };
  switch (handle) {
    case "node": return { ...zero, raanRad: wrapSigned(to.raanRad - from.raanRad) };
    case "inclination": return { ...zero, inclinationRad: to.inclinationRad - from.inclinationRad };
    case "satellite": return { ...zero, meanAnomalyRad: wrapSigned(meanFromTrue(to.trueAnomalyRad, to.eccentricity) - meanFromTrue(from.trueAnomalyRad, from.eccentricity)) };
    case "periapsis": case "apoapsis": return {
      ...zero, semiMajorAxisM: to.semiMajorAxisM - from.semiMajorAxisM, eccentricity: to.eccentricity - from.eccentricity,
      argumentOfPeriapsisRad: from.eccentricity < CIRCULAR_ECCENTRICITY ? 0 : wrapSigned(to.argumentOfPeriapsisRad - from.argumentOfPeriapsisRad),
    };
  }
}

/** A member's epoch elements with a constellation change added, kept valid for the body. */
export function shiftElements(orbit: OrbitalElements, change: ElementChange, limits: OrbitEditLimits): OrbitalElements {
  const floor = Math.min(orbit.semiMajorAxisM * (1 - orbit.eccentricity), limits.bodyRadiusM + MIN_EDIT_PERIAPSIS_ALTITUDE_M);
  const maxE = Math.max(MAX_EDIT_ECCENTRICITY, orbit.eccentricity);
  const a = clamp(orbit.semiMajorAxisM + change.semiMajorAxisM, floor, Math.max(limits.maxSemiMajorAxisM, orbit.semiMajorAxisM));
  let e = clamp(orbit.eccentricity + change.eccentricity, 0, maxE);
  if (a * (1 - e) < floor) e = Math.max(0, 1 - floor / a);
  // A circular member becoming eccentric takes the dragged periapsis direction; its
  // satellite keeps its argument of latitude.
  const fromCircular = orbit.eccentricity < CIRCULAR_ECCENTRICITY && e >= CIRCULAR_ECCENTRICITY;
  const argp = fromCircular ? change.circularArgumentOfPeriapsisRad : orbit.argumentOfPeriapsisRad + change.argumentOfPeriapsisRad;
  const argpTurn = fromCircular ? wrapSigned(argp - orbit.argumentOfPeriapsisRad) : 0;
  return {
    ...orbit, semiMajorAxisM: a, eccentricity: e,
    inclinationRad: clamp(orbit.inclinationRad + change.inclinationRad, 0, Math.PI),
    raanRad: wrapPositive(orbit.raanRad + change.raanRad),
    argumentOfPeriapsisRad: wrapPositive(argp),
    meanAnomalyRad: wrapPositive(orbit.meanAnomalyRad + change.meanAnomalyRad - argpTurn),
  };
}

/** Edit limits about Earth or the Moon. */
export function orbitEditLimits(body: "earth" | "moon" | undefined): OrbitEditLimits {
  return body === "moon" ? { bodyRadiusM: MOON_RADIUS_M, maxSemiMajorAxisM: 60_000_000 } : { bodyRadiusM: WGS84_SEMI_MAJOR_AXIS_M, maxSemiMajorAxisM: 400_000_000 };
}
