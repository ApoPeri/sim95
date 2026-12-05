import assert from "node:assert/strict";
import test from "node:test";
import { MOON_RADIUS_M, moonStateEci } from "../../src/core/environment/moon.ts";
import { intersectMoonRay, mountedSensors, sensorBasis, sensorCoversTarget, sensorFootprint, sensorRayEnd } from "../../src/core/sensors/sensors.ts";
import type { CartesianState, Sensor, Vector3 } from "../../src/core/types.ts";
import { add, cross, magnitude, scale, subtract } from "../../src/core/vector.ts";

import { readFileSync } from "node:fs";
import { analyzeCoverage } from "../../src/core/access/coverage.ts";
import { buildCoverageSurface } from "../../src/core/access/coverage-surface.ts";
import { moonSurface } from "../../src/core/frames/body-surface.ts";
import { computeRequiredEirpFootprint } from "../../src/core/network/rf.ts";
import { createDefaultSensorAdvanced, parseMission } from "../../src/core/scenario/mission.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { computeGsdFootprint } from "../../src/core/sensors/footprint-fields.ts";
import { selenographicToMoonFixed } from "../../src/core/environment/moon-orientation.ts";
import { attitudeCentre } from "../../src/core/scenario/central-body.ts";
import { satelliteBodyAxes } from "../../src/core/spacecraft/attitude.ts";
import { busEnvironment, createDefaultBus } from "../../src/core/spacecraft/bus.ts";
const timeUnixS = 1_767_225_600;
const moon = moonStateEci(timeUnixS);
const sensor: Sensor = { id: "cam", name: "Camera", geometry: { shape: "cone", halfAngleRad: 10 * Math.PI / 180 }, pointing: { mode: "nadir" } };

// A 100 km circular orbit over the Moon's pole-ward side, in geocentric ECI.
function lunarState(): CartesianState<"ECI"> {
  const up = scale(moon.positionM, 1 / magnitude(moon.positionM));
  const side = cross(up, [0, 0, 1]);
  const along = scale(side, 1 / magnitude(side));
  const radius = MOON_RADIUS_M + 100e3;
  const speed = Math.sqrt(4.9028e12 / radius);
  const offset = scale(along, radius);
  return { frame: "ECI", timeUnixS, positionM: add(moon.positionM, offset), velocityMps: add(moon.velocityMps, scale(up, speed)) };
}

test("a ray toward the Moon meets its sphere on the near side", () => {
  const origin = add(moon.positionM, [0, 0, MOON_RADIUS_M * 3]);
  const hit = intersectMoonRay(origin, [0, 0, -1], moon.positionM)!;
  assert.ok(Math.abs(magnitude(subtract(hit, moon.positionM)) - MOON_RADIUS_M) < 1e-3);
  assert.ok(hit[2] > moon.positionM[2]);
  assert.equal(intersectMoonRay(origin, [0, 0, 1], moon.positionM), null);
});

test("a lunar satellite's nadir sensor points at and lands on the Moon", () => {
  const state = lunarState();
  const surfaces = { moon, centralBody: "moon" as const };
  const basis = sensorBasis(sensor, state, undefined, surfaces);
  const toMoon = subtract(moon.positionM, state.positionM);
  const cosine = (basis.z[0] * toMoon[0] + basis.z[1] * toMoon[1] + basis.z[2] * toMoon[2]) / magnitude(toMoon);
  assert.ok(cosine > 1 - 1e-12, `boresight off the Moon by ${Math.acos(Math.min(1, cosine))} rad`);
  const end = sensorRayEnd(state.positionM, basis.z, surfaces);
  assert.equal(end.hit, true);
  assert.equal(end.body, "moon");
  assert.ok(Math.abs(magnitude(subtract(end.pointM, state.positionM)) - 100e3) < 1);
  for (const point of sensorFootprint(sensor, state, 32, undefined, surfaces)) {
    assert.ok(point);
    assert.ok(Math.abs(magnitude(subtract(point, moon.positionM)) - MOON_RADIUS_M) < 1);
  }
});

test("without the Moon among the surfaces, rays keep ending at the Earth or in space", () => {
  const state = lunarState();
  const basis = sensorBasis(sensor, state, undefined, { moon, centralBody: "moon" });
  const end = sensorRayEnd(state.positionM, basis.z);
  assert.notEqual(end.body, "moon");
});

// ---- Analysis and fields on the Moon -------------------------------------------------------

const lunarMission = (() => {
  const mission = parseMission(readFileSync(new URL("../../examples/lunar-eclipse-relay.json", import.meta.url), "utf8"));
  const camera: Sensor = { id: "cam", name: "Nadir camera", geometry: { shape: "cone", halfAngleRad: 30 * Math.PI / 180 }, pointing: { mode: "nadir" } };
  // Only the relay's camera looks; the study cases (which name other sensors) are dropped with them.
  const { cases: _cases, analyses: _analyses, activeCase: _active, study: _study, ...plain } = mission;
  return { ...plain, satellites: mission.satellites.map(item => item.id === "relay-a" ? { ...item, sensors: [camera] } : { ...item, sensors: [] }) };
})();
const relay = lunarMission.satellites.find(item => item.id === "relay-a")!;
const relayState = propagateSatellite(relay, lunarMission.epochUnixS);

test("a lunar satellite's sensors are tagged Moon-referenced; Earth satellites' are untouched", () => {
  assert.equal(mountedSensors(relay)[0]!.referenceBody, "moon");
  const earthSatellite = { sensors: [sensor] };
  assert.equal(mountedSensors(earthSatellite), earthSatellite.sensors);
});

test("access: a lunar nadir sensor sees the ground below it, and the Moon hides its far side", () => {
  const surface = moonSurface(relayState.timeUnixS);
  const below = surface.toFixed(relayState.positionM);
  const scaleTo = (point: Vector3, radius: number): Vector3 => scale(point, radius / magnitude(point));
  const tagged = mountedSensors(relay)[0]!;
  assert.equal(sensorCoversTarget(tagged, relayState, surface.toEci(scaleTo(below, MOON_RADIUS_M))), true);
  assert.equal(sensorCoversTarget({ ...tagged, geometry: { shape: "cone", halfAngleRad: Math.PI / 2 - 1e-6 } }, relayState, surface.toEci(scaleTo(below, -MOON_RADIUS_M))), false);
});

test("coverage on the Moon: a lunar nadir camera covers lunar cells, and none of the Earth", () => {
  const options = { startUnixS: lunarMission.epochUnixS, durationS: 1200, stepS: 600, latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2,
    longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 10 * Math.PI / 180, minimumElevationRad: 0, useSensors: true };
  const drain = <T>(run: Generator<unknown, T, void>): T => { let step = run.next(); while (!step.done) step = run.next(); return step.value; };
  const moon = drain(analyzeCoverage(lunarMission, { ...options, body: "moon" }));
  const seen = moon.cells.filter(cell => cell.accessCount > 0).length;
  assert.ok(seen > 0 && seen < moon.cells.length, `${seen} of ${moon.cells.length} lunar cells seen`);
  const earth = drain(analyzeCoverage(lunarMission, options));
  assert.equal(earth.cells.filter(cell => cell.accessCount > 0).length, 0);
  const swept = drain(analyzeCoverage(lunarMission, { ...options, body: "moon", sweep: true, wholeCell: true }));
  assert.ok(swept.cells.filter(cell => cell.accessCount > 0).length >= seen);
  const mesh = buildCoverageSurface(moon, 10 * Math.PI / 180);
  for (let index = 0; index < mesh.vertexCount; index += 1) {
    const radius = Math.hypot(mesh.positionsEcefM[index * 3]!, mesh.positionsEcefM[index * 3 + 1]!, mesh.positionsEcefM[index * 3 + 2]!);
    assert.ok(Math.abs(radius - MOON_RADIUS_M) < 1);
  }
});

test("GSD and RF fields of a lunar sensor are sampled on the Moon around the sub-satellite point", () => {
  const tagged = mountedSensors(relay)[0]!;
  const advanced = createDefaultSensorAdvanced();
  const surface = moonSurface(relayState.timeUnixS);
  const below = surface.toFixed(relayState.positionM);
  const nadirLatitude = Math.asin(below[2] / magnitude(below));
  const gsd = computeGsdFootprint(tagged, relayState, { ...advanced.gsd, enabled: true, resolutionDeg: 2 });
  assert.equal(gsd.body, "moon");
  assert.ok(gsd.points.length > 10);
  assert.ok(gsd.points.some(point => Math.abs(point.latitudeRad - nadirLatitude) < 5 * Math.PI / 180));
  // Every sample faces the satellite.
  for (const point of gsd.points) {
    const ground = selenographicToMoonFixed(point.latitudeRad, point.longitudeRad, 0, MOON_RADIUS_M);
    assert.ok((below[0] - ground[0]) * ground[0] + (below[1] - ground[1]) * ground[1] + (below[2] - ground[2]) * ground[2] > 0);
  }
  const rf = computeRequiredEirpFootprint(tagged, relayState, [0, 0, 0], { ...advanced.rf, enabled: true, resolutionDeg: 2, atmospheric: true });
  assert.equal(rf.body, "moon");
  assert.ok(rf.points.length > 10);
  assert.ok(Math.abs(rf.altitudeKm * 1000 - (magnitude(below) - MOON_RADIUS_M)) < 1);
});

test("LVLH attitude of a lunar satellite: +X along its Moon-relative velocity, +Z at the Moon", () => {
  const lvlh = { mode: "alignConstrain" as const, primaryBody: [0, 0, 1] as Vector3, primaryTarget: "nadir" as const, secondaryBody: [1, 0, 0] as Vector3, secondaryTarget: "velocity" as const };
  const bus = { ...createDefaultBus(), attitude: lvlh };
  const unitOf = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));
  const dotOf = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (const dt of [0, 2 * 3600, 4 * 3600]) {
    const t = lunarMission.epochUnixS + dt;
    const state = propagateSatellite(relay, t);
    const centre = attitudeCentre(relay, t)!;
    const relative = subtract(state.velocityMps, centre.velocityMps);
    const toMoon = subtract(centre.positionM, state.positionM);
    const axes = satelliteBodyAxes(bus, state, centre);
    // +Z exactly at the Moon's centre; +X in the plane of nadir and the Moon-relative velocity.
    assert.ok(dotOf(axes.z, unitOf(toMoon)) > 1 - 1e-12);
    const horizontal = unitOf(subtract(relative, scale(axes.z, dotOf(relative, axes.z))));
    assert.ok(dotOf(axes.x, horizontal) > 1 - 1e-12, `+X off the lunar track by ${Math.acos(Math.min(1, dotOf(axes.x, horizontal))) * 180 / Math.PI}°`);
    // The bus model agrees, and its beta angle is about the Moon's orbit plane.
    const environment = busEnvironment(bus, state, centre);
    assert.ok(dotOf(environment.axes.x, axes.x) > 1 - 1e-12);
  }
  // An Earth satellite takes no centre and keeps its geocentric LVLH axes.
  assert.equal(attitudeCentre({}, lunarMission.epochUnixS), undefined);
});

test("coverage on the Moon: the WASM kernel matches the TypeScript reference, then serves the Earth again", async () => {
  const { readFile } = await import("node:fs/promises");
  const { instantiateCoverageVisibilityKernel } = await import("../../src/wasm/coverage-visibility-kernel.ts");
  const kernel = await instantiateCoverageVisibilityKernel(new Uint8Array(await readFile(new URL("../../src/wasm/build/coverage-visibility.wasm", import.meta.url))));
  const drain = <T>(run: Generator<unknown, T, void>): T => { let step = run.next(); while (!step.done) step = run.next(); return step.value; };
  const options = { startUnixS: lunarMission.epochUnixS, durationS: 3600, stepS: 300, latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2,
    longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 5 * Math.PI / 180, minimumElevationRad: 0, useSensors: true, body: "moon" as const };
  for (const extra of [{}, { useSensors: false }, { sweep: true, wholeCell: true }]) {
    const reference = drain(analyzeCoverage(lunarMission, { ...options, ...extra }));
    assert.ok(reference.cells.some(cell => cell.accessCount > 0));
    assert.deepEqual(drain(analyzeCoverage(lunarMission, { ...options, ...extra }, kernel)), reference);
  }
  // The same kernel goes back to the Earth's ellipsoid for an Earth grid.
  const earth = { ...options, body: "earth" as const };
  assert.deepEqual(drain(analyzeCoverage(lunarMission, earth, kernel)), drain(analyzeCoverage(lunarMission, earth)));
});
