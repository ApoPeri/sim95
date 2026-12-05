import { observeSite, siteBody } from "../scenario/ground-sites.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { moverPosition } from "../propagation/movers.ts";
import { createDefaultConstellationNetwork } from "../scenario/mission.ts";
import { groundSite, maybeVisibleFromSite, packedLineOfSight, packPositions, rangeNeighbors } from "./link-geometry.ts";
import { hasEarthLineOfSight, observeGroundStation } from "../environment/observation.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { CartesianState, CentralBody, ConstellationGroup, ConstellationNetwork, GeodeticPosition, Mission, SatelliteAsset } from "../types.ts";
import { finite } from "../validation.ts";
import { magnitude, subtract } from "../vector.ts";

export interface StoreForwardGraph {
  readonly satellites: readonly SatelliteAsset[];
  readonly startUnixS: number;
  readonly stepS: number;
  readonly stepCount: number;
  readonly adjacency: readonly (readonly number[][])[]; // adjacency[step][satIdx] -> neighbor satIdx list
  readonly states: readonly (readonly CartesianState<"ECEF">[])[]; // states[step][satIdx]
}

export interface StoreForwardEvent {
  readonly type: "uplink" | "downlink" | "hop" | "wait";
  readonly timeS: number; // offset from graph startUnixS
  readonly fromId: string;
  readonly toId: string;
}

export interface StoreForwardRoute {
  readonly reachable: boolean;
  readonly latencyS: number; // delivery time offset from startUnixS; Infinity when unreachable
  readonly hops: number;
  readonly events: readonly StoreForwardEvent[];
}

class MinHeap {
  private nodes: number[] = [];
  private costs: number[] = [];
  get size(): number { return this.nodes.length; }
  push(node: number, cost: number): void {
    this.nodes.push(node);
    this.costs.push(cost);
    let index = this.nodes.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.costs[parent]! <= this.costs[index]!) break;
      this.swap(index, parent);
      index = parent;
    }
  }
  pop(): { node: number; cost: number } | null {
    if (this.nodes.length === 0) return null;
    const top = { node: this.nodes[0]!, cost: this.costs[0]! };
    const lastNode = this.nodes.pop()!;
    const lastCost = this.costs.pop()!;
    if (this.nodes.length > 0) {
      this.nodes[0] = lastNode;
      this.costs[0] = lastCost;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.costs.length && this.costs[left]! < this.costs[smallest]!) smallest = left;
        if (right < this.costs.length && this.costs[right]! < this.costs[smallest]!) smallest = right;
        if (smallest === index) break;
        this.swap(index, smallest);
        index = smallest;
      }
    }
    return top;
  }
  private swap(first: number, second: number): void {
    const node = this.nodes[first]!;
    const cost = this.costs[first]!;
    this.nodes[first] = this.nodes[second]!;
    this.costs[first] = this.costs[second]!;
    this.nodes[second] = node;
    this.costs[second] = cost;
  }
}

export function buildStoreForwardGraph(mission: Mission, group: ConstellationGroup, startUnixS: number): StoreForwardGraph {
  finite(startUnixS, "startUnixS");
  const network = group.network ?? createDefaultConstellationNetwork();
  const satellites = mission.satellites.filter(satellite => satellite.groupId === group.id);
  const stepS = Math.max(1, network.storeForward.stepS);
  const windowS = Math.max(stepS, network.storeForward.windowS);
  const stepCount = Math.max(1, Math.floor(windowS / stepS));
  const adjacency: number[][][] = [];
  const states: CartesianState<"ECEF">[][] = [];
  for (let step = 0; step <= stepCount; step += 1) {
    const timeUnixS = startUnixS + step * stepS;
    const stepStates = satellites.map(satellite => eciToEcef(propagateSatellite(satellite, timeUnixS)));
    states.push(stepStates);
    // Exact range window and Earth occultation, pruned with a spatial hash; each neighbour
    // list is kept in ascending index order so route tie-breaking is unchanged.
    const packed = packPositions(stepStates.map(state => state.positionM));
    const inRange = rangeNeighbors(packed, network.maximumRangeM, network.minimumRangeM, true);
    const neighbors = inRange.index.map((list, first) => Array.from(list).filter(second => packedLineOfSight(packed, first, second)));
    adjacency.push(neighbors);
  }
  return { satellites, startUnixS, stepS, stepCount, adjacency, states };
}

type Endpoint =
  | { readonly kind: "node"; readonly localIdx: number }
  | { readonly kind: "satellite"; readonly ecefAt: (timeUnixS: number) => CartesianState<"ECEF"> }
  | { readonly kind: "ground"; readonly geodeticAt: (timeUnixS: number) => GeodeticPosition; readonly minimumElevationRad: number; readonly body: CentralBody };

function resolveEndpoint(mission: Mission, graph: StoreForwardGraph, network: ConstellationNetwork, id: string): Endpoint | null {
  const localIdx = graph.satellites.findIndex(satellite => satellite.id === id);
  if (localIdx >= 0) return { kind: "node", localIdx };
  const satellite = mission.satellites.find(asset => asset.id === id);
  if (satellite) return { kind: "satellite", ecefAt: timeUnixS => eciToEcef(propagateSatellite(satellite, timeUnixS)) };
  const station = mission.stations.find(asset => asset.id === id);
  if (station) return { kind: "ground", geodeticAt: () => station.position, minimumElevationRad: Math.max(station.position.minimumElevationRad, network.downlinkMinimumElevationRad), body: siteBody(station) };
  const mover = (mission.movers ?? []).find(asset => asset.id === id);
  if (mover) return { kind: "ground", geodeticAt: timeUnixS => moverPosition(mover, timeUnixS).position, minimumElevationRad: network.downlinkMinimumElevationRad, body: siteBody(mover) };
  return null;
}

function endpointContacts(graph: StoreForwardGraph, network: ConstellationNetwork, endpoint: Endpoint): { localIdx: number; direct: boolean }[][] {
  const contacts = Array.from({ length: graph.stepCount + 1 }, () => [] as { localIdx: number; direct: boolean }[]);
  for (let step = 0; step <= graph.stepCount; step += 1) {
    if (endpoint.kind === "node") {
      contacts[step]!.push({ localIdx: endpoint.localIdx, direct: true });
      continue;
    }
    const timeUnixS = graph.startUnixS + step * graph.stepS;
    // The endpoint's own state is evaluated once per step, not once per satellite.
    const endpointPositionM = endpoint.kind === "satellite" ? endpoint.ecefAt(timeUnixS).positionM : null;
    const site = endpoint.kind === "ground" ? groundSite({ ...endpoint.geodeticAt(timeUnixS), minimumElevationRad: endpoint.minimumElevationRad }) : null;
    for (let localIdx = 0; localIdx < graph.satellites.length; localIdx += 1) {
      const satellite = graph.states[step]![localIdx]!;
      let access = false;
      if (endpointPositionM) {
        const rangeM = magnitude(subtract(satellite.positionM, endpointPositionM));
        access = rangeM >= network.minimumRangeM && rangeM <= network.maximumRangeM && hasEarthLineOfSight(satellite.positionM, endpointPositionM);
      } else if (site && endpoint.kind === "ground" && endpoint.body === "moon") {
        const observation = observeSite(site.station, "moon", ecefToEci(satellite));
        access = observation.visible && observation.rangeM <= network.maximumRangeM;
      } else if (site && maybeVisibleFromSite(site, satellite.positionM, network.maximumRangeM)) {
        const observation = observeGroundStation(site.station, satellite);
        access = observation.visible && observation.rangeM <= network.maximumRangeM;
      }
      if (access) contacts[step]!.push({ localIdx, direct: false });
    }
  }
  return contacts;
}

export function routeStoreForward(graph: StoreForwardGraph, mission: Mission, group: ConstellationGroup, fromId: string, toId: string): StoreForwardRoute {
  const network = group.network ?? createDefaultConstellationNetwork();
  const source = resolveEndpoint(mission, graph, network, fromId);
  const dest = resolveEndpoint(mission, graph, network, toId);
  if (!source || !dest) throw new RangeError("Store-forward endpoints must be satellites, ground stations or movers in the mission");
  if (fromId === toId) return { reachable: true, latencyS: 0, hops: 0, events: [] };
  const satCount = graph.satellites.length;
  if (satCount === 0) return { reachable: false, latencyS: Infinity, hops: 0, events: [] };
  const objective = network.storeForward.objective;
  const waitWeight = objective === "latency" ? graph.stepS : 1e-6;
  const hopWeight = objective === "latency" ? 0.001 : 1;
  const totalNodes = (graph.stepCount + 1) * satCount;
  const dist = new Float64Array(totalNodes).fill(Infinity);
  const prev = new Int32Array(totalNodes).fill(-1);
  const edgeInfo: (StoreForwardEvent | null)[] = new Array(totalNodes).fill(null);
  const heap = new MinHeap();
  const sourceContacts = endpointContacts(graph, network, source);
  const destContacts = endpointContacts(graph, network, dest);
  sourceContacts.forEach((contactsAtStep, step) => {
    const timeS = step * graph.stepS;
    const waitCost = objective === "latency" ? timeS : step * 1e-6;
    for (const contact of contactsAtStep) {
      const node = step * satCount + contact.localIdx;
      const startCost = waitCost + (contact.direct ? 0 : hopWeight);
      if (startCost < dist[node]!) {
        dist[node] = startCost;
        prev[node] = -1;
        edgeInfo[node] = contact.direct ? null : { type: "uplink", timeS, fromId, toId: graph.satellites[contact.localIdx]!.id };
        heap.push(node, startCost);
      }
    }
  });
  while (heap.size > 0) {
    const item = heap.pop();
    if (!item) break;
    const { node, cost } = item;
    if (cost !== dist[node]) continue;
    const step = Math.floor(node / satCount);
    const satIdx = node % satCount;
    if (step < graph.stepCount) {
      const waitNode = (step + 1) * satCount + satIdx;
      const nextWait = cost + waitWeight;
      if (nextWait < dist[waitNode]!) {
        dist[waitNode] = nextWait;
        prev[waitNode] = node;
        edgeInfo[waitNode] = { type: "wait", timeS: (step + 1) * graph.stepS, fromId: graph.satellites[satIdx]!.id, toId: graph.satellites[satIdx]!.id };
        heap.push(waitNode, nextWait);
      }
    }
    for (const neighbor of graph.adjacency[step]![satIdx]!) {
      const hopNode = step * satCount + neighbor;
      const nextHop = cost + hopWeight;
      if (nextHop < dist[hopNode]!) {
        dist[hopNode] = nextHop;
        prev[hopNode] = node;
        edgeInfo[hopNode] = { type: "hop", timeS: step * graph.stepS, fromId: graph.satellites[satIdx]!.id, toId: graph.satellites[neighbor]!.id };
        heap.push(hopNode, nextHop);
      }
    }
  }
  let bestNode = -1;
  let bestCost = Infinity;
  let bestArrival = 0;
  let finalEdge: StoreForwardEvent | null = null;
  destContacts.forEach((contactsAtStep, step) => {
    const timeS = step * graph.stepS;
    for (const contact of contactsAtStep) {
      const node = step * satCount + contact.localIdx;
      if (!isFinite(dist[node]!)) continue;
      const totalCost = dist[node]! + (contact.direct ? 0 : hopWeight);
      if (totalCost < bestCost) {
        bestCost = totalCost;
        bestNode = node;
        bestArrival = timeS;
        finalEdge = contact.direct ? null : { type: "downlink", timeS, fromId: graph.satellites[contact.localIdx]!.id, toId };
      }
    }
  });
  if (bestNode < 0 || !isFinite(bestCost)) return { reachable: false, latencyS: Infinity, hops: 0, events: [] };
  const events: StoreForwardEvent[] = [];
  let cursor = bestNode;
  while (cursor >= 0) {
    const info = edgeInfo[cursor];
    if (info) events.unshift(info);
    const prevNode = prev[cursor]!;
    if (prevNode < 0) break;
    cursor = prevNode;
  }
  if (finalEdge) events.push(finalEdge);
  const hops = events.filter(event => event.type === "hop" || event.type === "uplink" || event.type === "downlink").length;
  return { reachable: true, latencyS: bestArrival, hops, events };
}
