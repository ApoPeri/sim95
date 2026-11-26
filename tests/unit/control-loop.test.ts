import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 } from "../../src/core/constants.ts";
import { compareControlLoop, simulateControlLoop, SPEED_OF_LIGHT_MPS, type ControlLoopConfig } from "../../src/core/maneuvers/control-loop.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { clearOfSphere, earthMoonLineOfSight, stationReaches } from "../../src/core/environment/occultation.ts";
import { pointMassAccelerationEci } from "../../src/core/environment/point-mass.ts";
import type { GroundStation, Vector3 } from "../../src/core/types.ts";
import { epochUnixS, loop, loopScenario } from "./control-loop-fixture.ts";

const mission = loopScenario();
const config = mission.controlLoop!;

test("the Moon and the Earth block lines of sight", () => {
  const moon = moonPositionEciM(epochUnixS);
  const unit = moon.map(x => x / Math.hypot(...moon)) as unknown as Vector3;
  const before: Vector3 = moon.map((x, i) => x - unit[i]! * 3 * MOON_RADIUS_M) as unknown as Vector3;
  const behind: Vector3 = moon.map((x, i) => x + unit[i]! * 3 * MOON_RADIUS_M) as unknown as Vector3;
  assert.equal(clearOfSphere(before, behind, moon, MOON_RADIUS_M), false);
  const beside: Vector3 = [behind[0] + unit[1] * 5 * MOON_RADIUS_M, behind[1] - unit[0] * 5 * MOON_RADIUS_M, behind[2]];
  assert.equal(clearOfSphere(before, beside, moon, MOON_RADIUS_M), true);
  assert.equal(earthMoonLineOfSight([4e7, 0, 0], [-4e7, 0, 0], moon), false);
  assert.equal(earthMoonLineOfSight([4e7, 0, 0], [4e7, 1e7, 0], moon), true);
});

test("a ground station cannot reach a point hidden behind the Moon", () => {
  const moon = moonPositionEciM(epochUnixS);
  const unit = moon.map(x => x / Math.hypot(...moon)) as unknown as Vector3;
  const farSide: Vector3 = moon.map((x, i) => x + unit[i]! * 2 * MOON_RADIUS_M) as unknown as Vector3;
  const nearSide: Vector3 = moon.map((x, i) => x - unit[i]! * 2 * MOON_RADIUS_M) as unknown as Vector3;
  // Some station on a grid of longitudes has the Moon above its mask.
  const station = Array.from({ length: 24 }, (_, k): GroundStation => ({ latitudeRad: 0, longitudeRad: (k * 15 - 180) * Math.PI / 180, heightM: 0, minimumElevationRad: 10 * Math.PI / 180 }))
    .find(item => stationReaches(item, epochUnixS, nearSide, moon));
  assert.ok(station);
  assert.equal(stationReaches(station, epochUnixS, farSide, moon), false);
});

test("point-mass gravity reduces to the Earth's near the Earth", () => {
  const a = pointMassAccelerationEci(epochUnixS, [7e6, 0, 0]);
  assert.ok(Math.abs(a[0] + EARTH_MU_M3_S2 / 7e6 ** 2) < 1e-5);
});

test("missions round-trip the loop and validation rejects bad configurations", () => {
  assert.deepEqual(parseMission(serializeMission(mission)).controlLoop, config);
  const bad = (changes: Partial<ControlLoopConfig>): string => serializeMission({ ...mission, controlLoop: { ...config, ...changes } });
  assert.throws(() => bad({ targetId: "nope" }), /targetId/);
  assert.throws(() => bad({ followerIds: ["target"] }), /different satellites/);
  assert.throws(() => bad({ followerIds: [] }), /followerIds/);
  assert.throws(() => bad({ groundStationIds: ["nowhere"] }), /ground stations/);
  assert.throws(() => bad({ groundWindows: [{ startOffsetS: 7200, endOffsetS: 3600 }] }), /endOffsetS/);
  assert.throws(() => bad({ targetBurns: [{ timeOffsetS: 1e9, deltaVRtnMps: [0, 1, 0] }] }), /timeOffsetS/);
  assert.throws(() => bad({ maxClosingSpeedMps: 0 }), /maxClosingSpeedMps/);
  assert.throws(() => bad({ durationS: 7 * 86400, stepS: 1, measurementIntervalS: 30 }), /at most/);
  assert.throws(() => bad({ pathId: "nope" }), /pathId/);
  assert.throws(() => bad({ paths: [] }), /paths/);
  assert.throws(() => bad({ paths: [{ id: "x", nodes: [{ at: "relay", decides: true }] }] }), /follower/);
  assert.throws(() => bad({ paths: [{ id: "x", nodes: [{ at: "relay" }, { at: "follower" }] }] }), /exactly one/);
  assert.throws(() => bad({ paths: [{ id: "x", nodes: [{ at: "target", decides: true }, { at: "follower" }] }] }), /target/);
  assert.throws(() => bad({ paths: [{ id: "x", nodes: [{ at: "follower-a", decides: true }, { at: "follower" }] }] }), /"follower"/);
  assert.throws(() => bad({ paths: [{ id: "x", nodes: [{ at: "ground" }, { at: "ground", decides: true }, { at: "follower" }] }] }), /two ground/);
  assert.throws(() => bad({ sweep: { pathId: "ground", processingS: [-1] } }), /sweep/);
});

test("without disturbances every path closes on the target and holds it", () => {
  for (const path of config.paths) {
    const result = simulateControlLoop(mission, config, { pathId: path.id });
    for (const follower of result.followers) {
      assert.notEqual(follower.firstHoldS, null, `${path.id} ${follower.name} never got within hold range`);
      assert.ok(follower.finalRangeM < config.holdRangeM, `${path.id} ${follower.name} ended ${follower.finalRangeM} m away`);
      assert.ok(follower.deltaVMps <= config.maxAccelerationMps2 * config.durationS + 1e-9);
    }
  }
});

test("command latency is processing plus light time along the path", () => {
  const self = simulateControlLoop(mission, config, { pathId: "self" });
  // Light time over tens of kilometres is negligible; latency is the processing time.
  assert.ok(Math.abs(self.meanLatencyS - 30) < 0.01, `${self.meanLatencyS}`);
  const relay = simulateControlLoop(mission, config, { pathId: "relay" });
  // Processing, then the hop down to the follower at the next step with the link open.
  assert.ok(relay.p95LatencyS >= 10 && relay.p95LatencyS <= 10 + config.stepS + 0.5, `${relay.p95LatencyS}`);
  const ground = simulateControlLoop(mission, config, { pathId: "ground" });
  // Up and down through geostationary orbit twice, plus ground processing.
  const minimumS = 60 + 2 * 35_786_000 / SPEED_OF_LIGHT_MPS;
  assert.ok(ground.p95LatencyS >= minimumS, `${ground.p95LatencyS} < ${minimumS}`);
  assert.ok(ground.velocityGainPerS < relay.velocityGainPerS);
  assert.equal(ground.processingS, 60);
});

test("outside the ground windows a ground path coasts", () => {
  const scheduled = loopScenario({ groundWindows: [{ startOffsetS: 0, endOffsetS: 1800 }] });
  const result = simulateControlLoop(scheduled, scheduled.controlLoop!, { pathId: "ground" });
  assert.equal(result.continuousGround, false);
  for (const follower of result.followers) assert.ok(follower.coastFraction > 0.5, `${follower.coastFraction}`);
  const continuous = simulateControlLoop(scheduled, scheduled.controlLoop!, { pathId: "ground", continuousGround: true });
  assert.equal(continuous.continuousGround, true);
  assert.ok(continuous.pathAvailability > result.pathAvailability);
  // A path without a ground node ignores the windows.
  assert.equal(simulateControlLoop(scheduled, scheduled.controlLoop!, { pathId: "relay" }).continuousGround, false);
});

test("simulations are deterministic", () => {
  assert.deepEqual(simulateControlLoop(mission, config, { pathId: "relay" }), simulateControlLoop(mission, config, { pathId: "relay" }));
});

test("target burns open the range; a slow path recovers worse than a fast one", () => {
  const burns = loopScenario({ targetBurns: [{ timeOffsetS: 1800, deltaVRtnMps: [0, 3, 0] }, { timeOffsetS: 5400, deltaVRtnMps: [2, 0, -2] }], groundWindows: [{ startOffsetS: 0, endOffsetS: 3600 }], sweep: { pathId: "ground", processingS: [0, 600] } });
  const comparison = compareControlLoop(burns, burns.controlLoop!);
  assert.equal(comparison.pathId, "relay");
  assert.deepEqual(comparison.results.map(result => result.pathId), ["self", "relay", "ground"]);
  const [self, relay, ground] = comparison.results;
  assert.ok(self!.meanHoldFraction >= ground!.meanHoldFraction, `${self!.meanHoldFraction} vs ${ground!.meanHoldFraction}`);
  assert.ok(relay!.meanHoldFraction >= ground!.meanHoldFraction, `${relay!.meanHoldFraction} vs ${ground!.meanHoldFraction}`);
  assert.deepEqual(comparison.sweep.map(result => [result.processingS, result.continuousGround]), [[60, true], [0, true], [600, true]]);
  assert.equal(comparison.results[1]!.targetBurnTimesUnixS.length, 2);
});

test("a study runs the control loop for each case's path", async () => {
  const { runStudyToCompletion } = await import("../../src/core/study/study-runner.ts");
  const study = parseMission(serializeMission({
    ...mission,
    cases: [{ id: "relay", name: "Relay" }, { id: "self", name: "Self", set: { "controlLoop.pathId": "self" } }],
    analyses: [{ id: "hold", kind: "controlLoop" }],
  }));
  const run = runStudyToCompletion(study);
  assert.deepEqual(run.results.map(result => result.caseId), ["relay", "self"]);
  for (const result of run.results) assert.equal(result.error, undefined);
  assert.match(run.results[0]!.summary[0]![0], /Relay decides/);
  assert.match(run.results[1]!.summary[0]![0], /Follower decides/);
  // Every path is flown either way; only the headline changes.
  assert.deepEqual(run.results[0]!.table.rows, run.results[1]!.table.rows);
});

test("the fixture's paths are what the docs describe", () => {
  assert.deepEqual(loop.paths.map(path => path.nodes.map(node => node.at)), [["follower"], ["relay", "follower"], ["relay", "ground", "relay", "follower"]]);
});
