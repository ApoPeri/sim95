import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 as MU, TAU } from "../../src/core/constants.ts";
import {
  applyImpulse, coplanarApsisTransfer, lambertTransfer, planeChangeManeuver, searchLambertTransfer, solveLambert,
} from "../../src/core/maneuvers/maneuvers-impulsive.ts";
import { elementsFromState, propagateJ2, propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";

const d = (deg: number): number => deg * Math.PI / 180;
const el = (a: number, e: number, i: number, O: number, w: number, M: number, epochUnixS = 0): OrbitalElements => ({
  semiMajorAxisM: a, eccentricity: e, inclinationRad: d(i), raanRad: d(O), argumentOfPeriapsisRad: d(w), meanAnomalyRad: d(M), epochUnixS,
});

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

function angleClose(actual: number, expected: number, tolerance: number): void {
  const diff = ((actual - expected) % TAU + TAU + Math.PI) % TAU - Math.PI;
  assert.ok(Math.abs(diff) <= tolerance, `${actual} != ${expected} (mod 2pi) ± ${tolerance}`);
}

function vecClose(a: Vector3, b: Vector3, tolerance: number): void {
  a.forEach((v, k) => close(v, b[k]!, tolerance));
}

test("elementsFromState inverts two-body propagation", () => {
  for (const orbit of [el(7.2e6, 0.1, 51.6, 30, 80, 200), el(2.6e7, 0.72, 63.4, 300, 270, 10), el(4.2e7, 0.2, 150, 10, 5, 359)]) {
    const back = elementsFromState(propagateTwoBody(orbit, 0));
    close(back.semiMajorAxisM, orbit.semiMajorAxisM, 1e-6 * orbit.semiMajorAxisM * 1e-3);
    close(back.eccentricity, orbit.eccentricity, 1e-12);
    close(back.inclinationRad, orbit.inclinationRad, 1e-12);
    angleClose(back.raanRad, orbit.raanRad, 1e-11);
    angleClose(back.argumentOfPeriapsisRad, orbit.argumentOfPeriapsisRad, 1e-9);
    angleClose(back.meanAnomalyRad, orbit.meanAnomalyRad, 1e-9);
  }
});

test("applyImpulse: transverse burn at periapsis raises apoapsis only", () => {
  const orbit = el(7e6, 0, 28.5, 0, 0, 0);
  const v = Math.sqrt(MU / 7e6);
  const after = applyImpulse(orbit, 0, [0, 100, 0], { propagator: "twoBody" });
  const ra = after.semiMajorAxisM * (1 + after.eccentricity);
  const rp = after.semiMajorAxisM * (1 - after.eccentricity);
  close(rp, 7e6, 1e-3);
  close(after.semiMajorAxisM, 1 / (2 / 7e6 - (v + 100) ** 2 / MU), 1e-3);
  assert.ok(ra > 7e6);
  close(after.inclinationRad, orbit.inclinationRad, 1e-12);
});

test("coplanar apsis transfer between circles is Hohmann", () => {
  const r1 = 7e6;
  const r2 = 4.2164e7;
  const res = coplanarApsisTransfer(el(r1, 0, 0, 0, 0, 0), el(r2, 0, 0, 0, 0, 0));
  const at = (r1 + r2) / 2;
  const dv1 = Math.sqrt(MU * (2 / r1 - 1 / at)) - Math.sqrt(MU / r1);
  const dv2 = Math.sqrt(MU / r2) - Math.sqrt(MU * (2 / r2 - 1 / at));
  close(res.totalDeltaVMps, dv1 + dv2, 1e-6);
  close(res.transferTimeS, Math.PI * Math.sqrt(at ** 3 / MU), 1e-6);
});

test("coplanar apsis transfer lands exactly on a rotated target ellipse", () => {
  const from = el(7.5e6, 0.05, 40, 20, 30, 100, 1000);
  const to = el(1.1e7, 0.25, 40, 20, 95, 0, 1000);
  const res = coplanarApsisTransfer(from, to);
  // Fly it: transfer orbit -> arrival -> burn -> compare shape and apse line
  const final = applyImpulse(res.transferOrbit, res.arrivalBurn.timeUnixS, res.arrivalBurn.deltaVRtnMps, { propagator: "twoBody" });
  close(final.semiMajorAxisM, to.semiMajorAxisM, 1e-3);
  close(final.eccentricity, to.eccentricity, 1e-10);
  close(final.inclinationRad, to.inclinationRad, 1e-10);
  angleClose(final.argumentOfPeriapsisRad, to.argumentOfPeriapsisRad, 1e-9);
  // transfer is cheaper than or equal to every other candidate (sanity: positive and finite)
  assert.ok(res.totalDeltaVMps > 0 && Number.isFinite(res.totalDeltaVMps));
  assert.throws(() => coplanarApsisTransfer(from, { ...to, inclinationRad: d(41) }), RangeError);
});

test("plane change keeps the shape and reaches the target plane", () => {
  const from = el(9e6, 0.2, 50, 10, 60, 0);
  const res = planeChangeManeuver(from, d(55), d(18));
  close(res.resultingOrbit.inclinationRad, d(55), 1e-10);
  angleClose(res.resultingOrbit.raanRad, d(18), 1e-10);
  close(res.resultingOrbit.semiMajorAxisM, from.semiMajorAxisM, 1e-3);
  close(res.resultingOrbit.eccentricity, from.eccentricity, 1e-10);
  const r = from.semiMajorAxisM * (1 - 0.04) / (1 + 0.2 * Math.cos(res.trueAnomalyRad));
  const vt = Math.sqrt(MU * from.semiMajorAxisM * (1 - 0.04)) / r;
  close(res.burn.magnitudeMps, 2 * vt * Math.sin(res.planeRotationRad / 2), 1e-6);
  close(res.burn.deltaVRtnMps[0], 0, 1e-9);
});

test("Lambert solver matches Curtis example 5.2", () => {
  const { v1Mps, v2Mps } = solveLambert([5000e3, 10000e3, 2100e3], [-14600e3, 2500e3, 7000e3], 3600);
  vecClose(v1Mps, [-5992.5, 1925.4, 3245.6], 0.5);
  vecClose(v2Mps, [-3312.5, -4196.6, -385.29], 0.5);
});

test("Lambert rendezvous between ellipses matches the target state at arrival", () => {
  const chaser = el(7.0e6, 0.02, 51.6, 0, 10, 0);
  const target = el(7.4e6, 0.08, 53, 4, 120, 200);
  const tArr = 3000;
  const res = lambertTransfer(chaser, target, 0, tArr, { propagator: "twoBody" });
  const coast = propagateTwoBody(res.transferOrbit, tArr);
  const tgt = propagateTwoBody(target, tArr);
  vecClose(coast.positionM, tgt.positionM, 1e-2);
  vecClose(coast.velocityMps.map((v, k) => v + res.arrivalBurn.deltaVEciMps[k]!) as unknown as Vector3, tgt.velocityMps, 1e-5);
  close(res.totalDeltaVMps, res.departureBurn.magnitudeMps + res.arrivalBurn.magnitudeMps, 1e-12);
  // J2 endpoints: the burns are built against J2 states
  const j2 = lambertTransfer(chaser, target, 0, tArr);
  const start = propagateJ2(chaser, 0);
  vecClose(propagateTwoBody(j2.transferOrbit, 0).positionM, start.positionM, 1e-3);
});

test("Lambert search finds a cheaper transfer than an arbitrary grid point", () => {
  const chaser = el(7.0e6, 0.01, 30, 0, 0, 0);
  const target = el(7.3e6, 0.03, 30, 0, 45, 90);
  const best = searchLambertTransfer(chaser, target, {
    departureStartUnixS: 0, departureEndUnixS: 6000, minTimeOfFlightS: 1500, maxTimeOfFlightS: 5000,
    departureSteps: 20, timeOfFlightSteps: 20, propagator: "twoBody",
  });
  assert.ok(best);
  const arbitrary = lambertTransfer(chaser, target, 0, 1500, { propagator: "twoBody" });
  assert.ok(best.totalDeltaVMps <= arbitrary.totalDeltaVMps);
});
