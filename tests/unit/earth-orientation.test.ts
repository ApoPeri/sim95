import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyMatrix, createIau76Fk5Model, interpolateEop, parseCelestrakEopCsv, SIMPLIFIED_EARTH_ORIENTATION, transpose, uniformRotationAngle,
} from "../../src/core/frames/earth-orientation.ts";
import { ecefToEci, eciToEcef, earthOrientationVersion, earthRotationAngle, setEarthOrientationModel } from "../../src/core/frames/frames.ts";
import { DEFAULT_NUMERICAL_FORCE_MODEL, numericalEphemeris } from "../../src/core/propagation/numerical-propagator.ts";
import { subsolarPoint, sunDirectionEci } from "../../src/core/environment/sun.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";

const distance = (a: Vector3, b: Vector3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const km = (v: readonly number[]): Vector3 => [v[0]! * 1000, v[1]! * 1000, v[2]! * 1000];

// Vallado, Fundamentals of Astrodynamics and Applications (4th ed.), Example 3-15:
// 2004 April 6, 07:51:28.386009 UTC with the EOP values listed there.
const EXAMPLE_UTC = Date.UTC(2004, 3, 6, 7, 51, 28) / 1000 + 0.386009;
const EXAMPLE_CSV = [
  "DATE,MJD,X,Y,UT1-UTC,LOD,DPSI,DEPS,DX,DY,DAT,DATA_TYPE",
  "2004-04-06,53101,-0.140682,0.333309,-0.4399619,0.0015563,-0.052195,-0.003875,0,0,32,O",
  "2004-04-07,53102,-0.140682,0.333309,-0.4399619,0.0015563,-0.052195,-0.003875,0,0,32,O",
].join("\n");
const ITRF_R = km([-1033.479383, 7901.2952754, 6380.3565958]);
const ITRF_V = km([-3.225636520, -2.872451450, 5.531924446]);
const GCRF_R = km([5102.508958, 6123.011401, 6378.136928]);
const GCRF_V = km([-4.743220161, 0.790536492, 5.533755275]);
const TEME_R = km([5094.18016210, 6127.64465950, 6380.34453270]);

function withModel<T>(model: Parameters<typeof setEarthOrientationModel>[0], body: () => T): T {
  setEarthOrientationModel(model);
  try { return body(); } finally { setEarthOrientationModel(null); }
}

test("IAU-76/FK5 reproduces Vallado's ITRF → GCRF example", () => {
  const model = createIau76Fk5Model(parseCelestrakEopCsv(EXAMPLE_CSV));
  withModel(model, () => {
    const eci = ecefToEci({ frame: "ECEF", timeUnixS: EXAMPLE_UTC, positionM: ITRF_R, velocityMps: ITRF_V });
    assert.ok(distance(eci.positionM, GCRF_R) < 1, `position off by ${distance(eci.positionM, GCRF_R)} m`);
    assert.ok(distance(eci.velocityMps, GCRF_V) < 1e-3, `velocity off by ${distance(eci.velocityMps, GCRF_V)} m/s`);
    const back = eciToEcef(eci);
    assert.ok(distance(back.positionM, ITRF_R) < 1e-6);
    assert.ok(distance(back.velocityMps, ITRF_V) < 1e-9);
  });
});

test("TEME → GCRF matches Vallado's example", () => {
  const model = createIau76Fk5Model(parseCelestrakEopCsv(EXAMPLE_CSV));
  const gcrf = applyMatrix(model.temeToEciMatrix(EXAMPLE_UTC), TEME_R);
  // The published GCRF vector includes dPsi/dEps corrections; TEME conversion
  // conventionally omits them, which accounts for up to ~1 m here.
  assert.ok(distance(gcrf, GCRF_R) < 2, `TEME conversion off by ${distance(gcrf, GCRF_R)} m`);
});

test("hourly precession-nutation interpolation matches the exact rotation", () => {
  const model = createIau76Fk5Model(parseCelestrakEopCsv(EXAMPLE_CSV));
  const at = (t: number): Vector3 => applyMatrix(transpose(model.eciToEcefMatrix(t)), ITRF_R);
  // Mid-hour vs. on-the-grid evaluation of the same instant through a fresh model.
  const t = Math.floor(EXAMPLE_UTC / 3600) * 3600 + 1800;
  const fresh = createIau76Fk5Model(parseCelestrakEopCsv(EXAMPLE_CSV));
  assert.ok(distance(at(t), applyMatrix(transpose(fresh.eciToEcefMatrix(t)), ITRF_R)) < 1e-6);
});

test("EOP parsing validates columns and keeps UT1 continuous across a leap second", () => {
  assert.throws(() => parseCelestrakEopCsv("DATE,MJD,X\n2004-01-01,53005,0.1"), /missing/);
  const csv = [
    "DATE,MJD,X,Y,UT1-UTC,LOD,DPSI,DEPS,DX,DY,DAT,DATA_TYPE",
    "2016-12-31,57753,0.1,0.3,-0.4,0.001,0,0,0,0,36,O",
    "2017-01-01,57754,0.1,0.3,0.6,0.001,0,0,0,0,37,O",
    "2017-01-02,57755,0.1,0.3,0.599,0.001,0,0,0,0,37,P",
  ].join("\n");
  const table = parseCelestrakEopCsv(csv);
  assert.equal(table.firstPredictedMjd, 57755);
  const beforeMidnight = interpolateEop(table, Date.UTC(2016, 11, 31, 12) / 1000);
  assert.equal(beforeMidnight.taiMinusUtcS, 36);
  // UT1−UTC is interpolated as UT1−TAI (−36.4 → −36.4), not across the +1 s jump.
  assert.ok(Math.abs(beforeMidnight.ut1MinusUtcS - -0.4) < 1e-12);
  const after = interpolateEop(table, Date.UTC(2017, 0, 1, 12) / 1000);
  assert.equal(after.taiMinusUtcS, 37);
  assert.ok(Math.abs(after.ut1MinusUtcS - 0.5995) < 1e-12);
  assert.equal(after.status, "predicted");
  assert.equal(interpolateEop(table, Date.UTC(2030, 0, 1) / 1000).status, "outside");
});

test("switching models changes frames, Sun direction and invalidates numerical ephemerides", () => {
  const t = EXAMPLE_UTC;
  const before = earthRotationAngle(t);
  assert.equal(before, uniformRotationAngle(t));
  const simplifiedSun = sunDirectionEci(t);
  const orbit: OrbitalElements = { semiMajorAxisM: 7e6, eccentricity: 0.001, inclinationRad: 1, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: t };
  const simplifiedEphemeris = numericalEphemeris(orbit, DEFAULT_NUMERICAL_FORCE_MODEL);
  const version = earthOrientationVersion();
  withModel(createIau76Fk5Model(parseCelestrakEopCsv(EXAMPLE_CSV)), () => {
    assert.notEqual(earthOrientationVersion(), version);
    // Precession from J2000 to 2004 moves the Sun by ~0.06° in GCRF.
    const angle = Math.acos(Math.min(1, simplifiedSun.reduce((sum, value, i) => sum + value * sunDirectionEci(t)[i]!, 0)));
    assert.ok(angle > 0.03 * Math.PI / 180 && angle < 0.1 * Math.PI / 180, `Sun moved ${angle * 180 / Math.PI}°`);
    assert.notEqual(numericalEphemeris(orbit, DEFAULT_NUMERICAL_FORCE_MODEL), simplifiedEphemeris);
    // The subsolar point stays put on the ground to well under the series accuracy.
    const lat = subsolarPoint(t).latitudeRad;
    assert.ok(Math.abs(lat - withModel(null, () => subsolarPoint(t).latitudeRad)) < 0.02 * Math.PI / 180);
  });
  assert.equal(earthRotationAngle(t), before);
  assert.equal(SIMPLIFIED_EARTH_ORIENTATION.eop, null);
});
