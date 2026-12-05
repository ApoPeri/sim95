import assert from "node:assert/strict";
import { test } from "node:test";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { solarIlluminationFractionEarthMoon } from "../../src/core/environment/eclipse.ts";
import { EGM96 } from "../../src/core/environment/egm96.ts";
import { createRkf78Workspace, rkf78Step } from "../../src/core/propagation/integrator.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../../src/core/environment/moon.ts";
import { DEFAULT_NUMERICAL_FORCE_MODEL, NumericalEphemeris, numericalEphemeris } from "../../src/core/propagation/numerical-propagator.ts";
import { propagateSatellite, propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import type { Mission, NumericalForceModel, OrbitalElements, Vector3 } from "../../src/core/types.ts";

const J2000_UNIX_S = 946728000;
const EPOCH = J2000_UNIX_S + 9000 * 86400;
const MOON_ONLY: NumericalForceModel = { ...DEFAULT_NUMERICAL_FORCE_MODEL, gravityDegree: 0, gravityOrder: 0, sunGravity: false, moonGravity: true, moonGravityDegree: 0, drag: false, solarRadiationPressure: false };
const llo: OrbitalElements = {
  semiMajorAxisM: MOON_RADIUS_M + 100e3, eccentricity: 0.01, inclinationRad: 90 * DEG_TO_RAD, raanRad: 20 * DEG_TO_RAD,
  argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: EPOCH,
};
const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = (a: Vector3): number => Math.hypot(a[0], a[1], a[2]);

test("Moon velocity is the derivative of the position series and has the expected magnitude", () => {
  const state = moonStateEci(EPOCH);
  const speed = norm(state.velocityMps);
  assert.ok(speed > 950 && speed < 1100, `speed ${speed}`);
  const h = 1;
  const numeric = sub(moonPositionEciM(EPOCH + h), moonPositionEciM(EPOCH - h)).map(x => x / (2 * h)) as unknown as Vector3;
  assert.ok(norm(sub(numeric, state.velocityMps)) < 1e-4);
  // Prograde orbit: angular momentum points roughly north (lunar inclination to the equator ≤ 28.6°).
  const r = state.positionM, v = state.velocityMps;
  const hz = r[0] * v[1] - r[1] * v[0];
  const hn = norm([r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], hz]);
  assert.ok(hz / hn > Math.cos(30 * DEG_TO_RAD));
});

test("a Moon-centred orbit starts at the Moon and matches an independent selenocentric integration", () => {
  const ephemeris = new NumericalEphemeris(llo, MOON_ONLY, "moon");
  const start = ephemeris.state(EPOCH);
  const relative = propagateTwoBody(llo, EPOCH, MOON_GM_M3_S2);
  assert.ok(norm(sub(sub(start.positionM, moonPositionEciM(EPOCH)), relative.positionM)) < 1e-3);

  // Selenocentric Cowell integration: lunar point mass, plus Earth's pull on the
  // satellite, minus the Moon's geocentric acceleration (second difference of the
  // series), minus Earth's own acceleration toward the Moon (geocentric frame).
  const earthGm = EGM96.gmM3S2;
  const moonAcceleration = (t: number): Vector3 => {
    const h = 60;
    const p0 = moonPositionEciM(t - h), p1 = moonPositionEciM(t), p2 = moonPositionEciM(t + h);
    return [0, 1, 2].map(i => (p0[i]! - 2 * p1[i]! + p2[i]!) / (h * h)) as unknown as Vector3;
  };
  const f = (t: number, y: Float64Array, out: Float64Array): void => {
    const rho: Vector3 = [y[0]!, y[1]!, y[2]!];
    const moon = moonPositionEciM(t);
    const sat: Vector3 = [moon[0] + rho[0], moon[1] + rho[1], moon[2] + rho[2]];
    const am = moonAcceleration(t);
    const r3 = norm(rho) ** 3;
    const s3 = norm(sat) ** 3;
    const m3 = norm(moon) ** 3;
    out[0] = y[3]!; out[1] = y[4]!; out[2] = y[5]!;
    for (let i = 0; i < 3; i++) out[3 + i] = -MOON_GM_M3_S2 * rho[i]! / r3 - earthGm * sat[i]! / s3 - MOON_GM_M3_S2 * moon[i]! / m3 - am[i]!;
  };
  const moon0 = moonStateEci(EPOCH);
  const y = Float64Array.from([...sub(start.positionM, moon0.positionM), ...sub(start.velocityMps, moon0.velocityMps)]);
  const work = createRkf78Workspace(6);
  const k0 = new Float64Array(6), yNew = new Float64Array(6), err = new Float64Array(6);
  const step = 30;
  const duration = 86400;
  for (let t = EPOCH; t < EPOCH + duration; t += step) {
    f(t, y, k0);
    rkf78Step(f, t, y, step, k0, work, yNew, err);
    y.set(yNew);
  }
  const end = ephemeris.state(EPOCH + duration);
  const ours = sub(end.positionM, moonPositionEciM(EPOCH + duration));
  const error = norm(sub(ours, [y[0]!, y[1]!, y[2]!]));
  assert.ok(error < 5, `selenocentric mismatch ${error} m`);
  // And the orbit really stays around the Moon.
  const altitude = norm(ours) - MOON_RADIUS_M;
  assert.ok(altitude > 50e3 && altitude < 150e3, `altitude ${altitude}`);
});

test("integration stops on lunar impact and keeps the states before it", () => {
  const impacting: OrbitalElements = { ...llo, semiMajorAxisM: 3e6, eccentricity: 0.5, meanAnomalyRad: Math.PI };
  const ephemeris = new NumericalEphemeris(impacting, MOON_ONLY, "moon");
  assert.throws(() => ephemeris.state(EPOCH + 86400), /impacted the Moon/);
  assert.ok(Number.isFinite(ephemeris.state(EPOCH + 600).positionM[0]));
});

test("Moon-centred ephemerides need Moon gravity and are cached apart from Earth-centred ones", () => {
  assert.throws(() => new NumericalEphemeris(llo, { ...MOON_ONLY, moonGravity: false }, "moon"), /Moon gravity/);
  const earthOrbit: OrbitalElements = { ...llo, semiMajorAxisM: 7e6 };
  assert.notEqual(numericalEphemeris(earthOrbit, MOON_ONLY, "earth"), numericalEphemeris(earthOrbit, MOON_ONLY, "moon"));
  assert.equal(numericalEphemeris(earthOrbit, MOON_ONLY, "moon"), numericalEphemeris({ ...earthOrbit }, { ...MOON_ONLY }, "moon"));
});

test("the Moon casts a shadow: behind the Moon is dark, beside it is lit", () => {
  const sun = sunPositionEciM(EPOCH);
  const moon = moonPositionEciM(EPOCH);
  const away = sub(moon, sun);
  const unit = away.map(x => x / norm(away)) as unknown as Vector3;
  const behind: Vector3 = [moon[0] + unit[0] * 5e6, moon[1] + unit[1] * 5e6, moon[2] + unit[2] * 5e6];
  assert.equal(solarIlluminationFractionEarthMoon(behind, sun, moon), 0);
  const side: Vector3 = [moon[0] + unit[1] * 5e6, moon[1] - unit[0] * 5e6, moon[2]];
  assert.equal(solarIlluminationFractionEarthMoon(side, sun, moon), 1);
});

test("missions validate and round-trip Moon-centred satellites", () => {
  const satellite = { id: "l1", name: "LLO", color: "#cccccc", groupId: null, orbit: llo, propagator: "numerical" as const, centralBody: "moon" as const, forceModel: MOON_ONLY, sensors: [] };
  const mission: Mission = { version: 1, name: "Lunar", epochUnixS: EPOCH, groups: [], stations: [], movers: [], satellites: [satellite] };
  const restored = parseMission(serializeMission(mission));
  assert.equal(restored.satellites[0]!.centralBody, "moon");
  const withSat = (changes: object): Mission => ({ ...mission, satellites: [{ ...satellite, ...changes } as Mission["satellites"][number]] });
  assert.throws(() => serializeMission(withSat({ propagator: "j2" })), /numerical propagator/);
  assert.throws(() => serializeMission(withSat({ forceModel: { ...MOON_ONLY, moonGravity: false } })), /Moon gravity/);
  assert.throws(() => serializeMission(withSat({ orbit: { ...llo, semiMajorAxisM: MOON_RADIUS_M } })), /Moon's mean radius/);
  assert.throws(() => serializeMission(withSat({ centralBody: "mars" })), /centralBody/);
  assert.throws(() => propagateSatellite({ orbit: llo, centralBody: "moon", propagator: "j2" }, EPOCH), /numerical propagator/);
  // Earth-centred satellites serialise without the field.
  const earth = parseMission(serializeMission(withSat({ centralBody: "earth", orbit: { ...llo, semiMajorAxisM: 7e6 } })));
  assert.equal(earth.satellites[0]!.centralBody, undefined);
});

test("the Moon's flattening turns a low lunar orbit's plane at the J2 rate; a point-mass Moon barely does", async () => {
  const { moonPoleEci } = await import("../../src/core/environment/moon-orientation.ts");
  // Equatorial in the ECI-parallel axes: about 22° to the lunar equator.
  const orbit: OrbitalElements = { semiMajorAxisM: MOON_RADIUS_M + 100e3, eccentricity: 0.001, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: EPOCH };
  const durationS = 5 * 86400;
  const nodeTurn = (moonGravityDegree: number): { turnDeg: number; inclinationRad: number } => {
    const ephemeris = new NumericalEphemeris(orbit, { ...MOON_ONLY, moonGravityDegree }, "moon");
    const lineOfNodes = (t: number): { node: Vector3; inclinationRad: number } => {
      const state = ephemeris.state(t);
      const moon = moonStateEci(t);
      const r = sub(state.positionM, moon.positionM), v = sub(state.velocityMps, moon.velocityMps);
      const h: Vector3 = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
      const p = moonPoleEci(t);
      return { node: [p[1] * h[2] - p[2] * h[1], p[2] * h[0] - p[0] * h[2], p[0] * h[1] - p[1] * h[0]], inclinationRad: Math.acos((h[0] * p[0] + h[1] * p[1] + h[2] * p[2]) / norm(h)) };
    };
    const a = lineOfNodes(EPOCH), b = lineOfNodes(EPOCH + durationS);
    const cosine = (a.node[0] * b.node[0] + a.node[1] * b.node[1] + a.node[2] * b.node[2]) / (norm(a.node) * norm(b.node));
    return { turnDeg: Math.acos(Math.min(1, cosine)) / DEG_TO_RAD, inclinationRad: a.inclinationRad };
  };
  const field = nodeTurn(3);
  const n = Math.sqrt(MOON_GM_M3_S2 / orbit.semiMajorAxisM ** 3);
  const j2RateDeg = 1.5 * n * 2.0321e-4 * (1738000 / orbit.semiMajorAxisM) ** 2 * Math.cos(field.inclinationRad) * durationS / DEG_TO_RAD;
  assert.ok(Math.abs(field.turnDeg - j2RateDeg) < 0.2 * j2RateDeg, `node turned ${field.turnDeg}°, J2 predicts ${j2RateDeg}°`);
  assert.ok(nodeTurn(0).turnDeg < 0.2 * j2RateDeg);
});
