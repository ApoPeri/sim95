import {
  EARTH_ROTATION_RAD_S,
  ROTATION_REFERENCE_ANGLE_RAD,
  ROTATION_REFERENCE_UNIX_S,
  TAU,
} from "./constants.ts";
import type { CartesianState, Frame, Vector3 } from "./types.ts";
import { finite, finiteVector } from "./validation.ts";
import { add, cross, subtract } from "./vector.ts";

const angularVelocityRadS: Vector3 = [0, 0, EARTH_ROTATION_RAD_S];

function validateState(state: CartesianState<Frame>, expectedFrame: Frame): void {
  if (state.frame !== expectedFrame) throw new RangeError(`state.frame must be ${expectedFrame}`);
  finite(state.timeUnixS, "timeUnixS");
  finiteVector(state.positionM, "positionM");
  finiteVector(state.velocityMps, "velocityMps");
}

function rotateAboutZ(vector: Vector3, angleRad: number): Vector3 {
  const cosine = Math.cos(angleRad);
  const sine = Math.sin(angleRad);
  const rotated: Vector3 = [
    cosine * vector[0] - sine * vector[1],
    sine * vector[0] + cosine * vector[1],
    vector[2],
  ];
  finiteVector(rotated, "rotated vector");
  return rotated;
}

export function earthRotationAngle(timeUnixS: number): number {
  finite(timeUnixS, "timeUnixS");
  const angle = (ROTATION_REFERENCE_ANGLE_RAD + EARTH_ROTATION_RAD_S * (timeUnixS - ROTATION_REFERENCE_UNIX_S)) % TAU;
  const normalized = angle < 0 ? angle + TAU : angle;
  return normalized === 0 || normalized === TAU ? 0 : normalized;
}

export function eciVectorToEcef(vector: Vector3, timeUnixS: number): Vector3 {
  finiteVector(vector, "vector");
  return rotateAboutZ(vector, -earthRotationAngle(timeUnixS));
}

export function eciToEcef(state: CartesianState<"ECI">): CartesianState<"ECEF"> {
  validateState(state, "ECI");
  const angleRad = earthRotationAngle(state.timeUnixS);
  const positionM = rotateAboutZ(state.positionM, -angleRad);
  const velocityMps = subtract(rotateAboutZ(state.velocityMps, -angleRad), cross(angularVelocityRadS, positionM));
  finiteVector(velocityMps, "transformed velocityMps");
  return { frame: "ECEF", timeUnixS: state.timeUnixS, positionM, velocityMps };
}

export function ecefToEci(state: CartesianState<"ECEF">): CartesianState<"ECI"> {
  validateState(state, "ECEF");
  const angleRad = earthRotationAngle(state.timeUnixS);
  const positionM = rotateAboutZ(state.positionM, angleRad);
  const velocityMps = rotateAboutZ(add(state.velocityMps, cross(angularVelocityRadS, state.positionM)), angleRad);
  return { frame: "ECI", timeUnixS: state.timeUnixS, positionM, velocityMps };
}
