import assert from "node:assert/strict";
import { test } from "node:test";
import { EARTH_MU_M3_S2 as MU, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { parseTleText, propagateSgp4, tleToOrbitalElements } from "../../src/core/propagation/sgp4.ts";
import { dot, magnitude } from "../../src/core/vector.ts";

// ISS (ZARYA) — a well-known near-circular LEO orbit.
const ISS_LINE1 = "1 25544U 98067A   08264.51782528 -.00000606  00000-0 -00000-0 0  0";
const ISS_LINE2 = "2 25544  51.6416 247.4627 0006706 130.5360 325.0288 15.72125391563537";
const ISS_TLE = { line1: ISS_LINE1, line2: ISS_LINE2 };
const ISS_EPOCH_UNIX_S = 1221913500.104; // 2008-09-20T12:05:00Z (jdsatepoch 2454730.01782528)

test("parseTleText splits named and nameless TLE blocks", () => {
  const named = parseTleText(`ISS (ZARYA)\n${ISS_LINE1}\n${ISS_LINE2}\n`);
  assert.equal(named.length, 1);
  assert.equal(named[0]!.name, "ISS (ZARYA)");
  assert.equal(named[0]!.tle.line1, ISS_LINE1);
  assert.equal(named[0]!.tle.line2, ISS_LINE2);
  const nameless = parseTleText(`${ISS_LINE1}\n${ISS_LINE2}`);
  assert.equal(nameless.length, 1);
  assert.equal(nameless[0]!.name, "TLE Satellite");
  const two = parseTleText(`SAT A\n${ISS_LINE1}\n${ISS_LINE2}\nSAT B\n${ISS_LINE1}\n${ISS_LINE2}`);
  assert.equal(two.length, 2);
  assert.equal(two[1]!.name, "SAT B");
});

test("tleToOrbitalElements derives the TLE's mean elements", () => {
  const elements = tleToOrbitalElements(ISS_TLE);
  assert.ok(Math.abs(elements.eccentricity - 0.0006706) < 1e-6, `e ${elements.eccentricity}`);
  assert.ok(Math.abs(elements.inclinationRad - 51.6416 * Math.PI / 180) < 1e-4, `i ${elements.inclinationRad}`);
  // Mean motion 15.72 rev/day -> semi-major axis ~6730 km.
  assert.ok(elements.semiMajorAxisM > 6.65e6 && elements.semiMajorAxisM < 6.85e6, `a ${elements.semiMajorAxisM}`);
  assert.ok(Math.abs(elements.epochUnixS - ISS_EPOCH_UNIX_S) < 60, `epoch ${elements.epochUnixS}`);
});

test("propagateSgp4 returns an ECI state in metres at LEO altitude and speed", () => {
  const state = propagateSgp4(ISS_TLE, ISS_EPOCH_UNIX_S);
  assert.equal(state.frame, "ECI");
  assert.equal(state.timeUnixS, ISS_EPOCH_UNIX_S);
  const radius = magnitude(state.positionM);
  const speed = magnitude(state.velocityMps);
  // LEO: radius ~6720 km, speed ~7.7 km/s (metres / m/s, not km).
  assert.ok(radius > 6.5e6 && radius < 7.0e6, `radius ${radius}`);
  assert.ok(speed > 7000 && speed < 8000, `speed ${speed}`);
  // Near-circular orbit: position and velocity are nearly perpendicular.
  const cosine = Math.abs(dot(state.positionM, state.velocityMps)) / (radius * speed);
  assert.ok(cosine < 0.02, `radial velocity fraction ${cosine}`);
});

test("SGP4 position roughly repeats after one orbital period", () => {
  const periodS = 2 * Math.PI * Math.sqrt(6.72e6 ** 3 / MU); // ~92 min for ISS
  const a = propagateSgp4(ISS_TLE, ISS_EPOCH_UNIX_S).positionM;
  const b = propagateSgp4(ISS_TLE, ISS_EPOCH_UNIX_S + periodS).positionM;
  // Secular drift moves the node a little; positions should still be within ~5% of radius.
  const separation = magnitude([a[0] - b[0], a[1] - b[1], a[2] - b[2]]);
  assert.ok(separation < 0.05 * magnitude(a), `period repeat separation ${separation}`);
});

test("propagateSatellite dispatches to SGP4 when a TLE is present", () => {
  const satellite = { orbit: tleToOrbitalElements(ISS_TLE), tle: ISS_TLE };
  const viaDispatch = propagateSatellite(satellite, ISS_EPOCH_UNIX_S);
  const direct = propagateSgp4(ISS_TLE, ISS_EPOCH_UNIX_S);
  assert.deepEqual(viaDispatch.positionM, direct.positionM);
  assert.deepEqual(viaDispatch.velocityMps, direct.velocityMps);
});

test("propagateSgp4 rejects a nonfinite time", () => {
  assert.throws(() => propagateSgp4(ISS_TLE, Number.NaN), RangeError);
});

test("SGP4 altitude stays above the ellipsoid for a valid LEO TLE", () => {
  const state = propagateSgp4(ISS_TLE, ISS_EPOCH_UNIX_S);
  assert.ok(magnitude(state.positionM) > WGS84_SEMI_MAJOR_AXIS_M, "satellite is above Earth's surface");
});

test("formatTle writes 69-column lines with valid checksums that round-trip through SGP4 parsing", async () => {
  const { formatTle, tleToOrbitalElements } = await import("../../src/core/propagation/sgp4.ts");
  const elements = { semiMajorAxisM: 6878137, eccentricity: 0.0012345, inclinationRad: 0.9, raanRad: 1, argumentOfPeriapsisRad: 2, meanAnomalyRad: 3, epochUnixS: 1700000000 };
  const tle = formatTle(elements, 12345);
  for (const line of [tle.line1, tle.line2]) {
    assert.equal(line.length, 69);
    const sum = [...line.slice(0, 68)].reduce((total, character) => total + (character === "-" ? 1 : /\d/.test(character) ? Number(character) : 0), 0);
    assert.equal(Number(line[68]), sum % 10);
  }
  const parsed = tleToOrbitalElements(tle);
  assert.ok(Math.abs(parsed.epochUnixS - elements.epochUnixS) < 0.01);
  for (const key of ["eccentricity", "inclinationRad", "raanRad", "argumentOfPeriapsisRad", "meanAnomalyRad"] as const) assert.ok(Math.abs(parsed[key] - elements[key]) < 2e-6, key);
  assert.ok(Math.abs(parsed.semiMajorAxisM - elements.semiMajorAxisM) < 2000);
  assert.throws(() => formatTle(elements, 100000));
});
