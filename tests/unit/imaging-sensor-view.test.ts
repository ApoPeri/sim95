import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { cameraAt, placeOf, BORESIGHT, type Aim, type OpticalShot } from "../../src/app/imaging/shot.ts";
import { RADAR_INCIDENCE_RAD, radarLooksAside, radarSideView, sensorGroundView } from "../../src/core/imaging/sensor-view.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import type { Mission, Sensor } from "../../src/core/types.ts";

const base = JSON.parse(readFileSync(new URL("../../examples/synthetic-imagery.json", import.meta.url), "utf8")) as Mission;
const DEG = Math.PI / 180, satellite = base.satellites[0]!, time = satellite.orbit!.epochUnixS;
const withSensor = (pointing: Sensor["pointing"]): Mission => ({ ...base, satellites: [{ ...satellite, sensors: [{ id: "cam", name: "Cam", geometry: { shape: "cone", halfAngleRad: 1 * DEG }, pointing } as Sensor] }] });
const angle = (a: { latitudeRad: number; longitudeRad: number }, b: { latitudeRad: number; longitudeRad: number }) => Math.hypot(a.latitudeRad - b.latitudeRad, (a.longitudeRad - b.longitudeRad) * Math.cos(a.latitudeRad));

test("the sensor's view is where its boresight meets the ground, as wide as its footprint", () => {
  const below = ecefToGeodetic(eciToEcef(propagateSatellite(satellite, time)).positionM);
  const bare = sensorGroundView(base, satellite.id, null, time)!;
  assert.ok(angle(bare.center, below) < 0.02 * DEG);
  assert.equal(bare.widthM, null);
  const nadir = sensorGroundView(withSensor({ mode: "nadir" }), satellite.id, "cam", time)!;
  assert.ok(angle(nadir.center, below) < 0.3 * DEG);
  assert.ok(Math.abs(nadir.widthM! / (2 * below.heightM * Math.tan(1 * DEG)) - 1) < 0.05, `width ${nadir.widthM}`);
  const tilted = sensorGroundView(withSensor({ mode: "custom", offNadirRad: 30 * DEG, azimuthRad: 0 }), satellite.id, "cam", time)!;
  assert.ok(angle(tilted.center, nadir.center) > 1 * DEG && tilted.widthM! > nadir.widthM!);
  assert.equal(sensorGroundView(withSensor({ mode: "custom", offNadirRad: 120 * DEG, azimuthRad: 0 }), satellite.id, "cam", time), null);
  assert.throws(() => sensorGroundView(base, satellite.id, "missing", time), /no sensor/);
});

test("what a sensor sees is its own cone or rectangle, whatever the ground does to the footprint", () => {
  const range = (mission: Mission) => { const { center } = sensorGroundView(mission, satellite.id, "cam", time)!, at = eciToEcef(propagateSatellite(satellite, time)).positionM, hit = geodeticToEcef(center); return Math.hypot(at[0] - hit[0], at[1] - hit[1], at[2] - hit[2]); };
  for (const offNadirRad of [5 * DEG, 45 * DEG]) {
    const mission = withSensor({ mode: "custom", offNadirRad, azimuthRad: 70 * DEG }), view = sensorGroundView(mission, satellite.id, "cam", time)!, cone = 2 * range(mission) * Math.tan(1 * DEG);
    assert.ok(Math.abs(view.viewM!.widthM / cone - 1) < 0.01 && Math.abs(view.viewM!.heightM / cone - 1) < 0.01, `${JSON.stringify(view.viewM)} for ${cone}`);
    assert.ok(view.widthM! >= 0.99 * cone, "the footprint is at least as wide");
  }
  assert.equal(sensorGroundView(base, satellite.id, null, time)!.viewM, null);
});

test("a radar with nothing to look at but straight down looks to the right of its track, and any other pointing is kept", () => {
  const high = { ...satellite, id: "high", orbit: { ...satellite.orbit!, semiMajorAxisM: 42_164_000 } }, mission = { ...base, satellites: [satellite, high] };
  for (const { id } of mission.satellites) {
    const state = propagateSatellite(mission.satellites.find(item => item.id === id)!, time), at = eciToEcef(state).positionM, { center } = radarSideView(mission, id, time), ground = geodeticToEcef(center);
    const line = at.map((value, axis) => value - ground[axis]!), up = [Math.cos(center.latitudeRad) * Math.cos(center.longitudeRad), Math.cos(center.latitudeRad) * Math.sin(center.longitudeRad), Math.sin(center.latitudeRad)];
    const incidence = Math.acos(line.reduce((sum, value, axis) => sum + value * up[axis]!, 0) / Math.hypot(...line));
    assert.ok(Math.abs(incidence - RADAR_INCIDENCE_RAD) < 0.5 * DEG, `${id} ${incidence / DEG}`);
    // Right of the track: against the orbit's normal.
    const after = eciToEcef(propagateSatellite(mission.satellites.find(item => item.id === id)!, time + 1)).positionM, normal = [at[1] * after[2] - at[2] * after[1], at[2] * after[0] - at[0] * after[2], at[0] * after[1] - at[1] * after[0]];
    if (id === satellite.id) assert.ok(ground.reduce((sum, value, axis) => sum + value * normal[axis]!, 0) < 0);
  }
  const aside = (pointing: Sensor["pointing"], extra = {}) => { const made = withSensor(pointing); return radarLooksAside({ ...made, satellites: [{ ...made.satellites[0]!, sensors: [{ ...made.satellites[0]!.sensors[0]!, ...extra }] }] }, satellite.id, "cam", time); };
  assert.ok(aside({ mode: "nadir" }) && aside({ mode: "custom", offNadirRad: 0, azimuthRad: 0 }) && radarLooksAside(base, satellite.id, null, time));
  assert.ok(!aside({ mode: "custom", offNadirRad: 30 * DEG, azimuthRad: 0 }) && !aside({ mode: "nadir" }, { slew: [{ timeS: 0, pointing: { mode: "nadir" } }] }));
  // Only the radar: a camera still looks straight down.
  const aim = { targetId: BORESIGHT, satelliteId: satellite.id, satelliteName: "", targetName: "", place: "", sizeM: 800, sensorFov: false } as unknown as Aim;
  assert.deepEqual(placeOf(base, { ...aim, mode: "sar" }, time).position, radarSideView(base, satellite.id, time).center);
  assert.deepEqual(placeOf(base, { ...aim, mode: "optical" }, time).position, sensorGroundView(base, satellite.id, null, time)!.center);
});

test("a camera as far as the Moon keeps to lenses and mirrors that a picture can be worked out for", () => {
  const shot = { settings: { sensor: { ifovRad: 1e-6, apertureDiameterM: 0.5 } }, fit: true, nightGain: false } as unknown as OpticalShot;
  const at = (rangeM: number) => cameraAt(shot, { sensorLocalM: [0, 0, rangeM], illumination: { sunLocal: [0, 0, 1] } } as unknown as Parameters<typeof cameraAt>[1]).sensor!;
  assert.deepEqual([at(5e5).ifovRad, at(5e5).apertureDiameterM], [1e-6, 0.5]);
  assert.ok(Math.abs(at(1e7).ifovRad! / 1e-7 - 1) < 1e-9 && Math.abs(at(1e7).apertureDiameterM! / 5 - 1) < 1e-9);
  assert.ok(at(3.8e8).ifovRad! >= 1e-8 && at(3.8e8).apertureDiameterM! <= 50);
});
