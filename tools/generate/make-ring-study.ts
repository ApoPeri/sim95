// Writes the staggered-ring constellation study and the data its article page draws from:
//
//   examples/staggered-rings.json        Walker 20/10/0 at 70°, 550 km, with and without a stagger
//   web/public/ring-study/results.json   geometry sweeps and every analysis result
//
//   node tools/generate/make-ring-study.ts            (writes the file and runs the study)
//   node tools/generate/make-ring-study.ts --no-run   (scenario file only)
//
// The constellation type: P planes (P even) of two satellites, phasing F = 0, so slot 1 of every
// plane shares one argument of latitude and so does slot 2, half an orbit behind. Each slot's
// satellites form a ring that sweeps from the equator to ±i and back every half orbit. A stagger
// moves one or both slots of every other plane ahead by δ.
import { mkdirSync, writeFileSync } from "node:fs";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { runStudyToCompletion } from "../../src/core/study/study-runner.ts";

const run = !process.argv.includes("--no-run");
const deg = DEG_TO_RAD;
const Re = WGS84_SEMI_MAJOR_AXIS_M;
const epochUnixS = Date.parse("2026-06-01T00:00:00Z") / 1000;
const HOUR = 3600;

const planes = 10;
const total = 20;
const altitudeKm = 550;
const inclinationDeg = 70;
const staggerDeg = 15;
const a = Re + altitudeKm * 1000;
const periodS = 2 * Math.PI * Math.sqrt(a ** 3 / EARTH_MU_M3_S2);

/** A link between two satellites must pass this far above the surface (optical, out of the dense atmosphere). */
const islMinimumHeightM = 100e3;
const islRangeM = Math.floor(2 * Math.sqrt(a ** 2 - (Re + islMinimumHeightM) ** 2) / 10e3) * 10e3;

/**
 * Wide-area receiver (AIS, ADS-B or RF geolocation): it hears everything above a minimum
 * elevation. Drawn as a nadir cone that reaches the ground at 10° elevation; the coverage
 * analyses use the elevation mask directly.
 */
const maskDeg = 10;
const scanHalfAngleDeg = Math.round(Math.asin(Re / a * Math.cos(maskDeg * deg)) / deg * 10) / 10;
const scanner = {
  id: "scanner", name: `Wide-area receiver (${maskDeg}° elevation)`,
  geometry: { shape: "cone", halfAngleRad: scanHalfAngleDeg * deg },
  pointing: { mode: "nadir" },
};

const stations = [
  { id: "gs-svalbard", name: "Svalbard", lat: 78.23, lon: 15.39 },
  { id: "gs-inuvik", name: "Inuvik", lat: 68.36, lon: -133.72 },
  { id: "gs-hawaii", name: "Hawaii", lat: 19.82, lon: -155.47 },
  { id: "gs-singapore", name: "Singapore", lat: 1.35, lon: 103.82 },
  { id: "gs-hartebeesthoek", name: "Hartebeesthoek", lat: -25.89, lon: 27.69 },
  { id: "gs-punta-arenas", name: "Punta Arenas", lat: -52.94, lon: -70.85 },
  { id: "gs-troll", name: "Troll", lat: -72.01, lon: 2.54 },
].map(g => ({
  id: g.id, name: g.name, role: "Downlink ground station",
  position: { latitudeRad: g.lat * deg, longitudeRad: g.lon * deg, heightM: 0, minimumElevationRad: 10 * deg },
}));

const network = {
  linksEnabled: true, linkColor: "#14a06a", downlinkColor: "#e08a00", minimumRangeM: 0, maximumRangeM: islRangeM,
  topology: "ring", maxIslPerSatellite: 4, linkCapacityGbps: 10, linkType: "optical", updateRateS: 30, role: "access",
  maxCrossLinks: 4, maxDownlinks: 4, downlinkMinimumElevationRad: 10 * deg,
  storeForward: { enabled: false, windowS: 3600, stepS: 60, objective: "latency" }, interConstellationLinks: [],
};

const satId = (plane: number, slot: number): string => `rings-sat-${(plane - 1) * 2 + slot}`;

// Node conjunctions: with F = 0 and P/2 planes between them, slot 2 of plane p and slot 1 of
// plane p + P/2 reach the same node at the same moment.
const pairs = Array.from({ length: planes }, (_, k) => [satId(k + 1, 2), satId(((k + planes / 2) % planes) + 1, 1)] as const);
const separationQuantities = Object.fromEntries(pairs.map(([b, aSat], k) => [`c${k + 1}`, { of: "range", from: b, to: aSat }]));
// Ring links: neighbouring planes' slot 1 (ring A) and slot 2 (ring B).
const ringQuantities = (slot: number) => Object.fromEntries(Array.from({ length: planes }, (_, k) => [`r${k + 1}`, { of: "range", from: satId(k + 1, slot), to: satId(((k + 1) % planes) + 1, slot) }]));
const ringA = ringQuantities(1);
const ringB = ringQuantities(2);
// Real-time downlink: a satellite has a route to some ground station, over crosslinks or directly.
// Four satellites stand for the rest: slots 1 and 2 of plane 1 (never staggered) and plane 2.
const stationKey = (id: string): string => id.replace("gs-", "").replace("-", "");
const reachAnalyses = [[1, 1], [2, 1], [1, 2], [2, 2]].map(([plane, slot]) => {
  const id = satId(plane!, slot!);
  const quantities = Object.fromEntries(stations.map(g => [stationKey(g.id), { of: "routeLatency", from: id, to: g.id }]));
  const min = `min(${Object.keys(quantities).join(", ")})`;
  return { id: `reach-${id.replace("rings-sat-", "")}`, kind: "metric", name: `Satellite ${plane}.${slot} (ring ${slot === 1 ? "A" : "B"}) routed to the ground`, stepS: 30, quantities, expression: `${min} * 1000`, unit: "ms", condition: `isFinite(${min})` };
});

/** The analyses that name satellites by plane are written for ten planes. */
const tenPlaneCases = ["walker", "ring-a", "planes", "planes-9", "quadrature"];
const stagger = (deltaDeg: number, slots?: number[]) => ({ phaseRad: deltaDeg * deg, ...(slots ? { slots } : {}) });

const scenario = {
  $schema: "../schema/scenario.schema.json", version: 1, epochUnixS, movers: [], satellites: [],
  name: "Staggered rings: Walker 20/10/0 at 70°",
  study: {
    summary: `Twenty satellites in ten planes at ${altitudeKm} km and ${inclinationDeg}°, two per plane, phasing F = 0. Slot 1 of every plane shares one argument of latitude, so those ten satellites form a ring (ring A) that sweeps from the equator to ${inclinationDeg}° north and back while slot 2 (ring B) does the same in the south. Neighbours in a ring hold a slowly changing geometry, so each ring is a permanent crosslink chain, and a quarter orbit (${(periodS / 240).toFixed(1)} min) carries each ring from the equator to its turning latitude. The study adds a ${staggerDeg}° along-track stagger to alternate planes, either to ring A only or to whole planes, and measures what it does to coverage, collisions and the crosslinks.`,
    objective: "Decide whether to stagger alternate planes, which slots, and by how much.",
    questions: [
      "How long is the longest gap between looks at each latitude, with and without the stagger?",
      "How close do satellites in opposite planes come to each other?",
      "How long are the ring links, and do they stay above the atmosphere?",
      "What fraction of the time does a satellite have a real-time route to a ground station?",
    ],
    assumptions: [
      `A wide-area receiver on every satellite (AIS, ADS-B or RF geolocation). A point counts as seen when a satellite is above ${maskDeg}° elevation from it (and, in the second coverage analysis, 5°). The ${scanHalfAngleDeg}° cone drawn in the view reaches the ground at ${maskDeg}°.`,
      `Ring crosslinks (topology "ring"): each satellite links to the same slot in the neighbouring planes, up to ${(islRangeM / 1000).toLocaleString("en-US")} km, so every link passes at least ${islMinimumHeightM / 1000} km above the surface.`,
      "Seven downlink stations at 10° elevation, spread in latitude rather than longitude: Svalbard, Inuvik, Hawaii, Singapore, Hartebeesthoek, Punta Arenas, Troll.",
      "J2 propagation. Six hours for coverage and links, one orbit is enough for the conjunction geometry since F = 0 repeats every orbit.",
    ],
    limitations: ["Geometric only: no link budgets, data volume, lighting or cloud.", "No drag or station keeping: the stagger is held exactly."],
    author: "sim95 worked example", tags: ["LEO", "constellation design", "crosslinks", "Walker"], durationS: 6 * HOUR,
  },
  stations,
  groups: [{
    id: "rings", name: "Ring", color: "#4ec9ff", sensorColor: "#8ad6ff", network,
    role: "Scanning constellation", notes: "Slot 1 of each plane is ring A, slot 2 is ring B.",
    walker: {
      total, planes, phasing: 0, altitudeM: altitudeKm * 1000, inclinationRad: inclinationDeg * deg,
      stagger: stagger(staggerDeg, [1]),
      member: { propagator: "j2", sensors: [scanner] },
    },
  }],
  parameters: [
    { id: "stagger", label: "Stagger", unit: "deg", min: -30, max: 30, step: 1, scale: deg, path: "groups[rings].walker.stagger.phaseRad",
      description: "How far the staggered satellites of every other plane move ahead along the orbit." },
    { id: "fov", label: "Receiver half-angle", unit: "deg", min: 30, max: 66, step: 1, scale: deg, path: "groups[rings].walker.member.sensors[0].geometry.halfAngleRad",
      description: "Half-angle of each satellite's nadir cone, as drawn. The coverage analyses use the elevation mask." },
    { id: "inclination", label: "Inclination", unit: "deg", min: 50, max: 90, step: 5, scale: deg, path: "groups[rings].walker.inclinationRad",
      description: "The rings' turning latitude." },
  ],
  cases: [
    { id: "walker", name: "Plain 20/10/0", description: "No stagger.", set: { "groups[rings].walker.stagger.phaseRad": 0 } },
    { id: "ring-a", name: `Ring A staggered ${staggerDeg}°`, description: "Slot 1 of every other plane moved ahead: the proposed design." },
    { id: "planes", name: `Planes staggered ${staggerDeg}°`, description: "Both slots of every other plane moved ahead.", set: { "groups[rings].walker.stagger": stagger(staggerDeg) } },
    { id: "planes-9", name: "Planes staggered 9°", description: "Both slots, by the stagger that keeps the most clearance between satellites while every ring link stays above 100 km.", set: { "groups[rings].walker.stagger": stagger(9) } },
    { id: "odd-11", name: "22/11/0", description: "Eleven planes instead of ten: descending nodes fall between ascending ones.", set: { "groups[rings].walker.total": 22, "groups[rings].walker.planes": 11, "groups[rings].walker.stagger": {} } },
    { id: "quadrature", name: "Planes staggered 90°", description: "Alternate planes a quarter orbit ahead: one set of rings is at the equator while the other turns.", set: { "groups[rings].walker.stagger": stagger(90) } },
  ],
  activeCase: "ring-a",
  analyses: [
    { id: "coverage-10", kind: "coverage", name: `Revisit by latitude, ${maskDeg}° mask`, useSensors: false, minimumElevationRad: maskDeg * deg, gridStepRad: 3 * deg, latitudeMinRad: -84 * deg, latitudeMaxRad: 84 * deg, stepS: 20 },
    { id: "coverage-5", kind: "coverage", name: "Revisit by latitude, 5° mask", useSensors: false, minimumElevationRad: 5 * deg, gridStepRad: 3 * deg, latitudeMinRad: -84 * deg, latitudeMaxRad: 84 * deg, stepS: 20 },
    { id: "conjunction", kind: "metric", cases: tenPlaneCases, name: "Closest approach, opposite planes", durationS: Math.ceil(periodS), stepS: 2, quantities: separationQuantities, expression: `min(${Object.keys(separationQuantities).join(", ")}) / 1000`, unit: "km", condition: `min(${Object.keys(separationQuantities).join(", ")}) < 10000` },
    { id: "ring-a-links", kind: "metric", cases: tenPlaneCases, name: "Longest ring A link", durationS: 2 * HOUR, stepS: 10, quantities: ringA, expression: `max(${Object.keys(ringA).join(", ")}) / 1000`, unit: "km", condition: `max(${Object.keys(ringA).join(", ")}) <= ${islRangeM}` },
    { id: "ring-b-links", kind: "metric", cases: tenPlaneCases, name: "Longest ring B link", durationS: 2 * HOUR, stepS: 10, quantities: ringB, expression: `max(${Object.keys(ringB).join(", ")}) / 1000`, unit: "km", condition: `max(${Object.keys(ringB).join(", ")}) <= ${islRangeM}` },
    ...reachAnalyses,
  ],
  view: { theme: "paper", timeRate: 60, playing: true, camera: { position: [2.0, 3.4, 2.0], target: [0, 0, 0], up: [0, 1, 0] }, display: { sensors: true, trails: false, isl: true, downlinks: true, names: false } },
};

const mission = parseMission(JSON.stringify(scenario));
writeFileSync(new URL("../../examples/staggered-rings.json", import.meta.url), `${serializeMission(mission)}\n`);
console.log("wrote examples/staggered-rings.json");
if (!run) process.exit(0);

// Geometry sweep: closest approach and longest ring link against stagger, from the ideal circular
// orbits (F = 0 repeats every orbit, so one orbit at fine steps covers it).
function position(raan: number, u: number, i: number): [number, number, number] {
  const cu = Math.cos(u), su = Math.sin(u), ci = Math.cos(i), si = Math.sin(i), cO = Math.cos(raan), sO = Math.sin(raan);
  return [a * (cO * cu - sO * su * ci), a * (sO * cu + cO * su * ci), a * su * si];
}
const dist = (p: number[], q: number[]): number => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);
function geometry(deltaDeg: number, slots: number[], planes = 10, iDeg = inclinationDeg) {
  const sats: { raan: number; u0: number }[] = [];
  for (let p = 0; p < planes; p++) for (const slot of [1, 2]) sats.push({ raan: p * 2 * Math.PI / planes, u0: (slot - 1) * Math.PI + (p % 2 === 1 && slots.includes(slot) ? deltaDeg * deg : 0) });
  let minSep = Infinity, maxLink = 0;
  for (let k = 0; k < 3600; k++) {
    const u = 2 * Math.PI * k / 3600;
    const x = sats.map(s => position(s.raan, s.u0 + u, iDeg * deg));
    for (let m = 0; m < x.length; m++) for (let n = m + 1; n < x.length; n++) minSep = Math.min(minSep, dist(x[m]!, x[n]!));
    for (let p = 0; p < planes; p++) for (const slot of [0, 1]) maxLink = Math.max(maxLink, dist(x[2 * p + slot]!, x[2 * ((p + 1) % planes) + slot]!));
  }
  const lowestKm = (Math.sqrt(a ** 2 - (maxLink / 2) ** 2) - Re) / 1000;
  return { deltaDeg, minSepKm: Math.round(minSep / 100) / 10, maxLinkKm: Math.round(maxLink / 1000), lowestKm: Math.round(lowestKm) };
}
const deltas = Array.from({ length: 31 }, (_, k) => k);
const sweep = {
  ringA: deltas.map(d => geometry(d, [1])), planes: deltas.map(d => geometry(d, [1, 2])),
  quadrature: geometry(90, [1, 2]), odd11: geometry(0, [1, 2], 11),
};
console.log("odd 11", JSON.stringify(sweep.odd11), "quadrature", JSON.stringify(sweep.quadrature));

const started = performance.now();
const study = runStudyToCompletion(mission);
console.log(`ran the study in ${((performance.now() - started) / 1000).toFixed(0)} s`);
const results = study.results.map(r => ({ analysisId: r.analysisId, caseId: r.caseId, caseName: r.caseName, summary: r.summary, headers: r.table.headers, rows: r.table.rows.slice(0, 80), ...(r.error ? { error: r.error } : {}) }));
for (const r of results) console.log(r.analysisId.padEnd(13), (r.caseId ?? "").padEnd(10), r.summary.map(([k, v]) => `${k}: ${v}`).filter(t => /Worst|Mean revisit|Minimum|Maximum|holds/.test(t)).join(" · "));

const data = {
  generatedFrom: "tools/generate/make-ring-study.ts", epochUnixS,
  design: { planes, total, altitudeKm, inclinationDeg, staggerDeg, periodMin: periodS / 60, islRangeKm: islRangeM / 1000, islMinimumHeightKm: islMinimumHeightM / 1000, scanHalfAngleDeg, maskDeg, stations: stations.map(g => ({ name: g.name, latDeg: Math.round(g.position.latitudeRad / deg * 10) / 10 })) },
  sweep, results,
};
mkdirSync(new URL("../../web/public/ring-study/", import.meta.url), { recursive: true });
writeFileSync(new URL("../../web/public/ring-study/results.json", import.meta.url), JSON.stringify(data));
console.log("wrote web/public/ring-study/results.json");
