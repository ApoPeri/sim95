// Local frames attached to an object, as axes expressed in ECI. These are the one definition
// each frame has: the sensor code, the attitude code, the cinematic camera and the frame graph
// (frame-graph.ts) all build on them.

import type { CartesianState, Vector3 } from "../types.ts";
import { ecefVectorToEci } from "./frames.ts";
import { finiteVector, positive } from "../validation.ts";
import { cross, magnitude, scale } from "../vector.ts";

/** Three orthonormal axes, each expressed in the parent frame (the columns of the rotation). */
export interface FrameAxes {
  readonly x: Vector3;
  readonly y: Vector3;
  readonly z: Vector3;
}

export const IDENTITY_AXES: FrameAxes = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

const angularRoundoffTolerance = 32 * Number.EPSILON;

// Normalizes after scaling by the largest component, so tiny and huge vectors keep precision.
function unit(vector: Vector3, name: string): Vector3 {
  finiteVector(vector, name);
  const maximum = Math.max(Math.abs(vector[0]), Math.abs(vector[1]), Math.abs(vector[2]));
  positive(maximum, `${name} magnitude`);
  const scaled: Vector3 = [vector[0] / maximum, vector[1] / maximum, vector[2] / maximum];
  return scale(scaled, 1 / magnitude(scaled));
}

/**
 * A satellite's local-vertical, local-horizontal frame (LVLH) in ECI: +Z to nadir, +X along the
 * horizontal part of the inertial velocity, +Y = Z × X (against the orbit normal). Sensor
 * pointing modes and the attitude rings are defined in it.
 */
export function lvlhAxes(state: CartesianState<"ECI">): FrameAxes {
  const z = scale(unit(state.positionM, "geocentric radius"), -1);
  const velocity = unit(state.velocityMps, "velocityMps");
  const momentum = cross(z, velocity);
  if (magnitude(momentum) <= angularRoundoffTolerance) throw new RangeError("angular momentum is zero or numerically unresolved");
  const x = unit(cross(momentum, z), "horizontal inertial velocity");
  const y = unit(cross(z, x), "angular momentum");
  return { x, y, z };
}

/**
 * East, north and up at a geodetic latitude and longitude, in ECEF. Up is the ellipsoid normal.
 * At a pole, "north" is taken along the given meridian (away from it at the south pole).
 */
export function enuAxesEcef(latitudeRad: number, longitudeRad: number): { readonly east: Vector3; readonly north: Vector3; readonly up: Vector3 } {
  const sinLat = Math.sin(latitudeRad), cosLat = Math.cos(latitudeRad);
  const sinLon = Math.sin(longitudeRad), cosLon = Math.cos(longitudeRad);
  return {
    east: [-sinLon, cosLon, 0],
    north: [-sinLat * cosLon, -sinLat * sinLon, cosLat],
    up: [cosLat * cosLon, cosLat * sinLon, sinLat],
  };
}

/** East, north and up at a site, in ECI at the given time. As FrameAxes: x east, y north, z up. */
export function enuAxesEci(latitudeRad: number, longitudeRad: number, timeUnixS: number): FrameAxes {
  const { east, north, up } = enuAxesEcef(latitudeRad, longitudeRad);
  return { x: ecefVectorToEci(east, timeUnixS), y: ecefVectorToEci(north, timeUnixS), z: ecefVectorToEci(up, timeUnixS) };
}

/** A vector given in a frame's own coordinates, expressed in the parent the axes are given in. */
export function vectorFromAxes(axes: FrameAxes, local: Vector3): Vector3 {
  return [
    axes.x[0] * local[0] + axes.y[0] * local[1] + axes.z[0] * local[2],
    axes.x[1] * local[0] + axes.y[1] * local[1] + axes.z[1] * local[2],
    axes.x[2] * local[0] + axes.y[2] * local[1] + axes.z[2] * local[2],
  ];
}

/** A parent-frame vector in the frame's own coordinates. */
export function vectorToAxes(axes: FrameAxes, vector: Vector3): Vector3 {
  return [
    axes.x[0] * vector[0] + axes.x[1] * vector[1] + axes.x[2] * vector[2],
    axes.y[0] * vector[0] + axes.y[1] * vector[1] + axes.y[2] * vector[2],
    axes.z[0] * vector[0] + axes.z[1] * vector[1] + axes.z[2] * vector[2],
  ];
}

/** Columns of the right-handed rotation by `angle` about one coordinate axis. */
function axisRotation(axis: "X" | "Y" | "Z", angle: number): FrameAxes {
  const c = Math.cos(angle), s = Math.sin(angle);
  switch (axis) {
    case "X": return { x: [1, 0, 0], y: [0, c, s], z: [0, -s, c] };
    case "Y": return { x: [c, 0, -s], y: [0, 1, 0], z: [s, 0, c] };
    case "Z": return { x: [c, s, 0], y: [-s, c, 0], z: [0, 0, 1] };
  }
}

/** Axes `child` (given in `parent`'s coordinates) expressed where `parent` is expressed. */
export function composeAxes(parent: FrameAxes, child: FrameAxes): FrameAxes {
  return { x: vectorFromAxes(parent, child.x), y: vectorFromAxes(parent, child.y), z: vectorFromAxes(parent, child.z) };
}

/**
 * The axes reached by intrinsic Euler rotations: about the sequence's first axis by the first
 * angle, then about the new second axis, then about the new third. Expressed in the starting axes.
 */
export function eulerAxes(sequence: string, anglesRad: Vector3): FrameAxes {
  let axes = IDENTITY_AXES;
  for (let index = 0; index < 3; index += 1) axes = composeAxes(axes, axisRotation(sequence[index] as "X" | "Y" | "Z", anglesRad[index]!));
  return axes;
}

export type Quaternion = readonly [number, number, number, number];

export function normalizeQuaternion(q: Quaternion): Quaternion {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(length > 0) || !Number.isFinite(length)) throw new RangeError("quaternion must be nonzero and finite");
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

/** Spherical interpolation between two quaternions along the shorter arc; the result is unit length. */
export function slerpQuaternion(from: Quaternion, to: Quaternion, fraction: number): Quaternion {
  const a = normalizeQuaternion(from);
  let b = normalizeQuaternion(to);
  let cosine = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  // q and −q are the same rotation: take the one nearer `from`.
  if (cosine < 0) { b = [-b[0], -b[1], -b[2], -b[3]]; cosine = -cosine; }
  let wa: number, wb: number;
  if (cosine > 0.9995) { wa = 1 - fraction; wb = fraction; } else {
    const angle = Math.acos(cosine), sine = Math.sin(angle);
    wa = Math.sin((1 - fraction) * angle) / sine;
    wb = Math.sin(fraction * angle) / sine;
  }
  return normalizeQuaternion([wa * a[0] + wb * b[0], wa * a[1] + wb * b[1], wa * a[2] + wb * b[2], wa * a[3] + wb * b[3]]);
}
