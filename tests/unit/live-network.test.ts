import assert from "node:assert/strict";
import test from "node:test";
import { liveNetworkEdges, type LiveTopologyCache } from "../../src/core/network/live-network.ts";
import { createDefaultConstellationNetwork, createDefaultMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { hasEarthLineOfSight } from "../../src/core/environment/observation.ts";
import type { Mission } from "../../src/core/types.ts";

const epoch = 946728000;
const all = { showIsl: true, showDownlinks: true, showMovers: true };

function fixture(overrides: Partial<ReturnType<typeof createDefaultConstellationNetwork>> = {}): Mission {
  const base = createDefaultMission(epoch);
  const groupId = base.groups[0]!.id;
  const network = { ...createDefaultConstellationNetwork(), maximumRangeM: 50_000_000, updateRateS: 600, ...overrides };
  return { ...base, groups: base.groups.map(group => group.id === groupId ? { ...group, network } : group), satellites: base.satellites.map(satellite => ({ ...satellite, groupId })) };
}

test("live network recomputes link ranges every call but holds topology within an update bucket", () => {
  const mission = fixture();
  const cache: LiveTopologyCache = new Map();
  const first = liveNetworkEdges(mission, simulateMission(mission, epoch), cache, all).filter(edge => edge.kind === "space");
  const later = liveNetworkEdges(mission, simulateMission(mission, epoch + 120), cache, all).filter(edge => edge.kind === "space");
  assert.ok(first.length > 0);
  // No new pairs are planned mid-bucket; cached pairs only drop when geometry breaks them.
  const firstKeys = first.map(edge => `${edge.fromId}|${edge.toId}`);
  const laterKeys = later.map(edge => `${edge.fromId}|${edge.toId}`);
  assert.ok(laterKeys.every(key => firstKeys.includes(key)));
  const laterSnapshot = simulateMission(mission, epoch + 120);
  const position = (id: string) => laterSnapshot.satellites.find(satellite => satellite.id === id)!.ecef.positionM;
  for (const dropped of first.filter(edge => !laterKeys.includes(`${edge.fromId}|${edge.toId}`))) {
    assert.equal(hasEarthLineOfSight(position(dropped.fromId), position(dropped.toId)), false, `${dropped.fromId}-${dropped.toId} dropped without being occulted`);
  }
  assert.ok(later.some(edge => Math.abs(edge.rangeM - first[firstKeys.indexOf(`${edge.fromId}|${edge.toId}`)]!.rangeM) > 1));
  assert.ok(first.every(edge => edge.color === "#00ff00"));
});

test("cached ISL pairs never cut through the Earth", () => {
  const mission = fixture();
  const cache: LiveTopologyCache = new Map();
  liveNetworkEdges(mission, simulateMission(mission, epoch), cache, all);
  for (let offset = 0; offset < 600; offset += 30) {
    const snapshot = simulateMission(mission, epoch + offset);
    const position = (id: string) => snapshot.satellites.find(satellite => satellite.id === id)!.ecef.positionM;
    for (const edge of liveNetworkEdges(mission, snapshot, cache, all).filter(item => item.kind === "space")) {
      assert.ok(hasEarthLineOfSight(position(edge.fromId), position(edge.toId)), `${edge.fromId}-${edge.toId} at +${offset}s`);
    }
  }
});

test("a plan kept from before a satellite was deleted or moved in the list is not used", () => {
  const mission = fixture(), cache: LiveTopologyCache = new Map();
  assert.ok(liveNetworkEdges(mission, simulateMission(mission, epoch), cache, all).some(edge => edge.kind === "space"));
  for (const satellites of [mission.satellites.slice(1), [...mission.satellites].reverse(), mission.satellites]) {
    const edited = { ...mission, satellites }, snapshot = simulateMission(edited, epoch + 1);
    assert.deepEqual(liveNetworkEdges(edited, snapshot, cache, all), liveNetworkEdges(edited, snapshot, new Map(), all));
  }
});

test("links-disabled groups draw nothing and filters and minimum range apply", () => {
  const disabled = fixture({ linksEnabled: false });
  assert.equal(liveNetworkEdges(disabled, simulateMission(disabled, epoch), new Map(), all).length, 0);
  const mission = fixture();
  const snapshot = simulateMission(mission, epoch);
  const edges = liveNetworkEdges(mission, snapshot, new Map(), all);
  assert.equal(liveNetworkEdges(mission, snapshot, new Map(), { showIsl: false, showDownlinks: true, showMovers: false }).filter(edge => edge.kind === "space").length, 0);
  const cutoff = Math.max(...edges.filter(edge => edge.kind === "space").map(edge => edge.rangeM));
  const far = fixture({ minimumRangeM: cutoff });
  assert.ok(liveNetworkEdges(far, simulateMission(far, epoch), new Map(), all).filter(edge => edge.kind === "space").every(edge => edge.rangeM >= cutoff));
  for (const edge of edges.filter(item => item.kind === "ground" && mission.stations.some(station => station.id === item.toId))) assert.equal(edge.color, "#ffff00");
});

test("a constellation with downlinks off draws no ground links", () => {
  const mission = fixture({ downlinksEnabled: false });
  const edges = liveNetworkEdges(mission, simulateMission(mission, epoch), new Map(), all);
  assert.ok(edges.some(edge => edge.kind === "space"));
  assert.equal(edges.filter(edge => edge.kind === "ground").length, 0);
  assert.ok(liveNetworkEdges(fixture(), simulateMission(fixture(), epoch), new Map(), all).some(edge => edge.kind === "ground"));
});

test("links that pass through the Moon are not drawn", async () => {
  const { eciVectorToEcef } = await import("../../src/core/frames/frames.ts");
  const { MOON_RADIUS_M, moonPositionEciM } = await import("../../src/core/environment/moon.ts");
  const mission = fixture();
  const snapshot = simulateMission(mission, epoch);
  const moonEci = moonPositionEciM(epoch);
  const moonEcef = eciVectorToEcef(moonEci, epoch);
  const place = (moon: readonly number[], along: number, aside: number): [number, number, number] => {
    const r = Math.hypot(...moon);
    const u = moon.map(x => x / r);
    const v = [-u[1]!, u[0]!, 0].map(x => x / Math.hypot(u[0]!, u[1]!));
    return [0, 1, 2].map(i => moon[i]! + u[i]! * along * MOON_RADIUS_M + v[i]! * aside * MOON_RADIUS_M) as [number, number, number];
  };
  // Two satellites straddling the Moon on the Earth–Moon line, then the far one moved aside.
  const pair = (asideFar: number) => {
    const [first, second] = snapshot.satellites;
    const at = (base: typeof first, along: number, aside: number) => ({
      ...base!, eci: { ...base!.eci, positionM: place(moonEci, along, aside) }, ecef: { ...base!.ecef, positionM: place(moonEcef, along, aside) },
    });
    const satellites = [at(first, -2, 0), at(second, 2, asideFar)];
    const scoped = { ...mission, satellites: mission.satellites.slice(0, 2), stations: [], movers: [] };
    return liveNetworkEdges(scoped, { ...snapshot, satellites, stations: [], movers: [] }, new Map(), all).filter(edge => edge.kind === "space");
  };
  assert.equal(pair(0).length, 0);
  assert.equal(pair(4).length, 1);
});
