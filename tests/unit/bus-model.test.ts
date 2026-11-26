import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultBus } from "../../src/core/spacecraft/bus.ts";
import { createDefaultMission, parseMission, serializeMission } from "../../src/core/scenario/mission.ts";

test("satellites are low complexity by default: no bus unless the constellation enables it", () => {
  const mission = createDefaultMission(1.7e9);
  assert.ok(mission.satellites.every(satellite => satellite.bus === undefined));
  assert.ok(mission.groups.every(group => group.busModel !== true));
  const restored = parseMission(serializeMission(mission));
  assert.ok(restored.satellites.every(satellite => satellite.bus === undefined));
});

test("busModel round-trips and older files with buses enable it on their constellation", () => {
  const mission = createDefaultMission(1.7e9);
  const enabled = { ...mission, groups: mission.groups.map(group => ({ ...group, busModel: true })) };
  assert.equal(parseMission(serializeMission(enabled)).groups[0]!.busModel, true);
  assert.throws(() => serializeMission({ ...mission, groups: mission.groups.map(group => ({ ...group, busModel: "yes" as unknown as boolean })) }), /busModel/);
  // A file from before busModel existed: every satellite carries a bus, no flag on the group.
  const legacy = { ...mission, satellites: mission.satellites.map(satellite => ({ ...satellite, bus: createDefaultBus() })) };
  const opened = parseMission(serializeMission(legacy));
  assert.equal(opened.groups[0]!.busModel, true);
  assert.ok(opened.satellites.every(satellite => satellite.bus !== undefined));
});
