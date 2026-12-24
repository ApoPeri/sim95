import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { eciVectorToEcef } from "../frames/frames.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { missionTargetResolver } from "../scenario/mission.ts";
import { intersectEarthRay, mountedSensors, sensorBasis, sensorFootprint } from "../sensors/sensors.ts";
import type { GeodeticPosition, Mission, Vector3 } from "../types.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";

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
