import { DEG_TO_RAD } from "./constants.ts";
import { geodeticToEcef } from "./geodesy.ts";
import { moverPosition } from "./movers.ts";
import { hasEarthLineOfSight, observeGroundStation } from "./observation.ts";
import type { CartesianState, Frame, Mission, MissionSnapshot, Vector3 } from "./types.ts";
import { finite, finiteVector, inRange, positive } from "./validation.ts";
import { magnitude, subtract } from "./vector.ts";

const speedOfLightMps = 299792458;
const stationPositionRoundoffFactor = 64 * Number.EPSILON;

export type NetworkTopology = "none" | "greedy" | "symgreedy" | "ring" | "grid" | "backhaul" | "shortest_first";

export interface NetworkOptions {
  readonly maxRangeM: number;
  readonly maxLinksPerSatellite: number;
  readonly processingDelayS: number;
  readonly topology?: NetworkTopology;
  readonly role?: string;
  readonly maxDownlinks?: number;
}

export interface NetworkEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly rangeM: number;
  readonly latencyS: number;
  readonly kind: "space" | "ground";
  readonly color?: string;
}

export interface NetworkRoute {
  readonly nodeIds: readonly string[];
  readonly edgeCount: number;
  readonly rangeM: number;
  readonly latencyS: number;
}

function compareIds(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0;
}

function validateId(id: string, name: string): void {
  if (typeof id !== "string" || id.trim().length === 0) throw new RangeError(`${name} must be a nonempty string ID`);
}

function indexAssets<T extends { readonly id: string }>(assets: readonly T[], name: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const asset of assets) {
    validateId(asset.id, `${name}.id`);
    if (result.has(asset.id)) throw new RangeError(`${name} has duplicate ID ${asset.id}`);
    result.set(asset.id, asset);
  }
  return result;
}

function validateState(state: CartesianState<Frame>, frame: Frame, timeUnixS: number): void {
  if (state.frame !== frame) throw new RangeError(`snapshot state.frame must be ${frame}`);
  finite(state.timeUnixS, "snapshot state.timeUnixS");
  if (state.timeUnixS !== timeUnixS) throw new RangeError("snapshot state.timeUnixS must equal snapshot.timeUnixS");
  finiteVector(state.positionM, "snapshot state.positionM");
  finiteVector(state.velocityMps, "snapshot state.velocityMps");
}

function validateSnapshot(mission: Mission, snapshot: MissionSnapshot): void {
  finite(snapshot.timeUnixS, "snapshot.timeUnixS");
  finite(snapshot.earthAngleRad, "snapshot.earthAngleRad");
  const satellites = indexAssets(mission.satellites, "mission.satellites");
  const stations = indexAssets(mission.stations, "mission.stations");
  for (const id of stations.keys()) {
    if (satellites.has(id)) throw new RangeError(`mission satellite and station IDs must be disjoint: ${id}`);
  }
  const satelliteSnapshots = indexAssets(snapshot.satellites, "snapshot.satellites");
  const stationSnapshots = indexAssets(snapshot.stations, "snapshot.stations");
  const moverSnapshots = indexAssets(snapshot.movers, "snapshot.movers");
  const movers = indexAssets(mission.movers ?? [], "mission.movers");
  if (satelliteSnapshots.size !== satellites.size || stationSnapshots.size !== stations.size || moverSnapshots.size !== movers.size) {
    throw new RangeError("snapshot must contain exactly the mission satellite, station and mover IDs");
  }
  for (const satellite of satelliteSnapshots.values()) {
    if (!satellites.has(satellite.id)) throw new RangeError(`unknown snapshot satellite ID ${satellite.id}`);
    validateState(satellite.eci, "ECI", snapshot.timeUnixS);
    validateState(satellite.ecef, "ECEF", snapshot.timeUnixS);
  }
  for (const station of stationSnapshots.values()) {
    const asset = stations.get(station.id);
    if (!asset) throw new RangeError(`unknown snapshot station ID ${station.id}`);
    finiteVector(station.eciPositionM, "snapshot station.eciPositionM");
    finiteVector(station.ecefPositionM, "snapshot station.ecefPositionM");
    inRange(asset.position.heightM, 0, Number.MAX_VALUE, "station.heightM");
    inRange(asset.position.minimumElevationRad, 0, Math.PI / 2, "station.minimumElevationRad");
    const expectedPositionM = geodeticToEcef(asset.position);
    const differenceM = magnitude(subtract(station.ecefPositionM, expectedPositionM));
    const toleranceM = stationPositionRoundoffFactor * Math.max(1, magnitude(expectedPositionM));
    if (differenceM > toleranceM) throw new RangeError(`snapshot station position does not match mission station ${station.id}`);
  }
  for (const mover of moverSnapshots.values()) {
    const asset = movers.get(mover.id);
    if (!asset) throw new RangeError(`unknown snapshot mover ID ${mover.id}`);
    finiteVector(mover.ecefPositionM, "snapshot mover.ecefPositionM");
    finiteVector(mover.eciPositionM, "snapshot mover.eciPositionM");
    const expectedPositionM = geodeticToEcef(moverPosition(asset, snapshot.timeUnixS).position);
    const differenceM = magnitude(subtract(mover.ecefPositionM, expectedPositionM));
    const toleranceM = stationPositionRoundoffFactor * Math.max(1, magnitude(expectedPositionM));
    if (differenceM > toleranceM) throw new RangeError(`snapshot mover position does not match mission mover ${mover.id}`);
  }
}

function createEdge(firstId: string, secondId: string, rangeM: number, kind: NetworkEdge["kind"], perEdgeProcessingDelayS: number): NetworkEdge {
  const latencyS = rangeM / speedOfLightMps + perEdgeProcessingDelayS;
  finite(latencyS, "edge.latencyS");
  const [fromId, toId] = compareIds(firstId, secondId) < 0 ? [firstId, secondId] : [secondId, firstId];
  return { fromId: fromId!, toId: toId!, rangeM, latencyS, kind };
}

function compareEdgeIds(first: NetworkEdge, second: NetworkEdge): number {
  return compareIds(first.fromId, second.fromId) || compareIds(first.toId, second.toId);
}

interface TopologyNode {
  readonly id: string;
  readonly positionM: Vector3;
  readonly raanRad: number;
}

function inRangeLos(first: TopologyNode, second: TopologyNode, maxRangeM: number): boolean {
  return magnitude(subtract(second.positionM, first.positionM)) <= maxRangeM && hasEarthLineOfSight(first.positionM, second.positionM);
}

function greedyPairs(nodes: readonly TopologyNode[], maxRangeM: number, maxIsl: number): readonly (readonly [number, number])[] {
  const degree = new Array<number>(nodes.length).fill(0);
  const pairs: [number, number][] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const neighbors: { index: number; rangeM: number }[] = [];
    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const rangeM = magnitude(subtract(nodes[j]!.positionM, nodes[i]!.positionM));
      if (rangeM <= maxRangeM) neighbors.push({ index: j, rangeM });
    }
    neighbors.sort((first, second) => first.rangeM - second.rangeM);
    for (const neighbor of neighbors) {
      if (degree[i]! >= maxIsl || degree[neighbor.index]! >= maxIsl) continue;
      if (hasEarthLineOfSight(nodes[i]!.positionM, nodes[neighbor.index]!.positionM)) {
        pairs.push([i, neighbor.index]);
        degree[i]! += 1;
        degree[neighbor.index]! += 1;
      }
    }
  }
  return pairs;
}

function ringPairs(nodes: readonly TopologyNode[], maxRangeM: number): readonly (readonly [number, number])[] {
  const planes = new Map<number, number[]>();
  nodes.forEach((node, index) => {
    const key = Math.round(node.raanRad / DEG_TO_RAD / 10) * 10;
    const plane = planes.get(key);
    if (plane) plane.push(index); else planes.set(key, [index]);
  });
  const pairs: [number, number][] = [];
  for (const plane of planes.values()) {
    if (plane.length < 2) continue;
    for (let i = 0; i < plane.length; i += 1) {
      const first = plane[i]!;
      const second = plane[(i + 1) % plane.length]!;
      if (inRangeLos(nodes[first]!, nodes[second]!, maxRangeM)) pairs.push([first, second]);
    }
  }
  const keys = [...planes.keys()].sort((first, second) => first - second);
  for (let p = 0; p < keys.length; p += 1) {
    const plane1 = planes.get(keys[p]!)!;
    const plane2 = planes.get(keys[(p + 1) % keys.length]!)!;
    for (let i = 0; i < Math.min(plane1.length, plane2.length); i += 1) {
      const first = plane1[i]!;
      const second = plane2[i]!;
      if (first !== second && inRangeLos(nodes[first]!, nodes[second]!, maxRangeM)) pairs.push([first, second]);
    }
  }
  return pairs;
}

function gridPairs(nodes: readonly TopologyNode[], maxRangeM: number): readonly (readonly [number, number])[] {
  const pairs: [number, number][] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const neighbors: { index: number; rangeM: number }[] = [];
    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const rangeM = magnitude(subtract(nodes[j]!.positionM, nodes[i]!.positionM));
      if (rangeM <= maxRangeM) neighbors.push({ index: j, rangeM });
    }
    neighbors.sort((first, second) => first.rangeM - second.rangeM);
    for (let k = 0; k < Math.min(4, neighbors.length); k += 1) {
      const j = neighbors[k]!.index;
      if (hasEarthLineOfSight(nodes[i]!.positionM, nodes[j]!.positionM)) pairs.push([i, j]);
    }
  }
  return pairs;
}

function symmetricGreedyPairs(nodes: readonly TopologyNode[], maxRangeM: number, maxIsl: number): readonly (readonly [number, number])[] {
  const n = nodes.length;
  const planeSize = Math.floor(Math.sqrt(n));
  if (planeSize < 1) return [];
  const planeCount = Math.ceil(n / planeSize);
  if (planeCount < 3) return greedyPairs(nodes, maxRangeM, maxIsl);
  const triSize = Math.min(planeSize * 3, n);
  const triPairs = greedyPairs(nodes.slice(0, triSize), maxRangeM, maxIsl);
  const templates: { dPlane: number; dSlot: number }[][] = Array.from({ length: planeSize }, () => []);
  for (const [from, to] of triPairs) {
    const fromPlane = Math.floor(from / planeSize);
    const toPlane = Math.floor(to / planeSize);
    if (fromPlane === 1 && toPlane !== 1) {
      const slot = from % planeSize;
      templates[slot]!.push({ dPlane: toPlane - 1, dSlot: (to % planeSize) - slot });
    }
  }
  const pairs: [number, number][] = [];
  for (let p = 0; p < planeCount; p += 1) {
    for (let s = 0; s < planeSize; s += 1) {
      const satIndex = p * planeSize + s;
      if (satIndex >= n) continue;
      for (const template of templates[s]!) {
        const targetPlane = (p + template.dPlane + planeCount) % planeCount;
        const targetSlot = (s + template.dSlot + planeSize) % planeSize;
        const targetIndex = targetPlane * planeSize + targetSlot;
        if (targetIndex >= n || targetIndex === satIndex) continue;
        if (inRangeLos(nodes[satIndex]!, nodes[targetIndex]!, maxRangeM)) pairs.push([satIndex, targetIndex]);
      }
    }
  }
  return pairs;
}

function shortestFirstPairs(nodes: readonly TopologyNode[], maxRangeM: number, maxIsl: number): readonly (readonly [number, number])[] {
  const candidates: { first: number; second: number; rangeM: number }[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const rangeM = magnitude(subtract(nodes[j]!.positionM, nodes[i]!.positionM));
      finite(rangeM, "satellite separation rangeM");
      if (rangeM <= maxRangeM && hasEarthLineOfSight(nodes[i]!.positionM, nodes[j]!.positionM)) candidates.push({ first: i, second: j, rangeM });
    }
  }
  candidates.sort((first, second) => first.rangeM - second.rangeM || first.first - second.first || first.second - second.second);
  const degree = new Array<number>(nodes.length).fill(0);
  const pairs: [number, number][] = [];
  for (const candidate of candidates) {
    if (degree[candidate.first]! >= maxIsl || degree[candidate.second]! >= maxIsl) continue;
    pairs.push([candidate.first, candidate.second]);
    degree[candidate.first]! += 1;
    degree[candidate.second]! += 1;
  }
  return pairs;
}

function spaceEdges(nodes: readonly TopologyNode[], options: NetworkOptions): NetworkEdge[] {
  const maxIsl = options.maxLinksPerSatellite;
  let pairs: readonly (readonly [number, number])[];
  switch (options.topology ?? "shortest_first") {
    case "none": pairs = []; break;
    case "greedy": pairs = greedyPairs(nodes, options.maxRangeM, maxIsl); break;
    case "symgreedy": pairs = symmetricGreedyPairs(nodes, options.maxRangeM, maxIsl); break;
    case "ring": pairs = ringPairs(nodes, options.maxRangeM); break;
    case "grid": pairs = gridPairs(nodes, options.maxRangeM); break;
    case "backhaul": pairs = options.role === "access" ? [] : greedyPairs(nodes, options.maxRangeM, maxIsl); break;
    default: pairs = shortestFirstPairs(nodes, options.maxRangeM, maxIsl);
  }
  const seen = new Set<string>();
  const edges: NetworkEdge[] = [];
  for (const [i, j] of pairs) {
    const first = nodes[i]!;
    const second = nodes[j]!;
    const key = compareIds(first.id, second.id) < 0 ? `${first.id} ${second.id}` : `${second.id} ${first.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(createEdge(first.id, second.id, magnitude(subtract(second.positionM, first.positionM)), "space", options.processingDelayS));
  }
  return edges;
}

export function buildNetwork(mission: Mission, snapshot: MissionSnapshot, options: NetworkOptions): readonly NetworkEdge[] {
  positive(options.maxRangeM, "maxRangeM");
  inRange(options.maxLinksPerSatellite, 1, 64, "maxLinksPerSatellite");
  if (!Number.isInteger(options.maxLinksPerSatellite)) throw new RangeError("maxLinksPerSatellite must be an integer");
  inRange(options.processingDelayS, 0, Number.MAX_VALUE, "processingDelayS");
  validateSnapshot(mission, snapshot);
  const snapshotById = new Map(snapshot.satellites.map(satellite => [satellite.id, satellite]));
  const nodes: TopologyNode[] = mission.satellites.map(satellite => ({ id: satellite.id, positionM: snapshotById.get(satellite.id)!.ecef.positionM, raanRad: satellite.orbit.raanRad }));
  const satellites = [...snapshot.satellites].sort((first, second) => compareIds(first.id, second.id));
  const edges: NetworkEdge[] = spaceEdges(nodes, options);
  const stations = [...mission.stations].sort((first, second) => compareIds(first.id, second.id));
  const movers = [...snapshot.movers].sort((first, second) => compareIds(first.id, second.id));
  const maxDownlinks = options.maxDownlinks ?? 0;
  if (maxDownlinks < 0 || !Number.isInteger(maxDownlinks)) throw new RangeError("maxDownlinks must be a nonnegative integer");
  for (const satellite of satellites) {
    const stationCandidates: { id: string; rangeM: number; elevationRad: number }[] = [];
    for (const station of stations) {
      const observation = observeGroundStation(station.position, satellite.ecef);
      if (observation.visible && observation.rangeM <= options.maxRangeM) {
        stationCandidates.push({ id: station.id, rangeM: observation.rangeM, elevationRad: observation.elevationRad });
      }
    }
    stationCandidates.sort((first, second) => second.elevationRad - first.elevationRad || compareIds(first.id, second.id));
    for (const candidate of maxDownlinks > 0 ? stationCandidates.slice(0, maxDownlinks) : stationCandidates) {
      edges.push(createEdge(satellite.id, candidate.id, candidate.rangeM, "ground", options.processingDelayS));
    }
    for (const mover of movers) {
      const observation = observeGroundStation({ ...mover.position, minimumElevationRad: 0 }, satellite.ecef);
      if (observation.visible && observation.rangeM <= options.maxRangeM) {
        edges.push(createEdge(satellite.id, mover.id, observation.rangeM, "ground", options.processingDelayS));
      }
    }
  }
  return edges.sort(compareEdgeIds);
}

export function crossConstellationEdges(mission: Mission, snapshot: MissionSnapshot, processingDelayS: number): readonly NetworkEdge[] {
  validateSnapshot(mission, snapshot);
  const positionById = new Map(snapshot.satellites.map(satellite => [satellite.id, satellite.ecef.positionM]));
  const edges: NetworkEdge[] = [];
  for (const group of mission.groups) {
    const links = group.network?.interConstellationLinks ?? [];
    if (links.length === 0) continue;
    const sourceIds = mission.satellites.filter(satellite => satellite.groupId === group.id).map(satellite => satellite.id);
    for (const link of links) {
      const targetIds = mission.satellites.filter(satellite => satellite.groupId === link.targetGroupId).map(satellite => satellite.id);
      const candidates: { first: string; second: string; rangeM: number }[] = [];
      for (const firstId of sourceIds) {
        const firstPosition = positionById.get(firstId);
        if (!firstPosition) continue;
        for (const secondId of targetIds) {
          const secondPosition = positionById.get(secondId);
          if (!secondPosition) continue;
          const rangeM = magnitude(subtract(secondPosition, firstPosition));
          if (rangeM <= link.maximumRangeM && hasEarthLineOfSight(firstPosition, secondPosition)) candidates.push({ first: firstId, second: secondId, rangeM });
        }
      }
      candidates.sort((first, second) => first.rangeM - second.rangeM || compareIds(first.first, second.first) || compareIds(first.second, second.second));
      for (const candidate of candidates.slice(0, link.maxLinks)) {
        edges.push(createEdge(candidate.first, candidate.second, candidate.rangeM, "space", processingDelayS));
      }
    }
  }
  return edges.sort(compareEdgeIds);
}

function compareRoutes(first: NetworkRoute, second: NetworkRoute): number {
  if (first.latencyS !== second.latencyS) return first.latencyS < second.latencyS ? -1 : 1;
  if (first.edgeCount !== second.edgeCount) return first.edgeCount - second.edgeCount;
  for (let index = 0; index < first.nodeIds.length; index += 1) {
    const comparison = compareIds(first.nodeIds[index]!, second.nodeIds[index]!);
    if (comparison !== 0) return comparison;
  }
  return 0;
}

export function routeNetwork(edges: readonly NetworkEdge[], fromId: string, toId: string): NetworkRoute | null {
  validateId(fromId, "fromId");
  validateId(toId, "toId");
  const adjacency = new Map<string, Map<string, NetworkEdge>>();
  for (const edge of edges) {
    validateId(edge.fromId, "edge.fromId");
    validateId(edge.toId, "edge.toId");
    if (edge.fromId === edge.toId) throw new RangeError("edge endpoints must be distinct; self loops are unsupported");
    inRange(edge.rangeM, 0, Number.MAX_VALUE, "edge.rangeM");
    inRange(edge.latencyS, 0, Number.MAX_VALUE, "edge.latencyS");
    if (edge.kind !== "space" && edge.kind !== "ground") throw new RangeError("edge.kind must be space or ground");
    if (adjacency.get(edge.fromId)?.has(edge.toId)) throw new RangeError(`duplicate undirected edge ${edge.fromId} / ${edge.toId}`);
    const fromNeighbors = adjacency.get(edge.fromId) ?? new Map<string, NetworkEdge>();
    const toNeighbors = adjacency.get(edge.toId) ?? new Map<string, NetworkEdge>();
    fromNeighbors.set(edge.toId, edge);
    toNeighbors.set(edge.fromId, edge);
    adjacency.set(edge.fromId, fromNeighbors);
    adjacency.set(edge.toId, toNeighbors);
  }
  const initial: NetworkRoute = { nodeIds: [fromId], edgeCount: 0, rangeM: 0, latencyS: 0 };
  if (fromId === toId) return initial;
  if (!adjacency.has(fromId) || !adjacency.has(toId)) return null;
  const pending = new Map<string, NetworkRoute>([[fromId, initial]]);
  const settled = new Set<string>();
  while (pending.size > 0) {
    let currentId: string | undefined;
    let current: NetworkRoute | undefined;
    for (const [id, candidate] of pending) {
      if (!current || compareRoutes(candidate, current) < 0) {
        currentId = id;
        current = candidate;
      }
    }
    if (currentId === undefined || current === undefined) return null;
    pending.delete(currentId);
    if (currentId === toId) return current;
    settled.add(currentId);
    for (const [neighborId, edge] of adjacency.get(currentId)!) {
      if (settled.has(neighborId)) continue;
      const rangeM = current.rangeM + edge.rangeM;
      const latencyS = current.latencyS + edge.latencyS;
      finite(rangeM, "route.rangeM");
      finite(latencyS, "route.latencyS");
      const candidate: NetworkRoute = {
        nodeIds: [...current.nodeIds, neighborId],
        edgeCount: current.edgeCount + 1,
        rangeM,
        latencyS,
      };
      const previous = pending.get(neighborId);
      if (!previous || compareRoutes(candidate, previous) < 0) pending.set(neighborId, candidate);
    }
  }
  return null;
}
