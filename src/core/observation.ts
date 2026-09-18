import { TAU, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "./constants.ts";
import { geodeticToEcef } from "./geodesy.ts";
import type { CartesianState, GroundStation, Vector3 } from "./types.ts";
import { finite, finiteVector, inRange, positive } from "./validation.ts";
import { add, dot, magnitude, scale, subtract } from "./vector.ts";

const ellipsoidRadiusRoundoffTolerance = 32 * Number.EPSILON;
const enuRoundoffFactor = 32 * Number.EPSILON;

function ellipsoidScaledPosition(positionM: Vector3): Vector3 {
  finiteVector(positionM, "positionM");
  const scaled: Vector3 = [
    positionM[0] / WGS84_SEMI_MAJOR_AXIS_M,
    positionM[1] / WGS84_SEMI_MAJOR_AXIS_M,
    positionM[2] / WGS84_SEMI_MINOR_AXIS_M,
  ];
  finiteVector(scaled, "ellipsoid-scaled position");
  return scaled;
}

export function hasEarthLineOfSight(firstM: Vector3, secondM: Vector3): boolean {
  const first = ellipsoidScaledPosition(firstM);
  const second = ellipsoidScaledPosition(secondM);
  const firstRadius = magnitude(first);
  const secondRadius = magnitude(second);
  const minimumClearRadius = 1 - ellipsoidRadiusRoundoffTolerance;
  if (firstRadius < minimumClearRadius || secondRadius < minimumClearRadius) return false;
  const displacement = subtract(second, first);
  const segmentLength = magnitude(displacement);
  if (segmentLength === 0) return true;
  const direction: Vector3 = [displacement[0] / segmentLength, displacement[1] / segmentLength, displacement[2] / segmentLength];
  const closestDistance = Math.max(0, Math.min(segmentLength, -dot(first, direction)));
  if (closestDistance === 0 || closestDistance === segmentLength) return true;
  const closestRadiusRoundoff = ellipsoidRadiusRoundoffTolerance * Math.max(1, firstRadius, secondRadius);
  if (closestRadiusRoundoff >= 1) throw new RangeError("segment roundoff is too large to resolve Earth occultation");
  const closest = add(first, scale(direction, closestDistance));
  return magnitude(closest) >= 1 - closestRadiusRoundoff;
}

export function observeGroundStation(station: GroundStation, target: CartesianState<"ECEF">): {
  azimuthRad: number | null;
  elevationRad: number;
  rangeM: number;
  rangeRateMps: number;
  visible: boolean;
} {
  if (target.frame !== "ECEF") throw new RangeError("target.frame must be ECEF");
  finite(target.timeUnixS, "timeUnixS");
  finiteVector(target.positionM, "target.positionM");
  finiteVector(target.velocityMps, "target.velocityMps");
  inRange(station.heightM, 0, Number.MAX_VALUE, "station.heightM");
  inRange(station.minimumElevationRad, 0, Math.PI / 2, "station.minimumElevationRad");
  const stationPositionM = geodeticToEcef(station);
  const displacementM = subtract(target.positionM, stationPositionM);
  finiteVector(displacementM, "observer-target displacementM");
  const rangeM = magnitude(displacementM);
  positive(rangeM, "observer-target rangeM (coincident positions are undefined)");
  const direction: Vector3 = [displacementM[0] / rangeM, displacementM[1] / rangeM, displacementM[2] / rangeM];
  const longitudeRad = station.longitudeRad % TAU;
  const sineLongitude = Math.sin(longitudeRad);
  const cosineLongitude = Math.cos(longitudeRad);
  const sineLatitude = Math.sin(station.latitudeRad);
  const cosineLatitude = Math.abs(station.latitudeRad) === Math.PI / 2 ? 0 : Math.cos(station.latitudeRad);
  const east = dot(direction, [-sineLongitude, cosineLongitude, 0]);
  const north = dot(direction, [-sineLatitude * cosineLongitude, -sineLatitude * sineLongitude, cosineLatitude]);
  const up = dot(direction, [cosineLatitude * cosineLongitude, cosineLatitude * sineLongitude, sineLatitude]);
  const horizontal = Math.hypot(east, north);
  const angularRoundoffTolerance = enuRoundoffFactor * Math.max(rangeM, magnitude(stationPositionM), magnitude(target.positionM)) / rangeM;
  const vertical = horizontal <= angularRoundoffTolerance;
  const rawAzimuth = Math.atan2(east, north);
  const normalizedAzimuth = rawAzimuth < 0 ? rawAzimuth + TAU : rawAzimuth;
  const azimuthRad = vertical ? null : normalizedAzimuth === 0 || normalizedAzimuth === TAU ? 0 : normalizedAzimuth;
  const elevationRad = vertical ? Math.sign(up) * Math.PI / 2
    : Math.abs(up) <= angularRoundoffTolerance ? 0 : Math.atan2(up, horizontal);
  const rangeRateMps = dot(direction, target.velocityMps);
  finite(rangeRateMps, "rangeRateMps");
  const visible = hasEarthLineOfSight(stationPositionM, target.positionM) && elevationRad >= station.minimumElevationRad;
  return { azimuthRad, elevationRad, rangeM, rangeRateMps, visible };
}
