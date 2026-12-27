import {
  applyMatrix, SIMPLIFIED_EARTH_ORIENTATION, transpose, uniformRotationAngle,
  type EarthOrientationModel, type Matrix3,
} from "./earth-orientation.ts";
import type { CartesianState, Frame, Vector3 } from "../types.ts";
import { finite, finiteVector } from "../validation.ts";

// The active Earth-orientation model. Every ECI↔ECEF conversion in the core
// goes through it. The default is the simplified uniform rotation; the app may
// switch to the table-driven IAU-76/FK5 model (see earth-orientation.ts).
let activeModel: EarthOrientationModel = SIMPLIFIED_EARTH_ORIENTATION;
let modelVersion = 0;

/** Selects the Earth-orientation model; null restores the simplified model. */
export function setEarthOrientationModel(model: EarthOrientationModel | null): void {
  const next = model ?? SIMPLIFIED_EARTH_ORIENTATION;
  if (next === activeModel) return;
  activeModel = next;
  modelVersion++;
}

export function getEarthOrientationModel(): EarthOrientationModel { return activeModel; }

/** Changes whenever the model changes; caches of Earth-fixed results key on it. */
export function earthOrientationVersion(): number { return modelVersion; }

export function isSimplifiedFrames(): boolean { return activeModel === SIMPLIFIED_EARTH_ORIENTATION; }

function validateState(state: CartesianState<Frame>, expectedFrame: Frame): void {
  if (state.frame !== expectedFrame) throw new RangeError(`state.frame must be ${expectedFrame}`);
  finite(state.timeUnixS, "timeUnixS");
  finiteVector(state.positionM, "positionM");
  finiteVector(state.velocityMps, "velocityMps");
}

// Every satellite in a frame turns by the same angle: keep its sine and cosine.
let lastAngleRad = Number.NaN, lastCosine = 1, lastSine = 0;

function rotateAboutZ(vector: Vector3, angleRad: number): Vector3 {
  if (angleRad !== lastAngleRad) { lastAngleRad = angleRad; lastCosine = Math.cos(angleRad); lastSine = Math.sin(angleRad); }
  const cosine = lastCosine;
  const sine = lastSine;
  const rotated: Vector3 = [
    cosine * vector[0] - sine * vector[1],
    sine * vector[0] + cosine * vector[1],
    vector[2],
  ];
  finiteVector(rotated, "rotated vector");
  return rotated;
}

/** ω × r for ω along +z. */
function spin(omegaRadS: number, position: Vector3): Vector3 {
  return [-omegaRadS * position[1], omegaRadS * position[0], 0];
}

/** Sidereal angle of the active model (uniform angle, or GAST under IAU-76/FK5). */
export function earthRotationAngle(timeUnixS: number): number {
  finite(timeUnixS, "timeUnixS");
  return activeModel === SIMPLIFIED_EARTH_ORIENTATION ? uniformRotationAngle(timeUnixS) : activeModel.siderealAngleRad(timeUnixS);
}

/** ECI → ECEF rotation matrix (r_ecef = M r_eci) of the active model. */
export function eciToEcefMatrix(timeUnixS: number): Matrix3 {
  finite(timeUnixS, "timeUnixS");
  return activeModel.eciToEcefMatrix(timeUnixS);
}

export function earthAngularVelocityRadS(timeUnixS: number): number {
  return activeModel.angularVelocityRadS(timeUnixS);
}

export function eciVectorToEcef(vector: Vector3, timeUnixS: number): Vector3 {
  finiteVector(vector, "vector");
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) return rotateAboutZ(vector, -earthRotationAngle(timeUnixS));
  return applyMatrix(eciToEcefMatrix(timeUnixS), vector);
}

export function ecefVectorToEci(vector: Vector3, timeUnixS: number): Vector3 {
  finiteVector(vector, "vector");
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) return rotateAboutZ(vector, earthRotationAngle(timeUnixS));
  return applyMatrix(transpose(eciToEcefMatrix(timeUnixS)), vector);
}

/** Converts a vector in the mean equator and equinox of date (analytic Sun/Moon series) to ECI. */
export function meanOfDateVectorToEci(vector: Vector3, timeUnixS: number): Vector3 {
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) return vector;
  return applyMatrix(activeModel.meanOfDateToEciMatrix(timeUnixS), vector);
}

/** Converts a TEME vector (SGP4 output) to ECI. */
export function temeVectorToEci(vector: Vector3, timeUnixS: number): Vector3 {
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) return vector;
  return applyMatrix(activeModel.temeToEciMatrix(timeUnixS), vector);
}

export function eciToEcef(state: CartesianState<"ECI">): CartesianState<"ECEF"> {
  validateState(state, "ECI");
  const t = state.timeUnixS;
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) {
    const angleRad = earthRotationAngle(t);
    const positionM = rotateAboutZ(state.positionM, -angleRad);
    const rotated = rotateAboutZ(state.velocityMps, -angleRad);
    const omegaCrossR = spin(activeModel.angularVelocityRadS(t), positionM);
    const velocityMps: Vector3 = [rotated[0] - omegaCrossR[0], rotated[1] - omegaCrossR[1], rotated[2] - omegaCrossR[2]];
    finiteVector(velocityMps, "transformed velocityMps");
    return { frame: "ECEF", timeUnixS: t, positionM, velocityMps };
  }
  // v_ECEF = Wᵀ (W M v − ω × r_PEF), r_PEF = W r_ECEF (Vallado eq. 3-80).
  const m = eciToEcefMatrix(t);
  const w = activeModel.polarMotionMatrix(t);
  const positionM = applyMatrix(m, state.positionM);
  const rPef = applyMatrix(w, positionM);
  const vRotated = applyMatrix(w, applyMatrix(m, state.velocityMps));
  const omegaCrossR = spin(activeModel.angularVelocityRadS(t), rPef);
  const velocityMps = applyMatrix(transpose(w), [vRotated[0] - omegaCrossR[0], vRotated[1] - omegaCrossR[1], vRotated[2] - omegaCrossR[2]]);
  finiteVector(velocityMps, "transformed velocityMps");
  return { frame: "ECEF", timeUnixS: t, positionM, velocityMps };
}

export function ecefToEci(state: CartesianState<"ECEF">): CartesianState<"ECI"> {
  validateState(state, "ECEF");
  const t = state.timeUnixS;
  if (activeModel === SIMPLIFIED_EARTH_ORIENTATION) {
    const omegaCrossR = spin(activeModel.angularVelocityRadS(t), state.positionM);
    const inertialEcef: Vector3 = [state.velocityMps[0] + omegaCrossR[0], state.velocityMps[1] + omegaCrossR[1], state.velocityMps[2] + omegaCrossR[2]];
    const angleRad = earthRotationAngle(t);
    return { frame: "ECI", timeUnixS: t, positionM: rotateAboutZ(state.positionM, angleRad), velocityMps: rotateAboutZ(inertialEcef, angleRad) };
  }
  // v_ECI = Mᵀ Wᵀ (W v_ECEF + ω × r_PEF).
  const mt = transpose(eciToEcefMatrix(t));
  const w = activeModel.polarMotionMatrix(t);
  const rPef = applyMatrix(w, state.positionM);
  const vPef = applyMatrix(w, state.velocityMps);
  const omegaCrossR = spin(activeModel.angularVelocityRadS(t), rPef);
  const inertialPef: Vector3 = [vPef[0] + omegaCrossR[0], vPef[1] + omegaCrossR[1], vPef[2] + omegaCrossR[2]];
  return { frame: "ECI", timeUnixS: t, positionM: applyMatrix(mt, state.positionM), velocityMps: applyMatrix(mt, applyMatrix(transpose(w), inertialPef)) };
}
