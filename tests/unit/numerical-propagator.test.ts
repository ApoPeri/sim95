import assert from "node:assert/strict";
import { test } from "node:test";
import { harrisPriesterDensity, harrisPriesterTable } from "../../src/core/environment/atmosphere.ts";
import { DEG_TO_RAD, EARTH_J2, EARTH_ROTATION_RAD_S, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { solarIlluminationFraction } from "../../src/core/environment/eclipse.ts";
import { EGM96 } from "../../src/core/environment/egm96.ts";
import { earthRotationAngle } from "../../src/core/frames/frames.ts";
import { gravityAccelerationEcef, normalizationFactor, prepareGravityField } from "../../src/core/environment/gravity-field.ts";
import { createRkf78Workspace, rkf78Step, RKF78_A, RKF78_B7, RKF78_B8, RKF78_C } from "../../src/core/propagation/integrator.ts";
import { moonPositionEciM } from "../../src/core/environment/moon.ts";
import {
  createForceContext, DEFAULT_NUMERICAL_FORCE_MODEL, NUMERICAL_SPAN_LIMIT_S, NumericalEphemeris,
  numericalAccelerationEci, numericalEphemeris, SOLAR_PRESSURE_AT_1AU_N_M2,
} from "../../src/core/propagation/numerical-propagator.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { propagateSatellite, propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import type { Mission, NumericalForceModel, OrbitalElements, Vector3 } from "../../src/core/types.ts";

const J2000_UNIX_S = 946728000;
const NONE: NumericalForceModel = { ...DEFAULT_NUMERICAL_FORCE_MODEL, gravityDegree: 0, gravityOrder: 0, sunGravity: false, moonGravity: false, drag: false, solarRadiationPressure: false };
const leo: OrbitalElements = {
  semiMajorAxisM: 6878137, eccentricity: 0.001, inclinationRad: 51.6 * DEG_TO_RAD, raanRad: 30 * DEG_TO_RAD,
  argumentOfPeriapsisRad: 45 * DEG_TO_RAD, meanAnomalyRad: 10 * DEG_TO_RAD, epochUnixS: J2000_UNIX_S,
};
const distance = (a: Vector3, b: Vector3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test("RKF7(8) tableau: rows sum to nodes and both weight sets sum to one", () => {
  RKF78_A.forEach((row, index) => {
    const sum = row.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - RKF78_C[index]!) < 1e-14, `row ${index}: ${sum} != ${RKF78_C[index]}`);
  });
  assert.ok(Math.abs(RKF78_B8.reduce((a, b) => a + b, 0) - 1) < 1e-15);
  assert.ok(Math.abs(RKF78_B7.reduce((a, b) => a + b, 0) - 1) < 1e-15);
});

test("RKF7(8) converges at 8th order on the harmonic oscillator", () => {
  const f = (_t: number, y: Float64Array, out: Float64Array): void => { out[0] = y[1]!; out[1] = -y[0]!; };
  const work = createRkf78Workspace(2);
  const integrate = (steps: number): number => {
    const h = 8 / steps;
    let y = new Float64Array([1, 0]);
    const k0 = new Float64Array(2);
    const next = new Float64Array(2);
    const err = new Float64Array(2);
    for (let i = 0; i < steps; i++) {
      f(i * h, y, k0);
      rkf78Step(f, i * h, y, h, k0, work, next, err);
      y = next.slice();
    }
    return Math.abs(y[0]! - Math.cos(8));
  };
  const ratio = integrate(16) / integrate(32);
  // 8th order: halving the step divides the error by about 2^8 = 256.
  assert.ok(ratio > 180 && ratio < 400, `convergence ratio ${ratio}`);
});

test("EGM96 table matches the published header and the core J2", () => {
  assert.equal(EGM96.gmM3S2, 3.986004415e14);
  assert.equal(EGM96.radiusM, 6378136.3);
  assert.equal(EGM96.normalizedC.length, 231);
  const j2 = -EGM96.normalizedC[3]! * Math.sqrt(5);
  assert.ok(Math.abs(j2 - EARTH_J2) / EARTH_J2 < 1e-8, `J2 ${j2}`);
  // Spot value straight from EGM96.gfc: C(20,20), S(20,20).
  assert.equal(EGM96.normalizedC[230], 0.401448327968e-8);
  assert.equal(EGM96.normalizedS[230], -0.120450644785e-7);
  assert.ok(Math.abs(normalizationFactor(2, 0) - Math.sqrt(5)) < 1e-15);
});

// Independent potential: fully normalized associated Legendre functions by the
// standard column recursion, evaluated directly in spherical coordinates.
function potential(position: Vector3, degree: number): number {
  const [x, y, z] = position;
  const r = Math.hypot(x, y, z);
  const sinPhi = z / r;
  const cosPhi = Math.sqrt(1 - sinPhi * sinPhi);
  const lambda = Math.atan2(y, x);
  const p: number[][] = Array.from({ length: degree + 1 }, () => new Array(degree + 1).fill(0));
  p[0]![0] = 1;
  if (degree >= 1) p[1]![1] = Math.sqrt(3) * cosPhi;
  for (let m = 2; m <= degree; m++) p[m]![m] = cosPhi * Math.sqrt((2 * m + 1) / (2 * m)) * p[m - 1]![m - 1]!;
  for (let m = 0; m <= degree; m++) {
    if (m + 1 <= degree) p[m + 1]![m] = Math.sqrt(2 * m + 3) * sinPhi * p[m]![m]!;
    for (let n = m + 2; n <= degree; n++) {
      const a = Math.sqrt(((2 * n - 1) * (2 * n + 1)) / ((n - m) * (n + m)));
      const b = Math.sqrt(((2 * n + 1) * (n + m - 1) * (n - m - 1)) / ((n - m) * (n + m) * (2 * n - 3)));
      p[n]![m] = a * sinPhi * p[n - 1]![m]! - b * p[n - 2]![m]!;
    }
  }
  let sum = 0;
  for (let n = 0; n <= degree; n++) {
    let inner = 0;
    for (let m = 0; m <= n; m++) {
      const index = (n * (n + 1)) / 2 + m;
      inner += p[n]![m]! * (EGM96.normalizedC[index]! * Math.cos(m * lambda) + EGM96.normalizedS[index]! * Math.sin(m * lambda));
    }
    sum += (EGM96.radiusM / r) ** n * inner;
  }
  return (EGM96.gmM3S2 / r) * sum;
}

test("20×20 gravity acceleration is the gradient of an independently computed potential", () => {
  const field = prepareGravityField(EGM96, 20, 20);
  const points: Vector3[] = [[6.9e6, 1.2e6, 0.8e6], [-2.1e6, 4.4e6, 5.3e6], [1.0e6, -0.5e6, -6.9e6], [4.2e7, 3.0e6, 1.0e5]];
  for (const point of points) {
    const a = gravityAccelerationEcef(field, point);
    const step = 1;
    const gradient = [0, 1, 2].map(axis => {
      const plus = point.map((value, index) => index === axis ? value + step : value) as unknown as Vector3;
      const minus = point.map((value, index) => index === axis ? value - step : value) as unknown as Vector3;
      return (potential(plus, 20) - potential(minus, 20)) / (2 * step);
    });
    const magnitude = Math.hypot(...a);
    // Compare the non-central part (the central term dominates by ~1e3).
    const central = prepareGravityField(EGM96, 0, 0);
    const c = gravityAccelerationEcef(central, point);
    for (let i = 0; i < 3; i++) {
      const perturbation = a[i]! - c[i]!;
      const expected = gradient[i]! - c[i]!;
      assert.ok(Math.abs(perturbation - expected) < 1e-7 * magnitude + 1e-9, `axis ${i}: ${perturbation} vs ${expected}`);
    }
  }
});

test("point-mass integration matches analytic two-body motion at arbitrary times", () => {
  const ephemeris = new NumericalEphemeris(leo, NONE);
  let worst = 0;
  for (let k = 0; k <= 60; k++) {
    const t = leo.epochUnixS + (k / 60 - 0.5) * 6 * 86400 + 17.3;
    const expected = propagateTwoBody(leo, t, EGM96.gmM3S2);
    const actual = ephemeris.state(t);
    worst = Math.max(worst, distance(actual.positionM, expected.positionM));
    assert.ok(distance(actual.velocityMps, expected.velocityMps) < 1e-3);
  }
  assert.ok(worst < 1, `worst position error ${worst} m over ±3 days`);
});

test("gravity-only motion conserves the Jacobi integral in the rotating Earth frame", () => {
  const model = { ...NONE, gravityDegree: 20, gravityOrder: 20 };
  const ephemeris = new NumericalEphemeris(leo, model);
  const jacobi = (t: number): number => {
    const state = ephemeris.state(t);
    const theta = earthRotationAngle(t);
    const c = Math.cos(theta), s = Math.sin(theta);
    const [x, y, z] = state.positionM;
    const [vx, vy, vz] = state.velocityMps;
    const r: Vector3 = [c * x + s * y, -s * x + c * y, z];
    const vInertialEcef: Vector3 = [c * vx + s * vy, -s * vx + c * vy, vz];
    const v: Vector3 = [vInertialEcef[0] + EARTH_ROTATION_RAD_S * r[1], vInertialEcef[1] - EARTH_ROTATION_RAD_S * r[0], vInertialEcef[2]];
    return 0.5 * (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) - potential(r, 20) - 0.5 * EARTH_ROTATION_RAD_S ** 2 * (r[0] ** 2 + r[1] ** 2);
  };
  const initial = jacobi(leo.epochUnixS);
  for (const days of [0.5, 1, 2]) {
    const drift = Math.abs(jacobi(leo.epochUnixS + days * 86400) - initial);
    // At integration steps the drift is ~5e-3 J/kg; between steps the quintic
    // Hermite velocity (~1e-5 m/s) dominates. 0.2 J/kg is ~6e-9 of |C|.
    assert.ok(drift < 0.2, `Jacobi drift ${drift} J/kg after ${days} d (|C| ≈ ${Math.abs(initial).toExponential(2)})`);
  }
});

test("J2-only nodal regression matches the secular J2 rate", () => {
  const ephemeris = new NumericalEphemeris(leo, { ...NONE, gravityDegree: 2, gravityOrder: 0 });
  const node = (t: number): number => {
    const { positionM: r, velocityMps: v } = ephemeris.state(t);
    const h: Vector3 = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
    return Math.atan2(h[0], -h[1]);
  };
  const days = 5;
  const drift = node(leo.epochUnixS + days * 86400) - node(leo.epochUnixS);
  const a = leo.semiMajorAxisM;
  const n = Math.sqrt(EGM96.gmM3S2 / a ** 3);
  const p = a * (1 - leo.eccentricity ** 2);
  const expected = -1.5 * n * EARTH_J2 * (WGS84_SEMI_MAJOR_AXIS_M / p) ** 2 * Math.cos(leo.inclinationRad) * days * 86400;
  assert.ok(Math.abs(drift - expected) / Math.abs(expected) < 0.01, `ΔΩ ${drift / DEG_TO_RAD}° vs ${expected / DEG_TO_RAD}°`);
});

test("Moon position agrees with Meeus example 47.a within the low-precision series accuracy", () => {
  // 1992 April 12, 0h TD (≈ 23:59:01 UTC on April 11): λ = 133.162655°, β = −3.229126°, Δ = 368409.7 km.
  const t = Date.UTC(1992, 3, 12) / 1000 - 59;
  const [x, y, z] = moonPositionEciM(t);
  const eps = 23.440636 * DEG_TO_RAD;
  const ye = Math.cos(eps) * y + Math.sin(eps) * z;
  const ze = -Math.sin(eps) * y + Math.cos(eps) * z;
  const range = Math.hypot(x, y, z);
  const lambda = ((Math.atan2(ye, x) / DEG_TO_RAD) + 360) % 360;
  const beta = Math.asin(ze / range) / DEG_TO_RAD;
  assert.ok(Math.abs(lambda - 133.162655) < 0.2, `λ ${lambda}`);
  assert.ok(Math.abs(beta - -3.229126) < 0.2, `β ${beta}`);
  assert.ok(Math.abs(range / 1000 - 368409.7) < 500, `Δ ${range / 1000} km`);
});

test("conical Earth shadow: sunlit, umbra and a monotonic penumbra", () => {
  const sun: Vector3 = [1.496e11, 0, 0];
  assert.equal(solarIlluminationFraction([7e6, 0, 0], sun), 1);
  assert.equal(solarIlluminationFraction([-7e6, 0, 0], sun), 0);
  assert.equal(solarIlluminationFraction([0, 7e6, 0], sun), 1);
  let previous = 0;
  let sawPartial = false;
  for (let offset = 6.30e6; offset <= 6.46e6; offset += 2e3) {
    const fraction = solarIlluminationFraction([-7e6, offset, 0], sun);
    assert.ok(fraction >= previous - 1e-12, `non-monotonic at ${offset}`);
    if (fraction > 0 && fraction < 1) sawPartial = true;
    previous = fraction;
  }
  assert.ok(sawPartial, "expected a penumbra band");
  assert.equal(previous, 1);
});

test("Harris-Priester density is ordered and bulges toward the lagged Sun", () => {
  const table = harrisPriesterTable();
  for (let i = 1; i < table.length; i++) {
    assert.ok(table[i]![0] > table[i - 1]![0]);
    assert.ok(table[i]![1] < table[i - 1]![1] && table[i]![2] < table[i - 1]![2]);
    assert.ok(table[i]![1] <= table[i]![2]);
  }
  const sun: Vector3 = [1, 0, 0];
  const apex: Vector3 = [Math.cos(30 * DEG_TO_RAD), Math.sin(30 * DEG_TO_RAD), 0];
  const antiApex: Vector3 = [-apex[0], -apex[1], 0];
  const high = harrisPriesterDensity(400e3, apex, sun, 6);
  const low = harrisPriesterDensity(400e3, antiApex, sun, 6);
  assert.ok(Math.abs(high - 7.492e-12) < 1e-16);
  assert.ok(Math.abs(low - 2.249e-12) < 1e-16);
  const mid = harrisPriesterDensity(410e3, apex, sun, 6);
  assert.ok(mid < 7.492e-12 && mid > 5.684e-12);
  assert.equal(harrisPriesterDensity(1200e3, apex, sun, 6), 0);
});

test("drag decays a 400 km orbit at the rate bounded by Harris-Priester densities", () => {
  const orbit: OrbitalElements = { ...leo, semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 400e3, eccentricity: 0.0005 };
  const withDrag = new NumericalEphemeris(orbit, { ...NONE, drag: true });
  const vacuum = new NumericalEphemeris(orbit, NONE);
  const days = 1;
  const energy = (state: { positionM: Vector3; velocityMps: Vector3 }): number =>
    0.5 * Math.hypot(...state.velocityMps) ** 2 - EGM96.gmM3S2 / Math.hypot(...state.positionM);
  const t = orbit.epochUnixS + days * 86400;
  const a = (state: { positionM: Vector3; velocityMps: Vector3 }): number => -EGM96.gmM3S2 / (2 * energy(state));
  const decay = a(vacuum.state(t)) - a(withDrag.state(t));
  const bc = NONE.dragCoefficient * NONE.dragAreaM2 / NONE.massKg;
  // da/dt = −(Cd A/m) ρ √(μ a) for a near-circular orbit; co-rotation trims ~10 %.
  const rate = (rho: number): number => bc * rho * Math.sqrt(EGM96.gmM3S2 * orbit.semiMajorAxisM) * days * 86400;
  assert.ok(decay > 0.75 * rate(2.249e-12) && decay < rate(7.492e-12), `decay ${decay} m in ${days} d; bounds ${rate(2.249e-12)}–${rate(7.492e-12)}`);
});

test("solar radiation pressure has the cannonball magnitude in sunlight and vanishes in umbra", () => {
  const time = J2000_UNIX_S + 40 * 86400;
  const context = createForceContext({ ...NONE, solarRadiationPressure: true }, 0);
  const reference = createForceContext(NONE, 0);
  const sun = sunPositionEciM(time);
  const sunUnit = sun.map(v => v / Math.hypot(...sun)) as unknown as Vector3;
  const sunlit = sunUnit.map(v => v * 4.2e7) as unknown as Vector3;
  const shadowed = sunUnit.map(v => -v * 7e6) as unknown as Vector3;
  const v: Vector3 = [0, 3000, 0];
  const delta = (r: Vector3): number => {
    const a = numericalAccelerationEci(context, time, r, v);
    const b = numericalAccelerationEci(reference, time, r, v);
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  };
  const auRatio = 149597870700 / Math.hypot(sun[0] - sunlit[0], sun[1] - sunlit[1], sun[2] - sunlit[2]);
  const expected = SOLAR_PRESSURE_AT_1AU_N_M2 * 1.8 * (1 / 850) * auRatio ** 2;
  assert.ok(Math.abs(delta(sunlit) - expected) / expected < 1e-6, `${delta(sunlit)} vs ${expected}`);
  assert.equal(delta(shadowed), 0);
});

test("ephemeris refuses requests beyond the span limit and after re-entry", () => {
  const ephemeris = new NumericalEphemeris(leo, NONE);
  assert.throws(() => ephemeris.state(leo.epochUnixS + NUMERICAL_SPAN_LIMIT_S + 1), /limited to 60 days/);
  const decaying: OrbitalElements = { ...leo, semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 160e3, eccentricity: 0 };
  const heavyDrag = new NumericalEphemeris(decaying, { ...NONE, drag: true, dragAreaM2: 200 });
  assert.throws(() => heavyDrag.state(decaying.epochUnixS + 20 * 86400), /re-entered/);
  // States before the re-entry remain available.
  assert.ok(Number.isFinite(heavyDrag.state(decaying.epochUnixS + 600).positionM[0]));
});

test("propagateSatellite routes numerical satellites through the shared ephemeris cache", () => {
  const satellite = { orbit: { ...leo }, propagator: "numerical" as const, forceModel: NONE };
  const first = propagateSatellite(satellite, leo.epochUnixS + 3600);
  const clone = { orbit: { ...leo }, propagator: "numerical" as const, forceModel: { ...NONE } };
  assert.equal(numericalEphemeris(clone.orbit, clone.forceModel), numericalEphemeris(satellite.orbit, satellite.forceModel));
  assert.deepEqual(propagateSatellite(clone, leo.epochUnixS + 3600), first);
  const analytic = propagateSatellite({ orbit: leo, propagator: "twoBody" }, leo.epochUnixS + 3600, EGM96.gmM3S2);
  assert.ok(distance(first.positionM, analytic.positionM) < 0.1);
});

test("missions validate and round-trip the numerical propagator and force model", () => {
  const mission: Mission = {
    version: 1, name: "Numerical", epochUnixS: J2000_UNIX_S, groups: [], stations: [], movers: [],
    satellites: [{ id: "s1", name: "S1", color: "#ffffff", groupId: null, orbit: leo, propagator: "numerical", forceModel: DEFAULT_NUMERICAL_FORCE_MODEL, sensors: [] }],
  };
  const restored = parseMission(serializeMission(mission));
  assert.equal(restored.satellites[0]!.propagator, "numerical");
  assert.deepEqual(restored.satellites[0]!.forceModel, DEFAULT_NUMERICAL_FORCE_MODEL);
  const bad = (forceModel: object): Mission => ({ ...mission, satellites: [{ ...mission.satellites[0]!, forceModel: forceModel as NumericalForceModel }] });
  assert.throws(() => serializeMission(bad({ ...DEFAULT_NUMERICAL_FORCE_MODEL, gravityDegree: 21 })), /degree/);
  assert.throws(() => serializeMission(bad({ ...DEFAULT_NUMERICAL_FORCE_MODEL, gravityOrder: 5, gravityDegree: 4 })), /order/);
  assert.throws(() => serializeMission(bad({ ...DEFAULT_NUMERICAL_FORCE_MODEL, massKg: 0 })), /massKg/);
  assert.throws(() => serializeMission({ ...mission, satellites: [{ ...mission.satellites[0]!, propagator: "rk4" as "j2" }] }), /propagator/);
});
