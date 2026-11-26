import assert from "node:assert/strict";
import test from "node:test";
import { cloneMission, createDefaultMission, parseMission, serializeMission, simulateMission, validateMission } from "../../src/core/scenario/mission.ts";
import { generateWalker, sampleGroundTrack } from "../../src/core/propagation/constellations.ts";
import { TAU, WGS84_SEMI_MAJOR_AXIS_M as R } from "../../src/core/constants.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import type { Mission } from "../../src/core/types.ts";

const walker = { id: "walker", name: "Test Walker", color: "#884455", pattern: "delta" as const, total: 24, planes: 6, phasing: 1, altitudeM: 550000, inclinationRad: 0.9, raanRad: 0, epochUnixS: 946728000 };

test("default multi-asset mission preserves the independently known initial observation geometry", () => {
  const mission = createDefaultMission();
  validateMission(mission);
  assert.equal(mission.satellites.length, 8);
  assert.equal(mission.stations.length, 3);
  assert.equal(mission.movers.length, 2);
  assert.equal(mission.groups.length, 1);
  assert.ok(mission.satellites.every(satellite => satellite.groupId === "group-1"));
  assert.equal(mission.satellites[0]!.orbit.epochUnixS, mission.epochUnixS);
  const snapshot = simulateMission(mission, mission.epochUnixS);
  assert.equal(snapshot.satellites.length, 8);
  assert.equal(snapshot.stations.length, 3);
  assert.equal(snapshot.movers.length, 2);
  // The GEO satellite starts at mean anomaly 0, so it sits at perigee radius a(1-e) on the ECI x-axis.
  const geo = snapshot.satellites[0]!;
  assert.ok(Math.abs(Math.hypot(...geo.eci.positionM) - 42164000 * (1 - 0.001)) < 1);
  assert.equal(geo.eci.timeUnixS, snapshot.timeUnixS);
});

test("mission persistence round-trips a versioned model without sharing mutable data", () => {
  const mission = createDefaultMission();
  const serialized = serializeMission(mission);
  const restored = parseMission(serialized);
  assert.deepEqual(restored, mission);
  assert.notEqual(restored.satellites[0]!.orbit, mission.satellites[0]!.orbit);
  assert.deepEqual(simulateMission(restored, mission.epochUnixS + 600), simulateMission(mission, mission.epochUnixS + 600));
});

test("empty missions are valid and do not invent state", () => {
  const mission: Mission = { ...createDefaultMission(), satellites: [], stations: [], groups: [] };
  validateMission(mission);
  assert.deepEqual(simulateMission(mission, 0).satellites, []);
  assert.deepEqual(simulateMission(mission, 0).stations, []);
});

test("mission imports reject wrong versions, oversized data, malformed assets and broken references", () => {
  const base = createDefaultMission();
  for (const value of [null, [], {}, { ...base, version: 2 }, { ...base, epochUnixS: null }, { ...base, name: " " }, { ...base, satellites: null }, { ...base, stations: {} }]) {
    assert.throws(() => parseMission(JSON.stringify(value)), RangeError);
  }
  assert.throws(() => parseMission("not JSON"), /JSON/i);
  assert.throws(() => parseMission(" ".repeat(50000001)), /size|large/i);
  const satellite = base.satellites[0]!;
  for (const change of [{ id: "" }, { color: "red" }, { groupId: "missing" }, { orbit: { ...satellite.orbit, eccentricity: 1 } }, { sensors: null }]) {
    assert.throws(() => parseMission(JSON.stringify({ ...base, satellites: [{ ...satellite, ...change }] })), RangeError);
  }
  assert.throws(() => validateMission({ ...base, satellites: [satellite, satellite] }), /id/i);
  assert.throws(() => validateMission({ ...base, stations: [{ ...base.stations[0]!, id: satellite.id }] }), /id/i);
  assert.throws(() => validateMission({ ...base, satellites: [{ ...satellite, orbit: { ...satellite.orbit, eccentricity: 0.9 } }] }), /periapsis/i);
  assert.throws(() => simulateMission(base, NaN), RangeError);
});

test("Walker Delta T/P/F has independent plane spacing and adjacent-plane phase offsets", () => {
  const result = generateWalker(walker);
  assert.equal(result.satellites.length, 24);
  assert.equal(new Set(result.satellites.map(s => s.id)).size, 24);
  assert.equal(result.group.id, "walker");
  assert.equal(result.satellites[0]!.orbit.semiMajorAxisM, R + 550000);
  assert.equal(result.satellites[0]!.orbit.eccentricity, 0);
  assert.ok(Math.abs(result.satellites[1]!.orbit.meanAnomalyRad - TAU / 4) < 1e-14);
  assert.ok(Math.abs(result.satellites[4]!.orbit.raanRad - TAU / 6) < 1e-14);
  assert.ok(Math.abs(result.satellites[4]!.orbit.meanAnomalyRad - TAU / 24) < 1e-14);
  validateMission({ ...createDefaultMission(), groups: [result.group], satellites: result.satellites });
});

test("Walker Star spans pi in RAAN and parameters fail rather than silently truncate", () => {
  const result = generateWalker({ ...walker, pattern: "star" });
  assert.ok(Math.abs(result.satellites[4]!.orbit.raanRad - Math.PI / 6) < 1e-14);
  for (const change of [{ total: 25 }, { total: 0 }, { total: 2.5 }, { planes: 0 }, { planes: 2.5 }, { phasing: 6 }, { phasing: -1 }, { phasing: 0.5 }, { altitudeM: 0 }, { inclinationRad: 4 }, { pattern: "invalid" }]) {
    assert.throws(() => generateWalker({ ...walker, ...change } as typeof walker), RangeError);
  }
});

test("Walker constellations are uncapped: large LEO shells generate and validate", () => {
  const total = 1200;
  const result = generateWalker({ ...walker, total });
  assert.equal(result.satellites.length, total);
  assert.equal(new Set(result.satellites.map(satellite => satellite.id)).size, total);
  assert.ok(result.satellites.every(satellite => satellite.sensors.length === 0));
  const base = createDefaultMission();
  const mission = { ...base, groups: [result.group], satellites: result.satellites };
  validateMission(mission);
  assert.equal(simulateMission(mission, mission.epochUnixS).satellites.length, total);
});

test("ground track samples use the Earth-fixed geodetic surface, never orbit altitude", () => {
  const base = createDefaultMission();
  const orbit = base.satellites[3]!.orbit;
  const points = sampleGroundTrack(orbit, 64);
  assert.equal(points.length, 65);
  for (const point of points) {
    assert.ok(Math.abs(ecefToGeodetic(point).heightM) < 1e-7);
  }
  assert.ok(Math.hypot(...points[64]!.map((v, i) => v - points[0]![i]!)) > 1e5);
  assert.throws(() => sampleGroundTrack(orbit, 1), RangeError);
});

test("cloneMission keeps slew schedules, constellation colour overrides and gain patterns", () => {
  const base = createDefaultMission();
  const satellite = base.satellites[0]!;
  const sensor = satellite.sensors[0]!;
  const gainPattern = { azimuthDeg: [0], offBoresightDeg: [0, 10], gainDbi: [[30], [20]], rowCount: 2 };
  const advanced = { maskByPointing: true, renderMode: "mesh", gsd: {} as never, rf: { gainPattern } as never, custom: {} as never };
  const mission: Mission = {
    ...base,
    groups: base.groups.map((group, index) => index === 0 ? { ...group, sensorColor: "#ff0000", trailColor: "#00ff00" } : group),
    satellites: [{ ...satellite, sensors: [{ ...sensor, slew: [{ timeS: 60, pointing: { mode: "zenith" } }], advanced }] }, ...base.satellites.slice(1)],
  };
  const copy = cloneMission(mission);
  assert.deepEqual(copy.satellites[0]!.sensors[0]!.slew, [{ timeS: 60, pointing: { mode: "zenith" } }]);
  assert.notEqual(copy.satellites[0]!.sensors[0]!.slew, mission.satellites[0]!.sensors[0]!.slew);
  assert.equal(copy.groups[0]?.sensorColor, mission.groups[0] ? "#ff0000" : undefined);
  assert.equal(copy.groups[0]?.trailColor, mission.groups[0] ? "#00ff00" : undefined);
  assert.deepEqual(copy.satellites[0]!.sensors[0]!.advanced!.rf.gainPattern, gainPattern);
});
