import assert from "node:assert/strict";
import test from "node:test";
import {
  EARTH_ROTATION_RAD_S,
  ROTATION_REFERENCE_ANGLE_RAD,
  ROTATION_REFERENCE_UNIX_S,
  TAU,
} from "../../src/core/constants.ts";
import { earthRotationAngle, ecefToEci, eciToEcef } from "../../src/core/frames/frames.ts";
import type { CartesianState, Vector3 } from "../../src/core/types.ts";

function near(actual: number, expected: number, tolerance = 1e-8): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 1e-8): void {
  for (const index of [0, 1, 2] as const) near(actual[index], expected[index], tolerance);
}

const zeroAngleTime = ROTATION_REFERENCE_UNIX_S - ROTATION_REFERENCE_ANGLE_RAD / EARTH_ROTATION_RAD_S;
const quarterTurnTime = ROTATION_REFERENCE_UNIX_S + (Math.PI / 2 - ROTATION_REFERENCE_ANGLE_RAD) / EARTH_ROTATION_RAD_S;

function inertialState(overrides: Partial<CartesianState<"ECI">> = {}): CartesianState<"ECI"> {
  return {
    frame: "ECI",
    timeUnixS: ROTATION_REFERENCE_UNIX_S,
    positionM: [7000000, -2000000, 3000000],
    velocityMps: [-1500, 6300, 1250],
    ...overrides,
  };
}

test("fixed-rate rotation has the specified reference epoch and angle", () => {
  near(earthRotationAngle(ROTATION_REFERENCE_UNIX_S), ROTATION_REFERENCE_ANGLE_RAD, 1e-14);
  near(earthRotationAngle(quarterTurnTime), Math.PI / 2, 1e-11);
  near(earthRotationAngle(ROTATION_REFERENCE_UNIX_S + 1000), ROTATION_REFERENCE_ANGLE_RAD + 1000 * EARTH_ROTATION_RAD_S, 1e-14);
  near(earthRotationAngle(ROTATION_REFERENCE_UNIX_S - 1000), ROTATION_REFERENCE_ANGLE_RAD - 1000 * EARTH_ROTATION_RAD_S, 1e-14);
});

test("rotation normalizes negative epochs and multiple turns into [0, TAU)", () => {
  const period = TAU / EARTH_ROTATION_RAD_S;
  for (const turns of [-100, -2, -1, 0, 1, 2, 100]) {
    const angle = earthRotationAngle(ROTATION_REFERENCE_UNIX_S + turns * period);
    assert.ok(angle >= 0 && angle < TAU);
    near(angle, ROTATION_REFERENCE_ANGLE_RAD, 2e-11);
  }
  for (const time of [-1e12, 0, 1e12, -Number.MAX_VALUE, Number.MAX_VALUE]) {
    const angle = earthRotationAngle(time);
    assert.ok(Number.isFinite(angle) && angle >= 0 && angle < TAU);
  }
});

test("positive quarter-turn maps ECI +X to ECEF -Y with the rotating velocity term", () => {
  const actual = eciToEcef(inertialState({
    timeUnixS: quarterTurnTime,
    positionM: [7000000, 0, 0],
    velocityMps: [0, 0, 0],
  }));
  assert.equal(actual.frame, "ECEF");
  assert.equal(actual.timeUnixS, quarterTurnTime);
  vectorNear(actual.positionM, [0, -7000000, 0], 5e-5);
  vectorNear(actual.velocityMps, [-7000000 * EARTH_ROTATION_RAD_S, 0, 0], 1e-8);
});

test("stationary ECEF position has inertial omega cross position velocity", () => {
  const actual = ecefToEci({
    frame: "ECEF",
    timeUnixS: zeroAngleTime,
    positionM: [6378137, 0, 2000],
    velocityMps: [0, 0, 0],
  });
  assert.equal(actual.frame, "ECI");
  vectorNear(actual.positionM, [6378137, 0, 2000], 5e-5);
  vectorNear(actual.velocityMps, [0, 6378137 * EARTH_ROTATION_RAD_S, 0], 1e-8);
});

test("inverse quarter-turn has the independently known position and velocity signs", () => {
  const actual = ecefToEci({
    frame: "ECEF",
    timeUnixS: quarterTurnTime,
    positionM: [0, -7000000, 1234],
    velocityMps: [-7000000 * EARTH_ROTATION_RAD_S, 0, 25],
  });
  vectorNear(actual.positionM, [7000000, 0, 1234], 5e-5);
  vectorNear(actual.velocityMps, [0, 0, 25], 1e-8);
});

test("frame transforms preserve the shared polar axis", () => {
  const actual = eciToEcef(inertialState({ positionM: [0, 0, 7000000], velocityMps: [0, 0, -300] }));
  vectorNear(actual.positionM, [0, 0, 7000000]);
  vectorNear(actual.velocityMps, [0, 0, -300]);
});

test("ECI and ECEF round trips preserve complete states over positive and negative times", () => {
  for (const timeUnixS of [-1e10, 0, ROTATION_REFERENCE_UNIX_S, 2e9]) {
    const original = inertialState({ timeUnixS });
    const restored = ecefToEci(eciToEcef(original));
    assert.equal(restored.timeUnixS, timeUnixS);
    vectorNear(restored.positionM, original.positionM, 3e-9);
    vectorNear(restored.velocityMps, original.velocityMps, 3e-12);
    const fixed: CartesianState<"ECEF"> = { ...original, frame: "ECEF" };
    const fixedRestored = eciToEcef(ecefToEci(fixed));
    vectorNear(fixedRestored.positionM, fixed.positionM, 3e-9);
    vectorNear(fixedRestored.velocityMps, fixed.velocityMps, 3e-12);
  }
});

test("ECI to ECEF velocity agrees with central differences of the same fixed-rate model", () => {
  const original = inertialState({ timeUnixS: ROTATION_REFERENCE_UNIX_S + 4567 });
  const step = 0.5;
  const shifted = (dt: number): CartesianState<"ECI"> => ({
    ...original,
    timeUnixS: original.timeUnixS + dt,
    positionM: [
      original.positionM[0] + dt * original.velocityMps[0],
      original.positionM[1] + dt * original.velocityMps[1],
      original.positionM[2] + dt * original.velocityMps[2],
    ],
  });
  const before = eciToEcef(shifted(-step));
  const after = eciToEcef(shifted(step));
  const actual = eciToEcef(original);
  for (const index of [0, 1, 2] as const) {
    near(actual.velocityMps[index], (after.positionM[index] - before.positionM[index]) / (2 * step), 1e-5);
  }
});

test("ECEF to ECI velocity agrees with central differences including station rotation", () => {
  const original: CartesianState<"ECEF"> = { ...inertialState(), frame: "ECEF" };
  const step = 0.5;
  const shifted = (dt: number): CartesianState<"ECEF"> => ({
    ...original,
    timeUnixS: original.timeUnixS + dt,
    positionM: [
      original.positionM[0] + dt * original.velocityMps[0],
      original.positionM[1] + dt * original.velocityMps[1],
      original.positionM[2] + dt * original.velocityMps[2],
    ],
  });
  const before = ecefToEci(shifted(-step));
  const after = ecefToEci(shifted(step));
  const actual = ecefToEci(original);
  for (const index of [0, 1, 2] as const) {
    near(actual.velocityMps[index], (after.positionM[index] - before.positionM[index]) / (2 * step), 1e-5);
  }
});

test("frame APIs reject invalid numbers, malformed vectors, and runtime frame mismatches", () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    assert.throws(() => earthRotationAngle(invalid), RangeError);
    assert.throws(() => eciToEcef(inertialState({ timeUnixS: invalid })), RangeError);
    assert.throws(() => eciToEcef(inertialState({ positionM: [0, invalid, 0] })), RangeError);
    assert.throws(() => eciToEcef(inertialState({ velocityMps: [invalid, 0, 0] })), RangeError);
    const fixed: CartesianState<"ECEF"> = { ...inertialState(), frame: "ECEF" };
    assert.throws(() => ecefToEci({ ...fixed, timeUnixS: invalid }), RangeError);
    assert.throws(() => ecefToEci({ ...fixed, positionM: [0, 0, invalid] }), RangeError);
    assert.throws(() => ecefToEci({ ...fixed, velocityMps: [0, invalid, 0] }), RangeError);
  }
  assert.throws(() => eciToEcef(inertialState({ positionM: [1, 2] as unknown as Vector3 })), RangeError);
  assert.throws(() => eciToEcef({ ...inertialState(), frame: "ECEF" } as unknown as CartesianState<"ECI">), /frame/i);
  assert.throws(() => ecefToEci(inertialState() as unknown as CartesianState<"ECEF">), /frame/i);
  assert.throws(() => eciToEcef(inertialState({ positionM: [Number.MAX_VALUE, Number.MAX_VALUE, 0] })), RangeError);
});

test("frame transforms never mutate or share input position and velocity arrays", () => {
  const original = Object.freeze(inertialState({
    positionM: Object.freeze([7000000, -2000000, 3000000] as const),
    velocityMps: Object.freeze([-1500, 6300, 1250] as const),
  }));
  const snapshot = structuredClone(original);
  const fixed = eciToEcef(original);
  const restored = ecefToEci(Object.freeze(fixed));
  assert.deepEqual(original, snapshot);
  assert.notEqual(fixed.positionM, original.positionM);
  assert.notEqual(fixed.velocityMps, original.velocityMps);
  assert.notEqual(restored.positionM, fixed.positionM);
  assert.notEqual(restored.velocityMps, fixed.velocityMps);
});
