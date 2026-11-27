import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ephemerisDisplayOrbit, propagateEphemeris, type SatelliteEphemeris } from "../../src/core/propagation/ephemeris.ts";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { createDefaultMission, parseMission, serializeMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { MOON_RADIUS_M, moonStateEci } from "../../src/core/environment/moon.ts";
import { moonFixedVectorToEci, selenographicToMoonFixed } from "../../src/core/environment/moon-orientation.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { checkSchema } from "../../src/core/scenario/schema-check.ts";
import { runStudyToCompletion } from "../../src/core/study/study-runner.ts";
import type { Mission, Vector3 } from "../../src/core/types.ts";

const schema = JSON.parse(readFileSync(new URL("../../schema/scenario.schema.json", import.meta.url), "utf8")) as Record<string, unknown>;
const epoch = 1_780_000_000;
const elements = { semiMajorAxisM: 6_878_137, eccentricity: 0.01, inclinationRad: 0.9, raanRad: 1, argumentOfPeriapsisRad: 0.3, meanAnomalyRad: 0, epochUnixS: epoch };
const table = (step: number, withVelocity: boolean): number[][] => {
  const rows: number[][] = [];
  for (let t = 0; t <= 6000; t += step) {
    const state = propagateTwoBody(elements, epoch + t);
    rows.push([t, ...state.positionM, ...(withVelocity ? state.velocityMps : [])]);
  }
  return rows;
};
const error = (a: readonly number[], b: readonly number[]): number => Math.hypot(...a.map((value, index) => value - b[index]!));

test("an ephemeris table reproduces the trajectory it was sampled from", () => {
  // Lagrange (the default) is near exact at a minute between rows; cubic Hermite is coarser.
  for (const [ephemeris, positionM, velocityMps] of [[{ epochUnixS: epoch, points: table(60, false) }, 0.01, 1e-4], [{ epochUnixS: epoch, points: table(60, true), interpolation: "hermite" as const }, 1, 0.05]] as const) {
    for (let t = 7; t < 6000; t += 97) {
      const state = propagateEphemeris(ephemeris, epoch + t), truth = propagateTwoBody(elements, epoch + t);
      assert.ok(error(state.positionM, truth.positionM) < positionM, `position at ${t}`);
      assert.ok(error(state.velocityMps, truth.velocityMps) < velocityMps, `velocity at ${t}`);
    }
  }
  // Past the table, an inertial trajectory coasts on from its last row.
  const coasted = propagateEphemeris({ epochUnixS: epoch, points: table(60, true) }, epoch + 9000);
  assert.ok(error(coasted.positionM, propagateTwoBody(elements, epoch + 9000).positionM) < 1);
});

test("Earth-fixed and Moon-centred tables convert to ECI", () => {
  const site = [6_378_137, 0, 0];
  const fixed: SatelliteEphemeris = { frame: "ECEF", epochUnixS: epoch, points: [[0, ...site], [100, ...site]] };
  for (const t of [-500, 50, 5000]) assert.ok(error(eciToEcef(propagateEphemeris(fixed, epoch + t)).positionM, site) < 1e-3, `held at ${t}`);
  const lunar: SatelliteEphemeris = { frame: "MOON", epochUnixS: epoch, points: [[0, 2e6, 0, 0], [60, 2e6, 0, 0]] };
  const moon = moonStateEci(epoch + 30);
  assert.ok(error(propagateEphemeris(lunar, epoch + 30).positionM, [moon.positionM[0] + 2e6, moon.positionM[1], moon.positionM[2]]) < 1e-3);
});

test("a Moon-fixed table stays on the lunar surface and turns with the Moon, inside and outside the table", () => {
  // A lander 100 m up at 75°S 132.4°E, given as two identical rows.
  const site = selenographicToMoonFixed(-75 * Math.PI / 180, 132.4 * Math.PI / 180, 100, MOON_RADIUS_M);
  const lander: SatelliteEphemeris = { frame: "MOON_FIXED", epochUnixS: epoch, points: [[0, ...site], [60, ...site]] };
  for (const days of [-40, -1, 0, 0.5, 3, 40]) {
    const t = epoch + days * 86400;
    const state = propagateEphemeris(lander, t);
    const moon = moonStateEci(t);
    const relative = state.positionM.map((value, index) => value - moon.positionM[index]!) as unknown as Vector3;
    assert.ok(Math.abs(Math.hypot(...relative) - MOON_RADIUS_M - 100) < 1e-3, `on the surface at ${days} days`);
    // At rest on the Moon: velocity relative to the Moon is the spin, about 1.2 m/s at 75°S.
    const speed = Math.hypot(...state.velocityMps.map((value, index) => value - moon.velocityMps[index]!));
    assert.ok(Math.abs(speed - 4.627 * Math.cos(75 * Math.PI / 180)) < 0.05, `spin speed ${speed} at ${days} days`);
    // A far-side site never faces Earth.
    assert.ok(relative[0] * -moon.positionM[0] + relative[1] * -moon.positionM[1] + relative[2] * -moon.positionM[2] < 0, `far side at ${days} days`);
  }
});

test("the near side faces Earth to within the libration over a lunar month", () => {
  let largest = 0;
  for (let day = 0; day < 27.4; day += 0.5) {
    const t = epoch + day * 86400;
    const nearSide = moonFixedVectorToEci([1, 0, 0], t);
    const towardEarth = moonStateEci(t).positionM.map(value => -value) as unknown as Vector3;
    const cosine = (nearSide[0] * towardEarth[0] + nearSide[1] * towardEarth[1] + nearSide[2] * towardEarth[2]) / Math.hypot(...towardEarth);
    largest = Math.max(largest, Math.acos(Math.min(1, cosine)) * 180 / Math.PI);
  }
  // Optical libration reaches about 7.9° in longitude and 6.9° in latitude, about 10° combined.
  assert.ok(largest > 4 && largest < 11, `largest offset ${largest}°`);
});

test("an ephemeris satellite opens, saves and simulates without an orbit in the file", () => {
  const points = table(60, false);
  const file = { ...createDefaultMission(), satellites: [{ id: "track", name: "Track", color: "#ffffff", groupId: null, sensors: [], ephemeris: { epochUnixS: epoch, points } }], groups: [], cases: undefined };
  const mission = parseMission(JSON.stringify(file));
  const satellite = mission.satellites[0]!;
  assert.ok(Math.abs(satellite.orbit.semiMajorAxisM - elements.semiMajorAxisM) < 1000, "display orbit is the osculating orbit");
  assert.deepEqual(ephemerisDisplayOrbit(satellite.ephemeris!), satellite.orbit);
  const snapshot = simulateMission(mission, epoch + 1234);
  assert.ok(error(snapshot.satellites[0]!.eci.positionM, propagateTwoBody(elements, epoch + 1234).positionM) < 1);
  assert.equal(parseMission(serializeMission(mission)).satellites[0]!.ephemeris!.points.length, points.length);
  const bad = (change: object): void => assert.throws(() => parseMission(JSON.stringify({ ...file, satellites: [{ ...file.satellites[0], ...change }] })));
  bad({ tle: { line1: "x", line2: "y" } });
  bad({ propagator: "numerical" });
  bad({ ephemeris: { epochUnixS: epoch, points: [[0, 1, 2, 3], [0, 1, 2, 3]] } });
  bad({ ephemeris: { epochUnixS: epoch, points: [[0, 1, 2, 3], [1, 1, 2]] } });
  bad({ ephemeris: { epochUnixS: epoch, interpolation: "hermite", points: [[0, 1, 2, 3], [1, 1, 2, 3]] } });
});

test("x- fields and $schema survive open and save on every kind of object", () => {
  const base = createDefaultMission();
  const file = {
    ...base, $schema: "../schema/scenario.schema.json", "x-program": { phase: "B", cost: [1, 2] },
    groups: base.groups.map(group => ({ ...group, "x-owner": "ops" })),
    satellites: base.satellites.map((satellite, index) => index === 0 ? { ...satellite, "x-tail": 7, sensors: satellite.sensors.map(sensor => ({ ...sensor, "x-vendor": "acme" })) } : satellite),
    stations: base.stations.map(station => ({ ...station, "x-site": true })),
    movers: base.movers.map(mover => ({ ...mover, "x-callsign": "ALPHA" })),
  };
  const saved = JSON.parse(serializeMission(parseMission(JSON.stringify(file)))) as Record<string, unknown> & Mission;
  assert.equal(saved.$schema, "../schema/scenario.schema.json");
  assert.deepEqual(saved["x-program"], { phase: "B", cost: [1, 2] });
  assert.equal((saved.groups[0] as unknown as Record<string, unknown>)["x-owner"], "ops");
  assert.equal((saved.satellites[0] as unknown as Record<string, unknown>)["x-tail"], 7);
  if (saved.satellites[0]!.sensors[0]) assert.equal((saved.satellites[0]!.sensors[0] as unknown as Record<string, unknown>)["x-vendor"], "acme");
  assert.equal((saved.stations[0] as unknown as Record<string, unknown>)["x-site"], true);
  assert.equal((saved.movers[0] as unknown as Record<string, unknown>)["x-callsign"], "ALPHA");
  assert.deepEqual(checkSchema(file, schema), []);
});

test("the schema accepts every example and names each mistake with its path", () => {
  assert.deepEqual(checkSchema(JSON.parse(serializeMission(createDefaultMission())), schema), []);
  for (const name of ["leo-imaging-passes.json", "sounding-rocket-tracking.json", "multi-source-comms.json", "lunar-eclipse-relay.json"]) {
    assert.deepEqual(checkSchema(JSON.parse(readFileSync(new URL(`../../examples/${name}`, import.meta.url), "utf8")), schema), [], name);
  }
  const file = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  file.satellites[0].propogator = "j2";
  file.satellites[1].orbit.eccentricity = "0.1";
  file.analyses.push({ id: "bad", kind: "metrc" });
  file["x-mine"] = 1;
  const problems = checkSchema(file, schema);
  assert.deepEqual(problems.map(problem => [problem.path, problem.severity]), [
    ["satellites[imaging-20-sat-1].propogator", "unknown"],
    ["satellites[imaging-20-sat-2].orbit.eccentricity", "error"],
    ["analyses[bad].kind", "error"],
  ]);
  assert.match(problems[0]!.message, /did you mean "propagator"/);
});

test("the committed schema matches the types", () => {
  execFileSync(process.execPath, [new URL("../../tools/generate/make-schema.ts", import.meta.url).pathname, "--check"], { stdio: "pipe" });
});

test("metric analyses evaluate formulas over named quantities", () => {
  const mission = parseMission(readFileSync(new URL("../../examples/sounding-rocket-tracking.json", import.meta.url), "utf8"));
  const run = runStudyToCompletion(mission);
  const result = (id: string, caseId: string) => run.results.find(item => item.analysisId === id && item.caseId === caseId)!;
  const space = result("space", "near");
  assert.equal(space.error, undefined);
  const figure = (item: typeof space, label: string): string => item.summary.find(([key]) => key === label)![1];
  assert.match(figure(space, "Maximum"), /^21\d\.\d+ km at T\+0:14/);
  assert.equal(figure(space, "Intervals"), "1");
  // Moving the ship from 80 to 200 km downrange keeps it further from the rocket throughout.
  const near = result("ship-range", "near"), far = result("ship-range", "far");
  assert.ok(parseFloat(figure(far, "Minimum")) > parseFloat(figure(near, "Minimum")) + 50);
  assert.equal(figure(far, "First holds"), "T+0:16:40");
  assert.equal(result("tracking", "near").table.rows.length, 1);

  // Formulas and quantities are checked when the file opens.
  const withAnalysis = (analysis: object): string => JSON.stringify({ ...mission, cases: undefined, activeCase: undefined, analyses: [analysis] });
  const metric = { id: "m", kind: "metric", quantities: { r: { of: "range", from: "rocket", to: "moon" } }, expression: "r / 1000" };
  assert.doesNotThrow(() => parseMission(withAnalysis(metric)));
  assert.throws(() => parseMission(withAnalysis({ ...metric, expression: "r +" })), /expression/);
  assert.throws(() => parseMission(withAnalysis({ ...metric, expression: "q" })), /expression/);
  assert.throws(() => parseMission(withAnalysis({ ...metric, quantities: { r: { of: "range", from: "rocket", to: "nowhere" } } })), /nowhere/);
  assert.throws(() => parseMission(withAnalysis({ ...metric, quantities: { el: { of: "elevation", from: "rocket", to: "ship" } } })), /ground site or mover/);
  assert.throws(() => parseMission(withAnalysis({ ...metric, quantities: { t: { of: "altitude", asset: "rocket" } } })), /cannot be "t"/);
});

test("route quantities let one formula ask whether every source reaches any sink", () => {
  const mission = parseMission(readFileSync(new URL("../../examples/multi-source-comms.json", import.meta.url), "utf8"));
  const short = { ...mission, study: { ...mission.study, durationS: 4 * 3600 } } as Mission;
  const run = runStudyToCompletion(short);
  const holds = (id: string, caseId: string): number => parseFloat(run.results.find(item => item.analysisId === id && item.caseId === caseId)!.summary.find(([key]) => key === "Condition holds")![1].match(/\((.+)%\)/)![1]!);
  // GEO relays close the ship's gaps; only a low mask at the Arctic site lets it reach them.
  assert.ok(holds("ship-delivery", "mesh") < 100);
  assert.equal(holds("ship-delivery", "geo"), 100);
  assert.ok(holds("sensor-site-delivery", "geo") < 10);
  assert.equal(holds("sensor-site-delivery", "geo-arctic"), 100);
  assert.ok(holds("all-sources", "geo-arctic") > holds("all-sources", "mesh"));
  // Route quantities cannot name the Earth or Moon: routes run between network nodes.
  const metric = { id: "m", kind: "metric", quantities: { l: { of: "routeLatency", from: "ship", to: "moon" } }, expression: "l" };
  assert.throws(() => parseMission(JSON.stringify({ ...mission, cases: undefined, activeCase: undefined, analyses: [metric] })), /must name an asset/);
});

test("a satellite's true-scale shape is checked, kept through save, and in the schema", () => {
  const mission = createDefaultMission();
  const shaped = { ...mission, satellites: mission.satellites.map((satellite, index) => index === 0 ? { ...satellite, shape: { kind: "rocket" as const, lengthM: 12, diameterM: 0.44, axis: "velocity" as const } } : satellite) };
  const reopened = parseMission(serializeMission(shaped));
  assert.deepEqual(reopened.satellites[0]!.shape, { kind: "rocket", lengthM: 12, diameterM: 0.44, axis: "velocity" });
  const bad = (shape: object) => ({ ...mission, satellites: mission.satellites.map((satellite, index) => index === 0 ? { ...satellite, shape } : satellite) });
  assert.throws(() => serializeMission(bad({ kind: "saucer", lengthM: 5, diameterM: 5 }) as never), /kind must be one of rocket, cylinder, box/);
  assert.throws(() => serializeMission(bad({ kind: "box", lengthM: 0, diameterM: 5 }) as never), /lengthM must be between/);
  assert.throws(() => serializeMission(bad({ kind: "box", lengthM: 2, diameterM: 1, axis: "sideways" }) as never), /axis must be velocity or radial/);
  assert.deepEqual(checkSchema(JSON.parse(serializeMission(shaped)), schema), []);
  const typo = JSON.parse(serializeMission(shaped));
  typo.satellites[0].shape.lenghtM = 3;
  assert.ok(checkSchema(typo, schema).some(problem => problem.path.endsWith("shape.lenghtM")));
});
