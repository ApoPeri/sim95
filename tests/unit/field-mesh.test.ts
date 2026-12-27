import assert from "node:assert/strict";
import test from "node:test";
import { drawnField, type FieldKind, fieldUnit } from "../../src/app/viewer/field-mesh.ts";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { computeRequiredEirpFootprint } from "../../src/core/network/rf.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { createDefaultMission, createDefaultSensorAdvanced } from "../../src/core/scenario/mission.ts";
import { sensorBasis } from "../../src/core/sensors/sensors.ts";

const satellite = createDefaultMission(1.78e9).satellites[0]!, state = propagateSatellite(satellite, satellite.orbit!.epochUnixS);
const sensor = { ...satellite.sensors[0]!, geometry: { shape: "cone", halfAngleRad: 0.12 } as const, pointing: { mode: "nadir" } as const, advanced: createDefaultSensorAdvanced() };
const source = (kind: FieldKind, minValue: number, maxValue: number) => ({ kind, sensor, state, ecefPositionM: eciToEcef(state).positionM, basis: sensorBasis(sensor, state), scale: { minValue, maxValue, colorScale: "rdylgn", steps: 0, logarithmic: kind === "gsd" } });

test("every kind of footprint field becomes arrays ready to draw, just above the ground", () => {
  for (const kind of ["rf", "gsd", "custom"] as const) {
    const { mesh, samples, minValue, maxValue, body } = drawnField(source(kind, 1, 50))!;
    assert.ok(mesh && samples > 100 && minValue <= maxValue && body === "earth", kind);
    assert.equal(mesh.positions.length, mesh.units.length * 3);
    assert.equal(mesh.indices.length % 3, 0);
    assert.ok(mesh.indices.every(index => index < mesh.units.length));
    for (let at = 0; at < mesh.positions.length; at += 3) { const radius = Math.hypot(...mesh.positions.subarray(at, at + 3)); assert.ok(radius > 0.9965 && radius < 1.0005, `${kind} ${radius}`); }
  }
});

test("required EIRP without a range of its own is coloured over the footprint's", () => {
  const auto = drawnField(source("rf", 0, 0))!, footprint = computeRequiredEirpFootprint(sensor, state, eciToEcef(state).positionM, sensor.advanced.rf);
  assert.deepEqual([auto.minValue, auto.maxValue], [footprint.minEirpDbm, footprint.maxEirpDbm]);
  const scale = { minValue: auto.minValue, maxValue: auto.maxValue, colorScale: "rdylgn", steps: 0, logarithmic: false };
  assert.deepEqual([...auto.mesh!.units], footprint.mesh!.vertices.map(vertex => Math.fround(fieldUnit(vertex.requiredEirpDbm, scale))));
});
