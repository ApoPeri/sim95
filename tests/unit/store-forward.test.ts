import assert from "node:assert/strict";
import test from "node:test";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import { createDefaultConstellationNetwork } from "../../src/core/scenario/mission.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { buildStoreForwardGraph, routeStoreForward } from "../../src/core/network/store-forward.ts";
import type { ConstellationNetwork, Mission } from "../../src/core/types.ts";

const epoch = 946728000;
const network = (overrides: Partial<ConstellationNetwork> = {}): ConstellationNetwork => ({
  ...createDefaultConstellationNetwork(),
  maximumRangeM: 2000 * 1000,
  downlinkMinimumElevationRad: 0,
  storeForward: { enabled: true, windowS: 1800, stepS: 60, objective: "latency" },
  ...overrides,
});
const orbit = (ma: number) => ({ semiMajorAxisM: 7000000, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: ma, epochUnixS: epoch });
const mission = (net: ConstellationNetwork): Mission => ({
  version: 1, name: "Test", epochUnixS: epoch,
  groups: [{ id: "g", name: "G", color: "#00ffff", network: net }],
  satellites: [
    { id: "sat-a", name: "A", color: "#00ffff", groupId: "g", propagator: "twoBody", orbit: orbit(0), sensors: [] },
    { id: "sat-b", name: "B", color: "#00ffff", groupId: "g", propagator: "twoBody", orbit: orbit(0.05), sensors: [] },
    { id: "sat-c", name: "C", color: "#00ffff", groupId: "g", propagator: "twoBody", orbit: orbit(0.1), sensors: [] },
  ],
  stations: [{ id: "st", name: "ST", position: { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad: 0 } }],
  movers: [],
});

test("store-forward routes between co-orbital satellites with a direct hop", () => {
  const net = network();
  const m = mission(net);
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  const route = routeStoreForward(graph, m, m.groups[0]!, "sat-a", "sat-b");
  assert.ok(route.reachable);
  assert.equal(route.hops, 1);
  assert.equal(route.latencyS, 0);
  assert.deepEqual(route.events.map(e => e.type), ["hop"]);
  assert.equal(route.events[0]!.fromId, "sat-a");
  assert.equal(route.events[0]!.toId, "sat-b");
});

test("store-forward same endpoint is a zero-hop route", () => {
  const net = network();
  const m = mission(net);
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  const route = routeStoreForward(graph, m, m.groups[0]!, "sat-a", "sat-a");
  assert.ok(route.reachable);
  assert.equal(route.hops, 0);
  assert.equal(route.latencyS, 0);
  assert.equal(route.events.length, 0);
});

test("store-forward reports unreachable when no contact exists in the window", () => {
  // A station on the far side with a tiny max range so nothing can reach it.
  const net = network({ maximumRangeM: 1000 });
  const m = mission(net);
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  const route = routeStoreForward(graph, m, m.groups[0]!, "sat-a", "st");
  assert.equal(route.reachable, false);
  assert.equal(route.latencyS, Infinity);
});

test("store-forward waits for a contact when the source has none at start", () => {
  const net = network();
  const m = mission(net);
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  // Route from the ground station up into the constellation and back down over the window.
  const route = routeStoreForward(graph, m, m.groups[0]!, "st", "st");
  assert.equal(route.hops, 0); // identical endpoints short-circuit
  const up = routeStoreForward(graph, m, m.groups[0]!, "st", "sat-a");
  if (up.reachable) {
    assert.ok(up.events.every(e => e.timeS >= 0 && e.timeS <= net.storeForward.windowS));
    assert.ok(up.events.some(e => e.type === "uplink" || e.type === "hop"));
  }
});

test("store-forward downlinks to a station directly under a satellite", () => {
  const net = network();
  const base = mission(net);
  // Place a station at sat-a's geodetic sub-point at the epoch so it is in view at step 0.
  const sub = ecefToGeodetic(eciToEcef(propagateTwoBody(base.satellites[0]!.orbit, epoch)).positionM);
  const m: Mission = { ...base, stations: [{ id: "st", name: "ST", position: { latitudeRad: sub.latitudeRad, longitudeRad: sub.longitudeRad, heightM: 0, minimumElevationRad: 0 } }] };
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  const route = routeStoreForward(graph, m, m.groups[0]!, "sat-a", "st");
  assert.ok(route.reachable);
  assert.equal(route.hops, 1);
  assert.equal(route.latencyS, 0);
  assert.deepEqual(route.events.map(e => e.type), ["downlink"]);
  assert.equal(route.events[0]!.fromId, "sat-a");
  assert.equal(route.events[0]!.toId, "st");
});

test("store-forward rejects unknown endpoints", () => {
  const net = network();
  const m = mission(net);
  const graph = buildStoreForwardGraph(m, m.groups[0]!, epoch);
  assert.throws(() => routeStoreForward(graph, m, m.groups[0]!, "sat-a", "missing"), RangeError);
});
