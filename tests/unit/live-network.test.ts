import assert from "node:assert/strict";
import test from "node:test";
import { liveNetworkEdges, type LiveTopologyCache } from "../../src/core/live-network.ts";
import { createDefaultConstellationNetwork, createDefaultMission, simulateMission } from "../../src/core/mission.ts";
import { hasEarthLineOfSight } from "../../src/core/observation.ts";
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
