import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { sensorGroundView } from "../../src/core/imaging/sensor-view.ts";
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
