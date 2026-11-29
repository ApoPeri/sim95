// Distances the camera's near plane is set from: it sits at half the distance to the nearest
// thing drawn, so a close-up keeps its foreground and the depth buffer keeps its precision.

import type { Vector3 } from "../../core/types.ts";

/**
 * Distance from `camera` to the wall of a cone from `apex` to `base` with the given half-angle
 * (an estimate that never exceeds the true distance by much). Inside the cone it is the distance
 * to the wall around the camera. It uses the cone's radius at the camera's place along the axis:
 * a camera beside the apex of a long cone is close to the apex, not thousands of km "inside" the
 * cone's base radius.
 */
export function coneWallDistance(camera: Vector3, apex: Vector3, base: Vector3, halfAngleRad: number): number {
  const axis: Vector3 = [base[0] - apex[0], base[1] - apex[1], base[2] - apex[2]];
  const toCamera: Vector3 = [camera[0] - apex[0], camera[1] - apex[1], camera[2] - apex[2]];
  const lengthSq = axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2];
  const t = lengthSq > 1e-24 ? Math.max(0, Math.min(1, (toCamera[0] * axis[0] + toCamera[1] * axis[1] + toCamera[2] * axis[2]) / lengthSq)) : 0;
  const half = Math.min(Math.max(0, halfAngleRad), Math.PI / 2 - 1e-6);
  const radiusThere = Math.sqrt(lengthSq) * t * Math.tan(half);
  const fromAxis = Math.hypot(toCamera[0] - axis[0] * t, toCamera[1] - axis[1] * t, toCamera[2] - axis[2] * t);
  return Math.abs(fromAxis - radiusThere) * Math.cos(half);
}
