import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 as MU } from "../../src/core/constants.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import {
  edelbaumDeltaV, impulsiveReachableDomain, lowThrustReachableDomain, reachableSurfaceTriangles, singleImpulseRadiusRange,
} from "../../src/core/maneuvers/reachability.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";

const d = (deg: number): number => deg * Math.PI / 180;
const circular: OrbitalElements = { semiMajorAxisM: 7e6, eccentricity: 0, inclinationRad: d(30), raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: 0 };

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

test("zero budget reaches only the orbit itself", () => {
  const s = propagateTwoBody(circular, 0);
  const u: Vector3 = [-0.6, 0.8 * Math.cos(d(30)), 0.8 * Math.sin(d(30))]; // in-plane direction
  const range = singleImpulseRadiusRange(s.positionM, s.velocityMps, u, 0)!;
  // only the tangential sample of a zero-radius circle exists: both ends equal r0
  close(range[0], 7e6, 1);
  close(range[1], 7e6, 1);
});

test("farthest reach opposite the impulse point is the Hohmann apoapsis", () => {
  const s = propagateTwoBody(circular, 0);
  const dv = 200;
  const v0 = Math.sqrt(MU / 7e6);
  const a = 1 / (2 / 7e6 - (v0 + dv) ** 2 / MU);
  const theta = Math.PI - 1e-4;
  const rHat: Vector3 = [1, 0, 0];
  const tHat: Vector3 = [0, Math.cos(d(30)), Math.sin(d(30))];
  const u = rHat.map((x, k) => Math.cos(theta) * x + Math.sin(theta) * tHat[k]!) as unknown as Vector3;
  const range = singleImpulseRadiusRange(s.positionM, s.velocityMps, u, dv, MU, 96)!;
  close(range[1], 2 * a - 7e6, 7e6 * 2e-4);
  // and the closest is the Hohmann-down periapsis
  const aDown = 1 / (2 / 7e6 - (v0 - dv) ** 2 / MU);
  close(range[0], 2 * aDown - 7e6, 7e6 * 2e-4);
});

test("impulsive domain is a shell around the orbit that grows with budget", () => {
  const small = impulsiveReachableDomain(circular, 50, { lambdaCount: 24, betaCount: 9, impulsePoints: 24 });
  const large = impulsiveReachableDomain(circular, 300, { lambdaCount: 24, betaCount: 9, impulsePoints: 24 });
  const mid = 4 * 24; // beta = 0 row
  for (let l = 0; l < 24; l++) {
    assert.ok(small.innerM[mid + l]! < 7e6 && small.outerM[mid + l]! > 7e6);
    assert.ok(large.outerM[mid + l]! > small.outerM[mid + l]!);
    assert.ok(large.innerM[mid + l]! < small.innerM[mid + l]!);
  }
  assert.ok(large.betaMaxRad > small.betaMaxRad);
  assert.ok(reachableSurfaceTriangles(large, "outer").length > 0);
});

test("Edelbaum: coplanar is |v0 - v1|, pure plane change is 2 v sin(pi di / 4)", () => {
  close(edelbaumDeltaV(7.5e3, 3.1e3, 0), 4.4e3, 1e-9);
  close(edelbaumDeltaV(7.5e3, 7.5e3, d(10)), 2 * 7.5e3 * Math.sin(Math.PI * d(10) / 4), 1e-9);
});

test("low-thrust domain radius band matches the coplanar Edelbaum limits", () => {
  const dv = 500;
  const dom = lowThrustReachableDomain(circular, dv, { lambdaCount: 8, betaCount: 5 });
  const v0 = Math.sqrt(MU / 7e6);
  const row = 2 * 8; // beta = 0
  close(dom.outerM[row]!, MU / (v0 - dv) ** 2, 1);
  close(dom.innerM[row]!, MU / (v0 + dv) ** 2, 1);
  close(dom.betaMaxRad, (4 / Math.PI) * Math.asin(dv / (2 * v0)), 1e-3);
  assert.ok(Number.isNaN(dom.outerM[0]!) || dom.outerM[0]! < dom.outerM[row]!);
});
