// Regenerates examples/sounding-rocket-tracking.json: a suborbital rocket flown from an
// Earth-fixed ephemeris table, tracked by a pad radar and a ship downrange. It shows the data
// layer: an `ephemeris` satellite, `metric` analyses written as formulas, and `x-` fields.
//   node tools/generate/make-sounding-rocket.ts
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { serializeMission } from "../../src/core/scenario/mission.ts";

const epochUnixS = Date.parse("2026-06-01T14:00:00Z") / 1000;
const launchOffsetS = 600;
const pad = { latitudeRad: 37.84 * DEG_TO_RAD, longitudeRad: -75.48 * DEG_TO_RAD };
const azimuthRad = 110 * DEG_TO_RAD;
const EARTH_RADIUS_M = 6_371_000;

/** The point `distanceM` along the launch azimuth from the pad, on a sphere. */
function downrange(distanceM: number): { latitudeRad: number; longitudeRad: number } {
  const delta = distanceM / EARTH_RADIUS_M;
  const lat = Math.asin(Math.sin(pad.latitudeRad) * Math.cos(delta) + Math.cos(pad.latitudeRad) * Math.sin(delta) * Math.cos(azimuthRad));
  const lon = pad.longitudeRad + Math.atan2(Math.sin(azimuthRad) * Math.sin(delta) * Math.cos(pad.latitudeRad), Math.cos(delta) - Math.sin(pad.latitudeRad) * Math.sin(lat));
  return { latitudeRad: lat, longitudeRad: lon };
}

// A two-stage-ish profile, kept simple: 55 s of thrust along an 84° rail, then a ballistic arc
// with gravity falling off with height. Good enough to show tracking geometry, not a vehicle model.
const points: number[][] = [];
const launchAngle = 84 * DEG_TO_RAD;
let x = 0, h = 0, vx = 0, vh = 0, t = 0;
const dt = 0.25;
const record = (): void => {
  const site = downrange(x);
  points.push([Math.round(t * 100) / 100, ...geodeticToEcef({ ...site, heightM: Math.max(0, h) }).map(value => Math.round(value * 10) / 10)]);
};
record();
let apogee = { t: 0, h: 0 };
while (true) {
  const g = 9.80665 * (EARTH_RADIUS_M / (EARTH_RADIUS_M + h)) ** 2;
  const thrust = t < 55 ? 42 : 0;
  vx += thrust * Math.cos(launchAngle) * dt;
  vh += (thrust * Math.sin(launchAngle) - g) * dt;
  x += vx * dt; h += vh * dt; t += dt;
  if (h > apogee.h) apogee = { t, h };
  if (h <= 0) { h = 0; record(); break; }
  if (Math.abs(t / 5 - Math.round(t / 5)) < 1e-9) record();
}
const flightS = t;
const impact = downrange(x);

const ship = downrange(80_000);
const farShip = downrange(200_000);
const shipWaypoints = (site: { latitudeRad: number; longitudeRad: number }) => [
  { timeS: 0, ...site, heightM: 0 },
  { timeS: 7200, latitudeRad: site.latitudeRad, longitudeRad: site.longitudeRad + 0.05 * DEG_TO_RAD, heightM: 0 },
];
// Analyses cover launch to splashdown, so their percentages are fractions of the flight.
const flight = { startOffsetS: launchOffsetS, durationS: Math.ceil(flightS), stepS: 1 };

const mission = {
  $schema: "../schema/scenario.schema.json",
  version: 1 as const,
  name: "Sounding rocket tracking",
  epochUnixS,
  "x-generatedBy": "tools/generate/make-sounding-rocket.ts",
  study: {
    summary: `A sounding rocket launched from the Virginia coast climbs to about ${Math.round(apogee.h / 1000)} km and falls into the Atlantic ${Math.round(x / 1000)} km downrange. A radar at the pad and a recovery ship downrange share the tracking. The study asks how much of the flight at least one of them sees, and whether the ship can stand further out.`,
    objective: "Choose the ship's station: 80 km downrange, short of the impact point, or 200 km, beyond it.",
    questions: ["What fraction of the flight is in view of at least one tracker?", "How long is the rocket above 100 km?", "How close does the ship get to the impact point?"],
    assumptions: ["Simplified point-mass trajectory: 55 s of constant thrust along an 84° rail, then a ballistic arc.", "Both trackers see the rocket above 2° elevation; the pad radar's mask is set in the station."],
    limitations: ["No atmosphere, winds or dispersions: one nominal trajectory.", "The trajectory table holds positions every 5 s; values between rows are interpolated."],
    tags: ["suborbital", "tracking", "ephemeris"],
    durationS: 7200,
  },
  groups: [],
  satellites: [{
    id: "rocket", name: "Sounding rocket", color: "#ff8c42", groupId: null, sensors: [],
    role: "Vehicle",
    // Two stages, about 12 m long and 44 cm across: drawn at true scale in close-ups.
    shape: { kind: "rocket" as const, lengthM: 12, diameterM: 0.44 },
    notes: "Flown from an Earth-fixed ephemeris table (frame ECEF): it sits on the pad before launch and stays at the impact point after.",
    ephemeris: { frame: "ECEF" as const, epochUnixS: epochUnixS + launchOffsetS, points },
  }],
  stations: [{
    id: "pad-radar", name: "Pad radar", role: "Primary tracker",
    position: { latitudeRad: 37.86 * DEG_TO_RAD, longitudeRad: -75.51 * DEG_TO_RAD, heightM: 10, minimumElevationRad: 2 * DEG_TO_RAD },
  }],
  movers: [{
    id: "ship", name: "Recovery ship", type: "ship" as const, color: "#ffd166", loop: false, startUnixS: epochUnixS,
    role: "Downrange tracker and recovery", waypoints: shipWaypoints(ship),
  }],
  events: [
    { timeOffsetS: launchOffsetS, label: "Launch", assetId: "rocket" },
    { timeOffsetS: launchOffsetS + 55, label: "Burnout", assetId: "rocket" },
    { timeOffsetS: launchOffsetS + Math.round(apogee.t), label: `Apogee, ${Math.round(apogee.h / 1000)} km`, assetId: "rocket" },
    { timeOffsetS: launchOffsetS + Math.round(flightS), label: "Splashdown", assetId: "rocket", notes: `${Math.round(x / 1000)} km downrange` },
  ],
  cases: [
    { id: "near", name: "Ship at 80 km", description: "The ship holds station 80 km downrange, short of the impact point." },
    { id: "far", name: "Ship at 200 km", description: "The ship holds station 200 km downrange, about 100 km beyond the impact point.", set: { "movers[ship].waypoints": shipWaypoints(farShip) } },
  ],
  activeCase: "near",
  analyses: [
    {
      id: "tracking", kind: "metric" as const, name: "In view of a tracker", ...flight,
      notes: "Elevation of the rocket above whichever tracker sees it best; the condition is that one of them sees it above 2°.",
      quantities: { pad: { of: "elevation" as const, from: "pad-radar", to: "rocket" }, ship: { of: "elevation" as const, from: "ship", to: "rocket" } },
      expression: "deg(max(pad, ship))", unit: "deg", condition: "max(pad, ship) > rad(2)",
    },
    {
      id: "space", kind: "metric" as const, name: "Above 100 km", ...flight, cases: ["near"],
      quantities: { h: { of: "altitude" as const, asset: "rocket" } },
      expression: "h / 1000", unit: "km", condition: "h > 100e3",
    },
    {
      id: "ship-range", kind: "metric" as const, name: "Ship to rocket", ...flight,
      quantities: { r: { of: "range" as const, from: "ship", to: "rocket" } },
      expression: "r / 1000", unit: "km", condition: "r < 150e3",
    },
    { id: "pad-passes", kind: "contacts" as const, name: "Pad radar contact", ...flight, cases: ["near"], stationIds: ["pad-radar"] },
  ],
  view: { startOffsetS: launchOffsetS - 20, timeRate: 5, playing: false, selectedId: "rocket", follow: "rocket", display: { names: true } },
};

writeFileSync(new URL("../../examples/sounding-rocket-tracking.json", import.meta.url), `${serializeMission(mission as never)}\n`);
console.log(`Wrote examples/sounding-rocket-tracking.json: ${points.length} rows, apogee ${(apogee.h / 1000).toFixed(1)} km at T+${apogee.t.toFixed(0)} s, flight ${flightS.toFixed(0)} s, impact ${(x / 1000).toFixed(0)} km downrange at ${(impact.latitudeRad / DEG_TO_RAD).toFixed(2)}, ${(impact.longitudeRad / DEG_TO_RAD).toFixed(2)}`);
