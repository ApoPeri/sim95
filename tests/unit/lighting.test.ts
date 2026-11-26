import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, ROTATION_REFERENCE_UNIX_S } from "../../src/core/constants.ts";
import { stationLighting } from "../../src/core/environment/lighting.ts";
import { subsolarPoint, sunDirectionEcef, sunDirectionEci } from "../../src/core/environment/sun.ts";
import type { GeodeticPosition } from "../../src/core/types.ts";

const dayS = 86400;

function near(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected} by more than ${tolerance}`);
}

test("subsolar point matches the published J2000 noon geometry", () => {
  const point = subsolarPoint(ROTATION_REFERENCE_UNIX_S);
  near(point.latitudeRad / DEG_TO_RAD, -23.0, 0.15);
  near(point.longitudeRad / DEG_TO_RAD, 0.7, 0.3);
  assert.equal(point.heightM, 0);
});

test("declination reaches the solstice extremes and crosses zero at the equinoxes", () => {
  const june = subsolarPoint(ROTATION_REFERENCE_UNIX_S + 171.5 * dayS);
  const december = subsolarPoint(ROTATION_REFERENCE_UNIX_S - 10.5 * dayS);
  near(june.latitudeRad / DEG_TO_RAD, 23.44, 0.1);
  near(december.latitudeRad / DEG_TO_RAD, -23.44, 0.1);
  const march = subsolarPoint(ROTATION_REFERENCE_UNIX_S + 78.8 * dayS);
  const september = subsolarPoint(ROTATION_REFERENCE_UNIX_S + 265.8 * dayS);
  near(march.latitudeRad / DEG_TO_RAD, 0, 0.3);
  near(september.latitudeRad / DEG_TO_RAD, 0, 0.3);
});

test("subsolar longitude tracks westward at the uniform Earth rotation rate", () => {
  const first = subsolarPoint(ROTATION_REFERENCE_UNIX_S);
  const second = subsolarPoint(ROTATION_REFERENCE_UNIX_S + 3600);
  let deltaDeg = (second.longitudeRad - first.longitudeRad) / DEG_TO_RAD;
  if (deltaDeg < -180) deltaDeg += 360;
  if (deltaDeg > 180) deltaDeg -= 360;
  near(deltaDeg, -15.04, 0.1);
  const daily = subsolarPoint(ROTATION_REFERENCE_UNIX_S + dayS);
  let dailyDelta = (daily.longitudeRad - first.longitudeRad) / DEG_TO_RAD;
  if (dailyDelta < -180) dailyDelta += 360;
  if (dailyDelta > 180) dailyDelta -= 360;
  near(dailyDelta, 0, 0.3);
});

test("sun directions are unit vectors consistent across frames", () => {
  for (const offset of [0, 12345.6, -9e7, 4e8]) {
    const timeUnixS = ROTATION_REFERENCE_UNIX_S + offset;
    const eci = sunDirectionEci(timeUnixS);
    const ecef = sunDirectionEcef(timeUnixS);
    near(Math.hypot(...eci), 1, 1e-12);
    near(Math.hypot(...ecef), 1, 1e-12);
    const point = subsolarPoint(timeUnixS);
    near(ecef[0], Math.cos(point.latitudeRad) * Math.cos(point.longitudeRad), 1e-12);
    near(ecef[1], Math.cos(point.latitudeRad) * Math.sin(point.longitudeRad), 1e-12);
    near(ecef[2], Math.sin(point.latitudeRad), 1e-12);
  }
});

test("station at the subsolar point sees the sun at zenith; antipode sees night", () => {
  const timeUnixS = ROTATION_REFERENCE_UNIX_S + 123456;
  const subsolar = subsolarPoint(timeUnixS);
  const noon = stationLighting(subsolar, timeUnixS);
  near(noon.sunElevationRad, Math.PI / 2, 1e-9);
  assert.equal(noon.daylight, true);
  near(noon.subsolarDistanceRad, 0, 1e-9);
  const antipode: GeodeticPosition = {
    latitudeRad: -subsolar.latitudeRad,
    longitudeRad: subsolar.longitudeRad + Math.PI,
    heightM: 0,
  };
  const night = stationLighting(antipode, timeUnixS);
  near(night.sunElevationRad, -Math.PI / 2, 1e-6);
  assert.equal(night.daylight, false);
  near(night.subsolarDistanceRad, Math.PI, 1e-6);
});

test("sun elevation uses the geodetic normal, not the geocentric radial", () => {
  const timeUnixS = ROTATION_REFERENCE_UNIX_S;
  const subsolar = subsolarPoint(timeUnixS);
  const station: GeodeticPosition = { latitudeRad: subsolar.latitudeRad, longitudeRad: subsolar.longitudeRad, heightM: 0 };
  near(stationLighting(station, timeUnixS).sunElevationRad, Math.PI / 2, 1e-9);
  const polar: GeodeticPosition = { latitudeRad: Math.PI / 2, longitudeRad: 0, heightM: 0 };
  const polarResult = stationLighting(polar, timeUnixS);
  near(polarResult.sunElevationRad, subsolar.latitudeRad, 1e-9);
  assert.equal(polarResult.daylight, subsolar.latitudeRad > 0);
});

test("longitude wraparound is normalized to (-180, 180] degrees", () => {
  for (const offset of [0, 43200, dayS, 100 * dayS, -50 * dayS]) {
    const point = subsolarPoint(ROTATION_REFERENCE_UNIX_S + offset);
    assert.ok(point.longitudeRad > -Math.PI && point.longitudeRad <= Math.PI, `longitude ${point.longitudeRad}`);
  }
  const station: GeodeticPosition = { latitudeRad: 0, longitudeRad: Math.PI + 0.5, heightM: 0 };
  const wrapped = stationLighting(station, ROTATION_REFERENCE_UNIX_S);
  const equivalent = stationLighting({ ...station, longitudeRad: -Math.PI + 0.5 }, ROTATION_REFERENCE_UNIX_S);
  near(wrapped.sunElevationRad, equivalent.sunElevationRad, 1e-9);
});

test("lighting rejects nonfinite inputs and out-of-range latitude", () => {
  const station: GeodeticPosition = { latitudeRad: 0, longitudeRad: 0, heightM: 0 };
  for (const invalid of [NaN, Infinity, -Infinity]) {
    assert.throws(() => stationLighting(station, invalid), RangeError);
    assert.throws(() => stationLighting({ ...station, longitudeRad: invalid }, 0), RangeError);
    assert.throws(() => stationLighting({ ...station, heightM: invalid }, 0), RangeError);
    assert.throws(() => subsolarPoint(invalid), RangeError);
    assert.throws(() => sunDirectionEci(invalid), RangeError);
  }
  assert.throws(() => stationLighting({ ...station, latitudeRad: Math.PI / 2 + 1e-9 }, 0), RangeError);
  assert.throws(() => stationLighting({ ...station, latitudeRad: -Math.PI / 2 - 1e-9 }, 0), RangeError);
});

test("subsolar distance is symmetric and bounded", () => {
  const timeUnixS = ROTATION_REFERENCE_UNIX_S + 7777;
  for (const latitudeDeg of [-80, -30, 0, 45, 80]) {
    for (const longitudeDeg of [-170, -60, 0, 90, 179]) {
      const station: GeodeticPosition = { latitudeRad: latitudeDeg * DEG_TO_RAD, longitudeRad: longitudeDeg * DEG_TO_RAD, heightM: 0 };
      const result = stationLighting(station, timeUnixS);
      assert.ok(result.subsolarDistanceRad >= 0 && result.subsolarDistanceRad <= Math.PI + 1e-12);
      assert.equal(result.daylight, result.subsolarDistanceRad < Math.PI / 2);
    }
  }
});

test("sun model accepts large finite timestamps without throwing", () => {
  const point = subsolarPoint(ROTATION_REFERENCE_UNIX_S + 1e12);
  assert.ok(Number.isFinite(point.latitudeRad) && Number.isFinite(point.longitudeRad));
  assert.ok(Math.abs(point.latitudeRad) <= Math.PI / 2 + 1e-12);
  assert.ok(point.longitudeRad > -Math.PI && point.longitudeRad <= Math.PI);
});
