import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { eciVectorToEcef } from "../frames/frames.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { missionTargetResolver } from "../scenario/mission.ts";
import { intersectEarthRay, mountedSensors, sensorBasis, sensorFootprint } from "../sensors/sensors.ts";
import type { GeodeticPosition, Mission, Vector3 } from "../types.ts";
import { magnitude, subtract } from "../vector.ts";

export interface SensorGroundView {
  /** Where the boresight meets the ellipsoid. */
  readonly center: GeodeticPosition;
  /** Twice the footprint's furthest reach from there; null without a sensor, or when none of its edge meets the Earth. */
  readonly widthM: number | null;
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
    return { center: { latitudeRad, longitudeRad, heightM: 0 }, widthM: null };
  }
  const sensor = mountedSensors(satellite).find(item => item.id === sensorId);
  if (!sensor) throw new RangeError(`${satellite.name} has no sensor ${sensorId}`);
  const resolve = missionTargetResolver(mission);
  const hit = intersectEarthRay(state.positionM, sensorBasis(sensor, state, resolve).z);
  if (!hit) return null;
  const reach = sensorFootprint(sensor, state, 32, resolve).reduce((most, point) => point ? Math.max(most, magnitude(subtract(point, hit))) : most, 0);
  return { center: ground(hit), widthM: reach > 0 ? Math.min(2 * reach, 2 * WGS84_SEMI_MAJOR_AXIS_M) : null };
}
