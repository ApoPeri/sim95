import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, ROTATION_REFERENCE_ANGLE_RAD, ROTATION_REFERENCE_UNIX_S, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { findSensorContacts, type ContactTargetRef, type SensorContactOptions, type SensorContactsResult } from "../../src/core/access/sensor-contacts.ts";
import type { Mission } from "../../src/core/types.ts";

const epoch = ROTATION_REFERENCE_UNIX_S;
const leoRadiusM = 7e6;
const halfAngleRad = 20 * DEG_TO_RAD;

function mission(semiMajorAxisM: number): Mission {
  return {
    version: 1, name: "Contacts", epochUnixS: epoch, groups: [], movers: [],
    stations: [{ id: "east", name: "East", position: { latitudeRad: 0, longitudeRad: 20 * DEG_TO_RAD, heightM: 0, minimumElevationRad: 0 } }],
    satellites: [{ id: "sat", name: "Sat", color: "#ffffff", groupId: null, propagator: "twoBody",
      orbit: { semiMajorAxisM, eccentricity: 0, inclinationRad: 0, raanRad: ROTATION_REFERENCE_ANGLE_RAD, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch },
      sensors: [{ id: "cone", name: "Cone", geometry: { shape: "cone", halfAngleRad }, pointing: { mode: "nadir" } }] }],
  };
}

function run(input: Mission, targets: readonly ContactTargetRef[], options: SensorContactOptions): SensorContactsResult {
  const generator = findSensorContacts(input, ["sat"], targets, options);
  for (;;) { const next = generator.next(); if (next.done) return next.value; }
}

test("LEO nadir cone pass over an equatorial station matches the spherical footprint half-width", () => {
  const relativeRate = Math.sqrt(EARTH_MU_M3_S2 / leoRadiusM ** 3) - EARTH_ROTATION_RAD_S;
  const lambda = Math.asin((leoRadiusM / WGS84_SEMI_MAJOR_AXIS_M) * Math.sin(halfAngleRad)) - halfAngleRad;
  const result = run(mission(leoRadiusM), [{ kind: "station", id: "east" }], { startUnixS: epoch, durationS: 1800, stepS: 20 });
  assert.equal(result.windows.length, 1);
  const window = result.windows[0]!;
  assert.equal(window.clippedStart, false);
  assert.equal(window.clippedEnd, false);
  assert.ok(Math.abs(window.durationS - 2 * lambda / relativeRate) < 2, `${window.durationS} vs ${2 * lambda / relativeRate}`);
  assert.ok(Math.abs((window.startUnixS + window.endUnixS) / 2 - epoch - 20 * DEG_TO_RAD / relativeRate) < 1);
});

test("geostationary observer keeps a stationary target in view for the whole clipped window", () => {
  const geo = Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2);
  const result = run(mission(geo), [{ kind: "station", id: "east" }], { startUnixS: epoch, durationS: 3600, stepS: 300 });
  assert.equal(result.windows.length, 1);
  assert.deepEqual([result.windows[0]!.clippedStart, result.windows[0]!.clippedEnd, result.windows[0]!.durationS], [true, true, 3600]);
});

test("observers skip themselves and reject unknown targets or empty selections", () => {
  const result = run(mission(leoRadiusM), [{ kind: "satellite", id: "sat" }], { startUnixS: epoch, durationS: 600, stepS: 60 });
  assert.equal(result.windows.length, 0);
  assert.throws(() => run(mission(leoRadiusM), [{ kind: "station", id: "missing" }], { startUnixS: epoch, durationS: 600, stepS: 60 }));
  assert.throws(() => run(mission(leoRadiusM), [], { startUnixS: epoch, durationS: 600, stepS: 60 }));
});
