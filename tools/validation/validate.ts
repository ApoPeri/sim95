#!/usr/bin/env node
// Cross-validates sim95 against Orekit (tools/validation/orekit_reference.py).
//
//   node tools/validation/validate.ts cases   <dir> --eop EOP-All.csv   # writes <dir>/cases.json
//   python tools/validation/orekit_reference.py <dir> --orekit-data ... --egm96 EGM96.gfc
//   node tools/validation/validate.ts compare <dir> --eop EOP-All.csv   # writes <dir>/report.md
//
// The sim runs with its advanced IAU-76/FK5 frames (CelesTrak EOP), the frames meant for
// comparison with other tools. See tools/validation/README.md for what each block checks and
// the thresholds it is held to.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEG_TO_RAD, EARTH_J2, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { harrisPriesterDensity } from "../../src/core/environment/atmosphere.ts";
import { solarIlluminationFractionEarthMoon } from "../../src/core/environment/eclipse.ts";
import { MOON_GM_M3_S2, moonPositionEciM, moonStateEci } from "../../src/core/environment/moon.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { moonFixedAxesEci } from "../../src/core/frames/body-surface.ts";
import { createIau76Fk5Model, parseCelestrakEopCsv, type Matrix3 } from "../../src/core/frames/earth-orientation.ts";
import { eciToEcef, eciToEcefMatrix, setEarthOrientationModel, temeVectorToEci } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import { createForceContext, DEFAULT_NUMERICAL_FORCE_MODEL, NumericalEphemeris, numericalAccelerationEci } from "../../src/core/propagation/numerical-propagator.ts";
import { orbitalPeriod, propagateJ2, propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import type { CentralBody, NumericalForceModel, OrbitalElements, Vector3 } from "../../src/core/types.ts";

const DAY = 86400;
const EPOCH = Date.UTC(2026, 5, 1) / 1000; // 2026-06-01T00:00:00Z
const deg = DEG_TO_RAD;

// ---------------------------------------------------------------------------
// Case definitions.

const ORBITS: Record<string, Omit<OrbitalElements, "epochUnixS">> = {
  iss: { semiMajorAxisM: 6778137, eccentricity: 0.0005, inclinationRad: 51.64 * deg, raanRad: 30 * deg, argumentOfPeriapsisRad: 45 * deg, meanAnomalyRad: 10 * deg },
  sso: { semiMajorAxisM: 7078137, eccentricity: 0.001, inclinationRad: 98.19 * deg, raanRad: 120 * deg, argumentOfPeriapsisRad: 90 * deg, meanAnomalyRad: 0 },
  vleo: { semiMajorAxisM: 6628137, eccentricity: 0.0003, inclinationRad: 28.5 * deg, raanRad: 200 * deg, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0 },
  gps: { semiMajorAxisM: 26559800, eccentricity: 0.01, inclinationRad: 55 * deg, raanRad: 60 * deg, argumentOfPeriapsisRad: 30 * deg, meanAnomalyRad: 200 * deg },
  geo: { semiMajorAxisM: 42164172, eccentricity: 0.0002, inclinationRad: 0.05 * deg, raanRad: 75 * deg, argumentOfPeriapsisRad: 0, meanAnomalyRad: 100 * deg },
  molniya: { semiMajorAxisM: 26600000, eccentricity: 0.74, inclinationRad: 63.4 * deg, raanRad: 300 * deg, argumentOfPeriapsisRad: 270 * deg, meanAnomalyRad: 0 },
  gto: { semiMajorAxisM: 24396000, eccentricity: 0.7306, inclinationRad: 27 * deg, raanRad: 0, argumentOfPeriapsisRad: 178 * deg, meanAnomalyRad: 0 },
};
const LEO = new Set(["iss", "sso", "vleo"]);

const off = { ...DEFAULT_NUMERICAL_FORCE_MODEL, sunGravity: false, moonGravity: false, drag: false, solarRadiationPressure: false };
const MODELS: Record<string, NumericalForceModel> = {
  pointMass: { ...off, gravityDegree: 0, gravityOrder: 0 },
  j2: { ...off, gravityDegree: 2, gravityOrder: 0 },
  egm20: { ...off, gravityDegree: 20, gravityOrder: 20 },
  egm20SunMoon: { ...off, gravityDegree: 20, gravityOrder: 20, sunGravity: true, moonGravity: true },
  full: { ...DEFAULT_NUMERICAL_FORCE_MODEL },
};

/** Moon-centred orbits: elements about the Moon, axes parallel to ECI. */
const LUNAR_ORBITS: Record<string, Omit<OrbitalElements, "epochUnixS">> = {
  llo100: { semiMajorAxisM: 1837400, eccentricity: 0.0, inclinationRad: 90 * deg, raanRad: 90 * deg, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0 },
  llo500: { semiMajorAxisM: 2237400, eccentricity: 0.01, inclinationRad: 30 * deg, raanRad: 10 * deg, argumentOfPeriapsisRad: 20 * deg, meanAnomalyRad: 0 },
  elfo: { semiMajorAxisM: 6142000, eccentricity: 0.6, inclinationRad: 57.8 * deg, raanRad: 0, argumentOfPeriapsisRad: 90 * deg, meanAnomalyRad: 180 * deg },
};
const LUNAR_MODEL: NumericalForceModel = { ...off, gravityDegree: 0, gravityOrder: 0, sunGravity: true, moonGravity: true, moonGravityDegree: 3 };
/** LP150Q degree 3, unnormalized, as published (Konopliv et al. 2001); normalized by the reference. */
const LP150Q_UNNORMALIZED: readonly (readonly [number, number, number, number])[] = [
  [2, 0, -2.0321e-4, 0], [2, 2, 2.2382e-5, 0], [3, 0, -8.4759e-6, 0],
  [3, 1, 2.8480e-5, 5.8915e-6], [3, 2, 4.8449e-6, 1.6844e-6], [3, 3, 1.7131e-6, -2.4744e-7],
];

interface NumericalCase {
  readonly id: string;
  readonly group: string;
  readonly orbit: OrbitalElements;
  readonly model: NumericalForceModel;
  readonly centralBody: CentralBody;
  readonly durationS: number;
  readonly stepS: number;
  /** "numerical": the sim's numerical propagator; "j2": its analytic secular-J2 propagator. */
  readonly propagator: "numerical" | "j2";
}

function numericalCases(): NumericalCase[] {
  const cases: NumericalCase[] = [];
  for (const [name, elements] of Object.entries(ORBITS)) {
    const orbit = { ...elements, epochUnixS: EPOCH };
    const leo = LEO.has(name);
    const durationS = leo ? 1 * DAY : 7 * DAY;
    const stepS = leo ? 300 : 900;
    for (const [modelName, model] of Object.entries(MODELS)) {
      if (modelName === "full" && !leo && name !== "molniya" && name !== "gto") {
        cases.push({ id: `${name}-${modelName}`, group: modelName, orbit, model: { ...model, drag: false }, centralBody: "earth", durationS, stepS, propagator: "numerical" });
      } else {
        cases.push({ id: `${name}-${modelName}`, group: modelName, orbit, model, centralBody: "earth", durationS, stepS, propagator: "numerical" });
      }
    }
    cases.push({ id: `${name}-j2analytic`, group: "j2analytic", orbit, model: MODELS.j2!, centralBody: "earth", durationS, stepS, propagator: "j2" });
  }
  // Longer arcs: a week in LEO with the full model, a month at GEO.
  cases.push({ id: "iss-full-7d", group: "long", orbit: { ...ORBITS.iss!, epochUnixS: EPOCH }, model: MODELS.full!, centralBody: "earth", durationS: 7 * DAY, stepS: 900, propagator: "numerical" });
  cases.push({ id: "geo-egm20SunMoon-30d", group: "long", orbit: { ...ORBITS.geo!, epochUnixS: EPOCH }, model: MODELS.egm20SunMoon!, centralBody: "earth", durationS: 30 * DAY, stepS: 3600, propagator: "numerical" });
  for (const [name, elements] of Object.entries(LUNAR_ORBITS)) {
    cases.push({ id: `moon-${name}`, group: "lunar", orbit: { ...elements, epochUnixS: EPOCH }, model: LUNAR_MODEL, centralBody: "moon", durationS: 3 * DAY, stepS: 600, propagator: "numerical" });
  }
  return cases;
}

function harrisPriesterExponent(orbit: OrbitalElements): number {
  return orbit.inclinationRad > Math.PI / 4 && orbit.inclinationRad < (3 * Math.PI) / 4 ? 6 : 2;
}

function times(start: number, duration: number, step: number): number[] {
  const out: number[] = [];
  for (let t = start; t <= start + duration + 1e-9; t += step) out.push(t);
  return out;
}

function simState(entry: NumericalCase, ephemeris: NumericalEphemeris | null, t: number): number[] {
  if (entry.propagator === "j2") {
    const s = propagateJ2(entry.orbit, t, EARTH_MU_M3_S2);
    return [...s.positionM, ...s.velocityMps];
  }
  const s = ephemeris!.state(t);
  if (entry.centralBody === "moon") {
    const moon = moonStateEci(t);
    return [0, 1, 2].map(i => s.positionM[i]! - moon.positionM[i]!).concat([0, 1, 2].map(i => s.velocityMps[i]! - moon.velocityMps[i]!));
  }
  return [...s.positionM, ...s.velocityMps];
}

const TWO_BODY: { id: string; elements: Omit<OrbitalElements, "epochUnixS"> }[] = [
  { id: "circular-equatorial", elements: { semiMajorAxisM: 7e6, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 1 } },
  { id: "circular-polar", elements: { semiMajorAxisM: 7.2e6, eccentricity: 0, inclinationRad: 90 * deg, raanRad: 40 * deg, argumentOfPeriapsisRad: 0, meanAnomalyRad: 2 } },
  { id: "retrograde", elements: { semiMajorAxisM: 8e6, eccentricity: 0.05, inclinationRad: 150 * deg, raanRad: 300 * deg, argumentOfPeriapsisRad: 250 * deg, meanAnomalyRad: 4 } },
  { id: "molniya", elements: ORBITS.molniya! },
  { id: "e0.95", elements: { semiMajorAxisM: 1.5e8, eccentricity: 0.95, inclinationRad: 10 * deg, raanRad: 10 * deg, argumentOfPeriapsisRad: 10 * deg, meanAnomalyRad: 0.01 } },
  { id: "e0.999", elements: { semiMajorAxisM: 6.5e9, eccentricity: 0.999, inclinationRad: 20 * deg, raanRad: 80 * deg, argumentOfPeriapsisRad: 120 * deg, meanAnomalyRad: 3.1 } },
  { id: "near-equatorial-elliptic", elements: { semiMajorAxisM: 2.4e7, eccentricity: 0.7, inclinationRad: 1e-7, raanRad: 120 * deg, argumentOfPeriapsisRad: 30 * deg, meanAnomalyRad: 6 } },
  { id: "geo", elements: ORBITS.geo! },
];

function frameEpochs(): number[] {
  const iso = ["2000-01-01T12:00:00Z", "2004-04-06T07:51:28.386Z", "2008-02-29T18:00:00Z", "2012-06-30T23:59:00Z", "2016-12-31T12:00:00Z",
    "2019-07-04T03:30:00Z", "2022-01-01T00:00:00Z", "2024-09-15T09:00:00Z", "2026-06-01T00:00:00Z", "2026-11-30T12:00:00Z"];
  return iso.map(text => Date.parse(text) / 1000);
}

function bodyTimes(): number[] {
  const out: number[] = [];
  for (let t = Date.UTC(2000, 0, 1) / 1000; t <= Date.UTC(2030, 0, 1) / 1000; t += 23 * DAY + 3721) out.push(t);
  for (let t = EPOCH; t <= EPOCH + 30 * DAY; t += 6 * 3600) out.push(t);
  return out;
}

const STATIONS = [
  { id: "equator", latitudeRad: 0.5 * deg, longitudeRad: -78 * deg, heightM: 2800 },
  { id: "svalbard", latitudeRad: 78.23 * deg, longitudeRad: 15.39 * deg, heightM: 450 },
  { id: "canberra", latitudeRad: -35.4 * deg, longitudeRad: 148.98 * deg, heightM: 690 },
  { id: "wallops", latitudeRad: 37.94 * deg, longitudeRad: -75.46 * deg, heightM: 10 },
];

// ---------------------------------------------------------------------------

function loadFrames(eopPath: string): void {
  setEarthOrientationModel(createIau76Fk5Model(parseCelestrakEopCsv(readFileSync(eopPath, "utf8"), "CelesTrak EOP")));
}

function writeCases(dir: string): void {
  const numerical = numericalCases().map(entry => {
    const base = {
      id: entry.id, epochUnixS: entry.orbit.epochUnixS, centralBody: entry.centralBody,
      timesUnixS: times(entry.orbit.epochUnixS, entry.durationS, entry.stepS),
      harrisPriesterExponent: harrisPriesterExponent(entry.orbit),
    };
    if (entry.propagator === "j2") {
      const s = propagateJ2(entry.orbit, entry.orbit.epochUnixS, EARTH_MU_M3_S2);
      // The same dynamics the analytic theory approximates: Earth point mass plus J2 alone.
      return { ...base, initial: [...s.positionM, ...s.velocityMps], centralGm: EARTH_MU_M3_S2,
        model: { ...entry.model, customField: { radiusM: WGS84_SEMI_MAJOR_AXIS_M, unnormalized: [[2, 0, -EARTH_J2, 0]] } } };
    }
    const ephemeris = new NumericalEphemeris(entry.orbit, entry.model, entry.centralBody);
    if (entry.centralBody === "moon") {
      return { ...base, moonGm: MOON_GM_M3_S2, initialRelative: simState(entry, ephemeris, entry.orbit.epochUnixS),
        model: { ...entry.model, moonField: { radiusM: 1738000, unnormalized: LP150Q_UNNORMALIZED } } };
    }
    return { ...base, initial: simState(entry, ephemeris, entry.orbit.epochUnixS), centralGm: 3.986004415e14, model: entry.model };
  });

  // Look angles: a LEO and a GEO seen from each station.
  const leo = new NumericalEphemeris({ ...ORBITS.iss!, epochUnixS: EPOCH }, MODELS.pointMass!);
  const topocentric = STATIONS.map(station => ({
    id: station.id, station: { latRad: station.latitudeRad, lonRad: station.longitudeRad, heightM: station.heightM },
    samples: [
      ...times(EPOCH, DAY, 97).map(t => ({ t, r: leo.state(t).positionM })),
      ...times(EPOCH, DAY, 3607).map(t => ({ t, r: propagateTwoBody({ ...ORBITS.geo!, raanRad: station.longitudeRad, epochUnixS: EPOCH }, t).positionM })),
    ],
  }));

  // Sunlight: three LEO orbits every 10 s, and a GEO eclipse near the September equinox.
  const lighting: { t: number; r: Vector3; v: Vector3 }[] = [];
  for (const t of times(EPOCH, 3 * orbitalPeriod(ORBITS.iss!.semiMajorAxisM), 10)) {
    const s = leo.state(t);
    lighting.push({ t, r: s.positionM, v: s.velocityMps });
  }
  const equinox = Date.UTC(2026, 8, 22) / 1000;
  const sunAtEquinox = sunPositionEciM(equinox);
  const antiSolarRaan = Math.atan2(-sunAtEquinox[1], -sunAtEquinox[0]);
  const geoAtMidnight: OrbitalElements = { ...ORBITS.geo!, inclinationRad: 0, raanRad: antiSolarRaan, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: equinox };
  for (const t of times(equinox - 3 * 3600, 6 * 3600, 20)) {
    const s = propagateTwoBody(geoAtMidnight, t);
    lighting.push({ t, r: s.positionM, v: s.velocityMps });
  }

  // Density along the VLEO and ISS orbits, both bulge exponents.
  const density: { t: number; r: Vector3; n: number }[] = [];
  for (const name of ["vleo", "iss", "sso"]) {
    const ephemeris = new NumericalEphemeris({ ...ORBITS[name]!, epochUnixS: EPOCH }, MODELS.pointMass!);
    for (const t of times(EPOCH, DAY, 1801)) for (const n of [2, 6]) density.push({ t, r: ephemeris.state(t).positionM, n });
  }

  const twoBody = TWO_BODY.map(entry => {
    const period = orbitalPeriod(entry.elements.semiMajorAxisM);
    return { id: entry.id, epochUnixS: EPOCH, mu: EARTH_MU_M3_S2,
      elements: { a: entry.elements.semiMajorAxisM, e: entry.elements.eccentricity, i: entry.elements.inclinationRad, raan: entry.elements.raanRad, argp: entry.elements.argumentOfPeriapsisRad, M: entry.elements.meanAnomalyRad },
      // Unix time has no leap seconds: keep every span after the last one (2017-01-01).
      timesUnixS: [EPOCH, EPOCH + 0.3 * period, EPOCH + 1.7 * period, EPOCH + 10 * DAY, EPOCH - Math.min(2.2 * period, 200 * DAY)] };
  });

  const accelerations = accelerationSamples();

  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "cases.json"), JSON.stringify({ frames: { epochsUnixS: frameEpochs() }, bodies: { timesUnixS: bodyTimes() }, twoBody, numerical, topocentric, lighting, density, accelerations }));
  console.log(`wrote ${resolve(dir, "cases.json")}: ${numerical.length} propagation cases`);
}

/** States for the force-by-force check: around LEO orbits, GTO perigee passes, GPS and GEO. */
function accelerationSamples(): { t: number; r: Vector3; v: Vector3; n: number; massKg: number; dragAreaM2: number; dragCoefficient: number; srpAreaM2: number; reflectivityCoefficient: number }[] {
  const out = [];
  const m = DEFAULT_NUMERICAL_FORCE_MODEL;
  for (const name of ["vleo", "iss", "sso", "gto", "gps", "geo"]) {
    const orbit = { ...ORBITS[name]!, epochUnixS: EPOCH };
    const period = orbitalPeriod(orbit.semiMajorAxisM);
    const step = name === "gto" ? 61 : period / 12;
    const span = name === "gto" ? 1800 : period;
    for (const t of times(name === "gto" ? EPOCH - 900 : EPOCH, span, step)) {
      const s = propagateTwoBody(orbit, t);
      out.push({ t, r: s.positionM, v: s.velocityMps, n: harrisPriesterExponent(orbit), massKg: m.massKg, dragAreaM2: m.dragAreaM2, dragCoefficient: m.dragCoefficient, srpAreaM2: m.srpAreaM2, reflectivityCoefficient: m.reflectivityCoefficient });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comparison.

const sub = (a: readonly number[], b: readonly number[]): Vector3 => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const norm = (a: readonly number[]): number => Math.hypot(a[0]!, a[1]!, a[2]!);
const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const cross = (a: readonly number[], b: readonly number[]): Vector3 => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
const unit = (a: readonly number[]): Vector3 => { const n = norm(a); return [a[0]! / n, a[1]! / n, a[2]! / n]; };
const angleBetween = (a: readonly number[], b: readonly number[]): number => Math.atan2(norm(cross(a, b)), dot(a, b));
const ARCSEC = Math.PI / 180 / 3600;

/** Rotation angle (rad) of A·Bᵀ for two 3×3 rotation matrices given as row arrays. */
function rotationDifference(a: readonly (readonly number[])[], b: readonly (readonly number[])[]): number {
  let trace = 0;
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) trace += a[i]![k]! * b[i]![k]!;
  return Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2)));
}

function rows(m: Matrix3): number[][] { return [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]]; }
function columnsOf(fn: (v: Vector3) => Vector3): number[][] {
  const c = [fn([1, 0, 0]), fn([0, 1, 0]), fn([0, 0, 1])];
  return [0, 1, 2].map(r => [c[0]![r]!, c[1]![r]!, c[2]![r]!]);
}

interface Stats { max: number; rms: number; final: number }
function stats(values: readonly number[]): Stats {
  return { max: Math.max(...values), rms: Math.sqrt(values.reduce((s, v) => s + v * v, 0) / values.length), final: values.at(-1)! };
}
const f = (value: number, digits = 3): string => Math.abs(value) >= 1e5 || (Math.abs(value) < 1e-3 && value !== 0) ? value.toExponential(2) : value.toFixed(digits);

interface Reference {
  orekitVersion: string;
  frames: { t: number; itrfToGcrf: number[][]; itrfToEme2000: number[][]; temeToGcrf: number[][]; earthRateItrf: number[] }[];
  bodies: { t: number; sun: number[]; moon: number[]; moonVelocity: number[]; moonFixedToGcrf: number[][] }[];
  twoBody: { id: string; states: number[][] }[];
  numerical: { id: string; states: number[][] }[];
  topocentric: { id: string; azElRange: number[][] }[];
  lighting: number[];
  density: number[];
  accelerations: Record<string, number[]>[];
}

function compare(dir: string): void {
  const cases = JSON.parse(readFileSync(resolve(dir, "cases.json"), "utf8"));
  const ref = JSON.parse(readFileSync(resolve(dir, "reference.json"), "utf8")) as Reference;
  const lines: string[] = [];
  const say = (text = ""): void => { lines.push(text); console.log(text); };
  const summary: Record<string, unknown> = { orekit: ref.orekitVersion };

  say(`# sim95 vs Orekit ${ref.orekitVersion}`);
  say();
  say("## Earth orientation (sim IAU-76/FK5 + CelesTrak EOP vs Orekit IERS 1996 + IERS EOP)");
  say();
  say("| epoch (UTC) | ITRF→GCRF (mas) | ITRF→EME2000 (mas) | TEME→GCRF (mas) | at LEO (m) |");
  say("| --- | --- | --- | --- | --- |");
  const frameRows = ref.frames.map(row => {
    const sim = rows(eciToEcefMatrix(row.t)); // ECI ← ECEF is its transpose
    const simEcefToEci = [0, 1, 2].map(r => [0, 1, 2].map(c => sim[c]![r]!));
    const gcrf = rotationDifference(simEcefToEci, row.itrfToGcrf) / ARCSEC * 1000;
    const eme = rotationDifference(simEcefToEci, row.itrfToEme2000) / ARCSEC * 1000;
    const teme = rotationDifference(columnsOf(v => temeVectorToEci(v, row.t)), row.temeToGcrf) / ARCSEC * 1000;
    say(`| ${new Date(row.t * 1000).toISOString().slice(0, 19)} | ${f(gcrf, 2)} | ${f(eme, 2)} | ${f(teme, 2)} | ${f(gcrf / 1000 * ARCSEC * 7e6, 3)} |`);
    return { gcrf, eme, teme };
  });
  summary.frames = { maxGcrfMas: Math.max(...frameRows.map(r => r.gcrf)), maxTemeMas: Math.max(...frameRows.map(r => r.teme)) };

  say();
  say("## Sun and Moon (sim analytic series vs JPL DE440)");
  say();
  const sunAngles: number[] = [], sunRange: number[] = [], moonAngles: number[] = [], moonRange: number[] = [], moonPos: number[] = [], moonOrient: number[] = [], moonVel: number[] = [];
  for (const row of ref.bodies) {
    const sun = sunPositionEciM(row.t), moon = moonPositionEciM(row.t);
    sunAngles.push(angleBetween(sun, row.sun) / ARCSEC);
    sunRange.push(Math.abs(norm(sun) - norm(row.sun)) / 1000);
    moonAngles.push(angleBetween(moon, row.moon) / ARCSEC);
    moonRange.push(Math.abs(norm(moon) - norm(row.moon)) / 1000);
    moonPos.push(norm(sub(moon, row.moon)) / 1000);
    moonVel.push(norm(sub(moonStateEci(row.t).velocityMps, row.moonVelocity)));
    const axes = moonFixedAxesEci(row.t); // columns: Moon-fixed axes in ECI
    const sim = [0, 1, 2].map(r => [axes[0][r]!, axes[1][r]!, axes[2][r]!]);
    moonOrient.push(rotationDifference(sim, row.moonFixedToGcrf) / deg);
  }
  const s = { sunAngle: stats(sunAngles), sunRange: stats(sunRange), moonAngle: stats(moonAngles), moonRange: stats(moonRange), moonPos: stats(moonPos), moonVel: stats(moonVel), moonOrient: stats(moonOrient) };
  say(`Sun direction: max ${f(s.sunAngle.max, 1)}″, rms ${f(s.sunAngle.rms, 1)}″; distance max ${f(s.sunRange.max, 0)} km`);
  say(`Moon direction: max ${f(s.moonAngle.max, 1)}″, rms ${f(s.moonAngle.rms, 1)}″; distance max ${f(s.moonRange.max, 1)} km; position max ${f(s.moonPos.max, 1)} km, rms ${f(s.moonPos.rms, 1)} km`);
  say(`Moon velocity: max ${f(s.moonVel.max, 3)} m/s, rms ${f(s.moonVel.rms, 3)} m/s`);
  say(`Moon body-fixed axes (IAU): max ${f(s.moonOrient.max, 4)}°, rms ${f(s.moonOrient.rms, 4)}°`);
  summary.bodies = s;

  say();
  say("## Two-body (sim Kepler vs Orekit KeplerianPropagator)");
  say();
  const twoBodyErrors: Record<string, number> = {};
  for (const entry of cases.twoBody) {
    const reference = ref.twoBody.find(r => r.id === entry.id)!;
    const orbit: OrbitalElements = { semiMajorAxisM: entry.elements.a, eccentricity: entry.elements.e, inclinationRad: entry.elements.i, raanRad: entry.elements.raan, argumentOfPeriapsisRad: entry.elements.argp, meanAnomalyRad: entry.elements.M, epochUnixS: entry.epochUnixS };
    const errors = entry.timesUnixS.map((t: number, k: number) => {
      const st = propagateTwoBody(orbit, t, entry.mu);
      return norm(sub(st.positionM, reference.states[k]!)) / Math.max(1, norm(reference.states[k]!));
    });
    twoBodyErrors[entry.id] = Math.max(...errors);
  }
  say(`Largest relative position error: ${Object.entries(twoBodyErrors).map(([id, e]) => `${id} ${f(e)}`).join(", ")}`);
  summary.twoBody = twoBodyErrors;

  say();
  say("## Numerical propagation (position difference from Orekit)");
  say();
  say("| case | span | max (m) | rms (m) | final R / I / C (m) |");
  say("| --- | --- | --- | --- | --- |");
  const byId = new Map(numericalCases().map(entry => [entry.id, entry]));
  const numericalSummary: Record<string, Stats & { ric: Vector3 }> = {};
  for (const entry of cases.numerical) {
    const spec = byId.get(entry.id)!;
    const reference = ref.numerical.find(r => r.id === entry.id);
    if (!reference) { say(`| ${entry.id} | (no reference) | | | |`); continue; }
    const ephemeris = spec.propagator === "numerical" ? new NumericalEphemeris(spec.orbit, spec.model, spec.centralBody) : null;
    const errors: number[] = [];
    let ric: Vector3 = [0, 0, 0];
    entry.timesUnixS.forEach((t: number, k: number) => {
      const ours = simState(spec, ephemeris, t);
      const theirs = reference.states[k]!;
      const d = sub(ours, theirs);
      errors.push(norm(d));
      const radial = unit(theirs.slice(0, 3));
      const normal = unit(cross(theirs.slice(0, 3), theirs.slice(3, 6)));
      const along = cross(normal, radial);
      ric = [dot(d, radial), dot(d, along), dot(d, normal)];
    });
    const st = stats(errors);
    numericalSummary[entry.id] = { ...st, ric };
    say(`| ${entry.id} | ${f(spec.durationS / DAY, 0)} d | ${f(st.max, 2)} | ${f(st.rms, 2)} | ${ric.map(v => f(v, 2)).join(" / ")} |`);
  }
  summary.numerical = numericalSummary;

  say();
  say("## Station look angles (sim observeGroundStation vs Orekit TopocentricFrame, elevation > 0)");
  say();
  const topoSummary: Record<string, { az: number; el: number; range: number }> = {};
  for (const entry of cases.topocentric) {
    const reference = ref.topocentric.find(r => r.id === entry.id)!;
    let az = 0, el = 0, range = 0;
    entry.samples.forEach((sample: { t: number; r: Vector3 }, k: number) => {
      const ecef = eciToEcef({ frame: "ECI", timeUnixS: sample.t, positionM: sample.r, velocityMps: [0, 0, 0] });
      const station = { latitudeRad: entry.station.latRad, longitudeRad: entry.station.lonRad, heightM: entry.station.heightM, minimumElevationRad: 0 };
      const look = observeGroundStation(station, ecef);
      const [refAz, refEl, refRange] = reference.azElRange[k]!;
      if (refEl! <= 0) return;
      let dAz = Math.abs((look.azimuthRad ?? 0) - refAz!);
      dAz = Math.min(dAz, 2 * Math.PI - dAz);
      if (refEl! < 85 * deg) az = Math.max(az, dAz / deg);
      el = Math.max(el, Math.abs(look.elevationRad - refEl!) / deg);
      range = Math.max(range, Math.abs(look.rangeM - refRange!));
    });
    topoSummary[entry.id] = { az, el, range };
    say(`${entry.id}: azimuth ${f(az, 5)}°, elevation ${f(el, 5)}°, range ${f(range, 2)} m`);
  }
  summary.topocentric = topoSummary;

  say();
  say("## Sunlight fraction and drag density");
  say();
  let lightMax = 0, disagreements = 0;
  cases.lighting.forEach((sample: { t: number; r: Vector3 }, k: number) => {
    const ours = solarIlluminationFractionEarthMoon(sample.r, sunPositionEciM(sample.t), moonPositionEciM(sample.t));
    const theirs = ref.lighting[k]!;
    lightMax = Math.max(lightMax, Math.abs(ours - theirs));
    if ((ours > 0.5) !== (theirs > 0.5)) disagreements++;
  });
  say(`Lighting fraction: max difference ${f(lightMax)} over ${cases.lighting.length} samples; lit/dark disagreements ${disagreements}`);
  let densityMax = 0;
  cases.density.forEach((sample: { t: number; r: Vector3; n: number }, k: number) => {
    const ours = densityAt(sample.t, sample.r, sample.n);
    const theirs = ref.density[k]!;
    densityMax = Math.max(densityMax, Math.abs(ours - theirs) / theirs);
  });
  say(`Harris-Priester density: max relative difference ${f(densityMax * 100, 3)}% over ${cases.density.length} samples`);
  summary.lighting = { max: lightMax, disagreements };
  summary.density = { maxRelative: densityMax };

  say();
  say("## Forces one by one (sim numericalAccelerationEci vs Orekit force models)");
  say();
  say("| force | max |Δa| (m/s²) | max |Δa|/|a| | samples |");
  say("| --- | --- | --- | --- |");
  const forceSummary: Record<string, { abs: number; rel: number }> = {};
  const base = { ...off, gravityDegree: 0, gravityOrder: 0 };
  const variants: Record<string, NumericalForceModel> = {
    field: { ...base, gravityDegree: 20, gravityOrder: 20 }, sun: { ...base, sunGravity: true }, moon: { ...base, moonGravity: true },
    drag: { ...base, drag: true }, srp: { ...base, solarRadiationPressure: true },
  };
  for (const [name, variant] of Object.entries(variants)) {
    let abs = 0, rel = 0, count = 0;
    cases.accelerations.forEach((sample: { t: number; r: Vector3; v: Vector3; n: number }, k: number) => {
      const inclination = sample.n === 6 ? Math.PI / 2 : 0;
      const ours = sub(numericalAccelerationEci(createForceContext(variant, inclination), sample.t, sample.r, sample.v), numericalAccelerationEci(createForceContext(base, inclination), sample.t, sample.r, sample.v));
      const theirs = (ref.accelerations[k] as Record<string, number[]>)[name]!;
      const size = norm(theirs);
      if (size === 0 && norm(ours) === 0) return;
      count++;
      abs = Math.max(abs, norm(sub(ours, theirs)));
      if (size > 0) rel = Math.max(rel, norm(sub(ours, theirs)) / size);
    });
    forceSummary[name] = { abs, rel };
    say(`| ${name} | ${f(abs)} | ${f(rel)} | ${count} |`);
  }
  summary.forces = forceSummary;

  writeFileSync(resolve(dir, "report.md"), lines.join("\n") + "\n");
  writeFileSync(resolve(dir, "summary.json"), JSON.stringify(summary, null, 1));
}

function densityAt(t: number, r: Vector3, n: number): number {
  const ecef = eciToEcef({ frame: "ECI", timeUnixS: t, positionM: r, velocityMps: [0, 0, 0] });
  const height = ecefToGeodetic(ecef.positionM).heightM;
  return harrisPriesterDensity(height, unit(r), unit(sunPositionEciM(t)), n);
}

const [, , command, dirArg, ...rest] = process.argv;
const eopIndex = rest.indexOf("--eop");
if ((command !== "cases" && command !== "compare") || !dirArg || eopIndex < 0 || !rest[eopIndex + 1]) {
  console.error("usage: node tools/validation/validate.ts cases|compare <dir> --eop EOP-All.csv");
  process.exit(2);
}
loadFrames(resolve(rest[eopIndex + 1]!));
if (command === "cases") writeCases(resolve(dirArg));
else compare(resolve(dirArg));
