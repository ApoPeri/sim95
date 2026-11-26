import assert from "node:assert/strict";
import { test } from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { earthLimbOffNadirRad, sensorBasis, validateSensor } from "../../src/core/sensors/sensors.ts";
import type { CartesianState, Sensor, Vector3 } from "../../src/core/types.ts";

const deg = Math.PI / 180;
const sensor = (aboveLimbDeg: number, azimuthDeg = 0): Sensor => ({
  id: "nei", name: "NEI camera", geometry: { shape: "cone", halfAngleRad: 2 * deg },
  pointing: { mode: "limb", aboveLimbRad: aboveLimbDeg * deg, azimuthRad: azimuthDeg * deg },
  constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 },
});
const state = (radiusM: number): CartesianState<"ECI"> => {
  const speed = Math.sqrt(3.986004418e14 / radiusM);
  return { frame: "ECI", timeUnixS: 1.7e9, positionM: [radiusM, 0, 0], velocityMps: [0, speed, 0] };
};
const angleFromNadir = (boresight: Vector3, position: Vector3): number => {
  const r = Math.hypot(...position);
  return Math.acos(-(boresight[0] * position[0] + boresight[1] * position[1] + boresight[2] * position[2]) / r / Math.hypot(...boresight));
};

test("off-limb pointing holds the boresight a set angle above the Earth's limb at any altitude", () => {
  for (const altitudeM of [500e3, 2000e3, 20000e3, 35786e3]) {
    const s = state(WGS84_SEMI_MAJOR_AXIS_M + altitudeM);
    const limb = Math.asin(WGS84_SEMI_MAJOR_AXIS_M / (WGS84_SEMI_MAJOR_AXIS_M + altitudeM));
    assert.ok(Math.abs(earthLimbOffNadirRad(s.positionM) - limb) < 1e-12);
    const boresight = sensorBasis(sensor(5), s).z;
    assert.ok(Math.abs(angleFromNadir(boresight, s.positionM) - (limb + 5 * deg)) < 1e-9, `${altitudeM}`);
    // A 5° look above the limb clears the Earth: the line of sight never meets the sphere.
    const r = s.positionM, d = boresight;
    const b = r[0] * d[0] + r[1] * d[1] + r[2] * d[2];
    assert.ok(b * b - (Math.hypot(...r) ** 2 - WGS84_SEMI_MAJOR_AXIS_M ** 2) < 0 || b > 0);
  }
});

test("off-limb azimuth follows the custom-pointing convention and is validated", () => {
  const s = state(WGS84_SEMI_MAJOR_AXIS_M + 600e3);
  const limb = sensorBasis(sensor(5, 90), s).z;
  const custom = sensorBasis({ ...sensor(0), pointing: { mode: "custom", offNadirRad: earthLimbOffNadirRad(s.positionM) + 5 * deg, azimuthRad: 90 * deg } }, s).z;
  for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(limb[i]! - custom[i]!) < 1e-12);
  assert.throws(() => validateSensor(sensor(120)), /aboveLimbRad/);
});
