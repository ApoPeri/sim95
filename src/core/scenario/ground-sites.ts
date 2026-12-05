// Ground sites (stations and movers) on Earth or on the Moon.
//
// A site's latitude, longitude and height are geodetic (WGS84) on Earth, and selenographic
// on the Moon (IAU mean-Earth/polar-axis frame, height above the 1737.4 km mean radius,
// east longitude). Everything that places a site or looks up from one goes through here, so
// a lunar site turns with the Moon and sees satellites above its own horizon.
import { WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { moonFixedAxesEci } from "../frames/body-surface.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import { MOON_ROTATION_RATE_RAD_S, selenographicToMoonFixed } from "../environment/moon-orientation.ts";
import { observeGroundStation } from "../environment/observation.ts";
import { clearOfSphere } from "../environment/occultation.ts";
import type { CartesianState, CentralBody, GeodeticPosition, GroundStation, Vector3 } from "../types.ts";

/** The body a site stands on: Earth unless it says "moon". */
export function siteBody(site: { readonly body?: CentralBody }): CentralBody {
  return site.body === "moon" ? "moon" : "earth";
}

export interface SiteState {
  readonly eciPositionM: Vector3;
  readonly eciVelocityMps: Vector3;
  readonly ecefPositionM: Vector3;
  /** Local east, north and up (unit vectors, ECI axes). */
  readonly eastEci: Vector3;
  readonly northEci: Vector3;
  readonly upEci: Vector3;
}

const combine = (axes: readonly [Vector3, Vector3, Vector3], v: Vector3): Vector3 => [
  axes[0][0] * v[0] + axes[1][0] * v[1] + axes[2][0] * v[2],
  axes[0][1] * v[0] + axes[1][1] * v[1] + axes[2][1] * v[2],
  axes[0][2] * v[0] + axes[1][2] * v[1] + axes[2][2] * v[2],
];

/** Where a lunar site is at a time, with its local horizon axes. */
export function lunarSiteState(position: GeodeticPosition, timeUnixS: number): SiteState {
  const axes = moonFixedAxesEci(timeUnixS);
  const moon = moonStateEci(timeUnixS);
  const { latitudeRad: lat, longitudeRad: lon } = position;
  const fixed = selenographicToMoonFixed(lat, lon, position.heightM, MOON_RADIUS_M);
  const offset = combine(axes, fixed);
  const spin = axes[2].map(value => value * MOON_ROTATION_RATE_RAD_S) as unknown as Vector3;
  const eciPositionM: Vector3 = [moon.positionM[0] + offset[0], moon.positionM[1] + offset[1], moon.positionM[2] + offset[2]];
  const eciVelocityMps: Vector3 = [
    moon.velocityMps[0] + spin[1] * offset[2] - spin[2] * offset[1],
    moon.velocityMps[1] + spin[2] * offset[0] - spin[0] * offset[2],
    moon.velocityMps[2] + spin[0] * offset[1] - spin[1] * offset[0],
  ];
  const ecefPositionM = eciToEcef({ frame: "ECI", timeUnixS, positionM: eciPositionM, velocityMps: [0, 0, 0] }).positionM;
  return {
    eciPositionM, eciVelocityMps, ecefPositionM,
    eastEci: combine(axes, [-Math.sin(lon), Math.cos(lon), 0]),
    northEci: combine(axes, [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)]),
    upEci: combine(axes, [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)]),
  };
}

/** A site's ECI and ECEF positions at a time. */
export function sitePosition(position: GeodeticPosition, body: CentralBody, timeUnixS: number): { readonly eciPositionM: Vector3; readonly ecefPositionM: Vector3 } {
  if (body === "moon") {
    const state = lunarSiteState(position, timeUnixS);
    return { eciPositionM: state.eciPositionM, ecefPositionM: state.ecefPositionM };
  }
  const ecefPositionM = geodeticToEcef(position);
  return { ecefPositionM, eciPositionM: ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecefPositionM, velocityMps: [0, 0, 0] }).positionM };
}

export interface SiteObservation {
  readonly azimuthRad: number | null;
  readonly elevationRad: number;
  readonly rangeM: number;
  readonly rangeRateMps: number;
  readonly visible: boolean;
}

/**
 * A target seen from a site: azimuth and elevation in the site's own horizon, range and
 * range rate. A lunar site needs the target above its minimum elevation and clear of Earth.
 */
export function observeSite(station: GroundStation, body: CentralBody, target: CartesianState<"ECI">): SiteObservation {
  if (body !== "moon") return observeGroundStation(station, eciToEcef(target));
  const site = lunarSiteState(station, target.timeUnixS);
  const d: Vector3 = [target.positionM[0] - site.eciPositionM[0], target.positionM[1] - site.eciPositionM[1], target.positionM[2] - site.eciPositionM[2]];
  const rangeM = Math.hypot(...d);
  if (!(rangeM > 0)) throw new RangeError("observer-target rangeM (coincident positions are undefined)");
  const u: Vector3 = [d[0] / rangeM, d[1] / rangeM, d[2] / rangeM];
  const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const east = dot(u, site.eastEci), north = dot(u, site.northEci), up = dot(u, site.upEci);
  const horizontal = Math.hypot(east, north);
  const elevationRad = Math.atan2(up, horizontal);
  const azimuth = Math.atan2(east, north);
  const relative: Vector3 = [target.velocityMps[0] - site.eciVelocityMps[0], target.velocityMps[1] - site.eciVelocityMps[1], target.velocityMps[2] - site.eciVelocityMps[2]];
  const visible = elevationRad >= station.minimumElevationRad && clearOfSphere(site.eciPositionM, target.positionM, [0, 0, 0], WGS84_SEMI_MINOR_AXIS_M);
  return {
    azimuthRad: horizontal < 1e-12 ? null : azimuth < 0 ? azimuth + 2 * Math.PI : azimuth,
    elevationRad, rangeM, rangeRateMps: dot(u, relative), visible,
  };
}
