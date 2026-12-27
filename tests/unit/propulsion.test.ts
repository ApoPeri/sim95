import assert from "node:assert/strict";
import { test } from "node:test";
import { BusPropagator, createDefaultBus } from "../../src/core/spacecraft/bus.ts";
import { validateMission } from "../../src/core/scenario/mission.ts";
import { propagateJ2, propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { createDefaultPropulsion, ManeuverTimeline, maneuverTimeline, STANDARD_GRAVITY_MPS2 } from "../../src/core/maneuvers/propulsion.ts";
import type { Maneuver, OrbitalElements, SatelliteAsset, SatelliteBus } from "../../src/core/types.ts";

const d = (deg: number): number => deg * Math.PI / 180;
const orbit: OrbitalElements = { semiMajorAxisM: 7e6, eccentricity: 0.01, inclinationRad: d(51.6), raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: 0 };

function sat(maneuvers: Maneuver[], start: OrbitalElements = orbit, propellantMassKg = 30): SatelliteAsset & { bus: SatelliteBus } {
  return { id: "s", name: "S", color: "#ffffff", groupId: null, orbit: start, sensors: [], bus: createDefaultBus(), propulsion: { ...createDefaultPropulsion(), propellantMassKg }, maneuvers };
}

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

test("delta-V burn changes the trajectory after the burn only and spends propellant by the rocket equation", () => {
  const satellite = sat([{ id: "m1", name: "Raise", kind: "deltaV", timeUnixS: 1000, deltaVRtnMps: [0, 20, 0] }]);
  const timeline = new ManeuverTimeline(satellite);
  const plain = propagateJ2(orbit, 500).positionM;
  assert.deepEqual(propagateSatellite(satellite, 500).positionM, plain);
  const after = timeline.elementsAt(2000).elements;
  assert.ok(after.semiMajorAxisM > orbit.semiMajorAxisM + 30e3);
  const p = createDefaultPropulsion();
  const m0 = p.dryMassKg + p.propellantMassKg;
  close(timeline.massAt(999), m0, 1e-12);
  close(timeline.massAt(1001), m0 * Math.exp(-20 / (p.chemicalIspS * STANDARD_GRAVITY_MPS2)), 1e-9);
  assert.equal(timeline.maneuvers[0]!.status, "planned");
});

test("maneuvers beyond the propellant budget or overlapping are skipped", () => {
  const timeline = new ManeuverTimeline(sat([
    { id: "a", name: "Huge", kind: "deltaV", timeUnixS: 100, deltaVRtnMps: [0, 3000, 0] },
    { id: "b", name: "Lambert", kind: "lambert", departureUnixS: 600, arrivalUnixS: 3600, target: { ...orbit, semiMajorAxisM: 7.08e6, eccentricity: 0.02, meanAnomalyRad: 0.7 } },
    { id: "c", name: "Overlap", kind: "deltaV", timeUnixS: 2000, deltaVRtnMps: [0, 1, 0] },
  ], orbit, 400));
  const [a, b, c] = timeline.maneuvers;
  assert.equal(a!.status, "skipped");
  assert.match(a!.message, /propellant/);
  assert.equal(b!.status, "planned", b!.message);
  assert.equal(c!.status, "skipped");
});

test("Lambert rendezvous ends on the target trajectory", () => {
  const target: OrbitalElements = { ...orbit, semiMajorAxisM: 7.08e6, eccentricity: 0.02, meanAnomalyRad: 0.7 };
  const satellite = sat([{ id: "r", name: "Rdv", kind: "lambert", departureUnixS: 600, arrivalUnixS: 3600, target }], orbit, 500);
  assert.equal(new ManeuverTimeline(satellite).maneuvers[0]!.status, "planned");
  const p = propagateSatellite(satellite, 5000).positionM;
  const q = propagateJ2(target, 5000).positionM;
  assert.ok(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1, "follows target after arrival");
});

test("low-thrust transfer draws electric power from the bus and drains the battery", () => {
  // The reference LEO case from j2_lowthrust_analytical (60 days, ~1e-4 m/s^2).
  const start: OrbitalElements = { semiMajorAxisM: 6.98e6, eccentricity: 0.03, inclinationRad: d(59.8), raanRad: 0, argumentOfPeriapsisRad: d(40), meanAnomalyRad: 0, epochUnixS: 0 };
  const target: OrbitalElements = { semiMajorAxisM: 7.0e6, eccentricity: 0.05, inclinationRad: d(60), raanRad: d(2), argumentOfPeriapsisRad: d(55), meanAnomalyRad: d(120), epochUnixS: 0 };
  const base = sat([{ id: "lt", name: "EP", kind: "lowThrust", departureUnixS: 0, arrivalUnixS: 60 * 86400, target }], start, 60);
  const satellite: SatelliteAsset & { bus: SatelliteBus } = { ...base, propulsion: { ...base.propulsion!, electricThrustN: 0.03 } };
  const timeline = new ManeuverTimeline(satellite);
  const m = timeline.maneuvers[0]!;
  assert.equal(m.status, "planned", m.message);
  assert.ok(m.propellantKg > 0 && m.propellantKg < 60);
  const firing = timeline.thrustIntervals().find(item => item.kind === "electric")!;
  const mid = (firing.startUnixS + firing.endUnixS) / 2;
  const thrust = timeline.thrustAt(mid)!;
  assert.ok(thrust.powerW > 0 && thrust.throttle <= 1);
  assert.ok(timeline.massAt(mid) < timeline.massAt(firing.startUnixS));
  close(timeline.massAt(61 * 86400), timeline.dryMassKg + timeline.initialPropellantKg - m.propellantKg, 1e-9);

  const probe = firing.startUnixS + 3 * 3600;
  const withoutEp = new BusPropagator({ ...satellite, maneuvers: [] }, 0, 30).readoutAt(probe)!;
  const withEp = new BusPropagator(satellite, 0, 30).readoutAt(probe)!;
  assert.ok(withEp.batteryEnergyWh < withoutEp.batteryEnergyWh, "battery lower with thruster load");
  assert.ok(new BusPropagator(satellite, 0, 30).readoutAt(mid)!.propulsionW > 0);
});

test("mission validation requires propulsion for maneuvers", () => {
  const satellite = sat([{ id: "m1", name: "Raise", kind: "deltaV", timeUnixS: 1000, deltaVRtnMps: [0, 20, 0] }]);
  const { propulsion: _p, ...noProp } = satellite;
  const mission = { version: 1, name: "t", epochUnixS: 0, groups: [], satellites: [noProp], stations: [] } as never;
  assert.throws(() => validateMission(mission), /propulsion/);
});

test("a satellite copied or renamed keeps its plan, and any change to its flight makes a new one", () => {
  const spiral: Maneuver = { id: "q", name: "Raise", kind: "qLaw", startUnixS: 1000, maxDurationS: 40 * 86400, target: { semiMajorAxisM: 7.05e6 } };
  const satellite = sat([spiral]), plan = maneuverTimeline(satellite);
  assert.ok(plan.sampledBytes > 0);
  assert.equal(maneuverTimeline(structuredClone(satellite)), plan);
  const renamed: SatelliteAsset = { ...satellite, name: "Other", color: "#000000" };
  assert.equal(maneuverTimeline(renamed), plan);
  const changed = [{ ...satellite, orbit: { ...orbit, raanRad: 0.1 } }, { ...satellite, propulsion: { ...satellite.propulsion!, electricThrustN: satellite.propulsion!.electricThrustN * 1.1 } }, { ...satellite, propagator: "twoBody" as const }, sat([{ ...spiral, startUnixS: 2000 }])];
  for (const other of changed) assert.notEqual(maneuverTimeline(other), plan);
  assert.deepEqual(maneuverTimeline(changed[3]!).maneuvers, new ManeuverTimeline(changed[3]!).maneuvers);
});
