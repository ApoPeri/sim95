import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { hasEarthLineOfSight, observeGroundStation } from "../../src/core/environment/observation.ts";
import type { CartesianState, GroundStation, Vector3 } from "../../src/core/types.ts";

const a = WGS84_SEMI_MAJOR_AXIS_M;
const b = WGS84_SEMI_MINOR_AXIS_M;
const equatorStation: GroundStation = { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad: 0 };

function near(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function target(positionM: Vector3, velocityMps: Vector3 = [0, 0, 0]): CartesianState<"ECEF"> {
  return { frame: "ECEF", timeUnixS: 946728000, positionM, velocityMps };
}

test("equatorial ENU cardinal azimuths run clockwise from true north", () => {
  const cases: readonly (readonly [Vector3, number])[] = [
    [[a, 0, 1000], 0],
    [[a, 1000, 0], Math.PI / 2],
    [[a, 0, -1000], Math.PI],
    [[a, -1000, 0], 3 * Math.PI / 2],
  ];
  for (const [positionM, expectedAzimuth] of cases) {
    const actual = observeGroundStation(equatorStation, target(positionM));
    assert.notEqual(actual.azimuthRad, null);
    near(actual.azimuthRad!, expectedAzimuth);
    near(actual.elevationRad, 0);
    near(actual.rangeM, 1000);
    near(actual.rangeRateMps, 0);
    assert.equal(actual.visible, true);
  }
});

test("Z is north at the equator, not up; zenith and nadir have null azimuth", () => {
  const zenith = observeGroundStation(equatorStation, target([a + 1000, 0, 0]));
  assert.equal(zenith.azimuthRad, null);
  near(zenith.elevationRad, Math.PI / 2);
  assert.equal(zenith.visible, true);
  const nadir = observeGroundStation(equatorStation, target([a - 1000, 0, 0]));
  assert.equal(nadir.azimuthRad, null);
  near(nadir.elevationRad, -Math.PI / 2);
  assert.equal(nadir.visible, false);
});

test("the geodetic ellipsoid normal defines up away from the equator", () => {
  const station: GroundStation = { latitudeRad: Math.PI / 4, longitudeRad: 0, heightM: 0, minimumElevationRad: Math.PI / 2 };
  const positionM: Vector3 = [4517590.878848932 + 1000 / Math.SQRT2, 0, 4487348.408865919 + 1000 / Math.SQRT2];
  const actual = observeGroundStation(station, target(positionM));
  assert.equal(actual.azimuthRad, null);
  near(actual.elevationRad, Math.PI / 2);
  near(actual.rangeM, 1000, 1e-8);
  assert.equal(actual.visible, true);
});

test("station longitude rotates east and north into the proper ECEF axes", () => {
  const station: GroundStation = { ...equatorStation, longitudeRad: Math.PI / 2 };
  const position = geodeticToEcef(station);
  const east = observeGroundStation(station, target([position[0] - 1000, position[1], position[2]]));
  near(east.azimuthRad!, Math.PI / 2);
  near(east.elevationRad, 0);
  const up = observeGroundStation(station, target([position[0], position[1] + 1000, position[2]]));
  assert.equal(up.azimuthRad, null);
  near(up.elevationRad, Math.PI / 2);
});

test("polar ENU uses station longitude to fix the otherwise arbitrary north meridian", () => {
  for (const sign of [-1, 1]) {
    const station: GroundStation = { ...equatorStation, latitudeRad: sign * Math.PI / 2 };
    const east = observeGroundStation(station, target([0, 1000, sign * b]));
    near(east.azimuthRad!, Math.PI / 2);
    near(east.elevationRad, 0);
    const north = observeGroundStation(station, target([-sign * 1000, 0, sign * b]));
    near(north.azimuthRad!, 0);
    near(north.elevationRad, 0);
    const up = observeGroundStation(station, target([0, 0, sign * (b + 1000)]));
    assert.equal(up.azimuthRad, null);
    near(up.elevationRad, Math.PI / 2);
    assert.equal(up.visible, true);
  }
});

test("range and range rate use relative ECEF velocity with positive receding sign", () => {
  const receding = observeGroundStation(equatorStation, target([a + 3000, 4000, 0], [3, 4, 9]));
  near(receding.rangeM, 5000);
  near(receding.rangeRateMps, 5);
  near(receding.azimuthRad!, Math.PI / 2);
  near(receding.elevationRad, Math.atan2(3, 4));
  near(observeGroundStation(equatorStation, target([a + 3000, 4000, 0], [-3, -4, -9])).rangeRateMps, -5);
  near(observeGroundStation(equatorStation, target([a + 3000, 4000, 0], [0, 0, 0])).rangeRateMps, 0);
  const before = observeGroundStation(equatorStation, target([a + 2999.7, 3999.6, -0.9]));
  const after = observeGroundStation(equatorStation, target([a + 3000.3, 4000.4, 0.9]));
  near(receding.rangeRateMps, (after.rangeM - before.rangeM) / 0.2, 1e-7);
});

test("minimum elevation includes its boundary and filters lower clear targets", () => {
  const station: GroundStation = { ...equatorStation, minimumElevationRad: Math.PI / 4 };
  assert.equal(observeGroundStation(station, target([a + 1000, 1000, 0])).visible, true);
  assert.equal(observeGroundStation(station, target([a + 999, 1000, 0])).visible, false);
  assert.equal(observeGroundStation(station, target([a + 1001, 1000, 0])).visible, true);
});

test("elevated stations retain ellipsoid occultation and the separate elevation mask", () => {
  const station: GroundStation = { ...equatorStation, heightM: 1000 };
  const stationM: Vector3 = [a + 1000, 0, 0];
  const clearBelowHorizon: Vector3 = [a + 500, 100000, 0];
  assert.equal(hasEarthLineOfSight(stationM, clearBelowHorizon), true);
  assert.equal(observeGroundStation(station, target(clearBelowHorizon)).visible, false);
  const oppositeSide: Vector3 = [-a - 1000, 0, 0];
  assert.equal(hasEarthLineOfSight(stationM, oppositeSide), false);
  assert.equal(observeGroundStation(station, target(oppositeSide)).visible, false);
  assert.equal(observeGroundStation(station, target([a + 2000, 100000, 0])).visible, true);
});

test("ellipsoid LOS permits tangent segments without an inflated planet", () => {
  assert.equal(hasEarthLineOfSight([a, -1000, 0], [a, 1000, 0]), true);
  assert.equal(hasEarthLineOfSight([-1000, 0, b], [1000, 0, b]), true);
  assert.equal(hasEarthLineOfSight([a + 1e-6, -1000, 0], [a + 1e-6, 1000, 0]), true);
  assert.equal(hasEarthLineOfSight([a - 1e-6, -1000, 0], [a - 1e-6, 1000, 0]), false);
  assert.equal(hasEarthLineOfSight([-1000, 0, (a + b) / 2], [1000, 0, (a + b) / 2]), true);
});

test("oblique long-distance tangencies tolerate only coordinate-scale roundoff", () => {
  for (let index = 0; index < 128; index += 1) {
    const longitude = index * 0.137;
    const latitude = index * 0.191;
    const normal: Vector3 = [Math.cos(longitude) * Math.cos(latitude), Math.sin(longitude) * Math.cos(latitude), Math.sin(latitude)];
    const tangent: Vector3 = [-Math.sin(longitude), Math.cos(longitude), 0];
    const endpoint = (extent: number, radius = 1): Vector3 => [
      a * (radius * normal[0] + extent * tangent[0]),
      a * (radius * normal[1] + extent * tangent[1]),
      b * (radius * normal[2] + extent * tangent[2]),
    ];
    assert.equal(hasEarthLineOfSight(endpoint(-1000), endpoint(1000)), true);
    assert.equal(hasEarthLineOfSight(endpoint(1000), endpoint(-1000)), true);
    assert.equal(hasEarthLineOfSight(endpoint(-1000, 1 - 0.001 / a), endpoint(1000, 1 - 0.001 / a)), false);
  }
});

test("LOS explicitly rejects distances where roundoff cannot resolve Earth", () => {
  assert.throws(() => hasEarthLineOfSight([1e25, 1e25, 0], [-1e25, -1e25, 0]), /precision|resolve|roundoff/i);
});

test("ellipsoid LOS checks the segment, not the infinite line or just endpoints", () => {
  assert.equal(hasEarthLineOfSight([a + 100, 0, 0], [a + 1000, 0, 0]), true);
  assert.equal(hasEarthLineOfSight([a + 1000, 0, 0], [a + 100, 0, 0]), true);
  assert.equal(hasEarthLineOfSight([2 * a, 0, 0], [-2 * a, 0, 0]), false);
  assert.equal(hasEarthLineOfSight([0, 0, 2 * b], [0, 0, -2 * b]), false);
  assert.equal(hasEarthLineOfSight([a, 0, 0], [0, a, 0]), false);
});

test("ellipsoid LOS rejects interior endpoints and defines coincident segments", () => {
  assert.equal(hasEarthLineOfSight([0, 0, 0], [2 * a, 0, 0]), false);
  assert.equal(hasEarthLineOfSight([2 * a, 0, 0], [a - 1, 0, 0]), false);
  assert.equal(hasEarthLineOfSight([a - 1, 0, 0], [2 * a, 0, 0]), false);
  assert.equal(hasEarthLineOfSight([a, 0, 0], [a, 0, 0]), true);
  assert.equal(hasEarthLineOfSight([2 * a, 0, 0], [2 * a, 0, 0]), true);
  assert.equal(hasEarthLineOfSight([0, 0, 0], [0, 0, 0]), false);
});

test("LOS is symmetric for oblique ellipsoid segments", () => {
  const pairs: readonly (readonly [Vector3, Vector3])[] = [
    [[a + 1000, 3000, -2000], [-1000, a + 1000, 2000]],
    [[a, -1000, 0], [a, 3000, 0]],
    [[1000, 2000, b + 100], [3000, -5000, b + 200]],
  ];
  for (const [first, second] of pairs) assert.equal(hasEarthLineOfSight(first, second), hasEarthLineOfSight(second, first));
});

test("coincident observer and target have undefined angles and throw", () => {
  assert.throws(() => observeGroundStation(equatorStation, target([a, 0, 0])), /coincident|range/i);
  const station = { ...equatorStation, latitudeRad: 0.8, longitudeRad: 1.4, heightM: 1200 };
  assert.throws(() => observeGroundStation(station, target(geodeticToEcef(station))), /coincident|range/i);
});

test("observation rejects negative station heights, invalid masks and runtime frames", () => {
  const validTarget = target([a + 1000, 0, 0]);
  assert.throws(() => observeGroundStation({ ...equatorStation, heightM: -1 }, validTarget), RangeError);
  for (const minimumElevationRad of [-1e-8, Math.PI / 2 + 1e-8]) {
    assert.throws(() => observeGroundStation({ ...equatorStation, minimumElevationRad }, validTarget), RangeError);
  }
  assert.throws(() => observeGroundStation({ ...equatorStation, latitudeRad: 2 }, validTarget), RangeError);
  assert.throws(() => observeGroundStation(equatorStation, { ...validTarget, frame: "ECI" } as unknown as CartesianState<"ECEF">), /frame/i);
});

test("observation and LOS reject NaNs, infinities and malformed vectors", () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    for (const key of ["latitudeRad", "longitudeRad", "heightM", "minimumElevationRad"] as const) {
      assert.throws(() => observeGroundStation({ ...equatorStation, [key]: invalid }, target([a + 1000, 0, 0])), RangeError);
    }
    assert.throws(() => observeGroundStation(equatorStation, { ...target([a + 1000, 0, 0]), timeUnixS: invalid }), RangeError);
    assert.throws(() => observeGroundStation(equatorStation, target([a + 1000, invalid, 0])), RangeError);
    assert.throws(() => observeGroundStation(equatorStation, target([a + 1000, 0, 0], [0, 0, invalid])), RangeError);
    assert.throws(() => hasEarthLineOfSight([a, invalid, 0], [a + 1, 0, 0]), RangeError);
    assert.throws(() => hasEarthLineOfSight([a, 0, 0], [invalid, 0, 0]), RangeError);
  }
  assert.throws(() => hasEarthLineOfSight([1, 2] as unknown as Vector3, [a, 0, 0]), RangeError);
  assert.throws(() => observeGroundStation(equatorStation, target([1, 2] as unknown as Vector3)), RangeError);
});

test("observation and LOS do not mutate any input", () => {
  const station = Object.freeze({ ...equatorStation });
  const state = Object.freeze(target(Object.freeze([a + 3000, 4000, 0] as const), Object.freeze([3, 4, 9] as const)));
  const stateBefore = structuredClone(state);
  const stationBefore = structuredClone(station);
  const first: Vector3 = Object.freeze([a, -1000, 0] as const);
  const second: Vector3 = Object.freeze([a, 1000, 0] as const);
  observeGroundStation(station, state);
  hasEarthLineOfSight(first, second);
  assert.deepEqual(station, stationBefore);
  assert.deepEqual(state, stateBefore);
  assert.deepEqual(first, [a, -1000, 0]);
  assert.deepEqual(second, [a, 1000, 0]);
});
