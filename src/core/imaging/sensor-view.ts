import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { eciVectorToEcef } from "../frames/frames.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { missionTargetResolver } from "../scenario/mission.ts";
import { intersectEarthRay, mountedSensors, sensorBasis, sensorCutoutHalfAngleRad, sensorFootprint, sensorOutlineDirection, sensorOutlineLoops } from "../sensors/sensors.ts";
import { throughShell } from "./hills.ts";
import type { GeodeticPosition, Mission, Vector3 } from "../types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

export interface SensorGroundView {
  /** Where the boresight meets the ellipsoid. */
  readonly center: GeodeticPosition;
  /** Twice the footprint's furthest reach from there; null without a sensor, or when none of its edge meets the Earth. */
  readonly widthM: number | null;
  /** What the sensor itself sees, square to its line of sight at that range: level across, and upright. Null with widthM. */
  readonly viewM: { readonly widthM: number; readonly heightM: number } | null;
}

/** What a satellite's sensor points at on the Earth at a time (straight down for sensorId null), or null when it looks past the Earth. */
export function sensorGroundView(mission: Mission, satelliteId: string, sensorId: string | null, timeUnixS: number): SensorGroundView | null {
  const satellite = mission.satellites.find(asset => asset.id === satelliteId);
  if (!satellite) throw new RangeError(`Unknown satellite: ${satelliteId}`);
  if (satellite.centralBody === "moon") throw new RangeError(`${satellite.name} orbits the Moon; synthetic imagery is of Earth targets`);
  const state = propagateSatellite(satellite, timeUnixS);
  const ground = (pointEciM: Vector3): GeodeticPosition => ({ ...ecefToGeodetic(eciVectorToEcef(pointEciM, timeUnixS)), heightM: 0 });
  if (sensorId === null) {
    const { latitudeRad, longitudeRad } = ground(state.positionM);
    return { center: { latitudeRad, longitudeRad, heightM: 0 }, widthM: null, viewM: null };
  }
  const sensor = mountedSensors(satellite).find(item => item.id === sensorId);
  if (!sensor) throw new RangeError(`${satellite.name} has no sensor ${sensorId}`);
  const resolve = missionTargetResolver(mission);
  const hit = intersectEarthRay(state.positionM, sensorBasis(sensor, state, resolve).z);
  if (!hit) return null;
  const line = subtract(hit, state.positionM), rangeM = magnitude(line), along = scale(line, 1 / rangeM);
  // Level: square to the vertical where it looks. Straight down any way will do.
  let level = cross(along, hit);
  if (magnitude(level) < 1e-6 * magnitude(hit)) level = cross(along, state.velocityMps);
  const across = scale(level, 1 / magnitude(level)), upright = cross(across, along);
  let reach = 0, wide = 0, tall = 0;
  for (const point of sensorFootprint(sensor, state, 32, resolve)) {
    if (!point) continue;
    const ray = subtract(point, state.positionM), depth = dot(ray, along);
    reach = Math.max(reach, magnitude(subtract(point, hit)));
    if (depth <= 0) continue;
    wide = Math.max(wide, Math.abs(dot(ray, across)) / depth);
    tall = Math.max(tall, Math.abs(dot(ray, upright)) / depth);
  }
  return reach > 0 ? { center: ground(hit), widthM: Math.min(2 * reach, 2 * WGS84_SEMI_MAJOR_AXIS_M), viewM: { widthM: 2 * rangeM * wide, heightM: 2 * rangeM * tall } } : { center: ground(hit), widthM: null, viewM: null };
}

/** Angle from the vertical at which a radar with nothing else to look at sees the ground. */
export const RADAR_INCIDENCE_RAD = 35 * Math.PI / 180;
/** A sensor set to point within this of straight down has no side a radar could look to. */
const DOWN_RAD = 5 * Math.PI / 180;

/**
 * Whether a radar here must look to the side of where the sensor points (straight down for
 * sensorId null): range tells nothing apart straight below. One that tracks, scans or slews keeps
 * its own pointing, so its picture does not jump as it passes overhead.
 */
export function radarLooksAside(mission: Mission, satelliteId: string, sensorId: string | null, timeUnixS: number): boolean {
  const satellite = mission.satellites.find(asset => asset.id === satelliteId);
  if (!satellite || sensorId === null) return true;
  const sensor = mountedSensors(satellite).find(item => item.id === sensorId);
  if (!sensor || sensor.slew?.length || !["nadir", "fixed", "custom"].includes(sensor.pointing.mode)) return false;
  const state = propagateSatellite(satellite, timeUnixS), { z } = sensorBasis(sensor, state, missionTargetResolver(mission));
  return -dot(z, state.positionM) / magnitude(state.positionM) > Math.cos(DOWN_RAD);
}

/** The ground a side-looking radar images: right of the track, at RADAR_INCIDENCE_RAD from any height. */
export function radarSideView(mission: Mission, satelliteId: string, timeUnixS: number): SensorGroundView {
  const satellite = mission.satellites.find(asset => asset.id === satelliteId);
  if (!satellite) throw new RangeError(`Unknown satellite: ${satelliteId}`);
  if (satellite.centralBody === "moon") throw new RangeError(`${satellite.name} orbits the Moon; synthetic imagery is of Earth targets`);
  const { positionM, velocityMps } = propagateSatellite(satellite, timeUnixS), radiusM = magnitude(positionM), up = scale(positionM, 1 / radiusM);
  const side = cross(velocityMps, up), wide = magnitude(side), right = wide > 0 ? scale(side, 1 / wide) : cross(up, Math.abs(up[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]);
  // About the Earth's centre: what is left of the incidence once the look angle at the satellite is taken off.
  const turn = RADAR_INCIDENCE_RAD - Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / radiusM) * Math.sin(RADAR_INCIDENCE_RAD));
  const { latitudeRad, longitudeRad } = ecefToGeodetic(eciVectorToEcef(scale(add(scale(up, Math.cos(turn)), scale(right, Math.sin(turn))), WGS84_SEMI_MAJOR_AXIS_M), timeUnixS));
  return { center: { latitudeRad, longitudeRad, heightM: 0 }, widthM: null, viewM: null };
}

/** Half the widest field of view a flat picture is drawn of: the whole Earth from any height above 100 km. The sensor itself may see more. */
export const WIDEST_RAD = 80 * Math.PI / 180;
/** Points round one loop of a sensor's edge. */
const OUTLINE_POINTS = 96;

/** A sensor's own view in perspective: its axes, Earth-fixed, and how far it reaches either side of its boresight. */
export interface SensorSight {
  readonly positionEcefM: Vector3;
  readonly ahead: Vector3;
  readonly right: Vector3;
  readonly up: Vector3;
  /** Tangents of half the picture's width and height as angles. */
  readonly halfWide: number;
  readonly halfTall: number;
  /** The sensor's edges, one loop after another, in halves of the picture: right and up from its middle. */
  readonly outline: readonly (readonly (readonly [number, number])[])[];
  /** Ground in view: where the boresight meets it, or the middle of what is seen if it passes the Earth by. */
  readonly center: GeodeticPosition;
  /** Whether the boresight meets the Earth. */
  readonly aimed: boolean;
}

/** What a sensor sees, up being away from the Earth, or north; null when none of the Earth is in it. */
export function sensorSight(mission: Mission, satelliteId: string, sensorId: string, timeUnixS: number, northUp = false): SensorSight | null {
  const satellite = mission.satellites.find(asset => asset.id === satelliteId), sensor = satellite && mountedSensors(satellite).find(item => item.id === sensorId);
  if (!satellite || !sensor) throw new RangeError(`Unknown sensor: ${satelliteId} ${sensorId}`);
  if (satellite.centralBody === "moon") return null;
  const state = propagateSatellite(satellite, timeUnixS), resolve = missionTargetResolver(mission), basis = sensorBasis(sensor, state, resolve), from = state.positionM;
  const hit = intersectEarthRay(from, basis.z), seen = hit ? [hit] : sensorFootprint(sensor, state, 64, resolve).filter(point => point !== null);
  if (seen.length === 0) return null;
  const middle = scale(seen.reduce(add), 1 / seen.length), { latitudeRad, longitudeRad } = ecefToGeodetic(eciVectorToEcef(middle, timeUnixS));
  const { z: ahead } = basis;
  let right = northUp ? cross(ahead, [0, 0, 1]) : cross(ahead, from);
  if (magnitude(right) < 1e-6 * (northUp ? 1 : magnitude(from))) right = cross(ahead, state.velocityMps);
  right = scale(right, 1 / magnitude(right));
  const up = cross(right, ahead), cutoutRad = sensorCutoutHalfAngleRad(sensor), most = Math.tan(WIDEST_RAD), clamp = (value: number) => Math.max(-most, Math.min(most, value));
  const loops = Array.from({ length: sensorOutlineLoops(sensor.geometry, cutoutRad) }, (_, loop) => Array.from({ length: OUTLINE_POINTS }, (_, k): [number, number] => {
    const [x, y, z] = sensorOutlineDirection(sensor.geometry, k / OUTLINE_POINTS, loop, cutoutRad), way = add(add(scale(basis.x, x), scale(basis.y, y)), scale(basis.z, z)), depth = Math.max(1e-3, dot(way, ahead));
    return [clamp(dot(way, right) / depth), clamp(dot(way, up) / depth)];
  }));
  const reach = (axis: 0 | 1) => Math.max(1e-6, ...loops.flat().map(point => Math.abs(point[axis]))), halfWide = reach(0), halfTall = reach(1), fixed = (v: Vector3) => eciVectorToEcef(v, timeUnixS);
  return {
    positionEcefM: fixed(from), ahead: fixed(ahead), right: fixed(right), up: fixed(up), halfWide, halfTall, aimed: hit !== null, center: { latitudeRad, longitudeRad, heightM: 0 },
    outline: loops.map(loop => loop.map(([x, y]) => [x / halfWide, y / halfTall] as const)),
  };
}

/** The same view in a picture that takes in more. */
export function widerSight(sight: SensorSight, halfWide: number, halfTall: number): SensorSight {
  return { ...sight, halfWide, halfTall, outline: sight.outline.map(loop => loop.map(([x, y]) => [x * sight.halfWide / halfWide, y * sight.halfTall / halfTall] as const)) };
}

/** Where a line of sight meets the ground, or ground that much higher: right and up in halves of the picture. Its range and the sine of its height over the horizon there. */
export function sightGround(sight: SensorSight, x: number, y: number, heightM = 0): { readonly pointEcefM: Vector3; readonly latitudeRad: number; readonly longitudeRad: number; readonly rangeM: number; readonly sineElevation: number } | null {
  const way = add(sight.ahead, add(scale(sight.right, x * sight.halfWide), scale(sight.up, y * sight.halfTall))), line = scale(way, 1 / magnitude(way)), raisedM = heightM > 0 ? throughShell(sight.positionEcefM, line, heightM)?.[0] : undefined, pointEcefM = heightM > 0 ? raisedM === undefined ? null : add(sight.positionEcefM, scale(line, raisedM)) : intersectEarthRay(sight.positionEcefM, line);
  if (!pointEcefM) return null;
  const { latitudeRad, longitudeRad } = ecefToGeodetic(pointEcefM), c = Math.cos(latitudeRad);
  return { pointEcefM, latitudeRad, longitudeRad, rangeM: magnitude(subtract(pointEcefM, sight.positionEcefM)), sineElevation: Math.max(0, -(line[0] * c * Math.cos(longitudeRad) + line[1] * c * Math.sin(longitudeRad) + line[2] * Math.sin(latitudeRad))) };
}
