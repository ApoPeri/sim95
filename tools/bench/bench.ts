// Times the simulator's heavy work, one workload after another, and fingerprints each result.
//   node tools/bench/bench.ts [--only name,name] [--save file.json] [--against file.json]
// The fastest of several runs is reported, which is the figure least disturbed by whatever else
// the machine is doing. With --against, a changed fingerprint means a change altered an answer.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { analyzeCoverage } from "../../src/core/access/coverage.ts";
import { predictContacts } from "../../src/core/access/contacts.ts";
import { findSensorContacts } from "../../src/core/access/sensor-contacts.ts";
import { moonStateEci } from "../../src/core/environment/moon.ts";
import { directionFromElevationAzimuth } from "../../src/core/imaging/geometry.ts";
import { neiSceneFromMission, findNeiOpportunity, renderNei } from "../../src/core/imaging/nei.ts";
import { renderOptical } from "../../src/core/imaging/optical.ts";
import { simulateSar } from "../../src/core/imaging/sar.ts";
import { generateScene } from "../../src/core/imaging/scene.ts";
import { compareControlLoop } from "../../src/core/maneuvers/control-loop.ts";
import { liveNetworkEdges, type LiveTopologyCache } from "../../src/core/network/live-network.ts";
import { routeNetwork } from "../../src/core/network/network.ts";
import { parseTleText, tleToOrbitalElements } from "../../src/core/propagation/sgp4.ts";
import { cloneMission, parseMission, simulateMission, validateMission } from "../../src/core/scenario/mission.ts";
import { sensorFootprint } from "../../src/core/sensors/sensors.ts";
import { runAnalysis } from "../../src/core/study/study-runner.ts";
import { applyStudyCase, resolveStudyCases, studyBase } from "../../src/core/study/study.ts";
import type { Mission, Vector3 } from "../../src/core/types.ts";
import { TrailCache, trailPoint } from "../../src/core/view/trail-cache.ts";
import { instantiateCoverageVisibilityKernel } from "../../src/wasm/coverage-visibility-kernel.ts";
import { loopScenario } from "../../tests/unit/control-loop-fixture.ts";

const root = new URL("../../", import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, root), "utf8");
const scenario = (name: string): Mission => studyBase(parseMission(text(`examples/${name}.json`)));
const withCase = (mission: Mission, id: string): Mission => applyStudyCase(mission, resolveStudyCases(mission.cases, mission.parameters).find(item => item.id === id)!);
const finish = <T>(run: Generator<unknown, T, void>): T => { for (;;) { const next = run.next(); if (next.done) return next.value; } };
const DEG = Math.PI / 180;

const kernelFile = new URL("src/wasm/build/coverage-visibility.wasm", root);
const kernel = existsSync(kernelFile) ? await instantiateCoverageVisibilityKernel(readFileSync(kernelFile)) : undefined;

/** Each workload prepares its input once, then is timed. */
const workloads: Record<string, () => () => unknown> = {
  "sensor-contacts": () => {
    const mission = scenario("canal-watch-1-altitude");
    const targets = ["panama", "suez", "malacca", "gibraltar", "sicily"].map(id => ({ kind: mission.stations.some(item => item.id === id) ? "station" as const : "mover" as const, id }));
    const observers = mission.satellites.map(item => item.id);
    return () => finish(findSensorContacts(mission, observers, targets, { startUnixS: mission.epochUnixS, durationS: 3 * 3600, stepS: 15 })).windows;
  },
  "ground-contacts": () => {
    const mission = scenario("leo-imaging-passes");
    return () => mission.satellites.slice(0, 4).map(satellite => mission.stations.slice(0, 3).map(station => predictContacts(mission, satellite.id, station.id, { startUnixS: mission.epochUnixS, durationS: 86400, stepS: 30 })));
  },
  "coverage-ts": () => {
    const mission = withCase(scenario("staggered-rings"), "walker");
    return () => finish(analyzeCoverage(mission, { startUnixS: mission.epochUnixS, durationS: 1200, stepS: 20, latitudeMinRad: -84 * DEG, latitudeMaxRad: 84 * DEG, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI - 1e-6, gridStepRad: 3 * DEG, minimumElevationRad: 10 * DEG, useSensors: false })).cells;
  },
  "coverage-wasm": () => {
    const mission = withCase(scenario("staggered-rings"), "walker");
    return () => finish(analyzeCoverage(mission, { startUnixS: mission.epochUnixS, durationS: 14400, stepS: 20, latitudeMinRad: -84 * DEG, latitudeMaxRad: 84 * DEG, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI - 1e-6, gridStepRad: 3 * DEG, minimumElevationRad: 10 * DEG, useSensors: false }, kernel)).cells;
  },
  "route-metric": () => {
    const mission = withCase(scenario("canal-watch-4-crosslinks"), "crosslinks");
    const analyses = mission.analyses!.slice(0, 4);
    return () => analyses.map(analysis => runAnalysis(mission, { ...analysis, durationS: 6 * 3600 }));
  },
  "control-loop": () => { const mission = loopScenario(); return () => compareControlLoop(mission, mission.controlLoop!); },
  "moon-state": () => () => { const out: Vector3[] = []; for (let i = 0; i < 4000; i += 1) { const state = moonStateEci(1.8e9 + i * 60); out.push(state.positionM, state.velocityMps); } return out; },
  "frame-comms": () => {
    const mission = scenario("multi-source-comms"), cache: LiveTopologyCache = new Map();
    return () => { cache.clear(); const out: unknown[] = []; for (let i = 0; i < 150; i += 1) { const snapshot = simulateMission(mission, mission.epochUnixS + i * 10); const edges = liveNetworkEdges(mission, snapshot, cache, { showIsl: true, showDownlinks: true, showMovers: true }); out.push(edges.length, routeNetwork(edges, edges[0]?.fromId ?? "", edges.at(-1)?.toId ?? "")?.latencyS); } return out; };
  },
  "frame-tle-2000": () => {
    const base = scenario("leo-imaging-passes");
    const satellites = parseTleText(text("web/public/tle/active.tle")).slice(0, 2000).map((item, index) => ({ id: `s${index}`, name: item.name, color: "#ffffff", groupId: null, orbit: tleToOrbitalElements(item.tle), tle: item.tle, sensors: [] }));
    const { study: _s, events: _e, cases: _c, analyses: _a, view: _v, ...plain } = base;
    const mission: Mission = { ...plain, satellites };
    const at = Math.max(...satellites.map(item => item.orbit.epochUnixS));
    return () => { let last; for (let i = 0; i < 10; i += 1) last = simulateMission(mission, at + i); return last!.satellites.map(item => [item.ecef.positionM, item.subSatellite]); };
  },
  "trails": () => {
    const mission = scenario("leo-imaging-passes");
    return () => mission.satellites.slice(0, 10).map(satellite => {
      const cache = new TrailCache(timeUnixS => trailPoint(satellite, timeUnixS));
      cache.update(mission.epochUnixS, mission.epochUnixS + 6 * 3600, 64);
      return cache.body.groundEcefM;
    });
  },
  "footprints": () => {
    const mission = scenario("leo-imaging-passes"), snapshot = simulateMission(mission, mission.epochUnixS);
    return () => { let last; for (let i = 0; i < 20; i += 1) last = mission.satellites.flatMap((satellite, index) => satellite.sensors.map(sensor => sensorFootprint(sensor, snapshot.satellites[index]!.eci, 64))); return last; };
  },
  "validate": () => { const mission = scenario("staggered-rings"); return () => { validateMission(cloneMission(mission)); return 1; }; },
  "scene": () => () => generateScene({ kind: "port", center: { latitudeRad: 0.5, longitudeRad: 0.5, heightM: 0 }, sizeM: 800, cells: 384, seed: 3 }).surfaceM,
  "optical": () => {
    const scene = generateScene({ kind: "urban", center: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, sizeM: 600, cells: 256, seed: 4 });
    const sensorLocalM = directionFromElevationAzimuth(70 * DEG, 200 * DEG).map(value => value * 500e3) as unknown as Vector3;
    return () => renderOptical(scene, { sensorLocalM, illumination: { sunLocal: directionFromElevationAzimuth(35 * DEG, 120 * DEG), moonLocal: null }, sensor: { ifovRad: 2e-6 } }).dn;
  },
  "sar": () => {
    const scene = generateScene({ kind: "port", center: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, sizeM: 400, cells: 200, seed: 4 });
    const track = { id: "tx", name: "tx", kind: "satellite" as const, positionEcefM: (t: number): Vector3 => [6378137 + 500e3, -400e3, 7000 * t] };
    return () => simulateSar(scene, { timeUnixS: 0, transmitter: track, transmitterSystem: { bandwidthHz: 150e6, centerFrequencyHz: 9.65e9 }, receivers: [{ track }], crossRangeResolutionM: 1, thermalNoise: false } as never).sigma0;
  },
  "nei": () => {
    const mission = scenario("nei-spaceplane"), [observer, target] = mission.satellites;
    const chance = findNeiOpportunity(mission, observer!.id, target!.id, mission.epochUnixS);
    const scene = neiSceneFromMission(mission, observer!.id, target!.id, chance?.timeUnixS ?? mission.epochUnixS);
    return () => renderNei({ scene, model: { kind: "spaceplane" } } as never).rgb;
  },
};

const option = (name: string): string | undefined => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined; };
const only = option("--only")?.split(","), against = option("--against"), save = option("--save");
const before = against ? JSON.parse(readFileSync(against, "utf8")) as Record<string, { ms: number; hash: string }> : {};
const results: Record<string, { ms: number; hash: string }> = {};
const fingerprint = (value: unknown): string => createHash("sha1").update(ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : JSON.stringify(value) ?? "").digest("hex").slice(0, 10);

for (const [name, prepare] of Object.entries(workloads)) {
  if (only && !only.includes(name)) continue;
  try {
    const run = prepare();
    const hash = fingerprint(run());
    let ms = Infinity;
    const started = performance.now();
    for (let count = 0; count < 3 || (performance.now() - started < 1500 && count < 30); count += 1) { const from = performance.now(); run(); ms = Math.min(ms, performance.now() - from); }
    results[name] = { ms: Number(ms.toFixed(2)), hash };
    const old = before[name];
    console.log(`${name.padEnd(18)} ${ms.toFixed(1).padStart(9)} ms  ${hash}${old ? `  ${(old.ms / ms).toFixed(2).padStart(6)}x  ${old.hash === hash ? "same" : "RESULT CHANGED"}` : ""}`);
  } catch (error) { console.log(`${name.padEnd(18)} failed: ${error instanceof Error ? error.message : String(error)}`); }
}
if (save) writeFileSync(save, JSON.stringify(results, null, 2));
