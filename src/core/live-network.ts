import { createDefaultConstellationNetwork } from "./mission.ts";
import { buildNetwork, crossConstellationEdges, type NetworkEdge, type NetworkTopology } from "./network.ts";
import { hasEarthLineOfSight, observeGroundStation } from "./observation.ts";
import type { ConstellationGroup, ConstellationNetwork, Mission, MissionSnapshot, Vector3 } from "./types.ts";
import { magnitude, subtract } from "./vector.ts";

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

function topologyPairs(mission: Mission, snapshot: MissionSnapshot, group: ConstellationGroup, network: ConstellationNetwork, cache: LiveTopologyCache): readonly (readonly [string, string])[] {
  const satellites = mission.satellites.filter(satellite => satellite.groupId === group.id);
  const bucket = Math.floor(snapshot.timeUnixS / Math.max(1, network.updateRateS));
  const key = [bucket, network.topology, network.maxIslPerSatellite, network.maximumRangeM, network.role, satellites.map(satellite => satellite.id).join(",")].join("|");
  const cached = cache.get(group.id);
  if (cached?.key === key) return cached.pairs;
  let pairs: (readonly [string, string])[] = [];
  if (network.topology !== "none" && network.maxIslPerSatellite > 0 && satellites.length > 1) {
    const ids = new Set(satellites.map(satellite => satellite.id));
    const scopedMission: Mission = { ...mission, satellites, stations: [], movers: [] };
    const scopedSnapshot: MissionSnapshot = { ...snapshot, satellites: snapshot.satellites.filter(satellite => ids.has(satellite.id)), stations: [], movers: [] };
    pairs = buildNetwork(scopedMission, scopedSnapshot, {
      maxRangeM: network.maximumRangeM, maxLinksPerSatellite: Math.min(64, Math.max(1, Math.round(network.maxIslPerSatellite))), processingDelayS: 0,
      topology: network.topology as NetworkTopology, role: network.role,
    }).filter(item => item.kind === "space").map(item => [item.fromId, item.toId] as const);
  }
  cache.set(group.id, { key, pairs });
  return pairs;
}

export function liveNetworkEdges(mission: Mission, snapshot: MissionSnapshot, cache: LiveTopologyCache, filter: LiveNetworkFilter): readonly NetworkEdge[] {
  const positionById = new Map<string, Vector3>(snapshot.satellites.map(satellite => [satellite.id, satellite.ecef.positionM]));
  const groupIdBySatellite = new Map(mission.satellites.map(satellite => [satellite.id, satellite.groupId]));
  const groupIds = new Set(mission.groups.map(group => group.id));
  for (const id of cache.keys()) if (!groupIds.has(id)) cache.delete(id);
  const edges: NetworkEdge[] = [];
  for (const group of mission.groups) {
    const network = groupNetwork(group);
    if (!network.linksEnabled) { cache.delete(group.id); continue; }
    const members = snapshot.satellites.filter(satellite => groupIdBySatellite.get(satellite.id) === group.id);
    if (members.length === 0) continue;
    if (filter.showIsl) {
      for (const [fromId, toId] of topologyPairs(mission, snapshot, group, network, cache)) {
        const from = positionById.get(fromId);
        const to = positionById.get(toId);
        const rangeM = from && to ? magnitude(subtract(to, from)) : NaN;
        if (from && to && rangeM >= network.minimumRangeM) edges.push(edge(fromId, toId, rangeM, "space", network.linkColor));
      }
    }
    if (filter.showDownlinks) {
      for (const satellite of members) {
        const candidates = mission.stations
          .map(station => ({ station, observation: observeGroundStation({ ...station.position, minimumElevationRad: Math.max(station.position.minimumElevationRad, network.downlinkMinimumElevationRad) }, satellite.ecef) }))
          .filter(item => item.observation.visible)
          .sort((first, second) => second.observation.elevationRad - first.observation.elevationRad);
        for (const { station, observation } of network.maxDownlinks > 0 ? candidates.slice(0, network.maxDownlinks) : candidates) {
          edges.push(edge(satellite.id, station.id, observation.rangeM, "ground", network.downlinkColor));
        }
      }
    }
    if (filter.showMovers) {
      for (const mover of snapshot.movers) {
        for (const satellite of members) {
          const observation = observeGroundStation({ ...mover.position, minimumElevationRad: Math.max(moverMinimumElevationRad, network.downlinkMinimumElevationRad) }, satellite.ecef);
          if (observation.visible && observation.rangeM <= network.maximumRangeM) edges.push(edge(satellite.id, mover.id, observation.rangeM, "ground", MOVER_LINK_COLOR));
        }
      }
    }
  }
  if (filter.showIsl) {
    for (const item of crossConstellationEdges(mission, snapshot, 0)) {
      const from = positionById.get(item.fromId);
      const to = positionById.get(item.toId);
      if (from && to && hasEarthLineOfSight(from, to)) edges.push({ ...item, color: groupNetwork(mission.groups.find(group => groupIdBySatellite.get(item.fromId) === group.id) ?? mission.groups[0]!).linkColor });
    }
  }
  return edges;
}
