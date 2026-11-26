import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cr3bpDerivative, cr3bpToEci, EARTH_MOON_MU, earthMoonFrame, earthMoonRotatingToEci, eciToCr3bp, eciToEarthMoonRotating,
  jacobiConstant, LAGRANGE_POINT_NAMES, lagrangePoints, lagrangePointsEci, propagateCr3bp, type Cr3bpState,
} from "../../src/core/environment/cr3bp.ts";
import { moonStateEci } from "../../src/core/environment/moon.ts";
import type { CartesianState, Vector3 } from "../../src/core/types.ts";

const EPOCH = 946728000 + 9000 * 86400;
const norm = (a: Vector3): number => Math.hypot(a[0], a[1], a[2]);
const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

test("Earth–Moon mass ratio matches the published value", () => {
  assert.ok(Math.abs(EARTH_MOON_MU - 0.0121506) < 2e-6, `${EARTH_MOON_MU}`);
});

test("collinear Lagrange points match published values and all five are equilibria", () => {
  // Published for μ = 0.012150585 (e.g. Koon, Lo, Marsden & Ross 2011, Table 2.1 class values).
  const points = lagrangePoints(0.012150585);
  assert.ok(Math.abs(points.L1[0] - 0.836915) < 1e-5, `L1 ${points.L1[0]}`);
  assert.ok(Math.abs(points.L2[0] - 1.155682) < 1e-5, `L2 ${points.L2[0]}`);
  assert.ok(Math.abs(points.L3[0] + 1.005063) < 1e-5, `L3 ${points.L3[0]}`);
  const f = cr3bpDerivative(0.012150585);
  const out = new Float64Array(6);
  for (const name of LAGRANGE_POINT_NAMES) {
    f(0, Float64Array.from([...points[name], 0, 0, 0]), out);
    assert.ok(Math.hypot(out[3]!, out[4]!, out[5]!) < 1e-12, `${name} acceleration ${[...out]}`);
  }
});

test("CR3BP integration conserves the Jacobi constant", () => {
  // A distant prograde orbit around the Moon, integrated for about two months.
  const initial: Cr3bpState = [1 - EARTH_MOON_MU + 0.1, 0, 0.02, 0, 0.35, 0];
  const c0 = jacobiConstant(initial);
  const { samples, collided } = propagateCr3bp(initial, 15);
  assert.equal(collided, false);
  let worst = 0;
  for (const sample of samples) worst = Math.max(worst, Math.abs(jacobiConstant(sample.state) - c0));
  assert.ok(worst < 1e-9, `Jacobi drift ${worst}`);
  // Integrating back returns to the start.
  const end = samples.at(-1)!;
  assert.equal(end.t, 15);
  const back = propagateCr3bp(end.state, -15).samples.at(-1)!.state;
  assert.ok(Math.hypot(...back.map((x, i) => x - initial[i]!)) < 1e-7);
});

test("a body placed at L4 stays there", () => {
  const { L4 } = lagrangePoints();
  const { samples } = propagateCr3bp([...L4, 0, 0, 0], 20);
  const end = samples.at(-1)!.state;
  assert.ok(Math.hypot(end[0] - L4[0], end[1] - L4[1], end[2]) < 1e-8);
});

test("collisions with a primary stop the integration", () => {
  const { collided } = propagateCr3bp([1 - EARTH_MOON_MU + 0.02, 0, 0, 0, 0, 0], 5);
  assert.equal(collided, true);
});

test("the instantaneous rotating frame puts Earth and Moon on the x axis", () => {
  const frame = earthMoonFrame(EPOCH);
  assert.ok(Math.abs(norm(frame.xAxis) - 1) < 1e-14 && Math.abs(norm(frame.yAxis) - 1) < 1e-14);
  // Mean motion 2.66e-6 rad/s; the instantaneous rate varies roughly ±12% with lunar eccentricity.
  assert.ok(frame.omegaRadS > 2.2e-6 && frame.omegaRadS < 3.3e-6, `omega ${frame.omegaRadS}`);
  const moon = moonStateEci(EPOCH);
  const rotMoon = eciToEarthMoonRotating(moon);
  assert.ok(Math.abs(rotMoon.positionM[0] - (1 - EARTH_MOON_MU) * frame.distanceM) < 1e-3);
  assert.ok(Math.abs(rotMoon.positionM[1]) < 1e-3 && Math.abs(rotMoon.positionM[2]) < 1e-3);
  // Only the radial (eccentric) motion of the Moon remains in the rotating frame.
  assert.ok(Math.abs(rotMoon.velocityMps[1]) < 1e-6 && Math.abs(rotMoon.velocityMps[2]) < 1e-6);
  const earth: CartesianState<"ECI"> = { frame: "ECI", timeUnixS: EPOCH, positionM: [0, 0, 0], velocityMps: [0, 0, 0] };
  const rotEarth = eciToCr3bp(earth);
  assert.ok(Math.abs(rotEarth[0] + EARTH_MOON_MU) < 1e-12 && Math.abs(rotEarth[1]) < 1e-12);
});

test("ECI ↔ rotating ↔ CR3BP conversions round-trip", () => {
  const state: CartesianState<"ECI"> = { frame: "ECI", timeUnixS: EPOCH, positionM: [1.2e8, -2.3e8, 4.1e7], velocityMps: [512, 801, -97] };
  const back = earthMoonRotatingToEci(eciToEarthMoonRotating(state), EPOCH);
  assert.ok(norm(sub(back.positionM, state.positionM)) < 1e-6);
  assert.ok(norm(sub(back.velocityMps, state.velocityMps)) < 1e-9);
  const viaCr3bp = cr3bpToEci(eciToCr3bp(state), EPOCH);
  assert.ok(norm(sub(viaCr3bp.positionM, state.positionM)) < 1e-6);
  assert.ok(norm(sub(viaCr3bp.velocityMps, state.velocityMps)) < 1e-9);
});

test("Lagrange points in ECI sit where expected relative to Earth and Moon", () => {
  const points = lagrangePointsEci(EPOCH);
  const moon = moonStateEci(EPOCH).positionM;
  const d = norm(moon);
  // L1 and L2 straddle the Moon at roughly 58 000 and 64 000 km.
  assert.ok(Math.abs(norm(sub(points.L1, moon)) - 0.1509 * d) < 0.001 * d);
  assert.ok(Math.abs(norm(sub(points.L2, moon)) - 0.1678 * d) < 0.001 * d);
  // L4 and L5 form equilateral triangles with Earth and Moon.
  for (const p of [points.L4, points.L5]) {
    assert.ok(Math.abs(norm(sub(p, moon)) - d) < 1e-6 * d);
    assert.ok(Math.abs(norm(sub(p, earthMoonFrame(EPOCH).originM)) - norm(sub(p, [0, 0, 0]))) < 0.02 * d);
  }
});
