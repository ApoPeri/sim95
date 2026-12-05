import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildConstellationIndex,
  classifyOrbitRegime,
  extractFamilyName,
  filterTleEntries,
  medianEpochUnixS,
  parseLaunchYear,
  parseTleCatalog,
  sampleTleEntries,
  sortTleEntries,
} from "../../src/app/tle-catalog.ts";

const SAMPLE_TLES = `ISS (ZARYA)
1 25544U 98067A   26337.50000000  .00016717  00000-0  10270-3 0  9005
2 25544  51.6416 247.4627 0006706 130.5360 325.0288 15.50000000563537
NAVSTAR 43 (USA 132)
1 24876U 97035A   26330.25000000 -.00000043  00000-0  00000-0 0  9998
2 24876  55.4408 164.9182 0093884  53.7224 307.1753  2.00563322209876
STARLINK-31001
1 59001U 24041A   26338.10000000  .00001234  00000-0  98765-4 0  9991
2 59001  53.1600 120.0000 0001400  90.0000 270.0000 15.06000000 12345
GOES 16
1 41866U 16071A   26335.50000000 -.00000240  00000-0  00000-0 0  9994
2 41866   0.0250  85.1200 0001100 110.0000 250.0000  1.00270000 34567
JILIN-1 GAOFEN 03D01
1 51001U 22019A   26337.20000000  .00001000  00000-0  50000-4 0  9992
2 51001  97.5000 100.0000 0002000  80.0000 280.0000 15.10000000 10001
GLOBAL-9
1 48274U 21036A   26337.20000000  .00001000  00000-0  50000-4 0  9992
2 48274  45.0000 110.0000 0002000  80.0000 280.0000 15.20000000 10002
TIANMU-1 01
1 55101U 23003A   26337.20000000  .00001000  00000-0  50000-4 0  9992
2 55101  97.4000 120.0000 0002000  80.0000 280.0000 15.20000000 10003
TIANMU-1 02
1 55102U 23003B   26337.20000000  .00001000  00000-0  50000-4 0  9992
2 55102  97.4000 121.0000 0002000  80.0000 280.0000 15.20000000 10004
TIANMU-1 03
1 55103U 23003C   26337.20000000  .00001000  00000-0  50000-4 0  9992
2 55103  97.4000 122.0000 0002000  80.0000 280.0000 15.20000000 10005
`;

test("parseLaunchYear follows NORAD 1957–2056 two-digit year convention", () => {
  assert.equal(parseLaunchYear("98067A"), 1998);
  assert.equal(parseLaunchYear("57001B"), 1957);
  assert.equal(parseLaunchYear("00001A"), 2000);
  assert.equal(parseLaunchYear("24041A"), 2024);
  assert.equal(parseLaunchYear(""), null);
});

test("classifyOrbitRegime distinguishes LEO, MEO, GEO, and HEO", () => {
  assert.equal(classifyOrbitRegime(420, 0.0006), "LEO");
  assert.equal(classifyOrbitRegime(20200, 0.009), "MEO");
  assert.equal(classifyOrbitRegime(35786, 0.0001), "GEO");
  assert.equal(classifyOrbitRegime(15000, 0.72), "HEO");
});

test("parseTleCatalog extracts metadata and orbital properties", () => {
  const entries = parseTleCatalog(SAMPLE_TLES);
  assert.equal(entries.length, 9);
  const iss = entries.find(e => e.noradId === "25544")!;
  assert.equal(iss.name, "ISS (ZARYA)");
  assert.equal(iss.launchYear, 1998);
  assert.equal(iss.regime, "LEO");
  assert.ok(iss.altitudeKm > 380 && iss.altitudeKm < 450);
  assert.ok(Math.abs(iss.inclinationDeg - 51.6416) < 0.01);
  assert.equal(iss.epochDate, "2026-12-03");

  const goes = entries.find(e => e.noradId === "41866")!;
  assert.equal(goes.regime, "GEO");
  assert.equal(goes.launchYear, 2016);
});

test("buildConstellationIndex matches curated constellations (Jilin-1, BlackSky, GPS) and auto-discovers families", () => {
  const entries = parseTleCatalog(SAMPLE_TLES);
  const groups = buildConstellationIndex(entries, 3);
  const byId = new Map(groups.map(g => [g.id, g]));

  assert.equal(byId.get("all-active")?.entries.length, 9);
  assert.equal(byId.get("jilin")?.entries.length, 1);
  assert.equal(byId.get("blacksky")?.entries.length, 1);
  assert.equal(byId.get("gps")?.entries.length, 1);
  assert.equal(byId.get("stations")?.entries.length, 1);

  const tianmu = groups.find(g => g.discovered && g.name === "TIANMU");
  assert.ok(tianmu);
  assert.equal(tianmu.entries.length, 3);
  assert.equal(extractFamilyName("TIANMU-1 01"), "TIANMU");
  assert.equal(extractFamilyName("CONNECTA IOT-4"), "CONNECTA IOT");
});

test("filterTleEntries filters by name/NORAD, launch year, epoch date, regime, altitude, and inclination", () => {
  const entries = parseTleCatalog(SAMPLE_TLES);

  assert.deepEqual(filterTleEntries(entries, { query: "iss" }).map(e => e.noradId), ["25544"]);
  assert.deepEqual(filterTleEntries(entries, { query: "25544, 41866" }).map(e => e.noradId), ["25544", "41866"]);
  assert.deepEqual(filterTleEntries(entries, { query: "jilin" }).map(e => e.noradId), ["51001"]);
  assert.deepEqual(filterTleEntries(entries, { launchYearMin: 2023, launchYearMax: 2025 }).map(e => e.noradId), ["59001", "55101", "55102", "55103"]);
  assert.deepEqual(filterTleEntries(entries, { epochFrom: "2026-12-03", epochTo: "2026-12-04" }).map(e => e.noradId), ["25544", "59001", "51001", "48274", "55101", "55102", "55103"]);
  assert.deepEqual(filterTleEntries(entries, { regime: "MEO" }).map(e => e.noradId), ["24876"]);
  assert.deepEqual(filterTleEntries(entries, { altitudeMinKm: 300, altitudeMaxKm: 450 }).map(e => e.noradId), ["25544"]);
  assert.deepEqual(filterTleEntries(entries, { inclinationMinDeg: 50, inclinationMaxDeg: 54 }).map(e => e.noradId), ["25544", "59001"]);
});

test("sortTleEntries and sampleTleEntries order and sample deterministically", () => {
  const entries = parseTleCatalog(SAMPLE_TLES);
  const byAltDesc = sortTleEntries(entries, "altitude", "desc");
  assert.equal(byAltDesc[0]!.noradId, "41866");
  assert.equal(byAltDesc[byAltDesc.length - 1]!.noradId, "25544");

  const evenSample = sampleTleEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4, "even");
  assert.deepEqual(evenSample, [0, 3, 6, 9]);
  const firstSample = sampleTleEntries([0, 1, 2, 3, 4, 5], 3, "first");
  assert.deepEqual(firstSample, [0, 1, 2]);
  assert.ok(medianEpochUnixS(entries) !== null);
});
