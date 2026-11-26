import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { createDefaultScenario, simulate, validateScenario } from "../../src/core/scenario/scenario.ts";
import { magnitude, subtract } from "../../src/core/vector.ts";

test("default scenario is valid and the same timestamp produces the same independent snapshot", () => {
  const scenario = createDefaultScenario();
  validateScenario(scenario);
  const saved = structuredClone(scenario);
  const time = scenario.orbit.epochUnixS;
  const first = simulate(scenario, time);
  simulate(scenario, time + 1000);
  assert.deepEqual(simulate(scenario, time), first);
  assert.deepEqual(scenario, saved);
  assert.notEqual(simulate(scenario, time).satelliteEci.positionM, first.satelliteEci.positionM);
  assert.equal(first.satelliteEci.timeUnixS, first.satelliteEcef.timeUnixS);
  assert.equal(first.timeUnixS, time);
});

test("default satellite starts over its equatorial station in both display frames", () => {
  const scenario = createDefaultScenario();
  const snapshot = simulate(scenario, scenario.orbit.epochUnixS);
  assert.ok(Math.abs(snapshot.observation.elevationRad - Math.PI / 2) < 1e-10);
  assert.equal(snapshot.observation.visible, true);
  assert.equal(snapshot.observation.azimuthRad, null);
  assert.ok(Math.abs(snapshot.observation.rangeM - (scenario.orbit.semiMajorAxisM - WGS84_SEMI_MAJOR_AXIS_M)) < 1e-6);
  assert.ok(Math.abs(snapshot.subSatellite.latitudeRad) < 1e-12);
  assert.ok(Math.abs(snapshot.subSatellite.longitudeRad) < 1e-12);
  const inertialRange = magnitude(subtract(snapshot.satelliteEci.positionM, snapshot.stationEci));
  assert.ok(Math.abs(inertialRange - snapshot.observation.rangeM) < 1e-6);
});

test("geostationary circular orbit stays fixed with zero ECEF velocity in the uniform rotation model", () => {
  const base = createDefaultScenario();
  const scenario = { ...base, orbit: {
    ...base.orbit,
    semiMajorAxisM: Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2),
    inclinationRad: 0,
  } };
  const first = simulate(scenario, scenario.orbit.epochUnixS);
  for (const elapsed of [-80000, 10000, TAU / EARTH_ROTATION_RAD_S]) {
    const snapshot = simulate(scenario, scenario.orbit.epochUnixS + elapsed);
    assert.ok(magnitude(subtract(snapshot.satelliteEcef.positionM, first.satelliteEcef.positionM)) < 0.001);
    assert.ok(magnitude(snapshot.satelliteEcef.velocityMps) < 1e-9);
    assert.ok(Math.abs(snapshot.observation.rangeRateMps) < 1e-9);
  }
});

test("scenario rejects intersecting orbits, invalid ground stations, and invalid simulation times", () => {
  const base = createDefaultScenario();
  assert.throws(() => validateScenario({ ...base, orbit: { ...base.orbit, eccentricity: 0.2 } }), /periapsis/i);
  assert.throws(() => validateScenario({ ...base, orbit: { ...base.orbit, semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M } }), /periapsis/i);
  assert.throws(() => validateScenario({ ...base, station: { ...base.station, heightM: -1 } }), RangeError);
  assert.throws(() => validateScenario({ ...base, station: { ...base.station, latitudeRad: 2 } }), RangeError);
  assert.throws(() => validateScenario({ ...base, station: { ...base.station, minimumElevationRad: -0.1 } }), RangeError);
  assert.throws(() => simulate(base, NaN), RangeError);
});
