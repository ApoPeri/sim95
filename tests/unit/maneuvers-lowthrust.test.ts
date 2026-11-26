import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 as MU } from "../../src/core/constants.ts";
import {
  hyp2f1, lawADeltaV, lawBDeltaV, lowThrustAccelerationRtn, propagateLowThrustTransfer,
  propagateMeanElementsJ2, solveLowThrustTransfer,
} from "../../src/core/maneuvers/maneuvers-lowthrust.ts";
import { propagateJ2 } from "../../src/core/propagation/orbit.ts";
import type { OrbitalElements } from "../../src/core/types.ts";

const d = (deg: number): number => deg * Math.PI / 180;
const el = (a: number, e: number, i: number, O: number, w: number, M: number): OrbitalElements => ({
  semiMajorAxisM: a, eccentricity: e, inclinationRad: d(i), raanRad: d(O), argumentOfPeriapsisRad: d(w), meanAnomalyRad: d(M), epochUnixS: 0,
});

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

// Reference values from the Python closed_form.best_transfer (j2_lowthrust_analytical).
const CASES = [
  {
    name: "LEO e~0.04", f: 1e-4, days: 60, x0: el(6.98e6, 0.030, 59.8, 0, 40, 0), xt: el(7.0e6, 0.05, 60, 2, 55, 120),
    dv: 260.5158730797957, branch: -4, revs: { B: 176, C: 43, A: 59, E: 532, C3: 31, A3: 40 },
    coastS: 3151467.8103082944, apse: 0.24309379961989955,
  },
  {
    name: "e~0.15, i~98", f: 1e-4, days: 120, x0: el(7.95e6, 0.13, 97.8, 10, 200, 30), xt: el(8.0e6, 0.15, 98.0, 13, 230, 300),
    dv: 675.5368050635269, branch: 16, revs: { B: 141, C: 93, A: 7, E: 1146, C3: 40, A3: 39 },
    coastS: 8102417.601322178, apse: 0.6253552568637533,
  },
  {
    name: "e~0.3, i~45", f: 2e-4, days: 90, x0: el(9.4e6, 0.28, 45.3, 100, 10, 0), xt: el(9.5e6, 0.30, 45.0, 96, 350, 200),
    dv: 721.6017970443044, branch: 10, revs: { B: 58, C: 8, A: 8, E: 726, C3: 35, A3: 15 },
    coastS: 6648258.423749641, apse: -0.36899638227022624,
  },
];

test("hypergeometric series matches elementary closed forms", () => {
  for (const z of [0, 0.1, 0.5, 0.9]) {
    close(hyp2f1(1, 1, 2, z), z === 0 ? 1 : -Math.log(1 - z) / z, 1e-13);
    const x = Math.sqrt(z);
    close(hyp2f1(0.5, 0.5, 1.5, z), z === 0 ? 1 : Math.asin(x) / x, 1e-13);
  }
  assert.ok(Number.isNaN(hyp2f1(1, 1, 2, 1)));
});

test("closed-form law delta-Vs reduce to circular-orbit results", () => {
  close(lawADeltaV(7e6, 0, 7.1e6), Math.sqrt(MU / 7e6) - Math.sqrt(MU / 7.1e6), 1e-9);
  // Law B: dV = (2/3) v asin-difference
  close(lawBDeltaV(7e6, 0, 0.1), 2 / 3 * Math.sqrt(MU / 7e6) * Math.asin(0.1), 1e-9);
});

test("steering laws point where documented", () => {
  assert.deepEqual(lowThrustAccelerationRtn("A", -1, 2, 1, 0), [0, -2, 0]);
  const b = lowThrustAccelerationRtn("B", 1, 1, Math.PI / 2, 0);
  close(b[0], 1, 1e-15);
  close(b[1], 0, 1e-15);
  assert.deepEqual(lowThrustAccelerationRtn("C", 1, 1, 0, 0), [0, 0, 1]);
  assert.deepEqual(lowThrustAccelerationRtn("C", 1, 1, Math.PI, 0), [0, 0, -1]);
});

for (const c of CASES) {
  test(`closed-form transfer reproduces the Python reference: ${c.name}`, () => {
    const tr = solveLowThrustTransfer(c.x0, c.xt, { arrivalUnixS: c.days * 86400, maxAccelerationMps2: c.f });
    assert.ok(tr);
    close(tr.deltaVMps, c.dv, 1e-6);
    assert.equal(tr.branch, c.branch);
    assert.deepEqual(tr.revolutions, c.revs);
    close(tr.drift.coastS, c.coastS, 1e-3);
    close(tr.drift.apseRotationRad, c.apse, 1e-9);
    for (const r of tr.modelResidualRad) assert.ok(Math.abs(r) < 1e-5);
    for (const a of Object.values(tr.arcAccelerationMps2)) assert.ok(a! <= c.f * (1 + 1e-12));
    // schedule is contiguous and fills the window
    const last = tr.segments.at(-1)!;
    close(last.startUnixS + last.durationS, tr.arrivalUnixS, 1e-6);
    tr.segments.forEach((s) => assert.ok(s.durationS >= 0));
  });
}

test("numerically flying the schedule (non-averaged Gauss + J2) reaches the target", () => {
  const c = CASES[0]!;
  const tr = solveLowThrustTransfer(c.x0, c.xt, { arrivalUnixS: c.days * 86400, maxAccelerationMps2: c.f })!;
  const [xf] = propagateLowThrustTransfer(tr, [tr.arrivalUnixS], 30);
  const target = propagateMeanElementsJ2(c.xt, tr.arrivalUnixS);
  const p = propagateJ2(xf!, tr.arrivalUnixS).positionM;
  const q = propagateJ2(target, tr.arrivalUnixS).positionM;
  const missM = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  assert.ok(missM < 200, `miss ${missM} m`); // reference: 0.04 km
  close(xf!.semiMajorAxisM, c.xt.semiMajorAxisM, 1);
  close(xf!.eccentricity, c.xt.eccentricity, 1e-6);
  close(xf!.inclinationRad, c.xt.inclinationRad, 1e-6);
});

test("returns null when the acceleration is too low for the window", () => {
  const c = CASES[0]!;
  assert.equal(solveLowThrustTransfer(c.x0, c.xt, { arrivalUnixS: c.days * 86400, maxAccelerationMps2: 1e-6 }), null);
});

test("rejects invalid inputs", () => {
  const c = CASES[0]!;
  assert.throws(() => solveLowThrustTransfer(c.x0, c.xt, { arrivalUnixS: -1, maxAccelerationMps2: 1e-4 }), RangeError);
  assert.throws(() => solveLowThrustTransfer({ ...c.x0, eccentricity: 0 }, c.xt, { arrivalUnixS: 1e6, maxAccelerationMps2: 1e-4 }), RangeError);
  assert.throws(() => solveLowThrustTransfer({ ...c.x0, inclinationRad: 0 }, c.xt, { arrivalUnixS: 1e6, maxAccelerationMps2: 1e-4 }), RangeError);
});
