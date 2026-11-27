import type { CameraShot, CinematicScript, Easing, GroundShot, Keyframe, LayerSpec, ObjectId } from "./cinematic-script.ts";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { ecefToEci } from "../frames/frames.ts";
import { MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../environment/moon.ts";
import { geodeticToEcef, liftAboveEllipsoid } from "../frames/geodesy.ts";
import type { Mission, MissionSnapshot, Vector3 } from "../types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

export const DEFAULT_CINEMATIC_RATE = 60;
// Every resolved shot, and every blend between shots, keeps this much clearance so a camera
// aimed below the horizon skims the surface instead of passing through the Earth or the Moon.
export const MINIMUM_CAMERA_ALTITUDE_M = 100;
// Objects this close to the Moon's centre (about its sphere of influence) are framed against
// the lunar horizon: an orbit shot's elevation is measured from the Moon, not the Earth.
const LUNAR_FRAMING_RADIUS_M = 66_000e3;

/**
 * Moves a camera position out of the Earth and the Moon: above the Earth's ellipsoid, then
 * radially out of the Moon's sphere, each by MINIMUM_CAMERA_ALTITUDE_M. Positions already
 * clear are returned unchanged.
 */
export function keepCameraClear(positionM: Vector3, timeUnixS: number): Vector3 {
  const aboveEarth = liftAboveEllipsoid(positionM, MINIMUM_CAMERA_ALTITUDE_M);
  const moonM = moonPositionEciM(timeUnixS);
  const fromMoon = subtract(aboveEarth, moonM);
  const distance = magnitude(fromMoon);
  const minimum = MOON_RADIUS_M + MINIMUM_CAMERA_ALTITUDE_M;
  if (distance >= minimum) return aboveEarth;
  // At the Moon's centre there is no radial direction: step out on the side facing the Earth.
  const outward = distance > 0 ? scale(fromMoon, 1 / distance) : scale(moonM, -1 / magnitude(moonM));
  return add(moonM, scale(outward, minimum));
}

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

/** The observer's local horizon frame for a ground shot, in ECI: where the sky grid is drawn. */
export interface SkyFrame {
  readonly originM: Vector3;
  readonly east: Vector3;
  readonly north: Vector3;
  readonly up: Vector3;
}

export interface CameraPose {
  readonly positionM: Vector3;
  readonly targetM: Vector3;
  readonly up: Vector3;
  /** Vertical field of view, degrees. */
  readonly fovDeg: number;
  /** Set for a ground shot that asks for its sky grid. */
  readonly sky?: SkyFrame;
}

/** Eye height of a ground shot above the station or mover, m. */
export const GROUND_EYE_HEIGHT_M = 200;
/** A tracked object below this elevation is waited for on the horizon instead (degrees). */
export const GROUND_MINIMUM_LOOK_ELEVATION_DEG = 2;
/** How far along the view direction a fixed-direction ground shot puts its target, m. */
const SKY_TARGET_DISTANCE_M = 1_000_000;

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
    const positionM = keepCameraClear(scale(direction, WGS84_SEMI_MAJOR_AXIS_M + shot.altitudeKm * 1000), snapshot.timeUnixS);
    return { positionM, targetM: [0, 0, 0], up: perpendicularUp(scale(direction, -1), pole), fovDeg: shot.fovDeg };
  }
  if (shot.type === "orbit") {
    const { positionM: targetM, forward: inertialVelocity } = objectState(shot.target, mission, snapshot);
    // Near the Moon, "up" and the direction of travel are lunar: the target's height above the
    // Moon and its motion relative to it, so a positive elevation keeps the camera off the surface.
    const moonM = moonPositionEciM(snapshot.timeUnixS);
    const lunar = magnitude(subtract(targetM, moonM)) < LUNAR_FRAMING_RADIUS_M;
    const up = unit(lunar ? subtract(targetM, moonM) : targetM);
    const velocity = inertialVelocity && lunar ? subtract(inertialVelocity, moonStateEci(snapshot.timeUnixS).velocityMps) : inertialVelocity;
    const horizontalVelocity = velocity ? subtract(velocity, scale(up, dot(velocity, up))) : null;
    const forward = horizontalVelocity && magnitude(horizontalVelocity) > 1e-6 ? unit(horizontalVelocity) : perpendicularUp(up, pole);
    const right = unit(cross(forward, up));
    const azimuthRad = (shot.azimuthDeg + shot.spinDegPerS * shotElapsedS) * DEG_TO_RAD;
    const elevationRad = shot.elevationDeg * DEG_TO_RAD;
    const offsetDirection = add(scale(add(scale(forward, Math.cos(azimuthRad)), scale(right, Math.sin(azimuthRad))), Math.cos(elevationRad)), scale(up, Math.sin(elevationRad)));
    const positionM = keepCameraClear(add(targetM, scale(offsetDirection, shot.rangeKm * 1000)), snapshot.timeUnixS);
    return { positionM, targetM, up: perpendicularUp(unit(subtract(targetM, positionM)), up), fovDeg: shot.fovDeg };
  }
  return resolveGroundShot(shot, shotElapsedS, mission, snapshot);
}

function groundObserver(id: ObjectId, mission: Mission, snapshot: MissionSnapshot): { latitudeRad: number; longitudeRad: number; heightM: number } {
  const station = mission.stations.find(item => item.id === id);
  if (station) return station.position;
  const mover = snapshot.movers.find(item => item.id === id);
  if (mover) return mover.position;
  throw new RangeError(`Cinematic ground camera references unknown ground station or mover "${id}"`);
}

/** The ground observer's eye and local east-north-up axes, in ECI. */
export function groundSkyFrame(id: ObjectId, mission: Mission, snapshot: MissionSnapshot): SkyFrame {
  const site = groundObserver(id, mission, snapshot);
  const at = (latitudeRad: number, heightM: number): Vector3 => surfacePointEci(latitudeRad, site.longitudeRad, heightM, snapshot.timeUnixS);
  const originM = liftAboveEllipsoid(at(site.latitudeRad, site.heightM + GROUND_EYE_HEIGHT_M), MINIMUM_CAMERA_ALTITUDE_M);
  const up = unit(subtract(at(site.latitudeRad, site.heightM + GROUND_EYE_HEIGHT_M + 1000), at(site.latitudeRad, site.heightM + GROUND_EYE_HEIGHT_M)));
  // A step north along the meridian (south at the north pole), squared up against the vertical.
  const step = site.latitudeRad > Math.PI / 2 - 1e-4 ? -1e-5 : 1e-5;
  const towards = subtract(at(site.latitudeRad + step, site.heightM + GROUND_EYE_HEIGHT_M), originM);
  const north = perpendicularUp(up, step > 0 ? towards : scale(towards, -1));
  return { originM, east: unit(cross(north, up)), north, up };
}

function resolveGroundShot(shot: GroundShot, shotElapsedS: number, mission: Mission, snapshot: MissionSnapshot): CameraPose {
  const sky = groundSkyFrame(shot.from, mission, snapshot);
  const { originM: positionM, east, north, up } = sky;
  const along = (azimuthRad: number, elevationRad: number): Vector3 =>
    add(scale(add(scale(north, Math.cos(azimuthRad)), scale(east, Math.sin(azimuthRad))), Math.cos(elevationRad)), scale(up, Math.sin(elevationRad)));
  let targetM: Vector3;
  if (shot.target !== undefined) {
    targetM = objectState(shot.target, mission, snapshot).positionM;
    const toTarget = subtract(targetM, positionM);
    const range = magnitude(toTarget);
    const minimumRad = GROUND_MINIMUM_LOOK_ELEVATION_DEG * DEG_TO_RAD;
    // Below the horizon: wait for it on the horizon at its azimuth, rather than look into the ground.
    if (range > 0 && Math.asin(Math.max(-1, Math.min(1, dot(toTarget, up) / range))) < minimumRad) {
      const azimuthRad = Math.atan2(dot(toTarget, east), dot(toTarget, north));
      targetM = add(positionM, scale(along(azimuthRad, minimumRad), Math.max(range, SKY_TARGET_DISTANCE_M)));
    }
  } else {
    const azimuthRad = (shot.azimuthDeg + shot.panDegPerS * shotElapsedS) * DEG_TO_RAD;
    targetM = add(positionM, scale(along(azimuthRad, shot.elevationDeg * DEG_TO_RAD), SKY_TARGET_DISTANCE_M));
  }
  const direction = unit(subtract(targetM, positionM));
  // Keep the horizon level; looking straight up, put north at the top of the frame.
  const preferredUp = Math.abs(dot(direction, up)) > 0.9999 ? north : up;
  return { positionM, targetM, up: perpendicularUp(direction, preferredUp), fovDeg: shot.fovDeg, ...(shot.skyGrid ? { sky } : {}) };
}
