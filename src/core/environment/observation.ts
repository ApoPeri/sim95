import { TAU, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import type { CartesianState, GroundStation, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { dot, magnitude, subtract } from "../vector.ts";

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
  return scaledEarthLineOfSight(first[0], first[1], first[2], second[0], second[1], second[2]);
}

/**
 * Earth-occultation test on positions already divided by the WGS84 semi-axes (x/a, y/a, z/b),
 * so the ellipsoid is the unit sphere. Same arithmetic as {@link hasEarthLineOfSight}, without
 * validation or allocation, for hot loops that scale each position once and test many pairs.
 */
export function scaledEarthLineOfSight(ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean {
  const firstRadius = Math.hypot(ax, ay, az);
  const secondRadius = Math.hypot(bx, by, bz);
  const minimumClearRadius = 1 - ellipsoidRadiusRoundoffTolerance;
  if (firstRadius < minimumClearRadius || secondRadius < minimumClearRadius) return false;
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const segmentLength = Math.hypot(dx, dy, dz);
  if (segmentLength === 0) return true;
  const ux = dx / segmentLength;
  const uy = dy / segmentLength;
  const uz = dz / segmentLength;
  const closestDistance = Math.max(0, Math.min(segmentLength, -(ax * ux + ay * uy + az * uz)));
  if (closestDistance === 0 || closestDistance === segmentLength) return true;
  const closestRadiusRoundoff = ellipsoidRadiusRoundoffTolerance * Math.max(1, firstRadius, secondRadius);
  if (closestRadiusRoundoff >= 1) throw new RangeError("segment roundoff is too large to resolve Earth occultation");
  return Math.hypot(ax + ux * closestDistance, ay + uy * closestDistance, az + uz * closestDistance) >= 1 - closestRadiusRoundoff;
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
