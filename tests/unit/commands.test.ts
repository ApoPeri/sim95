import assert from "node:assert/strict";
import test from "node:test";
import { executeReplCommand } from "../../src/core/scenario/commands.ts";
import { ecefToEci } from "../../src/core/frames/frames.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import { moverPosition } from "../../src/core/propagation/movers.ts";

const epoch = 946728000;
const mission = createDefaultMission(epoch);

test("distanceBetween resolves ground targets and movers in the inertial frame", () => {
  const result = executeReplCommand('distanceBetween({"type":"target","id":"station-1"}, {"type":"mover","id":"mover-1"})', mission, epoch + 600);
  assert.equal(result.type, "value");
  const station = ecefToEci({ frame: "ECEF", timeUnixS: epoch + 600, positionM: geodeticToEcef(mission.stations[0]!.position), velocityMps: [0, 0, 0] }).positionM;
  const mover = ecefToEci({ frame: "ECEF", timeUnixS: epoch + 600, positionM: geodeticToEcef(moverPosition(mission.movers![0]!, epoch + 600).position), velocityMps: [0, 0, 0] }).positionM;
  const expected = Math.hypot(station[0] - mover[0], station[1] - mover[1], station[2] - mover[2]);
  assert.ok(Math.abs((result.value as { rangeM: number }).rangeM - expected) < 1e-6);
});

test("coverage returns global summary statistics and rejects oversized requests", () => {
  const result = executeReplCommand("coverage(1, 15)", mission, epoch);
  assert.equal(result.type, "value");
  const value = result.value as { gridPoints: number; samples: number; observedFraction: number; meanCoverageFraction: number };
  assert.equal(value.samples, 60);
  assert.ok(value.gridPoints > 50);
  assert.ok(value.observedFraction > 0 && value.observedFraction <= 1);
  assert.ok(value.meanCoverageFraction > 0 && value.meanCoverageFraction <= value.observedFraction);
  assert.equal(executeReplCommand("coverage(48, 15)", mission, epoch).type, "error");
});
