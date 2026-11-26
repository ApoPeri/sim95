import assert from "node:assert/strict";
import test from "node:test";
import { EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, ROTATION_REFERENCE_ANGLE_RAD, ROTATION_REFERENCE_UNIX_S, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { predictContacts, type ContactOptions } from "../../src/core/access/contacts.ts";
import type { Mission, OrbitalElements } from "../../src/core/types.ts";

const epoch = ROTATION_REFERENCE_UNIX_S;
const radiusM = 7e6;
const relativeRateRadS = Math.sqrt(EARTH_MU_M3_S2 / radiusM ** 3) - EARTH_ROTATION_RAD_S;
const horizonHalfPassS = Math.acos(WGS84_SEMI_MAJOR_AXIS_M / radiusM) / relativeRateRadS;
const options: ContactOptions = { startUnixS: epoch - 1000, durationS: 2000, stepS: 60 };

function mission(orbit: Partial<OrbitalElements> = {}, minimumElevationRad = 0): Mission {
  return {
    version: 1, name: "Analytical contacts", epochUnixS: epoch, groups: [],
    satellites: [{ id: "sat", name: "Satellite", color: "#ffffff", groupId: null, sensors: [], propagator: "twoBody", orbit: {
      semiMajorAxisM: radiusM, eccentricity: 0, inclinationRad: 0, raanRad: ROTATION_REFERENCE_ANGLE_RAD,
      argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch, ...orbit,
    } }],
    stations: [{ id: "site", name: "Station", position: { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad } }],
    movers: [],
  };
}

function near(actual: number, expected: number, tolerance = 0.1): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test("equatorial circular contacts refine AOS and LOS to an independent analytical horizon", () => {
  const result = predictContacts(mission(), "sat", "site", options);
  assert.equal(result.length, 1);
  const window = result[0]!;
  near(window.startUnixS, epoch - horizonHalfPassS);
  near(window.endUnixS, epoch + horizonHalfPassS);
  near(window.durationS, 2 * horizonHalfPassS, 0.2);
  assert.equal(window.durationS, window.endUnixS - window.startUnixS);
  assert.equal(window.clippedStart, false);
  assert.equal(window.clippedEnd, false);
  assert.ok(window.timeOfMaxElevationUnixS >= window.startUnixS && window.timeOfMaxElevationUnixS <= window.endUnixS);
  const phase = relativeRateRadS * (window.timeOfMaxElevationUnixS - epoch);
  const expectedSampledElevation = Math.atan2(radiusM * Math.cos(phase) - WGS84_SEMI_MAJOR_AXIS_M, radiusM * Math.abs(Math.sin(phase)));
  near(window.maxElevationRad, expectedSampledElevation, 1e-12);
  assert.ok(window.maxElevationRad < Math.PI / 2);
});

test("station elevation mask has an independently known shorter contact interval", () => {
  const mask = Math.PI / 6;
  const halfPassS = (Math.acos(WGS84_SEMI_MAJOR_AXIS_M / radiusM * Math.cos(mask)) - mask) / relativeRateRadS;
  const [window] = predictContacts(mission({}, mask), "sat", "site", { ...options, stepS: 37 });
  assert.ok(window);
  near(window.startUnixS, epoch - halfPassS);
  near(window.endUnixS, epoch + halfPassS);
});

test("windows retain both horizon clips and use the actual last partial step", () => {
  const input = mission();
  const [both] = predictContacts(input, "sat", "site", { startUnixS: epoch - 11, durationS: 25, stepS: 60 });
  assert.ok(both);
  assert.deepEqual([both.startUnixS, both.endUnixS, both.durationS, both.clippedStart, both.clippedEnd], [epoch - 11, epoch + 14, 25, true, true]);
  const [start] = predictContacts(input, "sat", "site", { startUnixS: epoch, durationS: 800, stepS: 63 });
  assert.ok(start);
  assert.equal(start.clippedStart, true);
  assert.equal(start.clippedEnd, false);
  near(start.endUnixS, epoch + horizonHalfPassS);
  const [end] = predictContacts(input, "sat", "site", { startUnixS: epoch - 800, durationS: 800, stepS: 63 });
  assert.ok(end);
  assert.equal(end.clippedStart, false);
  assert.equal(end.clippedEnd, true);
  assert.equal(end.endUnixS, epoch);
});

test("zero-duration zenith-only contacts at either boundary or between samples are omitted", () => {
  const input = mission({}, Math.PI / 2);
  for (const startUnixS of [epoch - 2, epoch - 1, epoch]) {
    assert.deepEqual(predictContacts(input, "sat", "site", { startUnixS, durationS: 2, stepS: 1 }), []);
  }
});

test("decimal time steps do not create a duplicate endpoint from quotient roundoff", () => {
  const [window] = predictContacts(mission(), "sat", "site", { startUnixS: epoch, durationS: 0.07, stepS: 0.01 });
  assert.ok(window);
  assert.equal(window.startUnixS, epoch);
  assert.equal(window.endUnixS, epoch + 0.07);
  assert.equal(window.clippedStart, true);
  assert.equal(window.clippedEnd, true);
});

test("geostationary contact is continuous and a far-side site never contacts", () => {
  const input = mission({ semiMajorAxisM: Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2) });
  const [window] = predictContacts(input, "sat", "site", { startUnixS: epoch, durationS: 3600, stepS: 77 });
  assert.ok(window);
  assert.deepEqual([window.durationS, window.clippedStart, window.clippedEnd], [3600, true, true]);
  near(window.maxElevationRad, Math.PI / 2, 1e-12);
  const farSide: Mission = { ...input, stations: [{ ...input.stations[0]!, position: { ...input.stations[0]!.position, longitudeRad: Math.PI } }] };
  assert.deepEqual(predictContacts(farSide, "sat", "site", options), []);
});

test("contacts are geometric rather than constrained by satellite payload pointing", () => {
  const input = mission();
  const pointingAway: Mission = { ...input, satellites: [{ ...input.satellites[0]!, sensors: [{ id: "away", name: "Away", geometry: { shape: "cone", halfAngleRad: 0.01 }, pointing: { mode: "zenith" } }] }] };
  assert.deepEqual(predictContacts(pointingAway, "sat", "site", options), predictContacts(input, "sat", "site", options));
});

test("multiple sampled passes are ordered and disjoint", () => {
  const input = mission();
  const periodS = 2 * Math.PI / relativeRateRadS;
  const windows = predictContacts(input, "sat", "site", { startUnixS: epoch - 1000, durationS: 2 * periodS + 2000, stepS: 120 });
  assert.equal(windows.length, 3);
  windows.forEach((window, index) => {
    near(window.startUnixS, epoch + index * periodS - horizonHalfPassS);
    near(window.endUnixS, epoch + index * periodS + horizonHalfPassS);
    assert.ok(window.durationS > 0);
    if (index > 0) assert.ok(window.startUnixS > windows[index - 1]!.endUnixS);
  });
});

test("passes shorter than the candidate step can be missed and sampled maxima are not continuous maxima", () => {
  assert.deepEqual(predictContacts(mission(), "sat", "site", { ...options, stepS: 2000 }), []);
  assert.equal(predictContacts(mission(), "sat", "site", { ...options, stepS: 100 }).length, 1);
});

test("invalid contact IDs, options, missions, excessive work and unresolved timestamps reject explicitly", () => {
  const input = mission();
  assert.throws(() => predictContacts(input, "missing", "site", options), /satellite/i);
  assert.throws(() => predictContacts(input, "sat", "missing", options), /station/i);
  assert.throws(() => predictContacts(input, "", "site", options), /satellite/i);
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const field of ["startUnixS", "durationS", "stepS"] as const) {
      assert.throws(() => predictContacts(input, "sat", "site", { ...options, [field]: value }), RangeError);
    }
  }
  for (const value of [0, -1]) {
    assert.throws(() => predictContacts(input, "sat", "site", { ...options, durationS: value }), /duration/i);
    assert.throws(() => predictContacts(input, "sat", "site", { ...options, stepS: value }), /step/i);
  }
  assert.throws(() => predictContacts(input, "sat", "site", { ...options, durationS: 604801 }), /duration|7.day/i);
  assert.throws(() => predictContacts(input, "sat", "site", { ...options, stepS: 0.001 }), /sample|work|limit/i);
  assert.throws(() => predictContacts(input, "sat", "site", { ...options, startUnixS: 1e18 }), /precision|resol|time/i);
  assert.throws(() => predictContacts(mission({ eccentricity: 1 }), "sat", "site", options), RangeError);
});

test("contact analysis is deterministic and leaves input models and options unchanged", () => {
  const input = mission();
  const before = structuredClone(input);
  const frozenOptions = Object.freeze({ ...options });
  const first = predictContacts(input, "sat", "site", frozenOptions);
  assert.deepEqual(predictContacts(input, "sat", "site", frozenOptions), first);
  assert.deepEqual(input, before);
  assert.deepEqual(frozenOptions, options);
});
