import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { missionTargetResolver, snapshotTargetResolver } from "../../src/core/scenario/mission.ts";
import { resolveSlewPointing, sensorBasis } from "../../src/core/sensors/sensors.ts";
import type { CartesianState, Mission, MissionSnapshot, Sensor, SensorPointing, Vector3 } from "../../src/core/types.ts";

const radiusM = WGS84_SEMI_MAJOR_AXIS_M + 500000;
const degrees = Math.PI / 180;

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 1e-9): void {
  for (const index of [0, 1, 2] as const) assert.ok(Math.abs(actual[index] - expected[index]) <= tolerance, `${actual} != ${expected}`);
}

function state(timeUnixS = 946728000, positionM: Vector3 = [radiusM, 0, 0], velocityMps: Vector3 = [0, 7500, 0]): CartesianState<"ECI"> {
  return { frame: "ECI", timeUnixS, positionM, velocityMps };
}

function cone(pointing: SensorPointing = { mode: "nadir" }): Sensor {
  return { id: "sensor-1", name: "Test sensor", geometry: { shape: "cone", halfAngleRad: 20 * degrees }, pointing };
}

test("resolveSlewPointing returns base pointing with no slew and the active step's pointing otherwise", () => {
  assert.equal(resolveSlewPointing(cone(), 0).mode, "nadir");
  const sensor: Sensor = { ...cone(), slew: [{ timeS: 100, pointing: { mode: "zenith" } }, { timeS: 200, pointing: { mode: "velocity" } }] };
  assert.equal(resolveSlewPointing(sensor, 50).mode, "nadir"); // before first step -> base
  assert.equal(resolveSlewPointing(sensor, 100).mode, "zenith"); // at first step
  assert.equal(resolveSlewPointing(sensor, 150).mode, "zenith"); // between steps
  assert.equal(resolveSlewPointing(sensor, 250).mode, "velocity"); // after last step
});

test("sensorBasis applies the active slew step's pointing", () => {
  const sensor: Sensor = { ...cone(), slew: [{ timeS: 946728000, pointing: { mode: "nadir" } }, { timeS: 946728100, pointing: { mode: "zenith" } }] };
  // Nadir boresight is -unit(position) = [-1,0,0]; zenith is +unit(position) = [1,0,0].
  vectorNear(sensorBasis(sensor, state(946728050)).z, [-1, 0, 0]);
  vectorNear(sensorBasis(sensor, state(946728150)).z, [1, 0, 0]);
});

test("sensorBasis 'track' pointing aims the boresight at the resolved target", () => {
  const sensor = cone({ mode: "track", targetId: "tgt" });
  // Target directly above the satellite (zenith direction): boresight = +unit(position).
  const basis = sensorBasis(sensor, state(), id => (id === "tgt" ? [radiusM + 1000, 0, 0] : null));
  vectorNear(basis.z, [1, 0, 0]);
  // Target off to the +y side: boresight points at it.
  const side = sensorBasis(sensor, state(), () => [radiusM, 1000, 0]);
  vectorNear(side.z, [0, 1, 0]);
});

test("sensorBasis 'track' falls back to nadir when the target is unresolved", () => {
  const sensor = cone({ mode: "track", targetId: "missing" });
  vectorNear(sensorBasis(sensor, state(), () => null).z, [-1, 0, 0]); // nadir
  vectorNear(sensorBasis(sensor, state()).z, [-1, 0, 0]); // no resolver -> nadir
});

test("snapshotTargetResolver resolves satellites, stations and movers by id", () => {
  const snapshot = {
    timeUnixS: 0, earthAngleRad: 0,
    satellites: [{ id: "sat1", eci: state(0, [1, 2, 3]), ecef: state(0), subSatellite: { latitudeRad: 0, longitudeRad: 0, heightM: 0 } }],
    stations: [{ id: "st1", eciPositionM: [4, 5, 6] as Vector3, ecefPositionM: [4, 5, 6] as Vector3 }],
    movers: [{ id: "mv1", position: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, headingRad: 0, ecefPositionM: [7, 8, 9] as Vector3, eciPositionM: [7, 8, 9] as Vector3 }],
  } as unknown as MissionSnapshot;
  const resolve = snapshotTargetResolver(snapshot);
  assert.deepEqual(resolve("sat1", 0), [1, 2, 3]);
  assert.deepEqual(resolve("st1", 0), [4, 5, 6]);
  assert.deepEqual(resolve("mv1", 0), [7, 8, 9]);
  assert.equal(resolve("unknown", 0), null);
});

test("missionTargetResolver resolves a ground station to its ECI position", () => {
  const mission = {
    epochUnixS: 946728000,
    satellites: [], groups: [], movers: [],
    stations: [{ id: "st1", name: "Station", position: { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad: 0 } }],
  } as unknown as Mission;
  const resolve = missionTargetResolver(mission);
  const eci = resolve("st1", 946728000);
  assert.ok(eci !== null);
  // A station on the equator at lon 0 sits on the +x axis at ~Earth radius.
  assert.ok(Math.abs(eci[2]) < 1, `expected near-zero z, got ${eci[2]}`);
  assert.ok(Math.hypot(...eci) > WGS84_SEMI_MAJOR_AXIS_M * 0.99);
  assert.equal(resolve("unknown", 946728000), null);
});
