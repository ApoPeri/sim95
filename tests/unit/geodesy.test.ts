import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, TAU, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToGeodetic, geodeticToEcef, liftAboveEllipsoid } from "../../src/core/frames/geodesy.ts";
import type { GeodeticPosition, Vector3 } from "../../src/core/types.ts";
import { magnitude } from "../../src/core/vector.ts";

function near(actual: number, expected: number, tolerance = 1e-8): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 1e-8): void {
  for (const index of [0, 1, 2] as const) near(actual[index], expected[index], tolerance);
}

const northSeaPosition: GeodeticPosition = {
  latitudeRad: (53 + 48 / 60 + 33.82 / 3600) * DEG_TO_RAD,
  longitudeRad: (2 + 7 / 60 + 46.38 / 3600) * DEG_TO_RAD,
  heightM: 73,
};
const northSeaEcefM: Vector3 = [3771793.97, 140253.34, 5124304.35];

test("WGS84 geographic to ECEF matches the independent EPSG:9602 North Sea example", () => {
  vectorNear(geodeticToEcef(northSeaPosition), northSeaEcefM, 0.006);
});

test("WGS84 ECEF to geographic matches the independent EPSG:9602 North Sea example", () => {
  const actual = ecefToGeodetic(northSeaEcefM);
  near(actual.latitudeRad, northSeaPosition.latitudeRad, 2e-9);
  near(actual.longitudeRad, northSeaPosition.longitudeRad, 2e-9);
  near(actual.heightM, 73, 0.01);
});

test("equatorial cardinal axes have the known WGS84 equatorial radius", () => {
  const cases: readonly (readonly [number, Vector3])[] = [
    [0, [6378137, 0, 0]],
    [Math.PI / 2, [0, 6378137, 0]],
    [Math.PI, [-6378137, 0, 0]],
    [-Math.PI / 2, [0, -6378137, 0]],
  ];
  for (const [longitudeRad, expected] of cases) {
    vectorNear(geodeticToEcef({ latitudeRad: 0, longitudeRad, heightM: 0 }), expected);
    const actual = ecefToGeodetic(expected);
    near(actual.latitudeRad, 0);
    near(actual.heightM, 0);
    near(actual.longitudeRad, longitudeRad === Math.PI ? -Math.PI : longitudeRad, 1e-15);
  }
});

test("both poles use the WGS84 polar radius and canonical longitude zero", () => {
  for (const sign of [-1, 1]) {
    const expected: Vector3 = [0, 0, sign * (6356752.314245179 + 250)];
    vectorNear(geodeticToEcef({ latitudeRad: sign * Math.PI / 2, longitudeRad: 1.8, heightM: 250 }), expected, 1e-8);
    const actual = ecefToGeodetic(expected);
    near(actual.latitudeRad, sign * Math.PI / 2, 1e-15);
    assert.equal(actual.longitudeRad, 0);
    near(actual.heightM, 250, 1e-8);
  }
});

test("geodetic latitude uses the ellipsoidal normal, not the geocentric radius", () => {
  const actual = geodeticToEcef({ latitudeRad: Math.PI / 4, longitudeRad: 0, heightM: 0 });
  vectorNear(actual, [4517590.878848932, 0, 4487348.408865919], 1e-8);
  assert.ok(Math.atan2(actual[2], actual[0]) < Math.PI / 4 - 0.003);
});

test("near-pole inversions remain accurate without division by cosine latitude", () => {
  for (const sign of [-1, 1]) {
    const original: GeodeticPosition = { latitudeRad: sign * (Math.PI / 2 - 1e-12), longitudeRad: -2.4, heightM: 1234.5 };
    const restored = ecefToGeodetic(geodeticToEcef(original));
    near(restored.latitudeRad, original.latitudeRad, 5e-16);
    near(restored.longitudeRad, original.longitudeRad, 5e-16);
    near(restored.heightM, original.heightM, 3e-9);
  }
});

test("longitude is periodic on input and normalized to [-pi, pi) on output", () => {
  const standard = geodeticToEcef({ latitudeRad: 0.4, longitudeRad: -0.7, heightM: 100 });
  for (const turns of [-100, -1, 0, 1, 100]) {
    const actual = geodeticToEcef({ latitudeRad: 0.4, longitudeRad: -0.7 + turns * TAU, heightM: 100 });
    vectorNear(actual, standard, 1e-6);
    near(ecefToGeodetic(actual).longitudeRad, -0.7, 2e-13);
  }
  assert.equal(ecefToGeodetic([-WGS84_SEMI_MAJOR_AXIS_M, 0, 0]).longitudeRad, -Math.PI);
  assert.equal(ecefToGeodetic([-WGS84_SEMI_MAJOR_AXIS_M, -0, 0]).longitudeRad, -Math.PI);
});

test("geodetic round trips cover quadrants, negative heights, aircraft and orbital heights", () => {
  for (const latitudeRad of [-1.5, -0.8, -0.01, 0, 0.9, 1.5]) {
    for (const longitudeRad of [-3, -1, 0, 2, 3]) {
      for (const heightM of [-1000, 0, 12000, 400000, 35786000, 1e9]) {
        const original = { latitudeRad, longitudeRad, heightM };
        const restored = ecefToGeodetic(geodeticToEcef(original));
        near(restored.latitudeRad, latitudeRad, 1e-15);
        near(restored.longitudeRad, longitudeRad, 1e-15);
        near(restored.heightM, heightM, Math.max(4e-9, Math.abs(heightM) * 5e-16));
      }
    }
  }
});

test("subsurface coordinates outside the deep interior are supported", () => {
  near(ecefToGeodetic([6377137, 0, 0]).heightM, -1000, 1e-9);
  near(ecefToGeodetic([0, 0, WGS84_SEMI_MINOR_AXIS_M - 1000]).heightM, -1000, 1e-9);
  for (const positionM of [[100000, 200000, 300000], [43000, 100, 100], [1, 1, 50000]] as const) {
    vectorNear(geodeticToEcef(ecefToGeodetic(positionM)), positionM, 5e-9);
  }
});

test("undefined center and nonunique deep-interior positions are explicitly rejected", () => {
  for (const positionM of [[0, 0, 0], [1, 0, 0], [0, 0, 1], [10000, -10000, 10000]] as const) {
    assert.throws(() => ecefToGeodetic(positionM), /center|interior|ambiguous/i);
  }
  assert.throws(() => geodeticToEcef({ latitudeRad: 0, longitudeRad: 0, heightM: -WGS84_SEMI_MAJOR_AXIS_M }), RangeError);
  assert.throws(() => geodeticToEcef({ latitudeRad: Math.PI / 2, longitudeRad: 0, heightM: -WGS84_SEMI_MINOR_AXIS_M + 1 }), RangeError);
});

test("geodesy rejects invalid latitude, nonfinite fields and malformed ECEF vectors", () => {
  for (const latitudeRad of [-Math.PI / 2 - 1e-8, Math.PI / 2 + 1e-8]) {
    assert.throws(() => geodeticToEcef({ latitudeRad, longitudeRad: 0, heightM: 0 }), RangeError);
  }
  for (const invalid of [NaN, Infinity, -Infinity]) {
    for (const key of ["latitudeRad", "longitudeRad", "heightM"] as const) {
      assert.throws(() => geodeticToEcef({ ...northSeaPosition, [key]: invalid }), RangeError);
    }
    for (const positionM of [[invalid, 0, 0], [0, invalid, 0], [0, 0, invalid]] as const) {
      assert.throws(() => ecefToGeodetic(positionM), RangeError);
    }
  }
  assert.throws(() => ecefToGeodetic([1, 2] as unknown as Vector3), RangeError);
  assert.throws(() => ecefToGeodetic([Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE]), RangeError);
});

test("geodesy does not mutate frozen inputs", () => {
  const geographic = Object.freeze({ ...northSeaPosition });
  const cartesian = Object.freeze([...northSeaEcefM]) as Vector3;
  const geographicBefore = structuredClone(geographic);
  const cartesianBefore = [...cartesian];
  geodeticToEcef(geographic);
  ecefToGeodetic(cartesian);
  assert.deepEqual(geographic, geographicBefore);
  assert.deepEqual(cartesian, cartesianBefore);
});

test("liftAboveEllipsoid leaves exterior positions untouched and lifts interior ones radially", () => {
  const outside: Vector3 = [WGS84_SEMI_MAJOR_AXIS_M + 500_000, 0, 0];
  assert.equal(liftAboveEllipsoid(outside, 100), outside);
  for (const direction of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.3, -0.5, 0.81], [-1, -2, 4]] as Vector3[]) {
    const inside: Vector3 = [direction[0] * 1000, direction[1] * 1000, direction[2] * 1000];
    const lifted = liftAboveEllipsoid(inside, 100);
    const height = ecefToGeodetic(lifted).heightM;
    assert.ok(height >= 100 * WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M - 1e-6 && height <= 100 + 1e-6, `height ${height}`);
    const scale = magnitude(lifted) / magnitude(inside);
    for (const index of [0, 1, 2] as const) assert.ok(Math.abs(lifted[index] - inside[index] * scale) < 1e-6);
  }
});

test("liftAboveEllipsoid gives the Earth centre a usable viewpoint and validates its inputs", () => {
  assert.deepEqual(liftAboveEllipsoid([0, 0, 0], 100), [0, 0, WGS84_SEMI_MINOR_AXIS_M + 100]);
  assert.equal(ecefToGeodetic(liftAboveEllipsoid([WGS84_SEMI_MAJOR_AXIS_M, 0, 0], 0)).heightM, 0);
  assert.throws(() => liftAboveEllipsoid([Number.NaN, 0, 0], 100), RangeError);
  assert.throws(() => liftAboveEllipsoid([1000, 0, 0], -1), RangeError);
});
