import { observeSite, siteBody, sitePosition } from "../scenario/ground-sites.ts";
import { DEG_TO_RAD } from "../constants.ts";
import { moverPosition } from "../propagation/movers.ts";
import { crossLineOfSight, groundSite, maybeVisibleFromSite, packedLineOfSight, packedRange, packedSubset, packPositions, rangePairs, sortByRangeThenIndex, typicalReachM, NearestFirst, type PackedPositions } from "./link-geometry.ts";
import { observeGroundStation } from "../environment/observation.ts";
import type { CartesianState, Frame, Mission, MissionSnapshot, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { magnitude, subtract } from "../vector.ts";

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
    const expectedPositionM = sitePosition(asset.position, siteBody(asset), snapshot.timeUnixS).ecefPositionM;
    const differenceM = magnitude(subtract(station.ecefPositionM, expectedPositionM));
    const toleranceM = stationPositionRoundoffFactor * Math.max(1, magnitude(expectedPositionM));
    if (differenceM > toleranceM) throw new RangeError(`snapshot station position does not match mission station ${station.id}`);
  }
  for (const mover of moverSnapshots.values()) {
    const asset = movers.get(mover.id);
    if (!asset) throw new RangeError(`unknown snapshot mover ID ${mover.id}`);
    finiteVector(mover.ecefPositionM, "snapshot mover.ecefPositionM");
    finiteVector(mover.eciPositionM, "snapshot mover.eciPositionM");
    const expectedPositionM = sitePosition(moverPosition(asset, snapshot.timeUnixS).position, siteBody(asset), snapshot.timeUnixS).ecefPositionM;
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

type Pairs = readonly (readonly [number, number])[];

function inRangeLos(packed: PackedPositions, first: number, second: number, maxRangeM: number): boolean {
  return packedRange(packed, first, second) <= maxRangeM && packedLineOfSight(packed, first, second);
}

// Each node, nearest first, offers links to in-range neighbours with line of sight while both
// ends still have a free terminal. A pair that is already linked does not use a second terminal.
function greedyPairs(packed: PackedPositions, maxRangeM: number, maxIsl: number): Pairs {
  const n = packed.count;
  const degree = new Int32Array(n);
  const linked = new Set<number>();
  const pairs: [number, number][] = [];
  const nearest = new NearestFirst(packed, maxRangeM, 2 * maxIsl);
  for (let i = 0; i < n; i += 1) {
    if (degree[i]! >= maxIsl) continue;
    nearest.visit(i, j => degree[j]! >= maxIsl, j => {
      const key = i < j ? i * n + j : j * n + i;
      if (linked.has(key) || !packedLineOfSight(packed, i, j)) return true;
      linked.add(key);
      pairs.push([i, j]);
      degree[i]! += 1;
      degree[j]! += 1;
      return degree[i]! < maxIsl;
    });
  }
  return pairs;
}

function ringPairs(nodes: readonly TopologyNode[], packed: PackedPositions, maxRangeM: number): Pairs {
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
      if (inRangeLos(packed, first, second, maxRangeM)) pairs.push([first, second]);
    }
  }
  const keys = [...planes.keys()].sort((first, second) => first - second);
  for (let p = 0; p < keys.length; p += 1) {
    const plane1 = planes.get(keys[p]!)!;
    const plane2 = planes.get(keys[(p + 1) % keys.length]!)!;
    for (let i = 0; i < Math.min(plane1.length, plane2.length); i += 1) {
      const first = plane1[i]!;
      const second = plane2[i]!;
      if (first !== second && inRangeLos(packed, first, second, maxRangeM)) pairs.push([first, second]);
    }
  }
  return pairs;
}

function gridPairs(packed: PackedPositions, maxRangeM: number): Pairs {
  const pairs: [number, number][] = [];
  const nearest = new NearestFirst(packed, maxRangeM, 8);
  for (let i = 0; i < packed.count; i += 1) {
    let visited = 0;
    nearest.visit(i, () => false, j => {
      if (packedLineOfSight(packed, i, j)) pairs.push([i, j]);
      visited += 1;
      return visited < 4;
    });
  }
  return pairs;
}

function symmetricGreedyPairs(packed: PackedPositions, maxRangeM: number, maxIsl: number): Pairs {
  const n = packed.count;
  const planeSize = Math.floor(Math.sqrt(n));
  if (planeSize < 1) return [];
  const planeCount = Math.ceil(n / planeSize);
  if (planeCount < 3) return greedyPairs(packed, maxRangeM, maxIsl);
  const triSize = Math.min(planeSize * 3, n);
  const triPairs = greedyPairs(packedSubset(packed, index => index < triSize), maxRangeM, maxIsl);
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
        if (inRangeLos(packed, satIndex, targetIndex, maxRangeM)) pairs.push([satIndex, targetIndex]);
      }
    }
  }
  return pairs;
}

// Globally shortest links first. A satellite whose terminals are all in use takes no more links,
// so the search widens in rings and each ring looks only at the satellites still free: the links
// are those of sorting every pair in range, without ever listing them all.
function shortestFirstPairs(packed: PackedPositions, maxRangeM: number, maxIsl: number): Pairs {
  const n = packed.count;
  const degree = new Int32Array(n);
  const pairs: [number, number][] = [];
  let reachM = Math.min(maxRangeM, typicalReachM(packed, 2 * maxIsl));
  if (!(reachM > 0)) reachM = maxRangeM;
  for (let innerM = -1; ; innerM = reachM, reachM = Math.min(maxRangeM, reachM * 2)) {
    const free = packedSubset(packed, index => degree[index]! < maxIsl);
    if (free.count < 2) return pairs;
    const near = rangePairs(free, reachM);
    // Each pair keyed i * n + j (i < j), so (range, key) orders by (range, i, j).
    const ranges = new Float64Array(near.rangeM.length);
    const keys = new Float64Array(near.rangeM.length);
    let count = 0;
    for (let k = 0; k < near.rangeM.length; k += 1) {
      if (near.rangeM[k]! <= innerM) continue;
      ranges[count] = near.rangeM[k]!;
      keys[count] = free.index[near.first[k]!]! * n + free.index[near.second[k]!]!;
      count += 1;
    }
    sortByRangeThenIndex(ranges, keys, 0, count - 1);
    for (let k = 0; k < count; k += 1) {
      const i = Math.floor(keys[k]! / n);
      const j = keys[k]! - i * n;
      if (degree[i]! >= maxIsl || degree[j]! >= maxIsl) continue;
      if (!packedLineOfSight(packed, i, j)) continue;
      pairs.push([i, j]);
      degree[i]! += 1;
      degree[j]! += 1;
    }
    if (reachM >= maxRangeM) return pairs;
  }
}

function spaceEdges(nodes: readonly TopologyNode[], options: NetworkOptions): NetworkEdge[] {
  const maxIsl = options.maxLinksPerSatellite;
  const topology = options.topology ?? "shortest_first";
  if (topology === "none" || (topology === "backhaul" && options.role === "access") || nodes.length < 2) return [];
  const packed = packPositions(nodes.map(node => node.positionM));
  let pairs: Pairs;
  switch (topology) {
    case "greedy": case "backhaul": pairs = greedyPairs(packed, options.maxRangeM, maxIsl); break;
    case "symgreedy": pairs = symmetricGreedyPairs(packed, options.maxRangeM, maxIsl); break;
    case "ring": pairs = ringPairs(nodes, packed, options.maxRangeM); break;
    case "grid": pairs = gridPairs(packed, options.maxRangeM); break;
    default: pairs = shortestFirstPairs(packed, options.maxRangeM, maxIsl);
  }
  const seen = new Set<number>();
  const edges: NetworkEdge[] = [];
  for (const [i, j] of pairs) {
    const key = i < j ? i * nodes.length + j : j * nodes.length + i;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(createEdge(nodes[i]!.id, nodes[j]!.id, packedRange(packed, i, j), "space", options.processingDelayS));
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
  const stationSites = stations.map(station => groundSite(station.position));
  const moverSites = movers.map(mover => groundSite({ ...mover.position, minimumElevationRad: 0 }, mover.ecefPositionM));
  const moverBodies = new Map((mission.movers ?? []).map(mover => [mover.id, siteBody(mover)]));
  for (const satellite of satellites) {
    const satellitePositionM = satellite.ecef.positionM;
    const stationCandidates: { id: string; rangeM: number; elevationRad: number }[] = [];
    for (let index = 0; index < stations.length; index += 1) {
      const station = stations[index]!;
      const lunar = siteBody(station) === "moon";
      if (!lunar && !maybeVisibleFromSite(stationSites[index]!, satellitePositionM, options.maxRangeM)) continue;
      const observation = lunar ? observeSite(station.position, "moon", satellite.eci) : observeGroundStation(station.position, satellite.ecef);
      if (observation.visible && observation.rangeM <= options.maxRangeM) {
        stationCandidates.push({ id: station.id, rangeM: observation.rangeM, elevationRad: observation.elevationRad });
      }
    }
    stationCandidates.sort((first, second) => second.elevationRad - first.elevationRad || compareIds(first.id, second.id));
    for (const candidate of maxDownlinks > 0 ? stationCandidates.slice(0, maxDownlinks) : stationCandidates) {
      edges.push(createEdge(satellite.id, candidate.id, candidate.rangeM, "ground", options.processingDelayS));
    }
    for (let index = 0; index < movers.length; index += 1) {
      const site = moverSites[index]!;
      const lunar = moverBodies.get(movers[index]!.id) === "moon";
      if (!lunar && !maybeVisibleFromSite(site, satellitePositionM, options.maxRangeM)) continue;
      const observation = lunar ? observeSite(site.station, "moon", satellite.eci) : observeGroundStation(site.station, satellite.ecef);
      if (observation.visible && observation.rangeM <= options.maxRangeM) {
        edges.push(createEdge(satellite.id, movers[index]!.id, observation.rangeM, "ground", options.processingDelayS));
      }
    }
  }
  return edges.sort(compareEdgeIds);
}

export function crossConstellationEdges(mission: Mission, snapshot: MissionSnapshot, processingDelayS: number): readonly NetworkEdge[] {
  validateSnapshot(mission, snapshot);
  return crossConstellationEdgesUnchecked(mission, new Map(snapshot.satellites.map(satellite => [satellite.id, satellite.ecef.positionM])), processingDelayS);
}

/**
 * crossConstellationEdges without snapshot validation, for per-frame callers that already hold
 * a consistent snapshot. Candidates are pruned with a spatial hash, then checked exactly.
 */
export function crossConstellationEdgesUnchecked(mission: Mission, positionById: ReadonlyMap<string, Vector3>, processingDelayS: number): NetworkEdge[] {
  const edges: NetworkEdge[] = [];
  let membersByGroup: Map<string, string[]> | null = null;
  for (const group of mission.groups) {
    const links = group.network?.interConstellationLinks ?? [];
    if (links.length === 0) continue;
    if (!membersByGroup) {
      membersByGroup = new Map();
      for (const satellite of mission.satellites) {
        if (satellite.groupId === null || !positionById.has(satellite.id)) continue;
        const members = membersByGroup.get(satellite.groupId);
        if (members) members.push(satellite.id); else membersByGroup.set(satellite.groupId, [satellite.id]);
      }
    }
    const sourceIds = membersByGroup.get(group.id) ?? [];
    for (const link of links) {
      const targetIds = membersByGroup.get(link.targetGroupId) ?? [];
      if (sourceIds.length === 0 || targetIds.length === 0) continue;
      const source = packPositions(sourceIds.map(id => positionById.get(id)!));
      const target = packPositions(targetIds.map(id => positionById.get(id)!));
      const limitSq = link.maximumRangeM * link.maximumRangeM * (1 + 1e-9);
      const candidates: { first: string; second: string; rangeM: number }[] = [];
      const s = source.positionM;
      const t = target.positionM;
      for (let i = 0; i < source.count; i += 1) {
        for (let j = 0; j < target.count; j += 1) {
          const dx = t[j * 3]! - s[i * 3]!, dy = t[j * 3 + 1]! - s[i * 3 + 1]!, dz = t[j * 3 + 2]! - s[i * 3 + 2]!;
          if (dx * dx + dy * dy + dz * dz > limitSq) continue;
          const rangeM = Math.hypot(dx, dy, dz);
          if (rangeM <= link.maximumRangeM && crossLineOfSight(source, i, target, j)) candidates.push({ first: sourceIds[i]!, second: targetIds[j]!, rangeM });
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

// Dijkstra over an immutable predecessor chain. The total order is the same as before:
// latency, then hop count, then the node-ID sequence lexicographically, so ties between
// equal-latency routes in symmetric constellations resolve identically. Paths are only
// materialised when latency and hop count tie.
interface RouteStep {
  readonly id: string;
  readonly parent: RouteStep | null;
  readonly edgeCount: number;
  readonly rangeM: number;
  readonly latencyS: number;
}

function routePath(step: RouteStep): string[] {
  const ids = new Array<string>(step.edgeCount + 1);
  for (let cursor: RouteStep | null = step, index = step.edgeCount; cursor; cursor = cursor.parent, index -= 1) ids[index] = cursor.id;
  return ids;
}

function compareSteps(first: RouteStep, second: RouteStep): number {
  if (first.latencyS !== second.latencyS) return first.latencyS < second.latencyS ? -1 : 1;
  if (first.edgeCount !== second.edgeCount) return first.edgeCount - second.edgeCount;
  if (first === second) return 0;
  const a = routePath(first);
  const b = routePath(second);
  for (let index = 0; index < a.length; index += 1) {
    const comparison = compareIds(a[index]!, b[index]!);
    if (comparison !== 0) return comparison;
  }
  return 0;
}

class StepHeap {
  private readonly items: RouteStep[] = [];
  get size(): number { return this.items.length; }
  push(step: RouteStep): void {
    const items = this.items;
    items.push(step);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compareSteps(items[parent]!, items[index]!) <= 0) break;
      [items[parent], items[index]] = [items[index]!, items[parent]!];
      index = parent;
    }
  }
  pop(): RouteStep | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0 && last) {
      items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && compareSteps(items[left]!, items[smallest]!) < 0) smallest = left;
        if (right < items.length && compareSteps(items[right]!, items[smallest]!) < 0) smallest = right;
        if (smallest === index) break;
        [items[smallest], items[index]] = [items[index]!, items[smallest]!];
        index = smallest;
      }
    }
    return top;
  }
}

export function routeNetwork(edges: readonly NetworkEdge[], fromId: string, toId: string): NetworkRoute | null {
  validateId(fromId, "fromId");
  validateId(toId, "toId");
  return networkRouter(edges)(fromId, toId);
}

/** Checks and indexes a set of links once; the function returned finds the best route between any two nodes. */
export function networkRouter(edges: readonly NetworkEdge[]): (fromId: string, toId: string) => NetworkRoute | null {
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
  return (fromId, toId) => bestRoute(adjacency, fromId, toId);
}

function bestRoute(adjacency: ReadonlyMap<string, ReadonlyMap<string, NetworkEdge>>, fromId: string, toId: string): NetworkRoute | null {
  if (fromId === toId) return { nodeIds: [fromId], edgeCount: 0, rangeM: 0, latencyS: 0 };
  if (!adjacency.has(fromId) || !adjacency.has(toId)) return null;
  const best = new Map<string, RouteStep>();
  const settled = new Set<string>();
  const heap = new StepHeap();
  const start: RouteStep = { id: fromId, parent: null, edgeCount: 0, rangeM: 0, latencyS: 0 };
  best.set(fromId, start);
  heap.push(start);
  while (heap.size > 0) {
    const current = heap.pop()!;
    if (best.get(current.id) !== current) continue; // superseded entry
    if (current.id === toId) return { nodeIds: routePath(current), edgeCount: current.edgeCount, rangeM: current.rangeM, latencyS: current.latencyS };
    settled.add(current.id);
    best.delete(current.id);
    for (const [neighborId, edge] of adjacency.get(current.id)!) {
      if (settled.has(neighborId)) continue;
      const rangeM = current.rangeM + edge.rangeM;
      const latencyS = current.latencyS + edge.latencyS;
      finite(rangeM, "route.rangeM");
      finite(latencyS, "route.latencyS");
      const candidate: RouteStep = { id: neighborId, parent: current, edgeCount: current.edgeCount + 1, rangeM, latencyS };
      const previous = best.get(neighborId);
      if (!previous || compareSteps(candidate, previous) < 0) {
        best.set(neighborId, candidate);
        heap.push(candidate);
      }
    }
  }
  return null;
}
