import { TAU } from "../constants.ts";
import { sunDirectionEcef } from "./sun.ts";
import type { GeodeticPosition } from "../types.ts";
import { finite, inRange } from "../validation.ts";
import { dot } from "../vector.ts";

export interface StationLighting {
  readonly timeUnixS: number;
  readonly sunElevationRad: number;
  readonly daylight: boolean;
  readonly subsolarDistanceRad: number;
}

export function stationLighting(position: GeodeticPosition, timeUnixS: number): StationLighting {
  finite(timeUnixS, "timeUnixS");
  inRange(position.latitudeRad, -Math.PI / 2, Math.PI / 2, "latitudeRad");
  finite(position.longitudeRad, "longitudeRad");
  finite(position.heightM, "heightM");
  const longitudeRad = position.longitudeRad % TAU;
  const sineLatitude = Math.sin(position.latitudeRad);
  const cosineLatitude = Math.abs(position.latitudeRad) === Math.PI / 2 ? 0 : Math.cos(position.latitudeRad);
  const up = [
    cosineLatitude * Math.cos(longitudeRad),
    cosineLatitude * Math.sin(longitudeRad),
    sineLatitude,
  ] as const;
  const sun = sunDirectionEcef(timeUnixS);
  const sunElevationRad = Math.asin(Math.min(1, Math.max(-1, dot(up, sun))));
  const subsolarLatitudeRad = Math.asin(sun[2]);
  const subsolarLongitudeRad = Math.atan2(sun[1], sun[0]);
  const subsolarDistanceRad = Math.acos(Math.min(1, Math.max(-1,
    sineLatitude * Math.sin(subsolarLatitudeRad)
    + cosineLatitude * Math.cos(subsolarLatitudeRad) * Math.cos(longitudeRad - subsolarLongitudeRad))));
  return { timeUnixS, sunElevationRad, daylight: sunElevationRad > 0, subsolarDistanceRad };
}
