import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 as MU, TAU } from "../../src/core/constants.ts";
import { orbitalPeriod, propagateJ2, propagateTwoBody, solveKepler, validateOrbitalElements } from "../../src/core/propagation/orbit.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";
import { cross, dot, magnitude, scale, subtract } from "../../src/core/vector.ts";

const orbit: OrbitalElements = {
  semiMajorAxisM: 7e6, eccentricity: 0, inclinationRad: 0, raanRad: 0,
  argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: 946728000,
};

function close(actual: number, expected: number, tolerance = 1e-8): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

function vectorClose(actual: Vector3, expected: Vector3, tolerance = 1e-8): void {
  actual.forEach((value, index) => close(value, expected[index]!, tolerance));
}

test("circular orbit has independently known period, radius and speed", () => {
  close(orbitalPeriod(7e6), 5828.516637686015, 1e-9);
  const state = propagateTwoBody(orbit, orbit.epochUnixS);
  assert.equal(state.frame, "ECI");
  assert.equal(state.timeUnixS, orbit.epochUnixS);
  vectorClose(state.positionM, [7e6, 0, 0]);
  vectorClose(state.velocityMps, [0, 7546.053290107542, 0]);
});

test("matches Curtis exercise 4.3 state vector published by poliastro", () => {
  const eccentricity = 0.17121118195416898;
  const trueAnomaly = 28.445804984192122 * Math.PI / 180;
  const eccentricAnomaly = 2 * Math.atan2(Math.sqrt(1 - eccentricity) * Math.sin(trueAnomaly / 2), Math.sqrt(1 + eccentricity) * Math.cos(trueAnomaly / 2));
  const elements = {
    semiMajorAxisM: 8530474.36396927 / (1 - eccentricity ** 2),
    eccentricity,
    inclinationRad: 153.2492285182475 * Math.PI / 180,
    raanRad: 255.27928533439618 * Math.PI / 180,
    argumentOfPeriapsisRad: 20.068139973005362 * Math.PI / 180,
    meanAnomalyRad: eccentricAnomaly - eccentricity * Math.sin(eccentricAnomaly),
    epochUnixS: 0,
  };
  const state = propagateTwoBody(elements, 0);
  vectorClose(state.positionM, [-6045000, -3490000, 2500000], 1e-6);
  vectorClose(state.velocityMps, [-3457, 6618, 2533], 1e-9);
});

test("a prograde equatorial orbit travels toward positive Y at a quarter period", () => {
  const state = propagateTwoBody(orbit, orbit.epochUnixS + orbitalPeriod(7e6) / 4);
  vectorClose(state.positionM, [0, 7e6, 0], 0.001);
  vectorClose(state.velocityMps, [-Math.sqrt(MU / 7e6), 0, 0], 1e-6);
});

test("inclination, ascending node and periapsis rotations obey right handed Z-up axes", () => {
  const quarter = { ...orbit, inclinationRad: Math.PI / 2, meanAnomalyRad: Math.PI / 2 };
  vectorClose(propagateTwoBody(quarter, orbit.epochUnixS).positionM, [0, 0, 7e6]);
  vectorClose(propagateTwoBody({ ...orbit, raanRad: Math.PI / 2 }, orbit.epochUnixS).positionM, [0, 7e6, 0]);
  vectorClose(propagateTwoBody({ ...orbit, argumentOfPeriapsisRad: Math.PI / 2 }, orbit.epochUnixS).positionM, [0, 7e6, 0]);
  vectorClose(propagateTwoBody({ ...orbit, inclinationRad: Math.PI }, orbit.epochUnixS).velocityMps, [0, -Math.sqrt(MU / 7e6), 0]);
});

test("elliptical periapsis and apoapsis satisfy vis-viva", () => {
  const ellipse = { ...orbit, semiMajorAxisM: 2e7, eccentricity: 0.6 };
  for (const [meanAnomalyRad, radius, sign] of [[0, 8e6, 1], [Math.PI, 3.2e7, -1]]) {
    const state = propagateTwoBody({ ...ellipse, meanAnomalyRad: meanAnomalyRad! }, orbit.epochUnixS);
    vectorClose(state.positionM, [sign! * radius!, 0, 0], 1e-7);
    close(magnitude(state.velocityMps), Math.sqrt(MU * (2 / radius! - 1 / ellipse.semiMajorAxisM)), 1e-9);
  }
});

test("elliptical propagation conserves energy and the full angular momentum vector", () => {
  const ellipse = { ...orbit, semiMajorAxisM: 4e7, eccentricity: 0.8, inclinationRad: 1.2, raanRad: 2.1, argumentOfPeriapsisRad: 0.7 };
  const initial = propagateTwoBody(ellipse, ellipse.epochUnixS);
  const h = cross(initial.positionM, initial.velocityMps);
  for (let step = -30; step <= 30; step++) {
    const state = propagateTwoBody(ellipse, ellipse.epochUnixS + step * 973);
    const energy = dot(state.velocityMps, state.velocityMps) / 2 - MU / magnitude(state.positionM);
    close(energy, -MU / (2 * ellipse.semiMajorAxisM), 1e-7);
    vectorClose(cross(state.positionM, state.velocityMps), h, 0.0002);
  }
});

test("position derivative equals velocity and velocity derivative equals central gravity", () => {
  const ellipse = { ...orbit, eccentricity: 0.1, inclinationRad: 0.7, argumentOfPeriapsisRad: 1.1 };
  const time = orbit.epochUnixS + 1100;
  const dt = 0.125;
  const before = propagateTwoBody(ellipse, time - dt);
  const current = propagateTwoBody(ellipse, time);
  const after = propagateTwoBody(ellipse, time + dt);
  vectorClose(scale(subtract(after.positionM, before.positionM), 1 / (2 * dt)), current.velocityMps, 0.0001);
  const gravity = scale(current.positionM, -MU / magnitude(current.positionM) ** 3);
  vectorClose(scale(subtract(after.velocityMps, before.velocityMps), 1 / (2 * dt)), gravity, 1e-7);
});

test("propagation supports negative time, is periodic, and does not mutate inputs or previous results", () => {
  const elements = Object.freeze({ ...orbit, eccentricity: 0.2, meanAnomalyRad: -1.3 });
  const initial = propagateTwoBody(elements, elements.epochUnixS);
  const saved = structuredClone(initial);
  for (const turns of [-10, -1, 1, 10]) {
    const state = propagateTwoBody(elements, elements.epochUnixS + turns * orbitalPeriod(elements.semiMajorAxisM));
    vectorClose(state.positionM, initial.positionM, 0.002);
    vectorClose(state.velocityMps, initial.velocityMps, 0.00001);
  }
  assert.deepEqual(initial, saved);
  const shifted = propagateTwoBody({ ...elements, epochUnixS: 0 }, 123);
  vectorClose(shifted.positionM, propagateTwoBody(elements, elements.epochUnixS + 123).positionM);
});

test("Kepler solver handles circular, negative, multiple revolution and near-parabolic inputs", () => {
  for (const eccentricity of [0, 0.1, 0.8, 0.99, 0.999999999999]) {
    for (const mean of [0, 1e-14, -1e-10, 0.01, -0.3, 2, -Math.PI, 200 * TAU + 0.8]) {
      const eccentric = solveKepler(mean, eccentricity);
      let normalized = mean % TAU;
      if (normalized > Math.PI) normalized -= TAU;
      if (normalized < -Math.PI) normalized += TAU;
      close(eccentric - eccentricity * Math.sin(eccentric), normalized, 2e-14);
      assert.ok(Math.abs(eccentric) <= Math.PI + 1e-14);
    }
  }
});

test("small high-eccentricity anomaly is not prematurely treated as zero", () => {
  const eccentricity = 0.999999999999;
  const eccentric = solveKepler(1e-14, eccentricity);
  assert.ok(eccentric > 0.00003 && eccentric < 0.00005);
  const stableResidual = (1 - eccentricity) * eccentric + eccentricity * (eccentric ** 3 / 6 - eccentric ** 5 / 120);
  close(stableResidual, 1e-14, 1e-25);
});

test("invalid orbit, gravity and time values fail explicitly", () => {
  for (const eccentricity of [-1, 1, 2, NaN, Infinity]) {
    assert.throws(() => solveKepler(0, eccentricity), RangeError);
    assert.throws(() => propagateTwoBody({ ...orbit, eccentricity }, 0), RangeError);
  }
  for (const key of Object.keys(orbit) as (keyof OrbitalElements)[]) {
    assert.throws(() => validateOrbitalElements({ ...orbit, [key]: NaN }), RangeError);
  }
  assert.throws(() => propagateTwoBody({ ...orbit, inclinationRad: -0.1 }, 0), RangeError);
  assert.throws(() => propagateTwoBody({ ...orbit, inclinationRad: Math.PI + 0.1 }, 0), RangeError);
  assert.throws(() => orbitalPeriod(0), RangeError);
  assert.throws(() => orbitalPeriod(-1), RangeError);
  assert.throws(() => orbitalPeriod(7e6, 0), RangeError);
  assert.throws(() => solveKepler(Infinity, 0), RangeError);
  assert.throws(() => propagateTwoBody(orbit, NaN), RangeError);
  assert.throws(() => propagateTwoBody(orbit, 0, -MU), RangeError);
});

test("J2 matches two-body at epoch and regresses the node for an inclined orbit", () => {
  const inclined: OrbitalElements = { ...orbit, inclinationRad: Math.PI / 4, raanRad: 0 };
  const atEpoch = propagateJ2(inclined, inclined.epochUnixS);
  vectorClose(atEpoch.positionM, propagateTwoBody(inclined, inclined.epochUnixS).positionM);
  // After one day the ascending node regresses westward: the equatorial crossing
  // point rotates toward negative RAAN, so the J2 position diverges from two-body.
  const later = inclined.epochUnixS + 86400;
  const j2 = propagateJ2(inclined, later);
  const twoBody = propagateTwoBody(inclined, later);
  assert.ok(magnitude(subtract(j2.positionM, twoBody.positionM)) > 1, "J2 should diverge from two-body after a day");
  // Circular orbit radius is unchanged by the secular J2 rates (only angles drift).
  close(magnitude(j2.positionM), inclined.semiMajorAxisM, 1);
});
