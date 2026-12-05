import { TAU } from "../constants.ts";
import { predictContacts, type ContactOptions } from "./contacts.ts";
import { eciToEcef, eciVectorToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { validateMission } from "../scenario/mission.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { GroundStation, Mission, Vector3 } from "../types.ts";
import { inRange, positive } from "../validation.ts";
import { magnitude } from "../vector.ts";

export const PASS_TRACK_SAMPLES = 24;
export const MAX_TARGET_PASSES = 2000;
// Visibility sampling is synchronous, so the request is bounded before any work starts.
export const MAX_PASS_SAMPLES = 2_000_000;

// Which trail the visible part of a pass is recorded as: the sub-satellite ground track, the
// Earth-fixed path at altitude, or the inertial path. A pass overlay belongs to one ground
// target, so every trail is expressed in the Earth-fixed frame and stays over that target;
// the inertial arc is frozen at the pass's peak rather than following the inertial frame as
// the Earth turns underneath it.
export type PassTrackKind = "groundTrack" | "ecef" | "eci";
export const PASS_TRACK_KINDS: readonly PassTrackKind[] = ["groundTrack", "ecef", "eci"];

export type PassTracks = { readonly [K in PassTrackKind]?: readonly Vector3[] };
export type PassApexes = { readonly [K in PassTrackKind]?: Vector3 };

export interface TargetPassOptions extends ContactOptions {
  // The trails to record for each pass, so the drawn trails follow whichever are active.
  readonly tracks: readonly PassTrackKind[];
}

export interface TargetPass {
  readonly satelliteId: string;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly durationS: number;
  readonly maxElevationRad: number;
  readonly timeOfMaxElevationUnixS: number;
  readonly clippedStart: boolean;
  readonly clippedEnd: boolean;
  // The requested trails, sampled only while the satellite is visible to the target: each
  // trail cropped to the target's visibility footprint. Ground-track points sit on the
  // ellipsoid surface; ecef and eci points keep the satellite's altitude in that frame.
  readonly tracks: PassTracks;
  readonly apex: PassApexes;
}

export interface TargetPassAnalysis {
  readonly stationId: string;
  readonly options: TargetPassOptions;
  readonly passes: readonly TargetPass[];
  readonly footprintEcefM: readonly Vector3[];
  // Highest sub-satellite altitude sampled during the passes. The footprint is drawn for
  // this altitude so it encloses every cropped track: a circular orbit still varies by
  // about 20 km of geodetic height across the ellipsoid, and a higher satellite is visible
  // further away.
  readonly referenceAltitudeM: number;
}

// The circle of sub-satellite points where a satellite at altitudeM sits exactly on the
// target's elevation mask: a spherical approximation using the target's geocentric radius,
// so the enclosed region is where that satellite is visible from the target.
export function targetVisibilityFootprint(station: GroundStation, altitudeM: number, samples = 180): readonly Vector3[] {
  positive(altitudeM, "altitudeM");
  inRange(station.minimumElevationRad, 0, Math.PI / 2, "station.minimumElevationRad");
  if (!Number.isInteger(samples) || samples < 8 || samples > 2048) throw new RangeError("footprint samples must be an integer between 8 and 2048");
  const stationRadiusM = magnitude(geodeticToEcef({ ...station, heightM: station.heightM }));
  const elevationRad = station.minimumElevationRad;
  const centralAngleRad = Math.acos(Math.min(1, stationRadiusM / (stationRadiusM + altitudeM) * Math.cos(elevationRad))) - elevationRad;
  if (!(centralAngleRad > 0)) return [];
  const sinLatitude = Math.sin(station.latitudeRad);
  const cosLatitude = Math.cos(station.latitudeRad);
  const sinAngle = Math.sin(centralAngleRad);
  const cosAngle = Math.cos(centralAngleRad);
  return Array.from({ length: samples }, (_, index) => {
    const bearingRad = (index / samples) * TAU;
    const latitudeRad = Math.asin(Math.min(1, Math.max(-1, sinLatitude * cosAngle + cosLatitude * sinAngle * Math.cos(bearingRad))));
    const longitudeRad = station.longitudeRad + Math.atan2(Math.sin(bearingRad) * sinAngle * cosLatitude, cosAngle - sinLatitude * Math.sin(latitudeRad));
    return geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
  });
}

function trackPoint(satellite: Mission["satellites"][number], timeUnixS: number, kinds: readonly PassTrackKind[], frozenUnixS: number): { byKind: Partial<Record<PassTrackKind, Vector3>>; heightM: number } {
  const eci = propagateSatellite(satellite, timeUnixS);
  const ecefM = eciToEcef(eci).positionM;
  const geodetic = ecefToGeodetic(ecefM);
  const byKind: Partial<Record<PassTrackKind, Vector3>> = {};
  for (const kind of kinds) {
    // "eci" keeps the inertial shape of the arc but rotates it by the Earth angle at one
    // instant, so the drawn arc is pinned to the ground rather than drifting east.
    byKind[kind] = kind === "eci" ? eciVectorToEcef(eci.positionM, frozenUnixS) : kind === "ecef" ? ecefM : geodeticToEcef({ ...geodetic, heightM: 0 });
  }
  return { byKind, heightM: geodetic.heightM };
}

// Every satellite's passes over one ground target, each carrying the ground track for the
// visible part of the pass only. Sampled visibility: short passes between contact samples
// are missed, exactly as in predictContacts.
export function analyzeTargetPasses(mission: Mission, stationId: string, options: TargetPassOptions): TargetPassAnalysis {
  validateMission(mission);
  const station = mission.stations.find(asset => asset.id === stationId);
  if (!station) throw new RangeError(`Unknown ground target: ${stationId}`);
  // Passes are drawn as ground tracks over Earth.
  if (station.body === "moon") throw new RangeError(`${station.name} is on the Moon; target passes are drawn over Earth. Contact windows and links work for lunar sites.`);
  const kinds = [...new Set(options.tracks)];
  if (kinds.length === 0) throw new RangeError(`tracks must name at least one of ${PASS_TRACK_KINDS.join(", ")}`);
  for (const kind of kinds) if (!PASS_TRACK_KINDS.includes(kind)) throw new RangeError(`tracks must only contain ${PASS_TRACK_KINDS.join(", ")}`);
  const samples = mission.satellites.length * Math.ceil(options.durationS / options.stepS);
  if (samples > MAX_PASS_SAMPLES) {
    throw new RangeError(`This request needs ${samples} visibility samples, over the ${MAX_PASS_SAMPLES} limit; shorten the window, raise the step, or use fewer satellites`);
  }
  const passes: TargetPass[] = [];
  let referenceAltitudeM = 0;
  for (const satellite of mission.satellites) {
    for (const window of predictContacts(mission, satellite.id, stationId, options)) {
      if (passes.length >= MAX_TARGET_PASSES) throw new RangeError(`Target passes exceed the ${MAX_TARGET_PASSES}-pass limit; shorten the window or reduce the constellation`);
      const tracks: Partial<Record<PassTrackKind, Vector3[]>> = Object.fromEntries(kinds.map(kind => [kind, [] as Vector3[]]));
      for (let index = 0; index < PASS_TRACK_SAMPLES; index += 1) {
        const point = trackPoint(satellite, window.startUnixS + window.durationS * index / (PASS_TRACK_SAMPLES - 1), kinds, window.timeOfMaxElevationUnixS);
        for (const kind of kinds) tracks[kind]!.push(point.byKind[kind]!);
        referenceAltitudeM = Math.max(referenceAltitudeM, point.heightM);
      }
      passes.push({
        satelliteId: satellite.id, startUnixS: window.startUnixS, endUnixS: window.endUnixS, durationS: window.durationS,
        maxElevationRad: window.maxElevationRad, timeOfMaxElevationUnixS: window.timeOfMaxElevationUnixS,
        clippedStart: window.clippedStart, clippedEnd: window.clippedEnd,
        tracks, apex: trackPoint(satellite, window.timeOfMaxElevationUnixS, kinds, window.timeOfMaxElevationUnixS).byKind,
      });
    }
  }
  passes.sort((first, second) => first.startUnixS - second.startUnixS || (first.satelliteId < second.satelliteId ? -1 : first.satelliteId > second.satelliteId ? 1 : 0));
  return {
    stationId, options, passes, referenceAltitudeM,
    footprintEcefM: referenceAltitudeM > 0 ? targetVisibilityFootprint(station.position, referenceAltitudeM) : [],
  };
}

export function activeTargetPasses(analysis: TargetPassAnalysis, timeUnixS: number): readonly TargetPass[] {
  return analysis.passes.filter(pass => timeUnixS >= pass.startUnixS && timeUnixS <= pass.endUnixS);
}
