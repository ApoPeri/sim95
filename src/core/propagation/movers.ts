import { TAU } from "../constants.ts";
import type { GeodeticPosition, MoverAsset, MoverWaypoint } from "../types.ts";
import { finite, inRange } from "../validation.ts";

export const MAX_MOVER_WAYPOINTS = 1000;

const moverTypes = new Set(["aircraft", "ship", "vehicle", "uav"]);

export function wrapLongitudeRad(longitudeRad: number): number {
  const wrapped = ((longitudeRad + Math.PI) % TAU + TAU) % TAU - Math.PI;
  return wrapped === -Math.PI ? Math.PI : wrapped;
}

export function validateMover(mover: MoverAsset): void {
  if (!mover || typeof mover !== "object" || Array.isArray(mover)) throw new RangeError("mover must be an object");
  if (!moverTypes.has(mover.type)) throw new RangeError("mover.type must be aircraft, ship, vehicle or uav");
  if (typeof mover.loop !== "boolean") throw new RangeError("mover.loop must be a boolean");
  finite(mover.startUnixS, "mover.startUnixS");
  if (!Array.isArray(mover.waypoints) || mover.waypoints.length < 1 || mover.waypoints.length > MAX_MOVER_WAYPOINTS) {
    throw new RangeError(`mover.waypoints must contain 1-${MAX_MOVER_WAYPOINTS} entries`);
  }
  let previousTimeS = -Infinity;
  for (const waypoint of mover.waypoints) {
    if (!waypoint || typeof waypoint !== "object" || Array.isArray(waypoint)) throw new RangeError("mover waypoint must be an object");
    finite(waypoint.timeS, "waypoint.timeS");
    if (waypoint.timeS <= previousTimeS) throw new RangeError("mover waypoint times must strictly increase");
    previousTimeS = waypoint.timeS;
    inRange(waypoint.latitudeRad, -Math.PI / 2, Math.PI / 2, "waypoint.latitudeRad");
    finite(waypoint.longitudeRad, "waypoint.longitudeRad");
    inRange(waypoint.heightM, 0, Number.MAX_VALUE, "waypoint.heightM");
  }
}

function segmentHeadingRad(first: MoverWaypoint, second: MoverWaypoint): number {
  const deltaLongitude = wrapLongitudeRad(second.longitudeRad - first.longitudeRad);
  const y = Math.sin(deltaLongitude) * Math.cos(second.latitudeRad);
  const x = Math.cos(first.latitudeRad) * Math.sin(second.latitudeRad)
    - Math.sin(first.latitudeRad) * Math.cos(second.latitudeRad) * Math.cos(deltaLongitude);
  return x === 0 && y === 0 ? 0 : Math.atan2(y, x);
}

export function moverPosition(mover: MoverAsset, timeUnixS: number): { position: GeodeticPosition; headingRad: number } {
  validateMover(mover);
  finite(timeUnixS, "timeUnixS");
  const waypoints = mover.waypoints;
  const last = waypoints[waypoints.length - 1]!;
  const elapsedS = timeUnixS - mover.startUnixS;
  const t = mover.loop && last.timeS > 0
    ? ((elapsedS % last.timeS) + last.timeS) % last.timeS
    : Math.min(Math.max(elapsedS, 0), last.timeS);
  let index = 0;
  while (index < waypoints.length - 1 && waypoints[index + 1]!.timeS <= t) index += 1;
  if (index >= waypoints.length - 1) {
    const headingRad = waypoints.length > 1 ? segmentHeadingRad(waypoints[waypoints.length - 2]!, last) : 0;
    return { position: { latitudeRad: last.latitudeRad, longitudeRad: wrapLongitudeRad(last.longitudeRad), heightM: last.heightM }, headingRad };
  }
  const first = waypoints[index]!;
  const second = waypoints[index + 1]!;
  const fraction = (t - first.timeS) / (second.timeS - first.timeS);
  const position: GeodeticPosition = {
    latitudeRad: first.latitudeRad + (second.latitudeRad - first.latitudeRad) * fraction,
    longitudeRad: wrapLongitudeRad(first.longitudeRad + wrapLongitudeRad(second.longitudeRad - first.longitudeRad) * fraction),
    heightM: first.heightM + (second.heightM - first.heightM) * fraction,
  };
  return { position, headingRad: segmentHeadingRad(first, second) };
}
