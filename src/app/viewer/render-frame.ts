import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { liftAboveEllipsoid } from "../../core/frames/geodesy.ts";
import { MINIMUM_CAMERA_ALTITUDE_M } from "../../core/view/cinematic-timeline.ts";
import type { Vector3 } from "../../core/types.ts";

export function toRenderCoordinates(positionM: Vector3): Vector3 {
  return [
    positionM[0] / WGS84_SEMI_MAJOR_AXIS_M,
    positionM[2] / WGS84_SEMI_MAJOR_AXIS_M,
    -positionM[1] / WGS84_SEMI_MAJOR_AXIS_M,
  ];
}

export function fromRenderCoordinates(position: Vector3): Vector3 {
  return [
    position[0] * WGS84_SEMI_MAJOR_AXIS_M,
    -position[2] * WGS84_SEMI_MAJOR_AXIS_M,
    position[1] * WGS84_SEMI_MAJOR_AXIS_M,
  ];
}

// Keeps a render-space camera position outside the Earth, whatever produced it:
// a scripted shot, a blend between two shots, follow mode, or a user drag.
export function liftRenderPointAboveEarth(position: Vector3, minimumAltitudeM = MINIMUM_CAMERA_ALTITUDE_M): Vector3 {
  return toRenderCoordinates(liftAboveEllipsoid(fromRenderCoordinates(position), minimumAltitudeM));
}
