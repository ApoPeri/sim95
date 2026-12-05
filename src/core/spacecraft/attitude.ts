// Kinematic attitude profiles.
//
// Reference: the two-vector "align/constrain" construction (TRIAD), Markley &
// Crassidis, Fundamentals of Spacecraft Attitude Determination and Control (2014),
// §5.2; the same construction underlies GMAT's NadirPointing model
// (BodyAlignmentVector/BodyConstraintVector) and STK's Aligned and Constrained
// profile. The attitude is a function of the ECI state and time only: there are no
// actuators, rates or slew limits, so the commanded attitude is achieved exactly.
import { vectorFromAxes, vectorToAxes, type FrameAxes } from "../frames/local-frames.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import type { AttitudeOffset, AttitudeProfile, AttitudeTarget, CartesianState, Vector3 } from "../types.ts";
import { finite, finiteVector } from "../validation.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";

export const ATTITUDE_TARGETS: readonly AttitudeTarget[] = ["nadir", "zenith", "velocity", "antiVelocity", "orbitNormal", "antiOrbitNormal", "sun", "antiSun"];

// Body axes expressed in ECI: column i of the body→ECI rotation matrix.
export type BodyAxes = FrameAxes;

const parallelTolerance = 1e-9;

function unit(vector: Vector3, name: string): Vector3 {
  const length = magnitude(vector);
  if (!(length > 0) || !Number.isFinite(length)) throw new RangeError(`${name} must be a nonzero finite vector`);
  return scale(vector, 1 / length);
}

export function validateAttitude(attitude: AttitudeProfile): void {
  if (!attitude || typeof attitude !== "object" || Array.isArray(attitude)) throw new RangeError("attitude must be an object");
  if (attitude.mode === "inertial") {
    const q = attitude.quaternion;
    if (!Array.isArray(q) || q.length !== 4 || !q.every(Number.isFinite)) throw new RangeError("attitude.quaternion must contain four finite numbers");
    if (Math.abs(Math.hypot(...q) - 1) > 1e-6) throw new RangeError("attitude.quaternion must be unit length");
    return;
  }
  if (attitude.mode !== "alignConstrain") throw new RangeError("attitude.mode must be alignConstrain or inertial");
  for (const key of ["primaryTarget", "secondaryTarget"] as const) {
    if (!ATTITUDE_TARGETS.includes(attitude[key])) throw new RangeError(`attitude.${key} must be one of ${ATTITUDE_TARGETS.join(", ")}`);
  }
  finiteVector(attitude.primaryBody, "attitude.primaryBody");
  finiteVector(attitude.secondaryBody, "attitude.secondaryBody");
  const primary = unit(attitude.primaryBody, "attitude.primaryBody");
  const secondary = unit(attitude.secondaryBody, "attitude.secondaryBody");
  if (magnitude(cross(primary, secondary)) < 1e-6) throw new RangeError("attitude primaryBody and secondaryBody must not be parallel");
}

/**
 * The body a satellite orbits, as its geocentric ECI state: nadir, velocity and the orbit
 * normal are taken relative to it. Omitted, it is the Earth's centre at rest. A satellite
 * orbiting the Moon passes the Moon's state (see attitudeCentre in central-body.ts): its
 * geocentric velocity is dominated by the Moon's own motion and can point anywhere.
 */
export interface AttitudeCentre {
  readonly positionM: Vector3;
  readonly velocityMps: Vector3;
  /** The body's radius (m), for views of its surface; the Earth's when omitted. */
  readonly radiusM?: number;
}

export function attitudeTargetDirection(target: AttitudeTarget, state: CartesianState<"ECI">, centre?: AttitudeCentre): Vector3 {
  // Orbit-relative targets about the central body; the Sun from the satellite's true position.
  const r = centre ? subtract(state.positionM, centre.positionM) : state.positionM;
  const v = centre ? subtract(state.velocityMps, centre.velocityMps) : state.velocityMps;
  switch (target) {
    case "nadir": return unit(scale(r, -1), "nadir");
    case "zenith": return unit(r, "zenith");
    case "velocity": return unit(v, "velocity");
    case "antiVelocity": return unit(scale(v, -1), "anti-velocity");
    case "orbitNormal": return unit(cross(r, v), "orbit normal");
    case "antiOrbitNormal": return unit(cross(v, r), "anti-orbit normal");
    case "sun": return unit(subtract(sunPositionEciM(state.timeUnixS), state.positionM), "sun");
    case "antiSun": return unit(subtract(state.positionM, sunPositionEciM(state.timeUnixS)), "anti-sun");
  }
}

// Orthonormal triad (a, b, a×b) with a along `first` and b in the first/second plane.
function triad(first: Vector3, second: Vector3): [Vector3, Vector3, Vector3] | null {
  const a = unit(first, "triad first");
  const c = cross(a, second);
  const length = magnitude(c);
  if (length < parallelTolerance) return null;
  const n = scale(c, 1 / length);
  return [a, cross(n, a), n];
}

// Any unit vector perpendicular to `a`, used when the constraint is degenerate.
function perpendicular(a: Vector3): Vector3 {
  const axis: Vector3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  return unit(subtract(axis, scale(a, dot(axis, a))), "perpendicular");
}

/** The axes of a frame given by a unit quaternion [x, y, z, w] that maps frame vectors to parent vectors. */
export function quaternionAxes(q: readonly [number, number, number, number]): BodyAxes {
  const [x, y, z, w] = q;
  return {
    x: [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
    y: [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
    z: [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)],
  };
}

// The body axes in ECI for an attitude profile at a state. When the secondary
// target is parallel to the primary target (e.g. sun at the orbit's nadir), the
// roll about the primary axis is undefined; the orbit-normal is then used as the
// constraint so the result stays continuous and defined.
export function bodyAxesEci(attitude: AttitudeProfile, state: CartesianState<"ECI">, centre?: AttitudeCentre): BodyAxes {
  if (!state || state.frame !== "ECI") throw new RangeError("state.frame must be ECI");
  finite(state.timeUnixS, "timeUnixS");
  if (attitude.mode === "inertial") return quaternionAxes(attitude.quaternion);
  const reference = attitudeTargetDirection(attitude.primaryTarget, state, centre);
  const constraint = attitudeTargetDirection(attitude.secondaryTarget, state, centre);
  return alignConstrainAxes(attitude.primaryBody, reference, attitude.secondaryBody, constraint, attitudeTargetDirection("orbitNormal", state, centre));
}

/**
 * The two-vector (TRIAD) construction: the axes, in the directions' frame, that put
 * `primaryBody` along `reference` and turn about it to bring `secondaryBody` as close as
 * possible to `constraint`. When the constraint is parallel to the reference, `fallback`
 * stands in for it (then any perpendicular), so the result is always defined.
 */
export function alignConstrainAxes(primaryBody: Vector3, reference: Vector3, secondaryBody: Vector3, constraint: Vector3, fallback: Vector3): BodyAxes {
  const bodyTriad = triad(primaryBody, secondaryBody);
  if (!bodyTriad) throw new RangeError("attitude primaryBody and secondaryBody must not be parallel");
  const eciTriad = triad(reference, constraint) ?? triad(reference, fallback) ?? triad(reference, perpendicular(reference))!;
  // R = Σ eci_i ⊗ body_i maps body vectors to ECI; its columns are the body axes.
  const column = (axis: 0 | 1 | 2): Vector3 => {
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < 3; i += 1) {
      const weight = bodyTriad[i]![axis];
      x += eciTriad[i]![0] * weight;
      y += eciTriad[i]![1] * weight;
      z += eciTriad[i]![2] * weight;
    }
    return [x, y, z];
  };
  return { x: column(0), y: column(1), z: column(2) };
}

/** A body-frame vector in ECI. */
export function bodyToEci(axes: BodyAxes, vector: Vector3): Vector3 {
  return vectorFromAxes(axes, vector);
}

/** An ECI vector in body coordinates. */
export function eciToBody(axes: BodyAxes, vector: Vector3): Vector3 {
  return vectorToAxes(axes, vector);
}

export function validateAttitudeOffset(offset: AttitudeOffset): void {
  if (!offset || typeof offset !== "object" || Array.isArray(offset)) throw new RangeError("attitudeOffset must be an object");
  finite(offset.azimuthRad, "attitudeOffset.azimuthRad");
  finite(offset.elevationRad, "attitudeOffset.elevationRad");
  if (Math.abs(offset.elevationRad) > Math.PI / 2) throw new RangeError("attitudeOffset.elevationRad must be within ±90°");
}

// Applies an azimuth/elevation gimbal offset (yaw about +Z, then pitch about the
// rotated +Y) to profile axes. A missing or zero offset returns the axes unchanged.
export function applyAttitudeOffset(axes: BodyAxes, offset: AttitudeOffset | undefined): BodyAxes {
  if (!offset || (offset.azimuthRad === 0 && offset.elevationRad === 0)) return axes;
  const ca = Math.cos(offset.azimuthRad), sa = Math.sin(offset.azimuthRad);
  const ce = Math.cos(offset.elevationRad), se = Math.sin(offset.elevationRad);
  // Columns of Rz(az)·Ry(el), expressed in the profile body frame.
  const x: Vector3 = [ca * ce, sa * ce, -se];
  const y: Vector3 = [-sa, ca, 0];
  const z: Vector3 = [ca * se, sa * se, ce];
  return { x: bodyToEci(axes, x), y: bodyToEci(axes, y), z: bodyToEci(axes, z) };
}

// The satellite's body axes in ECI: attitude profile plus manual offset.
export function satelliteBodyAxes(bus: { readonly attitude: AttitudeProfile; readonly attitudeOffset?: AttitudeOffset }, state: CartesianState<"ECI">, centre?: AttitudeCentre): BodyAxes {
  return applyAttitudeOffset(bodyAxesEci(bus.attitude, state, centre), bus.attitudeOffset);
}
