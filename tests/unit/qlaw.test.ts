import assert from "node:assert/strict";
import { test } from "node:test";
import { solarIlluminationFraction } from "../../src/core/environment/eclipse.ts";
import { moonPositionEciM } from "../../src/core/environment/moon.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { ManeuverTimeline, typicalLunarTransferDeltaV, validateManeuvers } from "../../src/core/maneuvers/propulsion.ts";
import {
  flyQLawSchedule, qLawElementsAt, qLawMassAt, qLawThrustIntervals, solveQLaw, EARTH_QLAW_BODY,
} from "../../src/core/maneuvers/maneuvers-qlaw.ts";
import {
  averagedLawRates, averagedRatesA, averagedRatesB, averagedRatesC, averagedRatesD, averagedRatesE, gaussRates,
  QLAW_STEERING_LAWS, secularJ2Rates, steeringAccelerationRtn, sunlitWindows, trueFromEccentric, windowedLawRates,
} from "../../src/core/maneuvers/qlaw-averages.ts";
import { lunarPhasingTarget, MOON_SOI_RADIUS_M, solveLunarArrival, stateFromElements } from "../../src/core/maneuvers/qlaw-lunar.ts";
import type { Maneuver, OrbitalElements } from "../../src/core/types.ts";

const MU = 3.986004418e14;
const d = (deg: number): number => deg * Math.PI / 180;
const T0 = Date.UTC(2026, 2, 1) / 1000;
const el = (a: number, e: number, i: number, O: number, w: number, M = 0): OrbitalElements => ({
  semiMajorAxisM: a, eccentricity: e, inclinationRad: d(i), raanRad: d(O), argumentOfPeriapsisRad: d(w), meanAnomalyRad: d(M), epochUnixS: T0,
});

function relClose(actual: number, expected: number, rel: number, abs = 0): void {
  assert.ok(Math.abs(actual - expected) <= rel * Math.abs(expected) + abs, `${actual} != ${expected} (rel ${rel}, abs ${abs})`);
}

// Reference values from the j2_lowthrust_analytical Python code: averages.py rates_A/B/C/D and
// j2_rates, solver.py rates_E (run with its own virtualenv).
const REFERENCE = [
  { a: 7.0e6, e: 0.05, i: 1.0, w: 0.7, f: 1e-4, A: [0.1852953923229908, -9.926538874445937e-10], B: [0, 1.9853077748891872e-08], C: [8.461179749940124e-09, 4.945117412084847e-11, -2.6718583405381306e-11], D: [4.162942678050481e-11, 1.0046693613800791e-08, -5.428251725887281e-09], E: [-3.9706155497783745e-07, 3.98552711513801e-07], J2: [-7.892133657824922e-07, 3.3569025238853933e-07, 0.001077917002798943] },
  { a: 2.4e7, e: 0.7, i: 0.5, w: 2.5, f: 2e-4, A: [1.682259750098409, -3.6799432033402694e-08], B: [0, 5.257061719057528e-08], C: [6.1699683615033e-08, -7.75119877167232e-08, 6.802316875765705e-08], D: [-4.3551273849748424e-08, 1.0393002991281692e-07, -9.120718190823294e-08], E: [-7.510088170082184e-08, 1.5669178071852059e-07], J2: [-6.571051125646904e-08, 1.0672763275987674e-07, 0.00016984064322059442] },
  { a: 9.4e6, e: 0.3, i: 0.8, w: 4.0, f: 1e-4, A: [0.27540611845160695, -6.592167728894848e-09], B: [0, 2.1973892429649496e-08], C: [1.0585633214728677e-08, 2.5597571234327018e-09, -1.7833999621947636e-09], D: [1.811724229817236e-09, 1.5130377874102626e-08, -1.05414357798452e-08], E: [-7.324630809883166e-08, 8.36934635971951e-08], J2: [-4.3575891413124676e-07, 4.462627404949493e-07, 0.0006928870092622897] },
  { a: 4.2164e7, e: 0.01, i: 0.1, w: 5.5, f: 5e-4, A: [13.71267248252086, -2.439167147777878e-09], B: [0, 2.439167147777878e-07], C: [1.0353704468178147e-07, -2.0740707610074928e-10, 2.06370904628382e-10], D: [-2.0706166208040062e-11, 1.0370971616441783e-06, -1.0319159956339755e-06], E: [-2.439167147777878e-05, 2.4395330441944345e-05], J2: [-2.6967581825975426e-09, 5.353064868391322e-09, 7.29242682637121e-05] },
];

test("closed-form averaged rates reproduce the Python reference", () => {
  for (const c of REFERENCE) {
    const check = (got: readonly number[], want: readonly number[]): void => want.forEach((w, k) => relClose(got[k]!, w, 1e-12, 1e-30));
    check(averagedRatesA(c.a, c.e, c.f, MU), c.A);
    check(averagedRatesB(c.a, c.e, c.f, MU), c.B);
    check(averagedRatesC(c.a, c.e, c.i, c.w, c.f, MU), c.C);
    check(averagedRatesD(c.a, c.e, c.i, c.w, c.f, MU), c.D);
    check(averagedRatesE(c.a, c.e, c.f, MU), c.E);
    check(secularJ2Rates(c.a, c.e, c.i, EARTH_QLAW_BODY), c.J2);
  }
});

test("sunlit-window quadrature over a full revolution equals the closed forms", () => {
  for (const c of REFERENCE) {
    for (const law of QLAW_STEERING_LAWS) {
      const closed = averagedLawRates(law, c.a, c.e, c.i, c.w, c.f, MU);
      const quad = windowedLawRates(law, c.a, c.e, c.i, c.w, c.f, MU, [[0, 2 * Math.PI]]);
      const scale = Math.max(...closed.map(Math.abs));
      closed.forEach((v, k) => assert.ok(Math.abs(quad[k]! - v) <= 1e-11 * scale + 1e-15, `${law} [${k}] ${quad[k]} vs ${v}`));
    }
  }
});

test("partial-window averages match brute-force averaging of the instantaneous Gauss equations", () => {
  // Thrust on only for E in [1.0, 4.0] (a shadowed revolution): average dx/dt over time on a fine M grid.
  const [a, e, i, w, f] = [2.4e7, 0.6, 0.5, 2.5, 2e-4];
  const window: [number, number] = [1.0, 4.0];
  const N = 50000;
  for (const law of QLAW_STEERING_LAWS) {
    const sum = [0, 0, 0, 0, 0, 0];
    for (let k = 0; k < N; k++) {
      const M = (k + 0.5) / N * 2 * Math.PI;
      let E = M;
      for (let it = 0; it < 50; it++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
      if (E < window[0] || E > window[1]) continue;
      const nu = trueFromEccentric(E, e);
      const r = gaussRates(a, e, i, w, nu, steeringAccelerationRtn(law, 1, f, nu, w), MU);
      for (let j = 0; j < 6; j++) sum[j]! += r[j]! / N;
    }
    const quad = windowedLawRates(law, a, e, i, w, f, MU, [window]);
    const scale = Math.max(...sum.map(Math.abs));
    quad.forEach((v, j) => assert.ok(Math.abs(v - sum[j]!) <= 1e-4 * scale, `${law} [${j}] ${v} vs ${sum[j]}`));
  }
});

test("sunlit windows cover exactly the lit part of the orbit", () => {
  const sun: [number, number, number] = [1, 0, 0];
  const windows = sunlitWindows(7e6, 0.01, 0.3, 0, 0, sun, 6378137);
  assert.equal(windows.length, 2);
  const lit = windows.reduce((s, [lo, hi]) => s + hi - lo, 0) / (2 * Math.PI);
  assert.ok(lit > 0.55 && lit < 0.75, `lit fraction ${lit}`);
  assert.deepEqual(sunlitWindows(4.2e7, 0.01, 0.5, 0, 0, [0, 0, 1], 6378137), [[0, 2 * Math.PI]]);
});

const LEO_TARGET = { semiMajorAxisM: 7.4e6, eccentricity: 0.005, inclinationRad: d(52) };

test("Q-law raises a LEO orbit and changes its plane; the osculating re-flight agrees", () => {
  const r = solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { target: LEO_TARGET, startUnixS: T0, maxDurationS: 60 * 86400, thrustN: 0.5, ispS: 1800, initialMassKg: 500 });
  assert.equal(r.status, "converged");
  relClose(r.final.semiMajorAxisM, 7.4e6, 0, 1000);
  relClose(r.final.eccentricity, 0.005, 0, 1e-3);
  relClose(r.final.inclinationRad, d(52), 0, 1e-3);
  // Edelbaum's quasi-circular lower bound for 400 km and 0.4 deg is about 230 m/s.
  assert.ok(r.deltaVMps > 230 && r.deltaVMps < 500, `dV ${r.deltaVMps}`);
  relClose(r.propellantKg, 500 * (1 - Math.exp(-r.deltaVMps / (1800 * 9.80665))), 1e-9);
  // Re-fly the schedule on the instantaneous Gauss equations (verify.py-style check).
  const osc = flyQLawSchedule(r, 30);
  relClose(osc.semiMajorAxisM, r.final.semiMajorAxisM, 0, 5000);
  relClose(osc.eccentricity, r.final.eccentricity, 0, 1e-3);
  relClose(osc.inclinationRad, r.final.inclinationRad, 0, d(0.02));
  // Sampling helpers are continuous at arc boundaries.
  const s = r.segments[10]!;
  relClose(qLawElementsAt(r, s.startUnixS).semiMajorAxisM, s.start.semiMajorAxisM, 1e-12);
  relClose(qLawMassAt(r, s.startUnixS), s.massStartKg, 1e-12);
});

test("Q-law thrusts only in sunlight", () => {
  const r = solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { target: LEO_TARGET, startUnixS: T0, maxDurationS: 60 * 86400, thrustN: 0.5, ispS: 1800, initialMassKg: 500 });
  const intervals = qLawThrustIntervals(r);
  assert.ok(r.thrustTimeS < 0.8 * (r.endUnixS - r.startUnixS));
  let checked = 0;
  for (const iv of intervals.slice(0, 200)) {
    const t = (iv.startUnixS + iv.endUnixS) / 2;
    const at = qLawElementsAt(r, t);
    const [p] = stateFromElements(at, MU);
    assert.ok(solarIlluminationFraction(p, sunPositionEciM(t)) > 0.5, `thrusting in shadow at ${t}`);
    checked++;
  }
  assert.ok(checked > 50);
});

test("Q-law takes a GTO to GEO, with and without eclipses", () => {
  for (const eclipses of [true, false]) {
    const r = solveQLaw(el(24396e3, 0.73, 27, 20, 180), {
      target: { semiMajorAxisM: 42164e3, eccentricity: 0.01, inclinationRad: d(0.5) }, startUnixS: T0, maxDurationS: 300 * 86400,
      thrustN: 1, ispS: 1800, initialMassKg: 2000, eclipses,
    });
    assert.equal(r.status, "converged");
    relClose(r.final.semiMajorAxisM, 42164e3, 0, 1000);
    // Fixed-law guidance costs more than the ~2.3 km/s of an optimal blended transfer.
    assert.ok(r.deltaVMps > 2300 && r.deltaVMps < 4500, `dV ${r.deltaVMps}`);
    assert.ok(r.endUnixS - r.startUnixS < 200 * 86400);
  }
});

test("a higher effectivity cutoff saves propellant and takes longer", () => {
  const run = (effectivity: number) => solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { target: LEO_TARGET, startUnixS: T0, maxDurationS: 90 * 86400, thrustN: 0.5, ispS: 1800, initialMassKg: 500, effectivity });
  const loose = run(0);
  const tight = run(0.4);
  assert.equal(loose.status, "converged");
  assert.equal(tight.status, "converged");
  assert.ok(tight.propellantKg < loose.propellantKg);
  assert.ok(tight.endUnixS > loose.endUnixS);
});

test("Q-law reports running out of propellant and the time limit", () => {
  const base = { target: LEO_TARGET, startUnixS: T0, thrustN: 0.5, ispS: 1800, initialMassKg: 500 };
  assert.equal(solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { ...base, maxDurationS: 2 * 86400 }).status, "timeLimit");
  assert.equal(solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { ...base, maxDurationS: 60 * 86400, dryMassKg: 495 }).status, "propellant");
  assert.throws(() => solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { ...base, maxDurationS: 86400, target: {} }), /at least one element/);
  assert.throws(() => solveQLaw(el(7e6, 0.01, 51.6, 10, 30), { ...base, maxDurationS: 86400, weights: { raan: 1 } }), /no raanRad/);
});

test("phasing target matches the Moon's plane and puts the apoapsis at the Moon's distance", () => {
  const t = T0 + 40 * 86400;
  const target = lunarPhasingTarget(t, el(2.5e8, 0.4, 28, 0, 0, 0));
  const moon = moonPositionEciM(t);
  const ra = target.semiMajorAxisM! * (1 + target.eccentricity!);
  assert.ok(Math.abs(ra - Math.hypot(...moon)) < 0.3 * MOON_SOI_RADIUS_M + 30e6, `apoapsis ${ra}`);
  assert.ok(target.inclinationRad! > d(15) && target.inclinationRad! < d(30));
});

const LUNAR = { semiMajorAxisM: 4000e3, eccentricity: 0.1, inclinationRad: d(90) };

test("low-thrust transfer from GTO reaches a polar lunar orbit", () => {
  const r = solveLunarArrival(el(24396e3, 0.73, 27, 20, 180), {
    startUnixS: T0, maxDurationS: 400 * 86400, thrustN: 1, ispS: 1800, initialMassKg: 1000, dryMassKg: 300, lunarTarget: LUNAR,
  });
  assert.equal(r.status, "arrived");
  assert.ok(r.captureUnixS !== null && r.captureUnixS > r.handoffUnixS && r.captureUnixS < r.endUnixS);
  const f = r.finalLunarElements!;
  relClose(f.semiMajorAxisM, 4000e3, 0, 20e3);
  relClose(f.eccentricity, 0.1, 0, 0.01);
  relClose(f.inclinationRad, d(90), 0, 0.01);
  // The last sample sits in lunar orbit; mass only decreases.
  const k = r.samples.count - 1;
  const m = moonPositionEciM(r.samples.timesUnixS[k]!);
  const s = r.samples.states;
  assert.ok(Math.hypot(s[6 * k]! - m[0], s[6 * k + 1]! - m[1], s[6 * k + 2]! - m[2]) < 6000e3);
  for (let j = 1; j < r.samples.count; j++) assert.ok(r.samples.massKg[j]! <= r.samples.massKg[j - 1]! + 1e-9);
  assert.ok(r.deltaVMps > 3000 && r.deltaVMps < 12000, `dV ${r.deltaVMps}`);
});

// ---------------------------------------------------------------- scenario / timeline
const propulsion = { dryMassKg: 300, propellantMassKg: 700, chemicalIspS: 220, electricThrustN: 1, electricIspS: 1800, electricPowerW: 5000 };

test("qLaw maneuvers validate and fly in the maneuver timeline", () => {
  const qlaw: Maneuver = { id: "q", name: "Raise", kind: "qLaw", startUnixS: T0 + 3600, maxDurationS: 60 * 86400, target: LEO_TARGET };
  const sat = { orbit: el(7e6, 0.01, 51.6, 10, 30), propagator: "j2", propulsion, maneuvers: [qlaw] };
  validateManeuvers(sat);
  const timeline = new ManeuverTimeline(sat);
  const m = timeline.maneuvers[0]!;
  assert.equal(m.status, "planned", m.message);
  assert.ok(m.qLaw && m.deltaVMps > 200);
  const mid = (m.startUnixS + m.endUnixS) / 2;
  assert.ok(timeline.massAt(m.endUnixS) < timeline.massAt(m.startUnixS));
  relClose(timeline.massAt(m.endUnixS + 1), 1000 - m.propellantKg, 1e-9);
  const after = timeline.elementsAt(m.endUnixS + 60).elements;
  relClose(after.semiMajorAxisM, 7.4e6, 0, 1000);
  // Thrust is either off (shadow, coast) or at full rating with a fixed law.
  let on = 0;
  for (let t = m.startUnixS; t < m.endUnixS; t += 600) {
    const thrust = timeline.thrustAt(t);
    if (!thrust) continue;
    on++;
    assert.equal(thrust.throttle, 1);
    assert.ok(["A", "B", "C", "D", "E"].includes(thrust.law));
  }
  assert.ok(on > 100);
  const r = Math.hypot(...timeline.stateAt(mid).positionM);
  assert.ok(r > 6.9e6 && r < 7.5e6);
});

test("qLaw and lunarTransfer goals are validated", () => {
  const sat = (maneuvers: Maneuver[]) => ({ orbit: el(7e6, 0.01, 51.6, 10, 30), propagator: "j2", propulsion, maneuvers });
  const q = (extra: object): Maneuver => ({ id: "q", name: "Q", kind: "qLaw", startUnixS: T0, maxDurationS: 86400, target: LEO_TARGET, ...extra }) as Maneuver;
  assert.throws(() => validateManeuvers(sat([q({ target: {} })])), /at least one element/);
  assert.throws(() => validateManeuvers(sat([q({ weights: { raan: 1 } })])), /no raanRad/);
  assert.throws(() => validateManeuvers(sat([q({ effectivity: 1 })])), /effectivity/);
  assert.throws(() => validateManeuvers(sat([q({ maxDurationS: 0 })])), /maxDurationS/);
  const lunar = (target: object, startUnixS = T0): Maneuver => ({ id: `l${startUnixS}`, name: "L", kind: "lunarTransfer", startUnixS, maxDurationS: 86400, target }) as Maneuver;
  assert.throws(() => validateManeuvers(sat([lunar({ eccentricity: 0.1 })])), /semiMajorAxisM/);
  assert.throws(() => validateManeuvers(sat([lunar({ semiMajorAxisM: 1750e3 })])), /periapsis/);
  assert.throws(() => validateManeuvers(sat([lunar({ semiMajorAxisM: 60000e3 })])), /apoapsis/);
  assert.throws(() => validateManeuvers(sat([lunar(LUNAR), q({ id: "later", startUnixS: T0 + 86400 })])), /last maneuver/);
  validateManeuvers(sat([q({ id: "first" }), lunar(LUNAR, T0 + 86400)]));
});

test("lunarTransfer maneuvers end in a Moon-centred orbit in the timeline", () => {
  const transfer: Maneuver = { id: "moon", name: "To the Moon", kind: "lunarTransfer", startUnixS: T0, maxDurationS: 400 * 86400, target: LUNAR };
  const timeline = new ManeuverTimeline({ orbit: el(24396e3, 0.73, 27, 20, 180), propagator: "j2", propulsion, maneuvers: [transfer] });
  const m = timeline.maneuvers[0]!;
  assert.equal(m.status, "planned", m.message);
  for (const t of [m.endUnixS - 86400, m.endUnixS + 86400, m.endUnixS + 20 * 86400]) {
    const p = timeline.stateAt(t).positionM;
    const moon = moonPositionEciM(t);
    assert.ok(Math.hypot(p[0] - moon[0], p[1] - moon[1], p[2] - moon[2]) < 6000e3, `not in lunar orbit at ${t}`);
  }
  // Trajectory is continuous through the numerical phase.
  const handoff = m.qLaw!.endUnixS;
  const t1 = handoff + 5 * 86400;
  const a = timeline.stateAt(t1).positionM;
  const b = timeline.stateAt(t1 + 60).positionM;
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 200e3);
  assert.ok(timeline.thrustIntervals().some(iv => iv.startUnixS > handoff));
});

test("a lunar transfer that misses names the thrust window and sizes the tank", () => {
  const gto = el(24396e3, 0.73, 27, 20, 180);
  const transfer: Maneuver = { id: "moon", name: "To the Moon", kind: "lunarTransfer", startUnixS: T0, maxDurationS: 365 * 86400, target: LUNAR };
  const fly = (p: typeof propulsion) => new ManeuverTimeline({ orbit: gto, propagator: "j2", propulsion: p, maneuvers: [transfer] }).maneuvers[0]!;
  // A small tank at far too much thrust (111 mm/s²): both problems are named, with settings.
  const small = { dryMassKg: 150, propellantMassKg: 30, chemicalIspS: 220, electricThrustN: 20, electricIspS: 1500, electricPowerW: 400 };
  const missed = fly(small);
  assert.equal(missed.status, "skipped");
  assert.match(missed.message, /^Runs out of propellant in the \w+ phase on day \d+, after [\d.]+ km\/s \(all 30\.0 kg\); thrust\/mass 111\.11 mm\/s² is above the 0\.5–1\.5 mm\/s²/);
  // Typical Δv from this GTO to a 4000 km lunar orbit is 4.04 + 1.11 + 1.9 = 7.05 km/s; with 30%
  // margin at 1500 s, 150 kg dry needs 150 (e^(9.2/14.7) - 1) = 130 kg, and 1 mm/s² at 280 kg.
  relClose(typicalLunarTransferDeltaV(gto.semiMajorAxisM, LUNAR.semiMajorAxisM), 7050, 0.01);
  assert.match(missed.message, /takes about 7\.0 km\/s \(up to 9\.2 km\/s as runs scatter\) and the tank holds 2\.7 km\/s: try about 130 kg of propellant and 280 mN of thrust \(1 mm\/s² at departure\)/);
  assert.match(missed.message, /if it still misses, nudge the thrust/);
  // Thrust inside the window and a tank that is big enough: nothing to size, only the nudge.
  const inWindow = fly({ ...small, propellantMassKg: 150, electricThrustN: 0.2 });
  if (inWindow.status === "skipped") assert.match(inWindow.message, /The encounter is sensitive to small changes, so nudge/);
  // The suggested sizing flies this case to the Moon (in this build; the outcome is chaotic).
  const sized = fly({ ...small, propellantMassKg: 130, electricThrustN: 0.28 });
  assert.equal(sized.status, "planned", sized.message);
});
