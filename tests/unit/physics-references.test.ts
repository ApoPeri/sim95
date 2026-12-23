// The physics against values from outside this project: Vallado's worked examples, JPL Horizons
// (DE441), ITU-R recommendations and the published SGP4 verification vectors.
import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, EARTH_ROTATION_RAD_S } from "../../src/core/constants.ts";
import { predictContacts } from "../../src/core/access/contacts.ts";
import { moonPositionEciM, moonStateEci } from "../../src/core/environment/moon.ts";
import { moonFixedVectorToEci } from "../../src/core/environment/moon-orientation.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { earthRotationAngle } from "../../src/core/frames/frames.ts";
import { rainLossDb, rainSpecificAttenuationDbKm } from "../../src/core/network/rf.ts";
import { propagateJ2 } from "../../src/core/propagation/orbit.ts";
import { formatTle, propagateSgp4, tleToOrbitalElements } from "../../src/core/propagation/sgp4.ts";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import { busEnvironment, createDefaultBus, MOON_ALBEDO } from "../../src/core/spacecraft/bus.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";
import { dot, magnitude, scale, subtract } from "../../src/core/vector.ts";

const utc = (text: string): number => Date.parse(text) / 1000;
const near = (actual: number, expected: number, tolerance: number, label = ""): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} ${actual} differs from ${expected} by more than ${tolerance}`);

test("the simplified Earth angle is Greenwich mean sidereal time, decades from the reference epoch", () => {
  // Vallado, Fundamentals of Astrodynamics (4th ed.), example 3-5: 1992-08-20 12:14 UT1.
  near(earthRotationAngle(utc("1992-08-20T12:14:00Z")) / DEG_TO_RAD, 152.578787886, 1e-4);
  // GMST82 at 2026-12-23 00:00 UT1, from its polynomial.
  const t = utc("2026-12-23T00:00:00Z");
  const T = (t - 946728000) / 86400 / 36525;
  const gmstS = 67310.54841 + (876600 * 3600 + 8640184.812866) * T + 0.093104 * T * T - 6.2e-6 * T ** 3;
  const gmstDeg = ((gmstS / 240) % 360 + 360) % 360;
  near(earthRotationAngle(t) / DEG_TO_RAD, gmstDeg, 1e-4);
  near(EARTH_ROTATION_RAD_S, 7.2921158553e-5, 1e-15);
});

// JPL Horizons, geocentric Moon: distance (km) and the selenographic longitude and latitude of the
// sub-Earth point (degrees, IAU_MOON), at UTC instants over three decades.
const HORIZONS_MOON: readonly (readonly [string, number, number, number])[] = [
  ["2000-01-01T00:00:00Z", 400933.209, 5.566971, -6.796494],
  ["2004-03-14T02:52:48Z", 370551.655, 1.062113, 4.662461],
  ["2008-05-26T05:45:36Z", 394354.548, 353.167673, 1.020985],
  ["2012-08-07T08:38:24Z", 398218.367, 4.314908, -4.539997],
  ["2016-10-19T11:31:12Z", 363330.530, 4.665581, 6.652810],
  ["2020-12-31T14:24:00Z", 387808.755, 354.826673, -4.154590],
  ["2025-03-14T17:16:48Z", 402424.301, 2.341611, 0.218063],
  ["2029-05-26T20:09:36Z", 362234.653, 2.028893, 4.519344],
];

test("the Moon's distance and orientation match JPL Horizons from 2000 to 2029", () => {
  let bias = 0;
  for (const [when, distanceKm, longitudeDeg, latitudeDeg] of HORIZONS_MOON) {
    const t = utc(when);
    const moon = moonPositionEciM(t);
    near(magnitude(moon) / 1000, distanceKm, 15, when);
    const toEarth = scale(moon, -1 / magnitude(moon));
    const along = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vector3[]).map(axis => dot(toEarth, moonFixedVectorToEci(axis, t)));
    const longitudeError = ((Math.atan2(along[1]!, along[0]!) / DEG_TO_RAD - longitudeDeg + 540) % 360 + 360) % 360 - 180;
    near(longitudeError, 0, 0.012, `${when} longitude`);
    near(Math.asin(along[2]!) / DEG_TO_RAD, latitudeDeg, 0.005, `${when} latitude`);
    bias += longitudeError / HORIZONS_MOON.length;
  }
  // Evaluating the IAU series in UTC instead of TT biases every longitude by +0.0106°.
  near(bias, 0, 0.005, "mean longitude error");
});

test("SGP4 reproduces the published verification vectors of satellite 00005 to a millimetre", () => {
  const tle = {
    line1: "1 00005U 58002B   00179.78495062  .00000023  00000-0  28098-4 0  4753",
    line2: "2 00005  34.2682 348.7242 1859667 331.7664  19.3264 10.82419157413667",
  };
  const epoch = tleToOrbitalElements(tle).epochUnixS;
  const expected: readonly [number, Vector3][] = [
    [0, [7022465.29266, -1400082.96755, 39.95155]],
    [360, [-7154031.20202, -3783176.82504, -3536194.12294]],
  ];
  for (const [minutes, positionM] of expected) {
    assert.ok(magnitude(subtract(propagateSgp4(tle, epoch + minutes * 60).positionM, positionM)) < 2e-3, `at ${minutes} min`);
  }
});

test("a TLE exported from a J2 satellite stays with it for a week at any inclination", () => {
  for (const inclinationDeg of [0.5, 28, 51.6, 98]) {
    const orbit: OrbitalElements = {
      semiMajorAxisM: 6_928_137, eccentricity: 0.001, inclinationRad: inclinationDeg * DEG_TO_RAD,
      raanRad: 1, argumentOfPeriapsisRad: 0.5, meanAnomalyRad: 2, epochUnixS: utc("2026-06-01T00:00:00Z"),
    };
    const separationKm = (tle: ReturnType<typeof formatTle>, days: number): number => {
      const t = orbit.epochUnixS + days * 86400;
      return magnitude(subtract(propagateSgp4(tle, t).positionM, propagateJ2(orbit, t).positionM)) / 1000;
    };
    const exported = formatTle(orbit, 10000);
    assert.ok(separationKm(exported, 1) < 20, `${inclinationDeg}° after a day: ${separationKm(exported, 1)} km`);
    assert.ok(separationKm(exported, 7) < 80, `${inclinationDeg}° after a week: ${separationKm(exported, 7)} km`);
    // The Keplerian mean motion leaves J2 out of the rate and runs away.
    if (inclinationDeg !== 51.6) assert.ok(separationKm(formatTle(orbit, 10000, undefined, "keplerian"), 7) > 1000);
  }
});

test("rain attenuation follows ITU-R P.838-3 across the bands", () => {
  // Table 5 of the recommendation: kH, αH, kV, αV.
  const table: readonly (readonly [number, number, number, number, number])[] = [
    [10, 0.01217, 1.2571, 0.01129, 1.2156], [20, 0.09164, 1.0568, 0.09611, 0.9847], [30, 0.2403, 0.9485, 0.2291, 0.9129],
  ];
  for (const [ghz, kH, alphaH, kV, alphaV] of table) {
    const k = (kH + kV) / 2, alpha = (kH * alphaH + kV * alphaV) / (2 * k);
    for (const rate of [5, 25, 100]) near(rainSpecificAttenuationDbKm(ghz, rate) / (k * rate ** alpha), 1, 2e-3, `${ghz} GHz at ${rate} mm/h`);
  }
  // Straight up through 4 km of rain, with no steps between bands.
  near(rainLossDb(90, 20_000, 25), 4 * rainSpecificAttenuationDbKm(20, 25), 1e-12);
  let previous = rainLossDb(45, 1000, 25);
  for (let mhz = 1500; mhz <= 60_000; mhz += 500) {
    const loss = rainLossDb(45, mhz, 25);
    assert.ok(loss > previous && loss < previous * 6, `loss rises smoothly at ${mhz} MHz`);
    previous = loss;
  }
});

test("a pass's highest elevation does not depend on the time step", () => {
  const base = createDefaultMission();
  const station = base.stations[0]!;
  const satellite = { ...base.satellites[0]!, groupId: null, propagator: "j2" as const, orbit: {
    semiMajorAxisM: 6_878_137, eccentricity: 0, inclinationRad: 60 * DEG_TO_RAD, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: base.epochUnixS,
  } };
  const mission = { ...base, groups: [], satellites: [satellite] };
  const options = { startUnixS: mission.epochUnixS, durationS: 2 * 86400 };
  const coarse = predictContacts(mission, satellite.id, station.id, { ...options, stepS: 60 });
  const fine = predictContacts(mission, satellite.id, station.id, { ...options, stepS: 20 });
  assert.ok(coarse.length > 3);
  for (const pass of coarse) {
    const same = fine.find(other => Math.abs(other.startUnixS - pass.startUnixS) < 1);
    assert.ok(same, "the fine run has the pass");
    near(pass.maxElevationRad / DEG_TO_RAD, same.maxElevationRad / DEG_TO_RAD, 0.02, "maximum elevation");
  }
});

test("a lunar orbiter's plates see the Moon's heat, not the Earth's", () => {
  const t = utc("2026-03-10T00:00:00Z");
  const moon = moonStateEci(t);
  const sunward = subtract(sunPositionEciM(t), moon.positionM);
  const u = scale(sunward, 1 / magnitude(sunward));
  const side = scale([-u[1], u[0], 0], 1 / Math.hypot(u[0], u[1])) as Vector3;
  const radiusM = 1_837_400;
  // One radiator on each face, so some face always looks down.
  const bus = createDefaultBus();
  const faces: Vector3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const sixSided = { ...bus, radiators: faces.map((normalBody, i) => ({ ...bus.radiators[0]!, id: `face-${i}`, normalBody })) };
  const at = (direction: Vector3) => busEnvironment(sixSided, {
    frame: "ECI", timeUnixS: t,
    positionM: moon.positionM.map((value, i) => value + radiusM * direction[i]!) as unknown as Vector3,
    velocityMps: moon.velocityMps.map((value, i) => value + 1600 * side[i]!) as unknown as Vector3,
  }, { positionM: moon.positionM, velocityMps: moon.velocityMps, radiusM: 1_737_400 });
  const brightest = (environment: ReturnType<typeof at>) => Math.max(...environment.radiators.map(item => item.surface.earthIrWm2));
  const noon = at(u), midnight = at(scale(u, -1));
  // Below the Sun the regolith re-emits what it absorbs, over 1100 W/m²; at night it is near 100 K.
  const ceiling = (1 - MOON_ALBEDO) * noon.solarFluxWm2 + 6;
  assert.ok(ceiling > 1100 && brightest(noon) <= ceiling && brightest(noon) > ceiling / 2, `noon ${brightest(noon)} W/m²`);
  assert.ok(brightest(midnight) <= 6 && brightest(midnight) > 3, `midnight ${brightest(midnight)} W/m²`);
});
