import { createDefaultConstellationNetwork } from "./mission.ts";
import { groundSite, maybeVisibleFromSite, type GroundSite } from "./link-geometry.ts";
import { buildNetwork, crossConstellationEdgesUnchecked, type NetworkEdge, type NetworkTopology } from "./network.ts";
import { hasEarthLineOfSight, observeGroundStation } from "./observation.ts";
import type { ConstellationGroup, ConstellationNetwork, Mission, MissionSnapshot, SatelliteSnapshot, Vector3 } from "./types.ts";

const speedOfLightMps = 299792458;
const moverMinimumElevationRad = 10 * Math.PI / 180;
export const MOVER_LINK_COLOR = "#ffa500";

export interface LiveTopologyEntry {
  readonly key: string;
  readonly pairs: readonly (readonly [string, string])[];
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

function topologyPairs(mission: Mission, snapshot: MissionSnapshot, group: ConstellationGroup, network: ConstellationNetwork, members: readonly SatelliteSnapshot[], cache: LiveTopologyCache): readonly (readonly [string, string])[] {
  const bucket = Math.floor(snapshot.timeUnixS / Math.max(1, network.updateRateS));
  const key = [bucket, network.topology, network.maxIslPerSatellite, network.maximumRangeM, network.role, members.map(satellite => satellite.id).join(",")].join("|");
  const cached = cache.get(group.id);
  if (cached?.key === key) return cached.pairs;
  let pairs: (readonly [string, string])[] = [];
  if (network.topology !== "none" && network.maxIslPerSatellite > 0 && members.length > 1) {
    const ids = new Set(members.map(satellite => satellite.id));
    const satellites = mission.satellites.filter(satellite => ids.has(satellite.id));
    const scopedMission: Mission = { ...mission, satellites, stations: [], movers: [] };
    const scopedSnapshot: MissionSnapshot = { ...snapshot, satellites: members, stations: [], movers: [] };
    pairs = buildNetwork(scopedMission, scopedSnapshot, {
      maxRangeM: network.maximumRangeM, maxLinksPerSatellite: Math.min(64, Math.max(1, Math.round(network.maxIslPerSatellite))), processingDelayS: 0,
      topology: network.topology as NetworkTopology, role: network.role,
    }).filter(item => item.kind === "space").map(item => [item.fromId, item.toId] as const);
  }
  cache.set(group.id, { key, pairs });
  return pairs;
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
  const groupIdBySatellite = new Map(mission.satellites.map(satellite => [satellite.id, satellite.groupId]));
  const groupIds = new Set(mission.groups.map(group => group.id));
  for (const id of cache.keys()) if (!groupIds.has(id)) cache.delete(id);
  const membersByGroup = new Map<string, SatelliteSnapshot[]>();
  for (const satellite of snapshot.satellites) {
    const groupId = groupIdBySatellite.get(satellite.id);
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
      for (const [fromId, toId] of topologyPairs(mission, snapshot, group, network, members, cache)) {
        const from = positionById.get(fromId);
        const to = positionById.get(toId);
        if (!from || !to) continue;
        const rangeM = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
        if (rangeM < network.minimumRangeM || rangeM > network.maximumRangeM || !hasEarthLineOfSight(from, to)) continue;
        edges.push(edge(fromId, toId, rangeM, "space", network.linkColor));
      }
    }
    if (filter.showDownlinks && mission.stations.length > 0) {
      const sites: GroundSite[] = mission.stations.map(station => {
        const position = { ...station.position, minimumElevationRad: Math.max(station.position.minimumElevationRad, network.downlinkMinimumElevationRad) };
        return groundSite(position, stationPositions.get(station.id));
      });
      const candidates: { id: string; rangeM: number; elevationRad: number }[] = [];
      for (const satellite of members) {
        candidates.length = 0;
        for (let index = 0; index < sites.length; index += 1) {
          const site = sites[index]!;
          if (!maybeVisibleFromSite(site, satellite.ecef.positionM)) continue;
          const observation = observeGroundStation(site.station, satellite.ecef);
          if (observation.visible) candidates.push({ id: mission.stations[index]!.id, rangeM: observation.rangeM, elevationRad: observation.elevationRad });
        }
        candidates.sort((first, second) => second.elevationRad - first.elevationRad);
        const count = network.maxDownlinks > 0 ? Math.min(network.maxDownlinks, candidates.length) : candidates.length;
        for (let index = 0; index < count; index += 1) edges.push(edge(satellite.id, candidates[index]!.id, candidates[index]!.rangeM, "ground", network.downlinkColor));
      }
    }
    if (filter.showMovers && snapshot.movers.length > 0) {
      const minimumElevationRad = Math.max(moverMinimumElevationRad, network.downlinkMinimumElevationRad);
      for (const mover of snapshot.movers) {
        const site = groundSite({ ...mover.position, minimumElevationRad }, mover.ecefPositionM);
        for (const satellite of members) {
          if (!maybeVisibleFromSite(site, satellite.ecef.positionM, network.maximumRangeM)) continue;
          const observation = observeGroundStation(site.station, satellite.ecef);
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
  return edges;
}
