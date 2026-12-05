import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { MOON_RADIUS_M } from "../../src/core/environment/moon.ts";
import { MAX_LUNAR_CONSTELLATION, migrateConstellationBodies, moveConstellationToBody, moveSatellite, moveSatelliteToBody, satelliteBody } from "../../src/core/scenario/central-body.ts";
import { generateWalker } from "../../src/core/propagation/constellations.ts";
import { createDefaultMission, parseMission, serializeMission, simulateMission, validateMission } from "../../src/core/scenario/mission.ts";
import type { Mission, SatelliteAsset } from "../../src/core/types.ts";

const epoch = 1_780_000_000;
const DEG = Math.PI / 180;

function walkerMission(total = 6): Mission {
  const base = createDefaultMission(epoch);
  const { group, satellites } = generateWalker({ id: "w", name: "W", color: "#ffffff", pattern: "delta", total, planes: Math.min(3, total), phasing: 0, altitudeM: 500_000, inclinationRad: 60 * DEG, raanRad: 0, epochUnixS: epoch });
  return { ...base, groups: [...base.groups, group], satellites: [...base.satellites, ...satellites.map(item => ({ ...item, orbit: { ...item.orbit, eccentricity: 0.01 } }))] };
}

test("a satellite moves between bodies at the same periapsis altitude and shape", () => {
  const satellite = walkerMission().satellites.find(item => item.groupId === "w")!;
  const moon = moveSatelliteToBody(satellite, "moon", epoch + 100);
  assert.equal(moon.centralBody, "moon");
  assert.equal(moon.propagator, "numerical");
  assert.equal(moon.orbit.epochUnixS, epoch + 100);
  assert.equal(moon.orbit.eccentricity, satellite.orbit.eccentricity);
  const altitude = (item: SatelliteAsset, radius: number): number => item.orbit.semiMajorAxisM * (1 - item.orbit.eccentricity) - radius;
  assert.ok(Math.abs(altitude(moon, MOON_RADIUS_M) - altitude(satellite, WGS84_SEMI_MAJOR_AXIS_M)) < 1e-6);
  const back = moveSatelliteToBody(moon, "earth", epoch + 200);
  assert.equal(back.centralBody, undefined);
  assert.equal(back.propagator, undefined);
  assert.ok(Math.abs(back.orbit.semiMajorAxisM - satellite.orbit.semiMajorAxisM) < 1e-6);
  assert.equal(moveSatelliteToBody(satellite, "earth", epoch), satellite);
});

test("a constellation moves with its members and flies around the Moon", () => {
  const mission = moveConstellationToBody(walkerMission(), "w", "moon", epoch);
  validateMission(mission);
  const members = mission.satellites.filter(item => item.groupId === "w");
  assert.ok(members.every(item => satelliteBody(item) === "moon"));
  assert.equal(mission.groups.find(item => item.id === "w")!.centralBody, "moon");
  simulateMission(mission, epoch + 60);
  // Saved and opened again, the constellation still orbits the Moon.
  assert.equal(parseMission(serializeMission(mission)).groups.find(item => item.id === "w")!.centralBody, "moon");
  const back = moveConstellationToBody(mission, "w", "earth", epoch);
  validateMission(back);
  assert.equal(back.groups.find(item => item.id === "w")!.centralBody, undefined);
});

test("members must orbit their constellation's body, and lunar constellations stay small", () => {
  const mission = walkerMission();
  const satellite = mission.satellites.find(item => item.groupId === "w")!;
  const stray = { ...mission, satellites: mission.satellites.map(item => item.id === satellite.id ? moveSatelliteToBody(item, "moon", epoch) : item) };
  assert.throws(() => validateMission(stray), /orbits the Moon, but its constellation w orbits Earth/);
  assert.throws(() => moveConstellationToBody(walkerMission(MAX_LUNAR_CONSTELLATION + 1), "w", "moon", epoch), new RegExp(`at most ${MAX_LUNAR_CONSTELLATION}`));
  const points: Mission = { ...createDefaultMission(epoch), groups: [{ id: "p", name: "P", color: "#ffffff", megaconstellation: { planes: 10, perPlane: 10, altitudeM: 5e5, inclinationRad: 1 } }] };
  assert.throws(() => moveConstellationToBody(points, "p", "moon", epoch), /points orbit Earth only/);
});

test("a satellite joins or leaves constellations, taking the right body", () => {
  const lunar = moveConstellationToBody(walkerMission(), "w", "moon", epoch);
  const earthGroup = lunar.groups.find(item => item.id !== "w")!;
  const member = lunar.satellites.find(item => item.groupId === "w")!;
  // Out of the lunar constellation into an Earth one: it comes back to Earth.
  const joined = moveSatellite(lunar, member.id, { groupId: earthGroup.id }, epoch);
  validateMission(joined);
  assert.equal(satelliteBody(joined.satellites.find(item => item.id === member.id)!), "earth");
  // Out of any constellation, staying around the Moon.
  const loose = moveSatellite(lunar, member.id, { body: "moon" }, epoch);
  validateMission(loose);
  const moved = loose.satellites.find(item => item.id === member.id)!;
  assert.equal(moved.groupId, null);
  assert.equal(moved.orbit, member.orbit);
});

test("older files with all-lunar constellations open as lunar constellations", () => {
  const lunar = moveConstellationToBody(walkerMission(), "w", "moon", epoch);
  const { centralBody: _body, ...plain } = lunar.groups.find(item => item.id === "w")!;
  const old: typeof lunar = { ...lunar, groups: lunar.groups.map(item => item.id === "w" ? plain : item) };
  assert.equal(migrateConstellationBodies(old).groups.find(item => item.id === "w")!.centralBody, "moon");
  // A scenario with no all-lunar constellation comes back as it was.
  const earth = walkerMission();
  assert.equal(migrateConstellationBodies(earth), earth);
});

test("a generated Walker block around the Moon makes lunar members", () => {
  const base = createDefaultMission(epoch);
  const text = JSON.stringify({ ...base, groups: [{ id: "lw", name: "Lunar Walker", color: "#ffffff", centralBody: "moon", walker: { total: 4, planes: 2, altitudeM: 100_000, inclinationRad: 1 } }], satellites: [] });
  const mission = parseMission(text);
  const members = mission.satellites.filter(item => item.groupId === "lw");
  assert.equal(members.length, 4);
  assert.ok(members.every(item => item.centralBody === "moon" && Math.abs(item.orbit.semiMajorAxisM - (MOON_RADIUS_M + 100_000)) < 1e-6));
});
