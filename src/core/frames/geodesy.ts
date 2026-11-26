import {
  TAU,
  WGS84_ECCENTRICITY_SQUARED,
  WGS84_SEMI_MAJOR_AXIS_M,
  WGS84_SEMI_MINOR_AXIS_M,
} from "../constants.ts";
import type { GeodeticPosition, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange } from "../validation.ts";
import { magnitude } from "../vector.ts";

const minimumCurvatureRadiusM = WGS84_SEMI_MAJOR_AXIS_M * (1 - WGS84_ECCENTRICITY_SQUARED);
const evoluteBoundingRadiusM = WGS84_SEMI_MAJOR_AXIS_M * WGS84_ECCENTRICITY_SQUARED / Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED);

function validateGeocentricRadius(positionM: Vector3): void {
  const radiusM = magnitude(positionM);
  finite(radiusM, "geocentric radiusM");
  if (radiusM <= evoluteBoundingRadiusM) {
    throw new RangeError(`Earth center and deep interior within ${evoluteBoundingRadiusM} m are unsupported`);
  }
}

export function geodeticToEcef(position: GeodeticPosition): Vector3 {
  inRange(position.latitudeRad, -Math.PI / 2, Math.PI / 2, "latitudeRad");
  finite(position.longitudeRad, "longitudeRad");
  finite(position.heightM, "heightM");
  if (position.heightM <= -minimumCurvatureRadiusM) {
    throw new RangeError("heightM reaches the ambiguous deep interior");
  }
  const longitudeRad = position.longitudeRad % TAU;
  const sineLatitude = Math.sin(position.latitudeRad);
  const cosineLatitude = Math.abs(position.latitudeRad) === Math.PI / 2 ? 0 : Math.cos(position.latitudeRad);
  const normalRadiusM = WGS84_SEMI_MAJOR_AXIS_M / Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED * sineLatitude * sineLatitude);
  const positionM: Vector3 = [
    (normalRadiusM + position.heightM) * cosineLatitude * Math.cos(longitudeRad),
    (normalRadiusM + position.heightM) * cosineLatitude * Math.sin(longitudeRad),
    (normalRadiusM * (1 - WGS84_ECCENTRICITY_SQUARED) + position.heightM) * sineLatitude,
  ];
  finiteVector(positionM, "positionM");
  validateGeocentricRadius(positionM);
  return positionM;
}

export function ecefToGeodetic(positionM: Vector3): GeodeticPosition {
  finiteVector(positionM, "positionM");
  validateGeocentricRadius(positionM);
  const horizontalM = Math.hypot(positionM[0], positionM[1]);
  const absoluteZM = Math.abs(positionM[2]);
  if (horizontalM === 0) {
    return { latitudeRad: Math.sign(positionM[2]) * Math.PI / 2, longitudeRad: 0, heightM: absoluteZM - WGS84_SEMI_MINOR_AXIS_M };
  }
  const longitude = Math.atan2(positionM[1], positionM[0]);
  const longitudeRad = longitude === Math.PI ? -Math.PI : longitude === 0 ? 0 : longitude;
  if (absoluteZM === 0) {
    return { latitudeRad: 0, longitudeRad, heightM: horizontalM - WGS84_SEMI_MAJOR_AXIS_M };
  }
  let lowerLatitude = 0;
  let upperLatitude = Math.PI / 2;
  let latitude = Math.atan2(absoluteZM, horizontalM * (1 - WGS84_ECCENTRICITY_SQUARED));
  for (let iteration = 0; iteration < 64; iteration += 1) {
    const sine = Math.sin(latitude);
    const cosine = Math.cos(latitude);
    const normalRadiusM = WGS84_SEMI_MAJOR_AXIS_M / Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED * sine * sine);
    const residualM = horizontalM * sine - absoluteZM * cosine - WGS84_ECCENTRICITY_SQUARED * normalRadiusM * sine * cosine;
    if (residualM === 0) break;
    if (residualM > 0) upperLatitude = latitude;
    else lowerLatitude = latitude;
    const nextLatitude = (lowerLatitude + upperLatitude) / 2;
    if (nextLatitude === lowerLatitude || nextLatitude === upperLatitude) break;
    latitude = nextLatitude;
  }
  const sineLatitude = Math.sin(latitude);
  const heightM = horizontalM * Math.cos(latitude) + absoluteZM * sineLatitude
    - WGS84_SEMI_MAJOR_AXIS_M * Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED * sineLatitude * sineLatitude);
  finite(heightM, "heightM");
  return { latitudeRad: Math.sign(positionM[2]) * latitude, longitudeRad, heightM };
}

// Pushes a position radially outward until it clears the WGS84 ellipsoid by at least
// the requested altitude, and leaves positions that already clear it untouched. The
// clearance is measured on the ellipsoid-scaled radius, so the true geodetic altitude
// lands between minimumAltitudeM * b / a and minimumAltitudeM.
export function liftAboveEllipsoid(positionM: Vector3, minimumAltitudeM: number): Vector3 {
  finiteVector(positionM, "positionM");
  inRange(minimumAltitudeM, 0, WGS84_SEMI_MAJOR_AXIS_M, "minimumAltitudeM");
  const clearance = 1 + minimumAltitudeM / WGS84_SEMI_MAJOR_AXIS_M;
  const scaledRadius = Math.hypot(
    positionM[0] / WGS84_SEMI_MAJOR_AXIS_M,
    positionM[1] / WGS84_SEMI_MAJOR_AXIS_M,
    positionM[2] / WGS84_SEMI_MINOR_AXIS_M,
  );
  if (scaledRadius >= clearance) return positionM;
  // A position at the Earth's centre has no radial direction to push along; place it
  // above the north pole so callers always receive a usable viewpoint.
  if (scaledRadius === 0) return [0, 0, WGS84_SEMI_MINOR_AXIS_M + minimumAltitudeM];
  const factor = clearance / scaledRadius;
  return [positionM[0] * factor, positionM[1] * factor, positionM[2] * factor];
}
