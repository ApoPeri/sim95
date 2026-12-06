import assert from "node:assert/strict";
import { test } from "node:test";
import { lowThrustGuidance, lunarTransferGuidance, qLawGuidance } from "../../src/core/maneuvers/electric-guidance.ts";
import { findFeasibleLowThrustTransfer, solveLowThrustTransfer } from "../../src/core/maneuvers/maneuvers-lowthrust.ts";
import { applyManeuverFix, createDefaultPropulsion, ManeuverTimeline, resolveWithFixes } from "../../src/core/maneuvers/propulsion.ts";
import type { Maneuver, OrbitalElements } from "../../src/core/types.ts";

const d = (deg: number): number => deg * Math.PI / 180;
const T0 = 1.7e9;
const el = (aKm: number, e: number, i: number, O: number, w: number, M: number): OrbitalElements => ({
  semiMajorAxisM: aKm * 1000, eccentricity: e, inclinationRad: d(i), raanRad: d(O), argumentOfPeriapsisRad: d(w), meanAnomalyRad: d(M), epochUnixS: T0,
});

// A 0.6° RAAN offset: corrected by differential J2 drift, so it needs months, not the default two weeks.
const CHASER = el(7200, 0.005, 51.6, 30, 10, 0);
const TARGET = el(7330, 0.01, 51.6, 30.6, 80, 200);
const PROP = { ...createDefaultPropulsion(), electricThrustN: 0.065 };
const MASS = PROP.dryMassKg + PROP.propellantMassKg;
const ACCEL = PROP.electricThrustN / MASS;

const satellite = (maneuvers: Maneuver[], propulsion = PROP) => ({ orbit: CHASER, propagator: "j2", propulsion, maneuvers });

test("duration search finds a short window that the default two weeks misses", () => {
  assert.equal(solveLowThrustTransfer(CHASER, TARGET, { departureUnixS: T0, arrivalUnixS: T0 + 14 * 86400, maxAccelerationMps2: ACCEL }), null);
  const found = findFeasibleLowThrustTransfer(CHASER, TARGET, { departureUnixS: T0, maxAccelerationMps2: ACCEL });
  assert.ok(found);
  const days = (found.arrivalUnixS - T0) / 86400;
  assert.ok(days > 14 && days < 365, `${days} d`);
  // Bisected to the threshold: a window 25% shorter does not fly.
  assert.equal(solveLowThrustTransfer(CHASER, TARGET, { departureUnixS: T0, arrivalUnixS: T0 + 0.75 * days * 86400, maxAccelerationMps2: ACCEL }), null);
});

test("closed-form guidance solves the window and offers the feasible one as a fix", () => {
  const vehicle = { propulsion: PROP, massKg: MASS };
  const short = lowThrustGuidance(CHASER, TARGET, T0, T0 + 14 * 86400, vehicle);
  assert.equal(short.level, "warn");
  assert.ok(short.fix?.arrivalUnixS, short.message);
  assert.match(short.fix.summary, /d transfer/);
  const fixed = lowThrustGuidance(CHASER, TARGET, T0, short.fix.arrivalUnixS, vehicle);
  assert.equal(fixed.level, "ok", fixed.message);
  assert.equal(fixed.fix, undefined);

  assert.equal(lowThrustGuidance({ ...CHASER, eccentricity: 0 }, TARGET, T0, T0 + 86400, vehicle).level, "err");
  const noThrust = lowThrustGuidance(CHASER, TARGET, T0, T0 + 86400, { propulsion: { ...PROP, electricThrustN: 0 }, massKg: MASS });
  assert.equal(noThrust.level, "err");
  assert.ok(noThrust.fix?.electricThrustN);
});

test("a skipped low-thrust rendezvous carries a fix, and resolveWithFixes plans it", () => {
  const m: Maneuver = { id: "lt", name: "LT", kind: "lowThrust", departureUnixS: T0, arrivalUnixS: T0 + 14 * 86400, target: TARGET };
  const skipped = new ManeuverTimeline(satellite([m])).maneuvers[0]!;
  assert.equal(skipped.status, "skipped");
  assert.ok(skipped.fix?.arrivalUnixS, skipped.message);

  const result = resolveWithFixes(satellite([m]), "lt");
  assert.equal(result.resolved.status, "planned", result.resolved.message);
  assert.equal(result.applied.length, 1);
  const flown = result.satellite.maneuvers[0]!;
  assert.equal(flown.kind === "lowThrust" && flown.arrivalUnixS, skipped.fix.arrivalUnixS);
});

test("Q-law guidance sizes the default propulsion for GEO, and the sized transfer flies", () => {
  const leo = el(6928, 0.001, 28.5, 0, 0, 0);
  const target = { semiMajorAxisM: 42164e3, eccentricity: 0.001, inclinationRad: d(0.1) };
  const p = createDefaultPropulsion();
  const g = qLawGuidance(leo, target, 180 * 86400, { propulsion: p, massKg: p.dryMassKg + p.propellantMassKg });
  assert.equal(g.level, "warn");
  assert.ok(g.fix?.extraPropellantKg && g.fix.extraPropellantKg > 30, g.message);
  assert.ok(g.fix.electricThrustN && g.fix.electricThrustN > p.electricThrustN);

  const m: Maneuver = { id: "q", name: "Q", kind: "qLaw", startUnixS: T0, maxDurationS: 180 * 86400, target };
  const sized = applyManeuverFix({ orbit: leo, propagator: "j2", propulsion: p, maneuvers: [m] }, "q", g.fix);
  assert.equal(sized.propulsion.propellantMassKg, p.propellantMassKg + g.fix.extraPropellantKg);
  const flown = new ManeuverTimeline(sized).maneuvers[0]!;
  assert.equal(flown.status, "planned", flown.message);
  assert.ok(flown.endUnixS - T0 <= 180 * 86400);

  const sizedG = qLawGuidance(leo, target, 180 * 86400, { propulsion: sized.propulsion, massKg: sized.propulsion.dryMassKg + sized.propulsion.propellantMassKg });
  assert.equal(sizedG.level, "ok", sizedG.message);
  assert.equal(qLawGuidance(leo, { semiMajorAxisM: 7000e3, eccentricity: 0.2 }, 86400 * 90, { propulsion: p, massKg: 180 }).level, "err");
});

test("a Q-law transfer that times out is rescued by its own fix", () => {
  const leo = el(6900, 0.002, 40, 0, 0, 0);
  const target = { semiMajorAxisM: 7600e3, eccentricity: 0.01, inclinationRad: d(43) };
  const m: Maneuver = { id: "q", name: "Q", kind: "qLaw", startUnixS: T0, maxDurationS: 30 * 86400, target };
  const sat = { orbit: leo, propagator: "j2", propulsion: createDefaultPropulsion(), maneuvers: [m] };
  const skipped = new ManeuverTimeline(sat).maneuvers[0]!;
  assert.equal(skipped.status, "skipped");
  assert.ok(skipped.fix?.electricThrustN, skipped.message);
  const result = resolveWithFixes(sat, "q");
  assert.equal(result.resolved.status, "planned", result.resolved.message);
  assert.ok(result.applied.length >= 1 && result.applied.length <= 3);
});

test("lunar guidance checks the target orbit and sizes thrust into the working window", () => {
  const gto = el(24400, 0.73, 27, 0, 180, 0);
  const p = createDefaultPropulsion();
  const vehicle = { propulsion: p, massKg: p.dryMassKg + p.propellantMassKg };
  assert.equal(lunarTransferGuidance(gto, { semiMajorAxisM: 1750e3, eccentricity: 0 }, vehicle).level, "err");
  assert.equal(lunarTransferGuidance(gto, { semiMajorAxisM: 40000e3, eccentricity: 0.1 }, vehicle).level, "err");
  const g = lunarTransferGuidance(gto, { semiMajorAxisM: 4000e3, eccentricity: 0.1, inclinationRad: d(90) }, vehicle);
  assert.equal(g.level, "warn");
  assert.ok(g.fix?.extraPropellantKg && g.fix.electricThrustN);
  const propellant = p.propellantMassKg + g.fix.extraPropellantKg;
  const accel = g.fix.electricThrustN / (p.dryMassKg + propellant);
  assert.ok(accel >= 0.5e-3 && accel <= 1.5e-3, `${accel}`);
  const sized = { propulsion: { ...p, propellantMassKg: propellant, electricThrustN: g.fix.electricThrustN }, massKg: p.dryMassKg + propellant };
  assert.equal(lunarTransferGuidance(gto, { semiMajorAxisM: 4000e3, eccentricity: 0.1, inclinationRad: d(90) }, sized).level, "ok");
});
