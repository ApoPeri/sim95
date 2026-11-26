import type { CameraShot, CinematicScript, Easing, Keyframe, LayerSpec, ObjectId } from "./cinematic-script.ts";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { ecefToEci } from "../frames/frames.ts";
import { geodeticToEcef, liftAboveEllipsoid } from "../frames/geodesy.ts";
import type { Mission, MissionSnapshot, Vector3 } from "../types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

export const DEFAULT_CINEMATIC_RATE = 60;
// Every resolved shot keeps this much clearance so a camera aimed below the horizon
// skims the surface instead of passing through the Earth.
export const MINIMUM_CAMERA_ALTITUDE_M = 100;

export interface CameraBlend {
  readonly from: { readonly shot: CameraShot; readonly elapsedS: number } | null;
  readonly to: { readonly shot: CameraShot; readonly elapsedS: number };
  readonly fraction: number;
}

export interface CinematicFrame {
  readonly scriptTimeS: number;
  readonly simTimeUnixS: number;
  readonly rate: number;
  readonly camera: CameraBlend;
  readonly layers: LayerSpec;
  readonly selection: ObjectId | undefined;
  readonly caption: string | null;
  readonly finished: boolean;
}

export interface CameraPose {
  readonly positionM: Vector3;
  readonly targetM: Vector3;
  readonly up: Vector3;
}

function ease(kind: Easing, t: number): number {
  const x = Math.min(1, Math.max(0, t));
  if (kind === "easeIn") return x * x;
  if (kind === "easeOut") return 1 - (1 - x) * (1 - x);
  if (kind === "easeInOut") return x < 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x);
  return x;
}

function activeKeyframes(keyframes: readonly Keyframe[], scriptTimeS: number): readonly Keyframe[] {
  let end = 0;
  while (end < keyframes.length && keyframes[end]!.at <= scriptTimeS) end += 1;
  return keyframes.slice(0, end);
}

export function evaluateCinematic(script: CinematicScript, startUnixS: number, elapsedS: number): CinematicFrame {
  const { durationS, loop, keyframes } = script.timeline;
  const finished = !loop && elapsedS >= durationS;
  const scriptTimeS = loop ? ((elapsedS % durationS) + durationS) % durationS : Math.min(Math.max(elapsedS, 0), durationS);
  const active = activeKeyframes(keyframes, scriptTimeS);

  let simTimeUnixS = startUnixS;
  let rate = DEFAULT_CINEMATIC_RATE;
  let lastAt = 0;
  const layers: Record<string, boolean> = {};
  let selection: ObjectId | undefined;
  const shots: Keyframe[] = [];
  for (const keyframe of active) {
    simTimeUnixS += rate * (keyframe.at - lastAt);
    lastAt = keyframe.at;
    if (keyframe.simTime !== undefined) simTimeUnixS = Date.parse(keyframe.simTime) / 1000;
    if (keyframe.advanceSimS !== undefined) simTimeUnixS += keyframe.advanceSimS;
    if (keyframe.rate !== undefined) rate = keyframe.rate;
    if (keyframe.layers) Object.assign(layers, keyframe.layers);
    if (keyframe.select !== undefined) selection = keyframe.select;
    if (keyframe.camera) shots.push(keyframe);
  }
  simTimeUnixS += rate * (scriptTimeS - lastAt);
  const lastCaption = [...active].reverse().find(keyframe => keyframe.caption !== undefined);
  const caption = lastCaption?.caption && scriptTimeS < lastCaption.at + lastCaption.caption.durationS ? lastCaption.caption.text : null;

  const current = shots[shots.length - 1]!;
  const previous = shots.length > 1 ? shots[shots.length - 2]! : null;
  const fraction = previous && current.transitionS > 0 ? ease(current.ease, (scriptTimeS - current.at) / current.transitionS) : 1;
  return {
    scriptTimeS, simTimeUnixS, rate, layers, selection, caption, finished,
    camera: {
      from: previous && fraction < 1 ? { shot: previous.camera!, elapsedS: scriptTimeS - previous.at } : null,
      to: { shot: current.camera!, elapsedS: scriptTimeS - current.at },
      fraction,
    },
  };
}

function unit(vector: Vector3): Vector3 {
  return scale(vector, 1 / magnitude(vector));
}

function perpendicularUp(direction: Vector3, preferred: Vector3): Vector3 {
  const projected = subtract(preferred, scale(direction, dot(preferred, direction)));
  if (magnitude(projected) > 1e-9) return unit(projected);
  const fallback: Vector3 = Math.abs(direction[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  return unit(subtract(fallback, scale(direction, dot(fallback, direction))));
}

function surfacePointEci(latitudeRad: number, longitudeRad: number, heightM: number, timeUnixS: number): Vector3 {
  return ecefToEci({ frame: "ECEF", timeUnixS, positionM: geodeticToEcef({ latitudeRad, longitudeRad, heightM }), velocityMps: [0, 0, 0] }).positionM;
}

function objectState(id: ObjectId, mission: Mission, snapshot: MissionSnapshot): { positionM: Vector3; forward: Vector3 | null } {
  const satellite = snapshot.satellites.find(item => item.id === id);
  if (satellite) return { positionM: satellite.eci.positionM, forward: satellite.eci.velocityMps };
  const station = snapshot.stations.find(item => item.id === id);
  if (station) return { positionM: station.eciPositionM, forward: null };
  const mover = snapshot.movers.find(item => item.id === id);
  if (mover) return { positionM: mover.eciPositionM, forward: null };
  throw new RangeError(`Cinematic camera references unknown object "${id}" in mission "${mission.name}"`);
}

export function resolveCameraShot(shot: CameraShot, shotElapsedS: number, mission: Mission, snapshot: MissionSnapshot): CameraPose {
  const pole: Vector3 = [0, 0, 1];
  if (shot.type === "earth") {
    const direction = unit(surfacePointEci(shot.latDeg * DEG_TO_RAD, shot.lonDeg * DEG_TO_RAD, 0, snapshot.timeUnixS));
    const positionM = scale(direction, WGS84_SEMI_MAJOR_AXIS_M + shot.altitudeKm * 1000);
    return { positionM, targetM: [0, 0, 0], up: perpendicularUp(scale(direction, -1), pole) };
  }
  if (shot.type === "orbit") {
    const { positionM: targetM, forward: velocity } = objectState(shot.target, mission, snapshot);
    const up = unit(targetM);
    const horizontalVelocity = velocity ? subtract(velocity, scale(up, dot(velocity, up))) : null;
    const forward = horizontalVelocity && magnitude(horizontalVelocity) > 1e-6 ? unit(horizontalVelocity) : perpendicularUp(up, pole);
    const right = unit(cross(forward, up));
    const azimuthRad = (shot.azimuthDeg + shot.spinDegPerS * shotElapsedS) * DEG_TO_RAD;
    const elevationRad = shot.elevationDeg * DEG_TO_RAD;
    const offsetDirection = add(scale(add(scale(forward, Math.cos(azimuthRad)), scale(right, Math.sin(azimuthRad))), Math.cos(elevationRad)), scale(up, Math.sin(elevationRad)));
    const positionM = liftAboveEllipsoid(add(targetM, scale(offsetDirection, shot.rangeKm * 1000)), MINIMUM_CAMERA_ALTITUDE_M);
    return { positionM, targetM, up: perpendicularUp(unit(subtract(targetM, positionM)), up) };
  }
  const station = mission.stations.find(item => item.id === shot.from);
  if (!station) throw new RangeError(`Cinematic ground camera references unknown ground station "${shot.from}"`);
  const positionM = liftAboveEllipsoid(surfacePointEci(station.position.latitudeRad, station.position.longitudeRad, station.position.heightM + 200, snapshot.timeUnixS), MINIMUM_CAMERA_ALTITUDE_M);
  const { positionM: targetM } = objectState(shot.target, mission, snapshot);
  const localUp = unit(subtract(surfacePointEci(station.position.latitudeRad, station.position.longitudeRad, station.position.heightM + 1000, snapshot.timeUnixS), positionM));
  return { positionM, targetM, up: perpendicularUp(unit(subtract(targetM, positionM)), localUp) };
}
