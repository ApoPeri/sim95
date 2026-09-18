// Regenerates examples/leo-imaging-passes.json: 20 sun-synchronous imaging satellites
// and the ground targets used to demonstrate target-pass tracks.
//   node tools/make-imaging-scenario.mjs
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../src/core/constants.ts";
import { generateWalker } from "../src/core/constellations.ts";
import { createDefaultConstellationNetwork, serializeMission } from "../src/core/mission.ts";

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

const path = new URL("../examples/leo-imaging-passes.json", import.meta.url);
writeFileSync(path, `${serializeMission(mission)}\n`);
console.log(`${mission.satellites.length} satellites, ${mission.stations.length} targets -> ${path.pathname}`);
