import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { earthRotationAngle } from "../../src/core/frames/frames.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { createDefaultMission, parseMission, serializeMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { moverPosition, validateMover, wrapLongitudeRad } from "../../src/core/propagation/movers.ts";
import { buildNetwork } from "../../src/core/network/network.ts";
import type { Mission, MoverAsset } from "../../src/core/types.ts";

const degrees = Math.PI / 180;
const epoch = 946728000;

function near(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}, tolerance ${tolerance}`);
}

function mover(overrides: Partial<MoverAsset> = {}): MoverAsset {
  return {
    id: "mover-1", name: "Ferry", type: "ship", color: "#ffa500", loop: false, startUnixS: epoch,
    waypoints: [
      { timeS: 0, latitudeRad: 0, longitudeRad: 0, heightM: 0 },
      { timeS: 100, latitudeRad: 0, longitudeRad: 10 * degrees, heightM: 1000 },
      { timeS: 300, latitudeRad: 20 * degrees, longitudeRad: 10 * degrees, heightM: 3000 },
    ],
    ...overrides,
  };
}

test("mover position interpolates geodetic waypoints and reports the segment bearing", () => {
  const asset = mover();
  const start = moverPosition(asset, epoch);
  near(start.position.latitudeRad, 0);
  near(start.position.longitudeRad, 0);
  near(start.position.heightM, 0);
  near(start.headingRad, Math.PI / 2, 1e-6);

  const middle = moverPosition(asset, epoch + 50);
  near(middle.position.latitudeRad, 0);
  near(middle.position.longitudeRad, 5 * degrees);
  near(middle.position.heightM, 500);

  const climb = moverPosition(asset, epoch + 200);
  near(climb.position.latitudeRad, 10 * degrees);
  near(climb.position.longitudeRad, 10 * degrees);
  near(climb.position.heightM, 2000);
  near(climb.headingRad, 0, 1e-6);
});

test("mover position clamps before the first waypoint and after the last", () => {
  const asset = mover();
  const before = moverPosition(asset, epoch - 500);
  near(before.position.longitudeRad, 0);
  near(before.position.heightM, 0);
  const after = moverPosition(asset, epoch + 10000);
  near(after.position.latitudeRad, 20 * degrees);
  near(after.position.longitudeRad, 10 * degrees);
  near(after.position.heightM, 3000);
  near(after.headingRad, 0, 1e-6);
});

test("looping movers wrap modulo the final waypoint time, including negative elapsed", () => {
  const asset = mover({ loop: true });
  const wrapped = moverPosition(asset, epoch + 350);
  near(wrapped.position.longitudeRad, 5 * degrees);
  near(wrapped.position.heightM, 500);
  const negative = moverPosition(asset, epoch - 250);
  near(negative.position.longitudeRad, 5 * degrees);
  near(negative.position.heightM, 500);
  const exact = moverPosition(asset, epoch + 300);
  near(exact.position.latitudeRad, 0);
  near(exact.position.longitudeRad, 0);
});

test("longitude interpolation follows the shortest arc across the dateline", () => {
  const asset = mover({
    waypoints: [
      { timeS: 0, latitudeRad: 0, longitudeRad: 179 * degrees, heightM: 0 },
      { timeS: 100, latitudeRad: 0, longitudeRad: -179 * degrees, heightM: 0 },
    ],
  });
  const middle = moverPosition(asset, epoch + 50);
  near(middle.position.longitudeRad, Math.PI, 1e-12);
  assert.ok(Math.abs(middle.headingRad - Math.PI / 2) < 1e-6);
});

test("single-waypoint movers are stationary with zero heading", () => {
  const asset = mover({ waypoints: [{ timeS: 42, latitudeRad: 30 * degrees, longitudeRad: -40 * degrees, heightM: 250 }] });
  for (const t of [epoch - 10, epoch + 42, epoch + 1e6]) {
    const { position, headingRad } = moverPosition(asset, t);
    near(position.latitudeRad, 30 * degrees);
    near(position.longitudeRad, -40 * degrees);
    near(position.heightM, 250);
    assert.equal(headingRad, 0);
  }
});

test("mover validation rejects malformed types, unsorted times and out-of-range coordinates", () => {
  validateMover(mover());
  for (const change of [
    { type: "rocket" }, { loop: "yes" }, { startUnixS: NaN }, { waypoints: [] }, { waypoints: null },
    { waypoints: [{ timeS: 0, latitudeRad: 0, longitudeRad: 0, heightM: 0 }, { timeS: 0, latitudeRad: 0, longitudeRad: 0, heightM: 0 }] },
    { waypoints: [{ timeS: 10, latitudeRad: 0, longitudeRad: 0, heightM: 0 }, { timeS: 5, latitudeRad: 0, longitudeRad: 0, heightM: 0 }] },
    { waypoints: [{ timeS: 0, latitudeRad: 91 * degrees, longitudeRad: 0, heightM: 0 }] },
    { waypoints: [{ timeS: 0, latitudeRad: 0, longitudeRad: NaN, heightM: 0 }] },
    { waypoints: [{ timeS: 0, latitudeRad: 0, longitudeRad: 0, heightM: -1 }] },
    { waypoints: [{ timeS: NaN, latitudeRad: 0, longitudeRad: 0, heightM: 0 }] },
  ]) {
    assert.throws(() => validateMover(mover(change as Partial<MoverAsset>)), RangeError);
  }
  assert.throws(() => moverPosition(mover(), NaN), RangeError);
});

test("wrapLongitudeRad normalizes to (-pi, pi]", () => {
  near(wrapLongitudeRad(0), 0);
  near(wrapLongitudeRad(3 * Math.PI), Math.PI);
  near(wrapLongitudeRad(-3 * Math.PI), Math.PI);
  near(wrapLongitudeRad(Math.PI / 2), Math.PI / 2);
  near(wrapLongitudeRad(2 * Math.PI + 0.25), 0.25);
});

test("missions carry movers through validation, simulation and persistence", () => {
  const mission: Mission = { ...createDefaultMission(), movers: [mover()] };
  const snapshot = simulateMission(mission, epoch + 50);
  assert.equal(snapshot.movers.length, 1);
  const entry = snapshot.movers[0]!;
  near(entry.position.longitudeRad, 5 * degrees);
  near(entry.position.heightM, 500);
  near(entry.headingRad, Math.PI / 2, 1e-6);
  const expectedEcef = geodeticToEcef(entry.position);
  for (const index of [0, 1, 2] as const) near(entry.ecefPositionM[index], expectedEcef[index], 1e-6);
  const restored = parseMission(serializeMission(mission));
  assert.deepEqual(restored.movers, mission.movers);
  assert.notEqual(restored.movers[0]!.waypoints, mission.movers[0]!.waypoints);
});

test("missions saved before movers existed still validate and simulate", () => {
  const mission = createDefaultMission();
  const legacy = JSON.parse(serializeMission(mission)) as Record<string, unknown>;
  delete legacy.movers;
  const restored = parseMission(JSON.stringify(legacy));
  assert.deepEqual(restored.movers, []);
  assert.equal(simulateMission(restored, epoch).movers.length, 0);
});

test("mover-to-satellite links appear as ground edges in the network", () => {
  const mission: Mission = {
    ...createDefaultMission(),
    satellites: [{
      id: "sat-1", name: "Overhead", color: "#ffffff", groupId: null, propagator: "twoBody",
      orbit: { semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 500000, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch },
      sensors: [],
    }],
    stations: [],
    movers: [mover({ waypoints: [{ timeS: 0, latitudeRad: 0, longitudeRad: wrapLongitudeRad(-earthRotationAngle(epoch)), heightM: 0 }] })],
  };
  const snapshot = simulateMission(mission, epoch);
  const edges = buildNetwork(mission, snapshot, { maxRangeM: 10_000_000, maxLinksPerSatellite: 4, processingDelayS: 0 });
  const link = edges.find(edge => edge.kind === "ground" && (edge.fromId === "mover-1" || edge.toId === "mover-1"));
  assert.ok(link, "expected a mover ground edge");
  assert.ok(link.rangeM > 400000 && link.rangeM < 600000);
});
