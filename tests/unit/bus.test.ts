import assert from "node:assert/strict";
import test from "node:test";
import { bodyAxesEci, bodyToEci, attitudeTargetDirection } from "../../src/core/spacecraft/attitude.ts";
import { BusPropagator, busEnvironment, createDefaultBus, STEFAN_BOLTZMANN, validateBus } from "../../src/core/spacecraft/bus.ts";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { createDefaultMission, parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { orbitalPeriod, propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import type { AttitudeProfile, OrbitalElements, SatelliteBus, Vector3 } from "../../src/core/types.ts";
import { dot, magnitude } from "../../src/core/vector.ts";

const epoch = 1750000000;
const leo: OrbitalElements = { semiMajorAxisM: 7000000, eccentricity: 0.001, inclinationRad: 51.6 * DEG_TO_RAD, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch };

function near(actual: number, expected: number, tolerance: number, label = ""): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} ${actual} differs from ${expected} by more than ${tolerance}`);
}

test("align/constrain puts the primary axis on target and the secondary in the target plane", () => {
  const attitude: AttitudeProfile = { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "sun" };
  for (let t = 0; t < 6000; t += 700) {
    const state = propagateTwoBody(leo, epoch + t);
    const axes = bodyAxesEci(attitude, state);
    for (const axis of [axes.x, axes.y, axes.z]) near(magnitude(axis), 1, 1e-12);
    near(dot(axes.x, axes.y), 0, 1e-12);
    near(dot(axes.z, attitudeTargetDirection("nadir", state)), 1, 1e-12, "nadir");
    // Yaw steering: the Sun has no component along body Y and a positive one along X.
    const sun = attitudeTargetDirection("sun", state);
    near(dot(axes.y, sun), 0, 1e-12, "sun·Y");
    assert.ok(dot(axes.x, sun) >= 0);
  }
});

test("LVLH profile matches the sensor nadir frame convention", () => {
  const attitude: AttitudeProfile = { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "velocity" };
  const state = propagateTwoBody(leo, epoch + 1234);
  const axes = bodyAxesEci(attitude, state);
  near(dot(axes.y, attitudeTargetDirection("antiOrbitNormal", state)), 1, 1e-12);
});

test("inertial quaternion maps body axes", () => {
  const half = Math.PI / 4; // 90° about Z
  const axes = bodyAxesEci({ mode: "inertial", quaternion: [0, 0, Math.sin(half), Math.cos(half)] }, propagateTwoBody(leo, epoch));
  const x = bodyToEci(axes, [1, 0, 0]);
  near(x[0], 0, 1e-12); near(x[1], 1, 1e-12);
});

test("tracking arrays face the Sun in sunlight and produce nothing in umbra", () => {
  const bus = createDefaultBus();
  let lit = 0, dark = 0;
  for (let t = 0; t < orbitalPeriod(leo.semiMajorAxisM); t += 60) {
    const environment = busEnvironment(bus, propagateTwoBody(leo, epoch + t));
    if (environment.illumination === 1) {
      lit += 1;
      for (const array of environment.arrays) near(array.surface.sunIncidenceCos, 1, 1e-9);
      near(environment.generatedW, 2 * 0.4 * 0.28 * environment.solarFluxWm2, 1e-6);
    } else if (environment.illumination === 0) {
      dark += 1;
      assert.equal(environment.generatedW, 0);
    }
  }
  assert.ok(lit > 0 && dark > 0, "the LEO orbit should see both sun and eclipse");
});

test("battery discharges in eclipse, recharges in sunlight and stays bounded", () => {
  const bus = createDefaultBus();
  const propagator = new BusPropagator({ orbit: leo, propagator: "twoBody", bus }, epoch, 30);
  const samples = propagator.sample(epoch, epoch + 4 * orbitalPeriod(leo.semiMajorAxisM), 400);
  let sawDischarge = false, sawCharge = false;
  for (const sample of samples) {
    assert.ok(sample.stateOfCharge >= 0 && sample.stateOfCharge <= 1);
    if (sample.environment.illumination === 0) { assert.ok(sample.batteryPowerW < 0); sawDischarge = true; }
    if (sample.environment.illumination === 1 && sample.stateOfCharge < 1) { assert.ok(sample.batteryPowerW > 0); sawCharge = true; }
  }
  assert.ok(sawDischarge && sawCharge);
});

test("a chart that moves with the clock keeps its points, and they are what a fresh look gives", () => {
  const make = () => new BusPropagator({ orbit: leo, bus: createDefaultBus() }, epoch, 30), moving = make(), span = 2 * orbitalPeriod(leo.semiMajorAxisM);
  const before = moving.track("chart", epoch + 100, epoch + 100 + span, 2000);
  moving.track("other", epoch, epoch + 1000, 10);
  const after = moving.track("chart", epoch + 171, epoch + 171 + span, 2000), had = new Set(before);
  assert.ok(after.filter(point => had.has(point)).length > after.length - 8, "nearly all of them kept");
  const fresh = make();
  for (const point of after) assert.deepEqual(point, fresh.readoutAt(point.timeUnixS));
  assert.equal(after[0]!.timeUnixS, epoch + 171); assert.equal(after.at(-1)!.timeUnixS, epoch + 171 + span);
  for (let k = 1; k < after.length; k += 1) assert.ok(after[k]!.timeUnixS > after[k - 1]!.timeUnixS && after[k]!.timeUnixS - after[k - 1]!.timeUnixS <= 30 + 1e-6);
  assert.ok(moving.track("chart", epoch, epoch + 10 * span, 200).length <= 200);
});

test("state is independent of query order", () => {
  const bus = createDefaultBus();
  const forward = new BusPropagator({ orbit: leo, bus }, epoch, 30);
  forward.stateAt(epoch + 5000);
  const a = forward.stateAt(epoch + 12345.5)!;
  const direct = new BusPropagator({ orbit: leo, bus }, epoch, 30).stateAt(epoch + 12345.5)!;
  assert.deepEqual(a, direct);
  assert.equal(forward.stateAt(epoch - 1), null);
});

test("bus temperature relaxes to the radiator equilibrium with a sun-free radiator", () => {
  // Yaw steering keeps the +Y radiator edge-on to the Sun and Earth; with a full
  // battery, dissipation equals the load, so T⁴ → load / (εσA).
  const base = createDefaultBus();
  const bus: SatelliteBus = { ...base, power: { ...base.power, initialStateOfCharge: 1, batteryCapacityWh: 1e6 } };
  const geo: OrbitalElements = { ...leo, semiMajorAxisM: 42164000, inclinationRad: 0 };
  const propagator = new BusPropagator({ orbit: geo, bus }, epoch, 60);
  const state = propagator.readoutAt(epoch + 5 * 86400)!;
  const expected = (bus.power.loadW / (0.85 * STEFAN_BOLTZMANN * 0.5)) ** 0.25;
  near(state.busTemperatureK, expected, 0.5);
});

test("bus survives mission JSON round trip and validation rejects bad input", () => {
  const mission = createDefaultMission(epoch);
  const restored = parseMission(serializeMission(mission));
  assert.deepEqual(restored.satellites[0]!.bus, mission.satellites[0]!.bus);
  const bus = createDefaultBus();
  assert.throws(() => validateBus({ ...bus, power: { ...bus.power, initialStateOfCharge: 1.5 } }));
  assert.throws(() => validateBus({ ...bus, attitude: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [0, 0, 2], secondaryTarget: "sun" } }));
  const axis: Vector3 = [0, 0, 1];
  assert.throws(() => validateBus({ ...bus, solarArrays: [{ ...bus.solarArrays[0]!, axisBody: axis }] }));
});

test("az/el offset yaws about +Z then pitches about the rotated +Y", async () => {
  const { satelliteBodyAxes } = await import("../../src/core/spacecraft/attitude.ts");
  const attitude: AttitudeProfile = { mode: "inertial", quaternion: [0, 0, 0, 1] };
  const state = propagateTwoBody(leo, epoch);
  const axes = satelliteBodyAxes({ attitude, attitudeOffset: { azimuthRad: Math.PI / 2, elevationRad: Math.PI / 6 } }, state);
  // Yaw 90°: +X → +Y. Pitch 30° about the new Y (= old −X): X tilts toward −Z.
  near(axes.x[0], 0, 1e-12); near(axes.x[1], Math.cos(Math.PI / 6), 1e-12); near(axes.x[2], -0.5, 1e-12);
  near(axes.y[0], -1, 1e-12);
  near(dot(axes.x, axes.z), 0, 1e-12);
  assert.throws(() => validateBus({ ...createDefaultBus(), attitudeOffset: { azimuthRad: 0, elevationRad: 2 } }));
});
