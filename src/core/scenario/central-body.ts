// Moving satellites and constellations between Earth and the Moon.
//
// A constellation has one central body (`groups[].centralBody`, Earth by default) and its
// members orbit it. Moving a satellite to another body keeps the shape of its orbit and its
// height above the surface: periapsis altitude, eccentricity and the angles are kept, and the
// elements restart at the moment of the move. Around the Moon a satellite needs the numerical
// propagator with Moon gravity, so moving there switches it on, and moving back to Earth returns
// it to the default J2 model.
//
// This module imports only constants and types, so generators.ts can use it without a cycle.
import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import type { CentralBody, ConstellationGroup, Mission, SatelliteAsset, Vector3 } from "../types.ts";

/**
 * Lunar satellites fly on the numerical propagator: playback is cheap, but each one costs about
 * 8 ms per simulated day whenever the clock jumps, so lunar constellations stay small.
 */
export const MAX_LUNAR_CONSTELLATION = 200;

export const BODY_RADIUS_M: Readonly<Record<CentralBody, number>> = { earth: WGS84_SEMI_MAJOR_AXIS_M, moon: MOON_RADIUS_M };
export const BODY_NAME: Readonly<Record<CentralBody, string>> = { earth: "Earth", moon: "the Moon" };

/** The body a satellite orbits. An ephemeris in a Moon frame counts as the Moon. */
export function satelliteBody(satellite: Pick<SatelliteAsset, "centralBody" | "ephemeris">): CentralBody {
  if (satellite.ephemeris) return satellite.ephemeris.frame === "MOON" || satellite.ephemeris.frame === "MOON_FIXED" ? "moon" : "earth";
  return satellite.centralBody ?? "earth";
}

/**
 * The body a satellite's attitude is taken about (see AttitudeCentre in attitude.ts): the
 * Moon's state for a satellite orbiting it, undefined (the Earth's centre) otherwise.
 */
export function attitudeCentre(satellite: Pick<SatelliteAsset, "centralBody" | "ephemeris">, timeUnixS: number): { readonly positionM: Vector3; readonly velocityMps: Vector3; readonly radiusM: number } | undefined {
  if (satelliteBody(satellite) !== "moon") return undefined;
  const moon = moonStateEci(timeUnixS);
  return { positionM: moon.positionM, velocityMps: moon.velocityMps, radiusM: MOON_RADIUS_M };
}

export function groupBody(group: Pick<ConstellationGroup, "centralBody">): CentralBody {
  return group.centralBody ?? "earth";
}

/** `satellite` flying around `body`, at the same height and on the same shape of orbit. */
export function moveSatelliteToBody(satellite: SatelliteAsset, body: CentralBody, timeUnixS: number): SatelliteAsset {
  const from = satelliteBody(satellite);
  if (from === body) return satellite;
  if (satellite.ephemeris) throw new RangeError(`${satellite.name} flies from an ephemeris table; change its frame in the scenario file to move it`);
  const { centralBody: _body, tle: _tle, forceModel, propagator: _propagator, ...rest } = satellite;
  const { semiMajorAxisM, eccentricity } = satellite.orbit;
  const periapsisAltitudeM = semiMajorAxisM * (1 - eccentricity) - BODY_RADIUS_M[from];
  const orbit = { ...satellite.orbit, semiMajorAxisM: (periapsisAltitudeM + BODY_RADIUS_M[body]) / (1 - eccentricity), epochUnixS: timeUnixS };
  if (body === "earth") return { ...rest, orbit };
  return {
    ...rest, orbit, centralBody: "moon", propagator: "numerical",
    ...(forceModel ? { forceModel: { ...forceModel, moonGravity: true } } : {}),
  };
}

/** Checks that a constellation of `count` satellites may orbit `body`, naming the limits if not. */
export function checkConstellationBody(group: ConstellationGroup, count: number, body: CentralBody): void {
  if (body !== "moon") return;
  if (group.megaconstellation) throw new RangeError(`${group.name} is drawn as points, and points orbit Earth only. Generate ${MAX_LUNAR_CONSTELLATION} or fewer full satellites to fly it around the Moon.`);
  if (count > MAX_LUNAR_CONSTELLATION) {
    throw new RangeError(`${group.name} has ${count.toLocaleString("en-US")} satellites; a constellation around the Moon can have at most ${MAX_LUNAR_CONSTELLATION}, because lunar satellites fly on the numerical propagator (about 8 ms per satellite per simulated day when the clock jumps).`);
  }
}

/** The mission with `groupId` and all its members moved to `body`. */
export function moveConstellationToBody(mission: Mission, groupId: string, body: CentralBody, timeUnixS: number): Mission {
  const group = mission.groups.find(item => item.id === groupId);
  if (!group) throw new RangeError(`Unknown constellation ${groupId}`);
  if (groupBody(group) === body) return mission;
  const members = mission.satellites.filter(satellite => satellite.groupId === groupId && !satellite.ephemeris);
  checkConstellationBody(group, members.length, body);
  const { centralBody: _body, ...plain } = group;
  // A generated constellation's members follow its block, so the block moves with it.
  const moved: ConstellationGroup = body === "moon" ? { ...plain, centralBody: "moon" } : plain;
  return {
    ...mission,
    groups: mission.groups.map(item => item.id === groupId ? moved : item),
    // Members flown from a trajectory table stay on it.
    satellites: mission.satellites.map(satellite => satellite.groupId === groupId && !satellite.ephemeris ? moveSatelliteToBody(satellite, body, timeUnixS) : satellite),
  };
}

/**
 * The mission with one satellite moved: into constellation `groupId` (taking that
 * constellation's body), or out of any constellation to orbit `body` on its own.
 */
export function moveSatellite(mission: Mission, satelliteId: string, target: { readonly groupId: string } | { readonly body: CentralBody }, timeUnixS: number): Mission {
  const satellite = mission.satellites.find(item => item.id === satelliteId);
  if (!satellite) throw new RangeError(`Unknown satellite ${satelliteId}`);
  let groupId: string | null = null;
  let body: CentralBody;
  if ("groupId" in target) {
    const group = mission.groups.find(item => item.id === target.groupId);
    if (!group) throw new RangeError(`Unknown constellation ${target.groupId}`);
    if (group.megaconstellation) throw new RangeError(`${group.name} is drawn as points and cannot take satellites`);
    body = groupBody(group);
    const count = mission.satellites.filter(item => item.groupId === group.id && item.id !== satelliteId).length + 1;
    checkConstellationBody(group, count, body);
    groupId = group.id;
  } else body = target.body;
  const moved = { ...moveSatelliteToBody(satellite, body, timeUnixS), groupId };
  return { ...mission, satellites: mission.satellites.map(item => item.id === satelliteId ? moved : item) };
}

/**
 * Files written before constellations had a body: a constellation whose satellites all orbit
 * the Moon (by `centralBody`, or by an ephemeris in a Moon frame) is a lunar constellation.
 */
export function migrateConstellationBodies<T extends Mission>(mission: T): T {
  if (mission === null || typeof mission !== "object" || !Array.isArray(mission.groups) || !Array.isArray(mission.satellites)) return mission;
  let changed = false;
  const groups = mission.groups.map(group => {
    if (group === null || typeof group !== "object" || group.centralBody !== undefined) return group;
    const members = mission.satellites.filter(satellite => satellite !== null && typeof satellite === "object" && satellite.groupId === group.id);
    if (members.length === 0 || !members.every(satellite => satelliteBody(satellite) === "moon")) return group;
    changed = true;
    return { ...group, centralBody: "moon" as const };
  });
  return changed ? { ...mission, groups } : mission;
}
