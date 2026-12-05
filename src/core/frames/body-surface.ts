// The surface of the body a sensor looks at, Earth or Moon, in that body's fixed frame.
//
// Earth-fixed is ECEF with geodetic latitude on the WGS84 ellipsoid. Moon-fixed is the IAU
// mean-Earth/polar-axis frame of moon-orientation.ts with selenographic latitude on a sphere
// of the Moon's mean radius, centred on the Moon of moonPositionEciM. Footprint fields, RF
// maps and coverage grids sample a body through this interface, so the same code fills a
// lat/lon grid on either one.
import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import { MOON_ROTATION_RATE_RAD_S, moonFixedVectorToEci, selenographicToMoonFixed } from "../environment/moon-orientation.ts";
import { ecefToEci, eciToEcef, eciVectorToEcef } from "./frames.ts";
import { geodeticToEcef } from "./geodesy.ts";
import type { CartesianState, CentralBody, Vector3 } from "../types.ts";
import { add, cross, dot, scale, subtract } from "../vector.ts";

export interface BodySurface {
  readonly body: CentralBody;
  /** Equatorial (Earth) or mean (Moon) radius. */
  readonly radiusM: number;
  readonly timeUnixS: number;
  /** Body-fixed position of a point at a latitude, longitude and height. */
  surfacePoint(latitudeRad: number, longitudeRad: number, heightM: number): Vector3;
  /** Outward surface normal (unit, body-fixed) at a latitude and longitude. */
  up(latitudeRad: number, longitudeRad: number): Vector3;
  /** An ECI position (geocentric, m) in body-fixed coordinates. */
  toFixed(positionEciM: Vector3): Vector3;
  /** An ECI direction (or any free vector) in body-fixed axes. */
  vectorToFixed(vectorEci: Vector3): Vector3;
  /** A body-fixed position in ECI (geocentric, m). */
  toEci(positionFixedM: Vector3): Vector3;
  /** A point fixed to the body as an ECI state: its position and the velocity it is carried at. */
  fixedPointEci(positionFixedM: Vector3): CartesianState<"ECI">;
}

export function geodeticUp(latitudeRad: number, longitudeRad: number): Vector3 {
  const cosine = Math.cos(latitudeRad);
  return [cosine * Math.cos(longitudeRad), cosine * Math.sin(longitudeRad), Math.sin(latitudeRad)];
}

export function earthSurface(timeUnixS: number): BodySurface {
  return {
    body: "earth", radiusM: WGS84_SEMI_MAJOR_AXIS_M, timeUnixS,
    surfacePoint: (latitudeRad, longitudeRad, heightM) => geodeticToEcef({ latitudeRad, longitudeRad, heightM }),
    up: geodeticUp,
    toFixed: positionM => eciToEcef({ frame: "ECI", timeUnixS, positionM, velocityMps: [0, 0, 0] }).positionM,
    vectorToFixed: vector => eciVectorToEcef(vector, timeUnixS),
    toEci: positionM => ecefToEci({ frame: "ECEF", timeUnixS, positionM, velocityMps: [0, 0, 0] }).positionM,
    fixedPointEci: positionM => ecefToEci({ frame: "ECEF", timeUnixS, positionM, velocityMps: [0, 0, 0] }),
  };
}

/** The Moon's fixed axes in ECI at a time: the columns of the Moon-fixed → ECI rotation. */
export function moonFixedAxesEci(timeUnixS: number): readonly [Vector3, Vector3, Vector3] {
  return [moonFixedVectorToEci([1, 0, 0], timeUnixS), moonFixedVectorToEci([0, 1, 0], timeUnixS), moonFixedVectorToEci([0, 0, 1], timeUnixS)];
}

export function moonSurface(timeUnixS: number): BodySurface {
  const moon = moonStateEci(timeUnixS);
  const [x, y, z] = moonFixedAxesEci(timeUnixS);
  const spin = scale(z, MOON_ROTATION_RATE_RAD_S);
  const toEciVector = (v: Vector3): Vector3 => add(add(scale(x, v[0]), scale(y, v[1])), scale(z, v[2]));
  return {
    body: "moon", radiusM: MOON_RADIUS_M, timeUnixS,
    surfacePoint: (latitudeRad, longitudeRad, heightM) => selenographicToMoonFixed(latitudeRad, longitudeRad, heightM, MOON_RADIUS_M),
    up: geodeticUp,
    toFixed: positionM => {
      const relative = subtract(positionM, moon.positionM);
      return [dot(relative, x), dot(relative, y), dot(relative, z)];
    },
    vectorToFixed: vector => [dot(vector, x), dot(vector, y), dot(vector, z)],
    toEci: positionM => add(moon.positionM, toEciVector(positionM)),
    fixedPointEci: positionM => {
      const relative = toEciVector(positionM);
      return { frame: "ECI", timeUnixS, positionM: add(moon.positionM, relative), velocityMps: add(moon.velocityMps, cross(spin, relative)) };
    },
  };
}

export function bodySurface(body: CentralBody, timeUnixS: number): BodySurface {
  return body === "moon" ? moonSurface(timeUnixS) : earthSurface(timeUnixS);
}
