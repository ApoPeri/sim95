import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { customPointingToward, mountedSensors, sensorBasis } from "../../src/core/sensors/sensors.ts";
import { createDefaultBus } from "../../src/core/spacecraft/bus.ts";
import { moonStateEci } from "../../src/core/environment/moon.ts";
import type { Sensor, Vector3 } from "../../src/core/types.ts";

const epoch = 1_700_000_000;
const sensor: Sensor = { id: "s", name: "S", geometry: { shape: "cone", halfAngleRad: 10 * DEG_TO_RAD }, pointing: { mode: "nadir" } };
const state = propagateTwoBody({ semiMajorAxisM: 7_000_000, eccentricity: 0.01, inclinationRad: 1, raanRad: 0.3, argumentOfPeriapsisRad: 0.2, meanAnomalyRad: 2, epochUnixS: epoch }, epoch + 600);
const unitOf = (v: Vector3): Vector3 => { const n = Math.hypot(...v); return [v[0] / n, v[1] / n, v[2] / n]; };
const directions: Vector3[] = ([[0.3, -0.2, -0.9], [-1, 0.1, 0.2], [0.05, 0.9, -0.4], [0, 0, 1]] as Vector3[]).map(unitOf);
const close = (a: Vector3, b: Vector3, what: string): void => assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-9, `${what}: ${a} vs ${b}`);

test("customPointingToward aims the boresight along the asked direction", () => {
  for (const direction of directions) {
    const pointing = customPointingToward(sensor, state, direction);
    close(sensorBasis({ ...sensor, pointing }, state).z, direction, "plain");
  }
});

test("customPointingToward aims a body-mounted sensor through its attitude offset", () => {
  const bus = { ...createDefaultBus(), attitudeOffset: { azimuthRad: 0.7, elevationRad: -0.4 } };
  for (const direction of directions) {
    const [mounted] = mountedSensors({ sensors: [sensor], bus });
    const pointing = customPointingToward(mounted!, state, direction);
    const [aimed] = mountedSensors({ sensors: [{ ...sensor, pointing }], bus });
    close(sensorBasis(aimed!, state).z, direction, "mounted");
  }
});

test("customPointingToward works about the Moon for a lunar sensor", () => {
  const moon = moonStateEci(state.timeUnixS);
  const lunarState = { ...state, positionM: [moon.positionM[0] + 1_900_000, moon.positionM[1], moon.positionM[2]] as Vector3, velocityMps: [moon.velocityMps[0], moon.velocityMps[1] + 1600, moon.velocityMps[2] + 100] as Vector3 };
  const [lunar] = mountedSensors({ sensors: [sensor], centralBody: "moon" });
  for (const direction of directions) {
    const pointing = customPointingToward(lunar!, lunarState, direction);
    close(sensorBasis({ ...lunar!, pointing }, lunarState).z, direction, "lunar");
  }
});
