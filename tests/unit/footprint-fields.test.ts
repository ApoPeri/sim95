import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_ROTATION_RAD_S, DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import {
  compileFootprintExpression, computeCustomFootprint, computeGsdFootprint, dipoleFieldMagnitudeNt, footprintExpressionVariables,
  groundSampleDistanceM, gsdAngularResolutionRad, quantizeUnit, sampleSensorFootprint, scalarToColor,
} from "../../src/core/sensors/footprint-fields.ts";
import { createDefaultSensorAdvanced } from "../../src/core/scenario/mission.ts";
import { gainPatternCsvTemplate, lookupGainPattern, parseGainPatternCsv, requiredEirp } from "../../src/core/network/rf.ts";
import { magnitude } from "../../src/core/vector.ts";
import type { CartesianState, Sensor } from "../../src/core/types.ts";

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected} ± ${tolerance}`);
}

const altitudeM = 500_000;
const radiusM = WGS84_SEMI_MAJOR_AXIS_M + altitudeM;
const timeUnixS = 1_700_000_000;
const state: CartesianState<"ECI"> = { frame: "ECI", timeUnixS, positionM: [radiusM, 0, 0], velocityMps: [0, Math.sqrt(EARTH_MU_M3_S2 / radiusM), 0] };
const cone = (halfAngleDeg: number): Sensor => ({ id: "s", name: "s", geometry: { shape: "cone", halfAngleRad: halfAngleDeg * DEG_TO_RAD }, pointing: { mode: "nadir" } });
const defaults = createDefaultSensorAdvanced();

test("GSD angular resolution: pixel IFOV and Rayleigh diffraction limit", () => {
  close(gsdAngularResolutionRad({ ...defaults.gsd, usePixelParams: true, sensorWidthMm: 36, pixelCountX: 4096, focalLengthMm: 1000 }), 36 / 4096 / 1000, 1e-15);
  close(gsdAngularResolutionRad({ ...defaults.gsd, usePixelParams: false, wavelengthNm: 550, mirrorDiameterMm: 300 }), 1.22 * 550e-9 / 0.3, 1e-15);
  assert.equal(gsdAngularResolutionRad({ ...defaults.gsd, usePixelParams: false, mirrorDiameterMm: 0 }), Infinity);
});

test("GSD projection: R·θ at zenith, √(1/sin e) stretch off-zenith, infinite at the horizon", () => {
  close(groundSampleDistanceM(500_000, Math.PI / 2, 1e-6), 0.5, 1e-12);
  close(groundSampleDistanceM(1_000_000, 30 * DEG_TO_RAD, 1e-6), Math.SQRT2, 1e-12);
  assert.equal(groundSampleDistanceM(1_000_000, 0, 1e-6), Infinity);
});

test("GSD footprint of a nadir cone is minimised near nadir and bounded by the cone edge", () => {
  const gsd = { ...defaults.gsd, enabled: true, resolutionDeg: 0.25 };
  const theta = gsdAngularResolutionRad(gsd);
  const field = computeGsdFootprint(cone(20), state, gsd);
  assert.ok(field.points.length > 20);
  close(field.minValue, altitudeM * theta, altitudeM * theta * 0.02);
  assert.ok(field.maxValue > field.minValue);
  const edgeRange = 520_000 / Math.cos(20 * DEG_TO_RAD);
  assert.ok(field.maxValue < edgeRange * theta * 1.2);
});

test("footprint samples stay inside the sensor half-angle", () => {
  const custom = { ...defaults.custom, enabled: true, expression: "offNadirDeg", resolutionDeg: 0.25 };
  const field = computeCustomFootprint(cone(15), state, custom);
  assert.ok(field.points.length > 20);
  assert.ok(field.maxValue <= 15 + 1e-9);
  assert.ok(field.minValue < 1.5);
  const range = computeCustomFootprint(cone(15), state, { ...custom, expression: "rangeKm" });
  close(range.minValue, altitudeM / 1000, 2);
});

test("expression variables obey kinematic identities", () => {
  const vars = { rows: [] as ReturnType<typeof footprintExpressionVariables>[] };
  sampleSensorFootprint(cone(30), state, 0.5, sample => { vars.rows.push(footprintExpressionVariables(cone(30), state, sample)); return 0; });
  assert.ok(vars.rows.length > 5);
  for (const v of vars.rows) {
    close(v.rangeM, v.rangeKm * 1000, 1e-6);
    close(Math.hypot(v.localX, v.localY, v.localZ), v.rangeKm, 1e-6);
    close(v.closingVelocityMps, -v.rangeRateMps, 1e-12);
    close(v.offNadirDeg, v.offBoresightDeg, 1e-6);
    assert.ok(v.crossTrackVelocityMps <= v.transverseVelocityMps + 1e-6);
    assert.equal(v.isDaylight, v.sunElevationDeg > 0 ? 1 : 0);
    close(v.satAltKm, altitudeM / 1000, 1e-6);
    assert.ok(Number.isFinite(v.radialAccelMps2));
  }
});

test("range rate is zero at the sub-satellite point and angular rate matches v/h", () => {
  const sample = { rows: [] as ReturnType<typeof footprintExpressionVariables>[] };
  sampleSensorFootprint(cone(2), state, 0.02, s => { sample.rows.push(footprintExpressionVariables(cone(2), state, s)); return 0; });
  const nearest = sample.rows.reduce((a, b) => (a.rangeKm < b.rangeKm ? a : b));
  assert.ok(Math.abs(nearest.rangeRateMps) < 30);
  const relativeSpeed = magnitude(state.velocityMps) - EARTH_ROTATION_RAD_S * WGS84_SEMI_MAJOR_AXIS_M;
  close(nearest.angularRateDegSec, (relativeSpeed / (nearest.rangeKm * 1000)) / DEG_TO_RAD, 0.01);
});

test("compiled expressions coerce booleans and reject unknown names at compile time", () => {
  const vars = { elevationDeg: 45 } as unknown as Parameters<ReturnType<typeof compileFootprintExpression>>[0];
  assert.equal(compileFootprintExpression("elevationDeg > 30")(vars), 1);
  assert.throws(() => compileFootprintExpression("undefinedName * 2"), /Unknown variable/);
  assert.throws(() => compileFootprintExpression("   "));
});

test("dipole field: 2·B0 at the geomagnetic pole, B0 on the geomagnetic equator", () => {
  close(dipoleFieldMagnitudeNt(80.65 * DEG_TO_RAD, -72.68 * DEG_TO_RAD), 60000, 1e-6);
  close(dipoleFieldMagnitudeNt(-9.35 * DEG_TO_RAD, -72.68 * DEG_TO_RAD), 30000, 1e-6);
});

test("colour mapping quantizes and supports log scales", () => {
  close(quantizeUnit(0.01, 4), 0.125, 1e-12);
  close(quantizeUnit(0.99, 4), 0.875, 1e-12);
  assert.equal(quantizeUnit(0.37, 0), 0.37);
  assert.deepEqual(scalarToColor(10, 1, 100, "grayscale", 0, true), { r: 0.5, g: 0.5, b: 0.5 });
  assert.deepEqual(scalarToColor(50, 0, 100, "grayscale"), { r: 0.5, g: 0.5, b: 0.5 });
});

test("gain pattern: parse, bilinear lookup, clamping, and sparse fill", () => {
  const pattern = parseGainPatternCsv("# c\nazimuth_deg,elevation_deg,gain_dbi\n0,0,30\n90,0,20\n0,10,10\n90,10,0\n");
  assert.equal(pattern.rowCount, 4);
  close(lookupGainPattern(pattern, 45, 5), 15, 1e-9);
  close(lookupGainPattern(pattern, -10, -10), 30, 1e-9);
  const sparse = parseGainPatternCsv("0 0 10\n90 0 20\n0 10 30\n");
  close(lookupGainPattern(sparse, 90, 10), 25, 1e-9);
  const template = parseGainPatternCsv(gainPatternCsvTemplate());
  assert.equal(template.rowCount, 96);
  close(lookupGainPattern(template, 0, 0), 30, 1e-9);
  assert.throws(() => parseGainPatternCsv("azimuth,elevation,gain\n"));
});

test("required EIRP with a flat gain pattern equals the constant-gain result", () => {
  const rf = { ...defaults.rf, rxGainDbi: 17 };
  const flat = parseGainPatternCsv("0,0,17\n0,90,17\n");
  const satEcef: [number, number, number] = [radiusM, 0, 0];
  const constant = requiredEirp(satEcef, 1 * DEG_TO_RAD, 1 * DEG_TO_RAD, rf, 0);
  const patterned = requiredEirp(satEcef, 1 * DEG_TO_RAD, 1 * DEG_TO_RAD, { ...rf, rxGainDbi: 0, gainPattern: flat }, 0);
  close(patterned.requiredEirpDbm, constant.requiredEirpDbm, 1e-9);
  const tapered = parseGainPatternCsv("0,0,30\n0,90,-60\n");
  const offAxis = requiredEirp(satEcef, 5 * DEG_TO_RAD, 0, { ...rf, gainPattern: tapered }, 0);
  close(offAxis.requiredEirpDbm, requiredEirp(satEcef, 5 * DEG_TO_RAD, 0, { ...rf, rxGainDbi: 30 - 90 * offAxis.offNadirAngleDeg / 90 }, 0).requiredEirpDbm, 1e-9);
});

test("a footprint field's mesh fills the footprint to its edge at any latitude, and its edge lies on the cone", () => {
  const sensor = cone(40);
  const areaKm2 = (latitudeDeg: number): number => {
    const lat = latitudeDeg * DEG_TO_RAD;
    // 500 km above the ellipsoid (geocentric radius of the surface at this latitude, plus altitude).
    const a = WGS84_SEMI_MAJOR_AXIS_M, b = WGS84_SEMI_MINOR_AXIS_M;
    const r = a * b / Math.hypot(b * Math.cos(lat), a * Math.sin(lat)) + altitudeM;
    const polar: CartesianState<"ECI"> = { frame: "ECI", timeUnixS, positionM: [r * Math.cos(lat), 0, r * Math.sin(lat)], velocityMps: [0, Math.sqrt(EARTH_MU_M3_S2 / r), 0] };
    const { vertices, triangles } = sampleSensorFootprint(sensor, polar, 0.5, () => 1).mesh!;
    let area = 0;
    const unit = (v: (typeof vertices)[number]) => [Math.cos(v.latitudeRad) * Math.cos(v.longitudeRad), Math.cos(v.latitudeRad) * Math.sin(v.longitudeRad), Math.sin(v.latitudeRad)];
    for (let index = 0; index < triangles.length; index += 3) {
      const [a, b, c] = [0, 1, 2].map(k => unit(vertices[triangles[index + k]!]!));
      const u = b!.map((x, j) => x - a![j]!), w = c!.map((x, j) => x - a![j]!);
      area += Math.hypot(u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!) / 2;
    }
    return area * (WGS84_SEMI_MAJOR_AXIS_M / 1000) ** 2;
  };
  // The same cone covers about the same ground at the equator, at 60° and near the pole (the box
  // that bounds the sampling used to cut the footprint off in longitude at high latitudes).
  const equator = areaKm2(0);
  for (const latitude of [60, 80, 88]) close(areaKm2(latitude) / equator, 1, 0.02);
});
