import assert from "node:assert/strict";
import test from "node:test";
import { cameraPathDuration, interpolateCamera, sampleCameraPath, type CameraKeyframe, turnCamera } from "../../src/app/viewer/camera-path.ts";
import { EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, ROTATION_REFERENCE_ANGLE_RAD, ROTATION_REFERENCE_UNIX_S, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { sampleMissionTrails, trailSampleTimes } from "../../src/core/view/view-trails.ts";
import type { Mission, Vector3 } from "../../src/core/types.ts";

function near(actual: number, expected: number, tolerance = 1e-9): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 1e-9): void {
  actual.forEach((value, index) => near(value, expected[index]!, tolerance));
}

const epoch = ROTATION_REFERENCE_UNIX_S - ROTATION_REFERENCE_ANGLE_RAD / EARTH_ROTATION_RAD_S;
const geoRadius = Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2);
const mission: Mission = {
  version: 1,
  name: "Trail reference",
  epochUnixS: epoch,
  groups: [],
  stations: [],
  movers: [],
  satellites: [{
    id: "geo",
    groupId: null,
    name: "Geostationary",
    color: "#ffffff",
    sensors: [],
    propagator: "twoBody",
    orbit: { semiMajorAxisM: geoRadius, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch },
  }],
};

const a: CameraKeyframe = { id: 1, label: "A", position: [4, 0, 0], target: [0, 0, 0], up: [0, 1, 0], timeS: 0, speedToNext: 2 };
const b: CameraKeyframe = { id: 2, label: "B", position: [0, 0, 4], target: [0, 0, 0], up: [0, 1, 0], timeS: 10, speedToNext: 1 };

test("trail sampling includes exact endpoints, reversed offsets and explicit epochs", () => {
  assert.deepEqual(trailSampleTimes(100, { startOffsetS: -10, endOffsetS: 3, stepS: 5 }), [90, 95, 100, 103]);
  assert.deepEqual(trailSampleTimes(100, { startOffsetS: 3, endOffsetS: -10, stepS: 5 }), [90, 95, 100, 103]);
  assert.deepEqual(trailSampleTimes(-100, { startOffsetS: 0, endOffsetS: 0, stepS: 1 }), [-100]);
});

test("trail quotas reject nonfinite values, invalid timesteps and per-satellite or total over-allocation", () => {
  const window = { startOffsetS: 0, endOffsetS: 10000, stepS: 1 };
  assert.throws(() => trailSampleTimes(0, window), /10000 points/);
  assert.throws(() => trailSampleTimes(Infinity, window), /finite/);
  assert.throws(() => trailSampleTimes(0, { ...window, startOffsetS: NaN }), /finite/);
  assert.throws(() => trailSampleTimes(0, { ...window, stepS: 0 }), /positive/);
  assert.throws(() => trailSampleTimes(0, { ...window, stepS: -1 }), /positive/);
  assert.throws(() => trailSampleTimes(0, { ...window, endOffsetS: 1 }, 0), /points/);
  const many = { ...mission, satellites: Array.from({ length: 11 }, () => mission.satellites[0]!) };
  assert.throws(() => sampleMissionTrails(many, epoch, { ...window, endOffsetS: 9999 }), /100000 satellite samples/);
});

test("geostationary ECEF trail remains elevated and fixed while ECI follows a quarter-circle", () => {
  const quarterDay = Math.PI / (2 * EARTH_ROTATION_RAD_S);
  const trail = sampleMissionTrails(mission, epoch, { startOffsetS: 0, endOffsetS: quarterDay, stepS: quarterDay / 4 })[0]!;
  vectorNear(trail.eciM[0]!, [geoRadius, 0, 0], 1e-6);
  vectorNear(trail.eciM.at(-1)!, [0, geoRadius, 0], 0.001);
  for (let index = 0; index < trail.timesUnixS.length; index += 1) {
    vectorNear(trail.ecefM[index]!, [geoRadius, 0, 0], 0.001);
    vectorNear(trail.groundEcefM[index]!, [WGS84_SEMI_MAJOR_AXIS_M, 0, 0], 0.001);
    near(Math.hypot(...trail.ecefM[index]!) - Math.hypot(...trail.groundEcefM[index]!), geoRadius - WGS84_SEMI_MAJOR_AXIS_M, 1e-7);
  }
});

test("polar groundtrack lies on WGS84 ellipsoid, not a sphere or elevated ECEF path", () => {
  const polar = { ...mission, satellites: [{ ...mission.satellites[0]!, orbit: { ...mission.satellites[0]!.orbit, semiMajorAxisM: 7000000, inclinationRad: Math.PI / 2, meanAnomalyRad: Math.PI / 2 } }] };
  const trail = sampleMissionTrails(polar, epoch, { startOffsetS: 0, endOffsetS: 6000, stepS: 200 })[0]!;
  vectorNear(trail.groundEcefM[0]!, [0, 0, WGS84_SEMI_MINOR_AXIS_M], 1e-6);
  vectorNear(trail.ecefM[0]!, [0, 0, 7000000], 1e-6);
  for (const [x, y, z] of trail.groundEcefM) near((x * x + y * y) / WGS84_SEMI_MAJOR_AXIS_M ** 2 + z * z / WGS84_SEMI_MINOR_AXIS_M ** 2, 1, 1e-12);
});

test("camera path duration uses time differences and outgoing speed, including return segment", () => {
  near(cameraPathDuration([a, b], false), 5);
  near(cameraPathDuration([a, b], true), 15);
  near(cameraPathDuration([a, { ...b, timeS: 0 }], false), 0.05);
  near(cameraPathDuration([a], false), 0);
});

test("camera interpolation rotates around target at constant distance instead of cutting through Earth", () => {
  const midpoint = interpolateCamera(a, b, 0.5);
  vectorNear(midpoint.position, [Math.sqrt(8), 0, Math.sqrt(8)]);
  near(Math.hypot(...midpoint.position), 4);
  vectorNear(midpoint.up, [0, 1, 0]);
  const opposite = interpolateCamera(a, { ...b, position: [-4, 0, 0] }, 0.5);
  near(Math.hypot(...opposite.position), 4);
  assert.ok(opposite.position.every(Number.isFinite));
  assert.equal(interpolateCamera(a, b, 0), a);
  assert.equal(interpolateCamera(a, b, 1), b);
});

test("camera playback starts deterministically, stops on last frame and loops from supplied elapsed time", () => {
  assert.equal(sampleCameraPath([a, b], 0, false).view, a);
  assert.equal(sampleCameraPath([a, b], 5, false).view, b);
  assert.equal(sampleCameraPath([a, b], 5, false).finished, true);
  assert.equal(sampleCameraPath([a, b], 15, true).view, a);
  assert.equal(sampleCameraPath([a, b], 15, true).finished, false);
  assert.deepEqual(sampleCameraPath([a], 9, false), { view: a, finished: true });
  assert.deepEqual(sampleCameraPath([a], 9, true), { view: a, finished: false });
});

test("camera quotas reject missing frames, invalid coordinates, speed, durations and elapsed time", () => {
  assert.throws(() => cameraPathDuration([], false), /one and 100/);
  assert.throws(() => cameraPathDuration(Array.from({ length: 101 }, () => a), true), /one and 100/);
  assert.throws(() => cameraPathDuration([{ ...a, speedToNext: 0 }], false), /speed/);
  assert.throws(() => cameraPathDuration([{ ...a, position: [NaN, 0, 0] }], false), /finite/);
  assert.throws(() => cameraPathDuration([{ ...a, position: [0, 0, 0] }], false), /nonzero/);
  assert.throws(() => cameraPathDuration([a, { ...b, timeS: 1e9 }], false), /24 hours/);
  assert.throws(() => sampleCameraPath([a], -1, false), /nonnegative/);
  assert.throws(() => sampleCameraPath([a], Infinity, false), /nonnegative/);
  assert.throws(() => interpolateCamera(a, b, 2), /between zero and one/);
});

test("turning between two views from one eye keeps the camera there and blends look, up and field of view", () => {
  const eye: [number, number, number] = [1.0001, 0, 0];
  const a = { position: eye, target: [1.0001, 0.1, 0] as [number, number, number], up: [1, 0, 0] as [number, number, number], fovDeg: 60 };
  const b = { position: eye, target: [1.1001, 0, 0] as [number, number, number], up: [0, 1, 0] as [number, number, number], fovDeg: 20 };
  const half = turnCamera(a, b, 0.5);
  assert.deepEqual(half.position, eye);
  assert.equal(half.fovDeg, 40);
  const look = [half.target[0] - eye[0], half.target[1] - eye[1], half.target[2] - eye[2]];
  const length = Math.hypot(...look);
  // Halfway between looking along +y and along +x: 45° from each.
  assert.ok(Math.abs(look[0]! / length - Math.SQRT1_2) < 1e-9 && Math.abs(look[1]! / length - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(half.up[0] * look[0]! + half.up[1] * look[1]! + half.up[2] * look[2]!) < 1e-9);
  assert.deepEqual(turnCamera(a, b, 1), b);
});
