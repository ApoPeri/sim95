import { observeSite, siteBody } from "../scenario/ground-sites.ts";
import { createDefaultConstellationNetwork } from "../scenario/mission.ts";
import { groundSite, maybeVisibleFromSite, type GroundSite } from "./link-geometry.ts";
import { buildNetwork, crossConstellationEdgesUnchecked, type NetworkEdge, type NetworkTopology } from "./network.ts";
import { eciVectorToEcef } from "../frames/frames.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../environment/moon.ts";
import { hasEarthLineOfSight, observeGroundStation } from "../environment/observation.ts";
import type { ConstellationGroup, ConstellationNetwork, Mission, MissionSnapshot, SatelliteSnapshot, Vector3 } from "../types.ts";

const speedOfLightMps = 299792458;
const moverMinimumElevationRad = 10 * Math.PI / 180;
export const MOVER_LINK_COLOR = "#ffa500";

export interface LiveTopologyEntry {
  readonly key: string;
  /** The satellites it was planned for, in order. */
  readonly memberIds: readonly string[];
  /** Both ends of each link, as places in memberIds. */
  readonly ends: Uint32Array;
}

export type LiveTopologyCache = Map<string, LiveTopologyEntry>;

export interface LiveNetworkFilter {
  readonly showIsl: boolean;
  readonly showDownlinks: boolean;
  readonly showMovers: boolean;
}

function edge(fromId: string, toId: string, rangeM: number, kind: NetworkEdge["kind"], color: string): NetworkEdge {
  return { fromId, toId, rangeM, latencyS: rangeM / speedOfLightMps, kind, color };
}

export function groupNetwork(group: ConstellationGroup): ConstellationNetwork {
  return group.network ?? createDefaultConstellationNetwork();
}

interface Memberships { readonly groupOf: ReadonlyMap<string, string | null>; /** The group of each satellite in turn. */ readonly inOrder: readonly (readonly [string, string | null])[] }
/** Who is in which group, kept while the mission's satellites are the same ones. */
const memberships = new WeakMap<Mission["satellites"], Memberships>();
function membershipsOf(satellites: Mission["satellites"]): Memberships {
  let made = Object.isFrozen(satellites) ? memberships.get(satellites) : undefined;
  if (!made) {
    const inOrder = satellites.map(satellite => [satellite.id, satellite.groupId] as const);
    made = { groupOf: new Map(inOrder), inOrder };
    if (Object.isFrozen(satellites)) memberships.set(satellites, made);
  }
  return made;
}

function topologyPairs(mission: Mission, snapshot: MissionSnapshot, group: ConstellationGroup, network: ConstellationNetwork, members: readonly SatelliteSnapshot[], cache: LiveTopologyCache): Uint32Array {
  const bucket = Math.floor(snapshot.timeUnixS / Math.max(1, network.updateRateS));
  const key = [bucket, network.topology, network.maxIslPerSatellite, network.maximumRangeM, network.role].join("|");
  const cached = cache.get(group.id);
  if (cached?.key === key && cached.memberIds.length === members.length && members.every((satellite, index) => satellite.id === cached.memberIds[index])) return cached.ends;
  const memberIds = members.map(satellite => satellite.id);
  let ends = new Uint32Array(0);
  if (network.topology !== "none" && network.maxIslPerSatellite > 0 && members.length > 1) {
    const ids = new Set(members.map(satellite => satellite.id));
    const satellites = mission.satellites.filter(satellite => ids.has(satellite.id));
    const scopedMission: Mission = { ...mission, satellites, stations: [], movers: [] };
    const scopedSnapshot: MissionSnapshot = { ...snapshot, satellites: members, stations: [], movers: [] };
    const place = new Map(memberIds.map((id, index) => [id, index]));
    ends = Uint32Array.from(buildNetwork(scopedMission, scopedSnapshot, {
      maxRangeM: network.maximumRangeM, maxLinksPerSatellite: Math.min(64, Math.max(1, Math.round(network.maxIslPerSatellite))), processingDelayS: 0,
      topology: network.topology as NetworkTopology, role: network.role,
    }).filter(item => item.kind === "space").flatMap(item => [place.get(item.fromId)!, place.get(item.toId)!]));
  }
  cache.set(group.id, { key, memberIds, ends });
  return ends;
}

/**
 * Links to draw at this instant. ISL pairs are re-planned once per update bucket (as a real
 * constellation schedules terminal assignments), but every cached link is re-checked against
 * the current geometry each call, so a link that is occulted by the Earth or drifts out of
 * range mid-bucket drops instead of passing through the planet.
 */
export function liveNetworkEdges(mission: Mission, snapshot: MissionSnapshot, cache: LiveTopologyCache, filter: LiveNetworkFilter): readonly NetworkEdge[] {
  const positionById = new Map<string, Vector3>();
  for (const satellite of snapshot.satellites) positionById.set(satellite.id, satellite.ecef.positionM);
  const { groupOf: groupIdBySatellite, inOrder } = membershipsOf(mission.satellites);
  const groupIds = new Set(mission.groups.map(group => group.id));
  for (const id of cache.keys()) if (!groupIds.has(id)) cache.delete(id);
  const membersByGroup = new Map<string, SatelliteSnapshot[]>();
  for (let index = 0; index < snapshot.satellites.length; index += 1) {
    // A snapshot lists satellites in the mission's order unless it was narrowed.
    const satellite = snapshot.satellites[index]!, listed = inOrder[index];
    const groupId = listed?.[0] === satellite.id ? listed[1] : groupIdBySatellite.get(satellite.id);
    if (groupId === null || groupId === undefined) continue;
    const members = membersByGroup.get(groupId);
    if (members) members.push(satellite); else membersByGroup.set(groupId, [satellite]);
  }
  const stationPositions = new Map(snapshot.stations.map(station => [station.id, station.ecefPositionM]));
  const edges: NetworkEdge[] = [];
  for (const group of mission.groups) {
    const network = groupNetwork(group);
    if (!network.linksEnabled) { cache.delete(group.id); continue; }
    const members = membersByGroup.get(group.id);
    if (!members || members.length === 0) continue;
    if (filter.showIsl) {
      const ends = topologyPairs(mission, snapshot, group, network, members, cache);
      for (let index = 0; index < ends.length; index += 2) {
        const { id: fromId, ecef: { positionM: from } } = members[ends[index]!]!, { id: toId, ecef: { positionM: to } } = members[ends[index + 1]!]!;
        const rangeM = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
        if (rangeM < network.minimumRangeM || rangeM > network.maximumRangeM || !hasEarthLineOfSight(from, to)) continue;
        edges.push(edge(fromId, toId, rangeM, "space", network.linkColor));
      }
    }
    if (filter.showDownlinks && network.downlinksEnabled !== false && mission.stations.length > 0) {
      const sites: GroundSite[] = mission.stations.map(station => {
        const position = { ...station.position, minimumElevationRad: Math.max(station.position.minimumElevationRad, network.downlinkMinimumElevationRad) };
        return groundSite(position, stationPositions.get(station.id));
      });
      const candidates: { id: string; rangeM: number; elevationRad: number }[] = [];
      for (const satellite of members) {
        candidates.length = 0;
        for (let index = 0; index < sites.length; index += 1) {
          const site = sites[index]!;
          const lunar = siteBody(mission.stations[index]!) === "moon";
          if (!lunar && !maybeVisibleFromSite(site, satellite.ecef.positionM)) continue;
          const observation = lunar ? observeSite(site.station, "moon", satellite.eci) : observeGroundStation(site.station, satellite.ecef);
          if (observation.visible) candidates.push({ id: mission.stations[index]!.id, rangeM: observation.rangeM, elevationRad: observation.elevationRad });
        }
        candidates.sort((first, second) => second.elevationRad - first.elevationRad);
        const count = network.maxDownlinks > 0 ? Math.min(network.maxDownlinks, candidates.length) : candidates.length;
        for (let index = 0; index < count; index += 1) edges.push(edge(satellite.id, candidates[index]!.id, candidates[index]!.rangeM, "ground", network.downlinkColor));
      }
    }
    if (filter.showMovers && snapshot.movers.length > 0) {
      const minimumElevationRad = Math.max(moverMinimumElevationRad, network.downlinkMinimumElevationRad);
      const moverBodies = new Map((mission.movers ?? []).map(mover => [mover.id, siteBody(mover)]));
      for (const mover of snapshot.movers) {
        const site = groundSite({ ...mover.position, minimumElevationRad }, mover.ecefPositionM);
        const lunar = moverBodies.get(mover.id) === "moon";
        for (const satellite of members) {
          if (!lunar && !maybeVisibleFromSite(site, satellite.ecef.positionM, network.maximumRangeM)) continue;
          const observation = lunar ? observeSite(site.station, "moon", satellite.eci) : observeGroundStation(site.station, satellite.ecef);
          if (observation.visible && observation.rangeM <= network.maximumRangeM) edges.push(edge(satellite.id, mover.id, observation.rangeM, "ground", MOVER_LINK_COLOR));
        }
      }
    }
  }
  if (filter.showIsl) {
    const linkColorByGroup = new Map(mission.groups.map(group => [group.id, groupNetwork(group).linkColor]));
    const fallbackColor = mission.groups[0] ? groupNetwork(mission.groups[0]).linkColor : undefined;
    for (const item of crossConstellationEdgesUnchecked(mission, positionById, 0)) {
      const groupId = groupIdBySatellite.get(item.fromId);
      const color = (groupId ? linkColorByGroup.get(groupId) : undefined) ?? fallbackColor;
      edges.push(color === undefined ? item : { ...item, color });
    }
  }
  return withoutMoonOcclusion(edges, snapshot, positionById, stationPositions);
}

/**
 * Drops links whose line of sight passes through the Moon. Only links with an end beyond
 * low lunar distance can, so near-Earth networks skip the test entirely.
 */
function withoutMoonOcclusion(edges: NetworkEdge[], snapshot: MissionSnapshot, satellites: ReadonlyMap<string, Vector3>, stations: ReadonlyMap<string, Vector3>): NetworkEdge[] {
  if (edges.length === 0) return edges;
  const moon = eciVectorToEcef(moonPositionEciM(snapshot.timeUnixS), snapshot.timeUnixS);
  const moonDistanceM = Math.hypot(moon[0], moon[1], moon[2]);
  const reachM = moonDistanceM - 2 * MOON_RADIUS_M;
  // Squared lengths with a margin rule out most missions without looking at a single link.
  const nearM2 = (0.999 * reachM) ** 2, near = ([x, y, z]: Vector3) => x * x + y * y + z * z < nearM2;
  if (snapshot.satellites.every(satellite => near(satellites.get(satellite.id)!)) && snapshot.stations.every(station => near(station.ecefPositionM)) && snapshot.movers.every(mover => near(mover.ecefPositionM))) return edges;
  const movers = new Map(snapshot.movers.map(mover => [mover.id, mover.ecefPositionM]));
  const at = (id: string): Vector3 | undefined => satellites.get(id) ?? stations.get(id) ?? movers.get(id);
  return edges.filter(item => {
    const a = at(item.fromId), b = at(item.toId);
    if (!a || !b || Math.max(Math.hypot(a[0], a[1], a[2]), Math.hypot(b[0], b[1], b[2])) < reachM) return true;
    return segmentClearsSphere(a, b, moon, MOON_RADIUS_M);
  });
}

function segmentClearsSphere(a: Vector3, b: Vector3, center: Vector3, radiusM: number): boolean {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const lengthSq = d[0]! * d[0]! + d[1]! * d[1]! + d[2]! * d[2]!;
  const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((center[0] - a[0]) * d[0]! + (center[1] - a[1]) * d[1]! + (center[2] - a[2]) * d[2]!) / lengthSq)) : 0;
  return Math.hypot(a[0] + d[0]! * t - center[0], a[1] + d[1]! * t - center[1], a[2] + d[2]! * t - center[2]) > radiusM;
}
