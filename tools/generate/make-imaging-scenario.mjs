// Regenerates examples/leo-imaging-passes.json: 20 sun-synchronous imaging satellites
// and the ground targets used to demonstrate target-pass tracks.
//   node tools/generate/make-imaging-scenario.mjs
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { generateWalker } from "../../src/core/propagation/constellations.ts";
import { createDefaultConstellationNetwork, serializeMission } from "../../src/core/scenario/mission.ts";

const epochUnixS = Date.parse("2026-03-01T00:00:00Z") / 1000;
const walker = generateWalker({
  id: "imaging-20", name: "Imaging-20", color: "#4ec9ff", pattern: "delta",
  total: 20, planes: 4, phasing: 1, altitudeM: 500_000, inclinationRad: 97.4 * DEG_TO_RAD, raanRad: 0, epochUnixS,
});

// Pushbroom imager: narrow along track, wide across track, usable above 20 degrees elevation.
const imager = (satelliteId) => ({
  id: `${satelliteId}-imager`, name: "Imager",
  geometry: { shape: "rectangular", alongTrackHalfAngleRad: 1.5 * DEG_TO_RAD, crossTrackHalfAngleRad: 12 * DEG_TO_RAD },
  pointing: { mode: "nadir" },
  constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 20 * DEG_TO_RAD, innerCutoutHalfAngleRad: 0 },
});

const station = (id, name, latDeg, lonDeg, maskDeg) => ({
  id, name,
  position: { latitudeRad: latDeg * DEG_TO_RAD, longitudeRad: lonDeg * DEG_TO_RAD, heightM: 0, minimumElevationRad: maskDeg * DEG_TO_RAD },
});

const mission = {
  version: 1,
  name: "LEO imaging passes",
  epochUnixS,
  groups: [{ ...walker.group, sensorColor: "#8ad6ff", trailColor: "#4ec9ff", network: { ...createDefaultConstellationNetwork(), linksEnabled: false } }],
  satellites: walker.satellites.map(satellite => ({ ...satellite, propagator: "j2", sensors: [imager(satellite.id)] })),
  stations: [
    station("evanston", "Evanston", 42.058, -87.684, 10),
    station("svalbard", "Svalbard", 78.229, 15.408, 5),
    station("sydney", "Sydney", -33.868, 151.209, 10),
  ],
  movers: [],
};

// The study around the scenario: what it asks, the variants it compares, and the analyses
// that answer it (see docs/studies.md). Run it with: node src/cli/sim95.ts run examples/leo-imaging-passes.json
const everySatellite = (suffix, value) => Object.fromEntries(mission.satellites.map(satellite => [`satellites[${satellite.id}]${suffix(satellite)}`, value]));
const study = {
  ...mission,
  satellites: mission.satellites.map(satellite => ({ ...satellite, role: "Imager", notes: "500 km sun-synchronous; pushbroom imager 3° along track by 24° across, usable above 20° elevation." })),
  stations: mission.stations.map(item => ({ ...item, role: item.id === "svalbard" ? "Ground station and imaging target" : "Imaging target" })),
  study: {
    summary: "A 20-satellite Walker constellation images three cities. The study asks how often each city is imaged and how long imagery waits for a downlink, and whether a higher orbit or a wider imager buys more than it costs.",
    objective: "Choose between the baseline design, a 600 km orbit and a wider imager by revisit to the three targets.",
    questions: ["How many imaging windows does each target get per day?", "What is the longest wait between images of a target?", "How much ground-station contact does Svalbard give the constellation?"],
    assumptions: ["J2 propagation; no drag decay over the day.", "A target is imaged whenever it falls inside an imager's field of view above 20° elevation; cloud cover is ignored.", "Svalbard downlinks above 5° elevation."],
    limitations: ["Geometric access only: no tasking conflicts, data volume or onboard storage limits."],
    tags: ["LEO", "imaging", "revisit", "example"],
    durationS: 86400,
  },
  events: [{ timeOffsetS: 0, label: "Study start" }, { timeOffsetS: 43200, label: "Half day" }],
  cases: [
    { id: "baseline", name: "Baseline, 500 km", description: "As designed." },
    { id: "high", name: "600 km orbit", description: "Every satellite raised by 100 km: wider ground footprint, lower resolution.", set: everySatellite(() => ".orbit.semiMajorAxisM", 6_978_137) },
    { id: "wide", name: "Wider imager (±18°)", description: "Imager swath widened from ±12° to ±18° across track.", set: everySatellite(satellite => `.sensors[${satellite.id}-imager].geometry.crossTrackHalfAngleRad`, 18 * DEG_TO_RAD) },
  ],
  analyses: [
    { id: "imaging", kind: "sensorContacts", name: "Imaging windows per target", observerIds: mission.satellites.map(satellite => satellite.id), targetIds: ["evanston", "svalbard", "sydney"], stepS: 10 },
    { id: "downlink", kind: "contacts", name: "Svalbard downlink contact", stationIds: ["svalbard"], stepS: 30, cases: ["baseline", "high"] },
    { id: "lighting", kind: "lighting", name: "Target lighting", cases: ["baseline"] },
  ],
  view: { timeRate: 30, selectedId: mission.satellites[0].id, display: { sensors: true } },
};

const path = new URL("../../examples/leo-imaging-passes.json", import.meta.url);
writeFileSync(path, `${serializeMission(study)}\n`);
console.log(`${mission.satellites.length} satellites, ${mission.stations.length} targets -> ${path.pathname}`);
