// Line of sight in Earth–Moon space: a straight path is blocked by the Earth ellipsoid or by the
// Moon (as a sphere of its mean radius), and a ground station also needs the other end above its
// elevation mask.
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { MOON_RADIUS_M } from "./moon.ts";
import { hasEarthLineOfSight, observeGroundStation } from "./observation.ts";
import type { GroundStation, Vector3 } from "../types.ts";

/** True when the segment between two points misses a sphere of `radiusM` at `centerM`. */
export function clearOfSphere(firstM: Vector3, secondM: Vector3, centerM: Vector3, radiusM: number): boolean {
  const d: Vector3 = [secondM[0] - firstM[0], secondM[1] - firstM[1], secondM[2] - firstM[2]];
  const m: Vector3 = [centerM[0] - firstM[0], centerM[1] - firstM[1], centerM[2] - firstM[2]];
  const length2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const t = length2 > 0 ? Math.max(0, Math.min(1, (m[0] * d[0] + m[1] * d[1] + m[2] * d[2]) / length2)) : 0;
  const c: Vector3 = [m[0] - t * d[0], m[1] - t * d[1], m[2] - t * d[2]];
  return c[0] * c[0] + c[1] * c[1] + c[2] * c[2] > radiusM * radiusM;
}

/** Line of sight between two ECI points, blocked by the Earth ellipsoid or the Moon at `moonM` (ECI). */
export function earthMoonLineOfSight(firstM: Vector3, secondM: Vector3, moonM: Vector3): boolean {
  return clearOfSphere(firstM, secondM, moonM, MOON_RADIUS_M) && hasEarthLineOfSight(firstM, secondM);
}

/** A ground station reaches an ECI point: above its elevation mask and not behind the Moon. */
export function stationReaches(station: GroundStation, timeUnixS: number, pointM: Vector3, moonM: Vector3): boolean {
  const ecef = eciToEcef({ frame: "ECI", timeUnixS, positionM: pointM, velocityMps: [0, 0, 0] });
  if (observeGroundStation(station, ecef).elevationRad < station.minimumElevationRad) return false;
  const stationEci = ecefToEci({ frame: "ECEF", timeUnixS, positionM: geodeticToEcef(station), velocityMps: [0, 0, 0] }).positionM;
  return clearOfSphere(stationEci, pointM, moonM, MOON_RADIUS_M);
}
