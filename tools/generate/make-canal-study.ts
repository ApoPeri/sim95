// Writes the five scenario files of the canal-monitoring design study and the data the article
// page draws its tables and charts from:
//
//   examples/canal-watch-1-altitude.json     altitude against ground sample distance and revisit
//   examples/canal-watch-2-phasing.json      Walker planes and phasing against the longest gap
//   examples/canal-watch-3-bus.json          solar array, battery and radiator sizing
//   examples/canal-watch-4-crosslinks.json   crosslinks against downlink-only operation
//   examples/canal-watch-5-deployment.json   low-thrust phasing from a shared drop-off orbit
//   web/public/canal-study/results.json      every analysis result, bus traces, thrust arcs
//
//   node tools/generate/make-canal-study.ts            (all steps, about two minutes)
//   node tools/generate/make-canal-study.ts --no-run   (scenario files only)
import { mkdirSync, writeFileSync } from "node:fs";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { ManeuverTimeline } from "../../src/core/maneuvers/propulsion.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { BusPropagator } from "../../src/core/spacecraft/bus.ts";
import { groundSampleDistanceM } from "../../src/core/sensors/footprint-fields.ts";
import { runStudyToCompletion, type StudyRun } from "../../src/core/study/study-runner.ts";
import type { Mission } from "../../src/core/types.ts";

const run = !process.argv.includes("--no-run");
const deg = DEG_TO_RAD;
const Re = WGS84_SEMI_MAJOR_AXIS_M;
const epochUnixS = Date.parse("2026-06-01T00:00:00Z") / 1000;
const DAY = 86400;

// ---------------------------------------------------------------------------------------------
// Shared design inputs

/** The chokepoints. Each is a point at the middle of the waterway. */
const targets = [
  { id: "panama", name: "Panama Canal", lat: 9.08, lon: -79.68, notes: "Gatun Lake, mid-canal." },
  { id: "suez", name: "Suez Canal", lat: 30.6, lon: 32.33, notes: "Ismailia, mid-canal." },
  { id: "malacca", name: "Strait of Malacca", lat: 2.9, lon: 101.0, notes: "One Fathom Bank, the narrowest deep-water part of the strait." },
  { id: "gibraltar", name: "Strait of Gibraltar", lat: 35.95, lon: -5.6, notes: "The western entrance to the Mediterranean." },
  { id: "sicily", name: "Strait of Sicily", lat: 37.2, lon: 11.4, notes: "The channel between the eastern and western Mediterranean basins." },
];
const targetStations = targets.map(t => ({
  id: t.id, name: t.name, role: "Monitoring target", notes: t.notes,
  position: { latitudeRad: t.lat * deg, longitudeRad: t.lon * deg, heightM: 0, minimumElevationRad: 10 * deg },
}));
const targetIds = targets.map(t => t.id);

/** Ground stations that take downlinks in step 4. */
const groundStations = [
  { id: "gs-lisbon", name: "Lisbon ground station", lat: 38.7, lon: -9.1 },
  { id: "gs-singapore", name: "Singapore ground station", lat: 1.35, lon: 103.8 },
  { id: "gs-hawaii", name: "Hawaii ground station", lat: 19.8, lon: -155.5 },
].map(g => ({
  id: g.id, name: g.name, role: "Downlink ground station",
  position: { latitudeRad: g.lat * deg, longitudeRad: g.lon * deg, heightM: 0, minimumElevationRad: 10 * deg },
}));

/**
 * The imager. It is fixed for the whole study: a 1.0 m focal length with 4.7 µm pixels gives an
 * instantaneous field of view (IFOV) of 4.7 µrad. The satellite can point it anywhere within 30°
 * of nadir (its field of regard), and every look inside that cone counts as access.
 */
const focalLengthMm = 1000;
const pixelPitchUm = 4.7;
const pixelCount = 12000;
const fieldOfRegardDeg = 30;
const ifovRad = pixelPitchUm * 1e-3 / focalLengthMm;
const gsdRequirementM = 3.0;

const imager = {
  id: "imager", name: "Imager (30° field of regard)",
  geometry: { shape: "cone", halfAngleRad: fieldOfRegardDeg * deg },
  pointing: { mode: "nadir" },
  constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 },
  advanced: {
    maskByPointing: true, renderMode: "mesh",
    gsd: {
      enabled: true, usePixelParams: true, wavelengthNm: 550, focalLengthMm, mirrorDiameterMm: 250,
      sensorWidthMm: pixelPitchUm * 1e-3 * pixelCount, pixelCountX: pixelCount, resolutionDeg: 0.1,
      colorScale: "rdylgn", minGsd: 2, maxGsd: 4, steps: 4,
    },
    rf: {
      enabled: false, frequencyMHz: 2200, targetSnrDb: 10, rxGainDbi: 30, noiseFigureDb: 2, bandwidthMHz: 10,
      dataRateMbps: 50, totalLossesDb: 2.5, atmospheric: true, rain: false, ionospheric: false,
      resolutionDeg: 1, colorScale: "rdylgn", minEirpDbm: 0, maxEirpDbm: 60, steps: 0,
    },
    custom: { enabled: false, expression: "offNadirDeg", example: "", resolutionDeg: 0.4, colorScale: "rdylgn", minValue: 0, maxValue: 1000, steps: 0 },
  },
};

/** GSD at nadir and at the edge of the field of regard, from the same formula the viewer colours the footprint with. */
function gsdAt(altitudeM: number, offNadirDeg: number): number {
  const r = Re + altitudeM;
  const eta = offNadirDeg * deg;
  const cosEl = (r / Re) * Math.sin(eta);
  const el = Math.acos(Math.min(1, cosEl));
  const range = Math.sqrt(r * r - (Re * cosEl) ** 2) - Re * Math.sin(el);
  return groundSampleDistanceM(range, el, ifovRad);
}
/** Ground distance from the sub-satellite point to the edge of the field of regard. */
function reachKm(altitudeM: number, offNadirDeg: number): number {
  const r = Re + altitudeM;
  const eta = offNadirDeg * deg;
  const el = Math.acos((r / Re) * Math.sin(eta));
  return (Math.PI / 2 - eta - el) * Re / 1000;
}

const inclinationDeg = 40;
const totalSatellites = 20;
const chosenAltitudeKm = 500;
const chosenPlanes = 10;
const chosenPhasing = 0;

const noNetwork = {
  linksEnabled: false, linkColor: "#14a06a", downlinkColor: "#e08a00", minimumRangeM: 0, maximumRangeM: 5000e3,
  topology: "none", maxIslPerSatellite: 0, linkCapacityGbps: 10, linkType: "optical", updateRateS: 60, role: "access",
  maxCrossLinks: 0, maxDownlinks: 2, downlinkMinimumElevationRad: 10 * deg,
  storeForward: { enabled: false, windowS: 3600, stepS: 60, objective: "latency" }, interConstellationLinks: [],
};

const common = { $schema: "../schema/scenario.schema.json", version: 1, epochUnixS, movers: [], satellites: [] as unknown[] };
const author = "sim95 worked example";
const tags = ["LEO", "imaging", "maritime", "design study"];

// ---------------------------------------------------------------------------------------------
// Step 1: altitude

const altitudesKm = [400, 450, 500, 550, 600, 650, 700];
const step1 = {
  ...common,
  name: "Canal watch 1: altitude for ground sample distance",
  study: {
    summary: `Twenty satellites carry the same imager: ${focalLengthMm / 1000} m focal length, ${pixelPitchUm} µm pixels, pointable up to ${fieldOfRegardDeg}° off nadir. Flying higher widens the strip of ground each satellite can reach, which shortens the gaps between looks, but every metre of altitude makes the pixels bigger on the ground. This step finds the highest altitude at which the ground sample distance (GSD) at the edge of the field of regard still meets ${gsdRequirementM.toFixed(1)} m.`,
    objective: `Choose the operating altitude: the highest one with edge-of-regard GSD at or below ${gsdRequirementM.toFixed(1)} m.`,
    questions: ["What is the GSD at nadir and at 30° off nadir at each altitude?", "How much does each 50 km of altitude shorten the longest gap at the five chokepoints?"],
    assumptions: [
      "Walker 20/5/1 at 40° inclination as a neutral starting pattern; step 2 picks the pattern.",
      "GSD is the geometric mean of the along-track and cross-track pixel footprints on a spherical Earth, the same formula the viewer colours the footprint with.",
      "A chokepoint counts as seen when it is inside any satellite's 30° field of regard. J2 propagation, three days.",
    ],
    limitations: ["Geometric access only: no daylight, cloud or tasking limits. For an optical imager about half of these looks are at night.", "Drag and orbit lifetime are not modelled."],
    author, tags, durationS: 3 * DAY,
  },
  stations: targetStations,
  groups: [{
    id: "imagers", name: "Canal watch", color: "#4ec9ff", sensorColor: "#8ad6ff", network: noNetwork,
    role: "Imaging constellation",
    walker: { total: totalSatellites, planes: 5, phasing: 1, altitudeM: chosenAltitudeKm * 1000, inclinationRad: inclinationDeg * deg, member: { propagator: "j2", sensors: [imager] } },
  }],
  parameters: [{
    id: "altitude", label: "Altitude", unit: "km", path: "groups[imagers].walker.altitudeM", scale: 1000, values: altitudesKm,
    description: "Circular orbit altitude for all 20 satellites. The footprint colours show GSD: green is under 2.5 m, red over 3.5 m.",
  }],
  cases: [{ id: "alt", name: "Altitude", description: "One case per altitude.", sweep: { parameter: "altitude" } }],
  activeCase: `alt.${altitudesKm.indexOf(chosenAltitudeKm) + 1}`,
  analyses: [{ id: "revisit", kind: "sensorContacts", name: "Looks at each chokepoint", observerIds: ["imagers"], targetIds, stepS: 15 }],
  view: { theme: "paper", timeRate: 60, playing: true, follow: "imagers-sat-1", selectedId: "imagers-sat-1", display: { sensors: true, trails: true, names: false } },
};

// ---------------------------------------------------------------------------------------------
// Step 2: planes and phasing

const patterns: { planes: number; phasing: number }[] = [];
for (const planes of [2, 4, 5, 10]) for (let phasing = 0; phasing < planes; phasing++) patterns.push({ planes, phasing });
const patternId = (p: { planes: number; phasing: number }): string => `p${p.planes}-f${p.phasing}`;
const step2 = {
  ...common,
  name: "Canal watch 2: Walker planes and phasing",
  study: {
    summary: `With the altitude fixed at ${chosenAltitudeKm} km, the 20 satellites can be split into 2, 4, 5 or 10 planes, and each split allows a phasing factor F from 0 to P−1. F sets how far each plane's satellites are shifted along the orbit relative to the plane before it (F × 360°/T). This step runs every combination for three days and ranks them by the longest gap at the worst-served chokepoint.`,
    objective: "Choose the Walker pattern T/P/F that gives the shortest worst-case gap.",
    questions: ["Which pattern has the shortest longest gap at the worst chokepoint?", "How much does F matter once P is chosen?"],
    assumptions: ["Same imager, altitude and 40° inclination as step 1. J2 propagation, three days, 15 s steps."],
    limitations: ["Geometric access only. Three days covers a few ground-track drift cycles but not a full repeat."],
    author, tags, durationS: 3 * DAY,
  },
  stations: targetStations,
  groups: [{
    id: "imagers", name: "Canal watch", color: "#4ec9ff", sensorColor: "#8ad6ff", network: noNetwork,
    role: "Imaging constellation",
    walker: { total: totalSatellites, planes: chosenPlanes, phasing: chosenPhasing, altitudeM: chosenAltitudeKm * 1000, inclinationRad: inclinationDeg * deg, member: { propagator: "j2", sensors: [imager] } },
  }],
  cases: patterns.map(p => ({
    id: patternId(p), name: `20/${p.planes}/${p.phasing}`,
    set: { "groups[imagers].walker.planes": p.planes, "groups[imagers].walker.phasing": p.phasing },
  })),
  activeCase: patternId({ planes: chosenPlanes, phasing: chosenPhasing }),
  analyses: [{ id: "revisit", kind: "sensorContacts", name: "Looks at each chokepoint", observerIds: ["imagers"], targetIds, stepS: 15 }],
  view: { theme: "paper", timeRate: 120, playing: true, display: { sensors: true, trails: true, names: false } },
};

// ---------------------------------------------------------------------------------------------
// Step 3: bus power and thermal

/** Power budget, orbit average. Each line: peak W and duty cycle. */
const powerBudget = [
  { item: "Imager and onboard processing", peakW: 110, duty: 0.2 },
  { item: "Optical crosslink terminals (2)", peakW: 60, duty: 1.0 },
  { item: "X-band downlink", peakW: 45, duty: 0.1 },
  { item: "Attitude control (wheels, star trackers)", peakW: 25, duty: 1.0 },
  { item: "Flight computer and data handling", peakW: 15, duty: 1.0 },
  { item: "Heaters", peakW: 10, duty: 0.5 },
];
const budgetSubtotalW = powerBudget.reduce((sum, line) => sum + line.peakW * line.duty, 0);
const marginFraction = 0.15;
const designLoadW = Math.round(budgetSubtotalW * (1 + marginFraction));
const raisingLoadW = 70; // housekeeping during orbit raising: imager and crosslinks off
const raisingHeaterW = 60; // heaters that keep the bus warm while the payload is off

// Array sizing, the textbook method (Wertz and Larson, SMAD, §11.4): the arrays must carry the load
// in sunlight and recharge the battery for the next eclipse, with path efficiencies X_d and X_e.
const altitudeM = chosenAltitudeKm * 1000;
const a = Re + altitudeM;
const periodS = 2 * Math.PI * Math.sqrt(a ** 3 / EARTH_MU_M3_S2);
const eclipseS = (2 * Math.asin(Re / a) / (2 * Math.PI)) * periodS; // longest eclipse, Sun in the orbit plane
const daylightS = periodS - eclipseS;
const Xe = 0.6, Xd = 0.8;
const arrayPowerW = (designLoadW * eclipseS / Xe + designLoadW * daylightS / Xd) / daylightS;
const cellEfficiency = 0.30, inherentDegradation = 0.77, lifeDegradation = 0.9;
const effectiveEfficiency = cellEfficiency * inherentDegradation * lifeDegradation;
const arrayAreaM2 = Math.ceil(arrayPowerW / (1361 * effectiveEfficiency) * 10) / 10;
// Battery: eclipse energy at a 30% depth of discharge (about 27,000 cycles in five years), 90% delivery.
const depthOfDischarge = 0.3, batteryDelivery = 0.9;
const eclipseEnergyWh = designLoadW * eclipseS / 3600;
const batteryWh = Math.ceil(eclipseEnergyWh / (depthOfDischarge * batteryDelivery) / 10) * 10;
// Radiator: reject the full load at 15 °C from a face that never sees the Sun (yaw steering keeps the Sun in the body XZ plane).
const radiatorEmissivity = 0.85, radiatorTempK = 288.15, sigma = 5.670374419e-8;
const radiatorAreaM2 = Math.ceil(designLoadW / (radiatorEmissivity * sigma * radiatorTempK ** 4) * 100) / 100;

const wing = (side: 1 | -1) => ({
  id: side > 0 ? "array-plus-y" : "array-minus-y", name: side > 0 ? "+Y wing" : "−Y wing",
  areaM2: arrayAreaM2 / 2, efficiency: Number(effectiveEfficiency.toFixed(3)), normalBody: [0, 0, -1], tracking: "singleAxis", axisBody: [0, side, 0],
  absorptivity: 0.9, emissivity: 0.85, heatCapacityJPerK: 900,
});
const bus = (loadW: number) => ({
  attitude: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "sun" },
  solarArrays: [wing(1), wing(-1)],
  radiators: [{ id: "radiator-plus-y", name: "+Y radiator", areaM2: radiatorAreaM2, normalBody: [0, 1, 0], absorptivity: 0.2, emissivity: radiatorEmissivity }],
  power: { batteryCapacityWh: batteryWh, initialStateOfCharge: 0.95, loadW, chargeEfficiency: 0.95, dischargeEfficiency: 0.95 },
  thermal: { heatCapacityJPerK: 60000, initialTemperatureK: 288.15 },
});

/** Propulsion, used in step 5: a 200 W Hall thruster on a 150 kg spacecraft. */
const propulsion = { dryMassKg: 142, propellantMassKg: 8, chemicalIspS: 220, electricThrustN: 0.013, electricIspS: 1390, electricPowerW: 200 };

const step3 = {
  ...common,
  name: "Canal watch 3: power and thermal",
  study: {
    summary: `Each satellite needs about ${designLoadW} W on average once the ${(budgetSubtotalW).toFixed(0)} W budget gets a ${marginFraction * 100}% margin. The two optical crosslink terminals are the largest single load. This step sizes the solar arrays, battery and radiator by hand, then flies the result through the bus model to check the battery state of charge and the bus temperature over two days.`,
    objective: "Size the solar arrays, battery and radiator so the battery never drops below 70% charge and the bus stays between 0 and 40 °C.",
    questions: ["How big must the arrays and battery be for the worst eclipse at 500 km?", "Does the design hold up through orbit raising, when the thruster draws 200 W?"],
    assumptions: [
      `Arrays: ${(cellEfficiency * 100).toFixed(0)}% triple-junction cells, ${inherentDegradation} inherent degradation, ${lifeDegradation} end-of-life factor after five years, on single-axis drives. The model uses the product, ${(effectiveEfficiency * 100).toFixed(1)}%.`,
      "Attitude: nadir pointing with yaw steering, so the arrays face the Sun and the +Y radiator stays edge-on to it.",
      "One thermal node for the bus; all served load becomes heat in it; the radiator is its only path to space.",
    ],
    limitations: ["The load is a constant orbit average: no imaging or downlink peaks.", "No battery temperature, voltage or ageing model."],
    author, tags, durationS: 2 * DAY,
  },
  stations: targetStations,
  groups: [{
    id: "imagers", name: "Canal watch", color: "#4ec9ff", sensorColor: "#8ad6ff", network: noNetwork, busModel: true,
    role: "Imaging constellation",
    walker: {
      total: totalSatellites, planes: chosenPlanes, phasing: chosenPhasing, altitudeM, inclinationRad: inclinationDeg * deg,
      member: { propagator: "j2", sensors: [imager], bus: bus(designLoadW), propulsion, shape: { kind: "box", lengthM: 1.0, diameterM: 0.7, axis: "velocity" } },
    },
  }],
  cases: [
    { id: "operations", name: `Operations, ${designLoadW} W`, description: "Imaging and crosslinks on." },
    { id: "no-crosslinks", name: "Crosslinks off", description: "The same bus without the two crosslink terminals.", set: { "groups[imagers].walker.member.bus.power.loadW": Math.round((budgetSubtotalW - 60) * (1 + marginFraction)) } },
  ],
  activeCase: "operations",
  analyses: [{ id: "sunlight", kind: "metric", name: "Time in eclipse, satellite 1", stepS: 30, quantities: { lit: { of: "sunlit", asset: "imagers-sat-1" } }, expression: "lit", unit: "", condition: "lit < 0.5" }],
  view: { timeRate: 30, playing: true, follow: "imagers-sat-1", selectedId: "imagers-sat-1", display: { sensors: false, trails: true, model: true, names: false } },
};

// ---------------------------------------------------------------------------------------------
// Step 4: crosslinks

// An optical link must stay above the dense atmosphere, not just above the ground. Between two
// satellites at the same altitude, the line between them is lowest at its midpoint, so a range
// limit sets the lowest point: 2·√(a² − (Re + h_min)²). Round down to 10 km.
const islMinimumHeightM = 100e3;
const islRangeM = Math.floor(2 * Math.sqrt(a ** 2 - (Re + islMinimumHeightM) ** 2) / 10e3) * 10e3;
const crosslinkNetwork = {
  ...noNetwork, linksEnabled: true, topology: "greedy", maxIslPerSatellite: 4, maxCrossLinks: 4, maximumRangeM: islRangeM,
};
const downlinkOnly = { ...crosslinkNetwork, topology: "none", maxIslPerSatellite: 0 };
const satIds = Array.from({ length: totalSatellites }, (_, k) => `imagers-sat-${k + 1}`);
const reachAnalyses = satIds.map((id, k) => {
  const quantities = Object.fromEntries(groundStations.map(g => [g.id.replace("gs-", ""), { of: "routeLatency", from: id, to: g.id }]));
  const min = `min(${Object.keys(quantities).join(", ")})`;
  return { id: `reach-${k + 1}`, kind: "metric", name: `Satellite ${k + 1} reaches a ground station`, stepS: 60, quantities, expression: `${min} * 1000`, unit: "ms", condition: `isFinite(${min})` };
});
const meshQuantities = Object.fromEntries(satIds.slice(1).map((id, k) => [`s${k + 2}`, { of: "routeHops", from: satIds[0], to: id }]));
const step4 = {
  ...common,
  name: "Canal watch 4: crosslink network",
  study: {
    summary: `A satellite that images a canal can only send the picture down when it can see a ground station, or when it can pass the data along crosslinks to a satellite that can. This step gives every satellite two optical terminals' worth of links (up to four links, ${(islRangeM / 1000).toLocaleString("en-US")} km range, so that every link passes at least ${islMinimumHeightM / 1000} km above the surface) and compares how long each satellite waits for a route to one of three ground stations: Lisbon, Singapore and Hawaii.`,
    objective: "Show how much crosslinks shorten the wait between taking an image and getting it to the ground.",
    questions: ["What fraction of the time does a satellite have a route to the ground, with and without crosslinks?", "What is the longest any satellite waits?"],
    assumptions: [
      "Links form between the nearest satellites in range (greedy topology, up to four per satellite, recomputed every minute). The range limit keeps every link at least 100 km above the surface, out of the dense atmosphere.",
      "Downlinks need 10° elevation at the ground station.",
      "Walker 20/10/0 at 500 km, from steps 1 and 2.",
    ],
    limitations: ["Routes are geometric: no link budget, data volume or queueing.", "One day at one-minute steps."],
    author, tags, durationS: DAY,
  },
  stations: groundStations,
  groups: [{
    id: "imagers", name: "Canal watch", color: "#4ec9ff", sensorColor: "#8ad6ff", network: crosslinkNetwork,
    role: "Imaging constellation",
    walker: { total: totalSatellites, planes: chosenPlanes, phasing: chosenPhasing, altitudeM, inclinationRad: inclinationDeg * deg, member: { propagator: "j2", sensors: [imager] } },
  }],
  cases: [
    { id: "crosslinks", name: "Crosslinks", description: "Up to four optical crosslinks per satellite." },
    { id: "downlink-only", name: "Downlink only", description: "No crosslinks: each satellite waits for its own ground pass.", set: { "groups[imagers].network": downlinkOnly } },
    { id: "crosslinks-f2", name: "Crosslinks, 20/10/2", description: "The second-best revisit pattern from step 2, with the same crosslinks.", set: { "groups[imagers].walker.phasing": 2 } },
  ],
  activeCase: "crosslinks",
  analyses: [
    ...reachAnalyses,
    {
      id: "mesh", kind: "metric", name: "Satellites linked to satellite 1", stepS: 60, quantities: meshQuantities,
      expression: `1 + ${Object.keys(meshQuantities).map(k => `(isFinite(${k}) ? 1 : 0)`).join(" + ")}`, unit: "satellites",
      condition: Object.keys(meshQuantities).map(k => `isFinite(${k})`).join(" && "), cases: ["crosslinks", "crosslinks-f2"],
    },
  ],
  view: { theme: "paper", timeRate: 60, playing: true, display: { sensors: false, trails: false, isl: true, downlinks: true, names: false } },
};

// ---------------------------------------------------------------------------------------------
// Step 5: deployment by low-thrust phasing

/**
 * Each plane's two satellites ride the same launch and are released together at 450 km. The lower
 * orbit has the shorter period, so a satellite left there drifts ahead of one that has already
 * climbed to 500 km. Satellite A starts raising after a day of checkout; satellite B waits until
 * it has drifted half an orbit ahead, then makes the same climb. The wait is solved here so the
 * pair ends exactly 180° apart.
 */
const dropAltitudeKm = 450;
const checkoutS = 1 * DAY;
const qLawGoal = (id: string, startUnixS: number) => ({
  id, name: `Raise to ${chosenAltitudeKm} km`, kind: "qLaw", startUnixS, maxDurationS: 30 * DAY,
  target: { semiMajorAxisM: a, eccentricity: 0.0005 },
});
const dropOrbit = (raanRad: number) => ({
  semiMajorAxisM: Re + dropAltitudeKm * 1000, eccentricity: 0.0005, inclinationRad: inclinationDeg * deg,
  raanRad, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS,
});
/** Angle from A to B along A's orbit, from their positions, rad (positive when B is ahead). */
function separation(first: ManeuverTimeline, second: ManeuverTimeline, t: number): number {
  const { positionM: r1, velocityMps: v } = first.stateAt(t);
  const r2 = second.stateAt(t).positionM;
  const h = [r1[1] * v[2] - r1[2] * v[1], r1[2] * v[0] - r1[0] * v[2], r1[0] * v[1] - r1[1] * v[0]];
  const c = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const sine = Math.hypot(c[0]!, c[1]!, c[2]!) * Math.sign(c[0]! * h[0]! + c[1]! * h[1]! + c[2]! * h[2]!);
  return Math.atan2(sine, r1[0] * r2[0] + r1[1] * r2[1] + r1[2] * r2[2]);
}
const raiser = (startUnixS: number) => new ManeuverTimeline({ orbit: dropOrbit(0), propagator: "j2", propulsion, maneuvers: [qLawGoal("raise", startUnixS) as never] });

const leader = raiser(epochUnixS + checkoutS);
const leaderEnd = leader.maneuvers[0]!;
if (leaderEnd.status !== "planned") throw new Error(`the raise is not flown: ${leaderEnd.message}`);
// Drift rate between the two altitudes (mean motion difference under J2) gives the first guess.
const n = (alt: number): number => Math.sqrt(EARTH_MU_M3_S2 / (Re + alt) ** 3);
let waitS = Math.PI / (n(dropAltitudeKm * 1000) - n(altitudeM));
let follower = raiser(epochUnixS + checkoutS + waitS);
for (let iteration = 0; iteration < 8; iteration++) {
  const end = follower.maneuvers[0]!.endUnixS + DAY;
  const error = separation(leader, follower, end) - Math.PI * Math.sign(separation(leader, follower, end) || 1);
  if (Math.abs(error) < 0.2 * deg) break;
  waitS -= error / (n(dropAltitudeKm * 1000) - n(altitudeM));
  follower = raiser(epochUnixS + checkoutS + waitS);
}
const followerStart = epochUnixS + checkoutS + waitS;
const followerEnd = follower.maneuvers[0]!.endUnixS;
const deploymentDays = Math.ceil((followerEnd - epochUnixS) / DAY) + 2;
const finalSeparationDeg = separation(leader, follower, followerEnd + DAY) / deg;

const deploymentSatellites = [];
for (let plane = 0; plane < chosenPlanes; plane++) {
  const raanRad = plane * 2 * Math.PI / chosenPlanes;
  for (const [slot, start] of [[0, epochUnixS + checkoutS], [1, followerStart]] as const) {
    const id = `canal-${plane + 1}${slot === 0 ? "a" : "b"}`;
    deploymentSatellites.push({
      id, name: `Canal watch ${plane + 1}${slot === 0 ? "A" : "B"}`, color: slot === 0 ? "#4ec9ff" : "#ffb36b", groupId: "imagers",
      orbit: dropOrbit(raanRad), propagator: "j2", propulsion,
      maneuvers: [qLawGoal("raise", start)],
      sensors: [], shape: { kind: "box", lengthM: 1.0, diameterM: 0.7, axis: "velocity" },
      role: slot === 0 ? "Raises first" : "Waits, then raises",
    });
  }
}
const hm = (s: number): string => `${Math.floor(s / DAY)} d ${Math.round((s % DAY) / 3600)} h`;
const step5 = {
  ...common,
  name: "Canal watch 5: deployment by low-thrust phasing",
  study: {
    summary: `Each plane's two satellites share a launch and are released together at ${dropAltitudeKm} km. A satellite in the lower orbit goes around faster, so it pulls ahead of one that has already climbed to ${chosenAltitudeKm} km. Satellite A starts its climb after one day of checkout. Satellite B starts the same climb ${hm(waitS)} later, so it spends that much longer in the faster, lower orbit and ends up half an orbit ahead. Both use a 13 mN Hall thruster that only fires in sunlight. The pair finishes ${Math.abs(finalSeparationDeg).toFixed(1)}° apart; a 20/10/0 pattern needs 180°.`,
    objective: "Show that the in-plane spacing can be set with the same thruster that raises the orbit, without a separate phasing burn.",
    questions: ["How long does each climb take, and how much propellant does it use?", "How long must the second satellite wait?"],
    assumptions: [
      "Q-law guidance toward 500 km, thruster off in eclipse, secular J2.",
      "All ten launches are shown on the same day so the whole build-up fits in one timeline. Staggered launches change only the dates.",
    ],
    limitations: ["No drag. At 450 km drag would add a little to the climb and shorten the wait slightly.", `The two satellites of a pair spend different times at ${dropAltitudeKm} km, so their planes drift apart by J2 by a fraction of a degree. This is not corrected.`],
    author, tags: [...tags, "low thrust", "deployment"], durationS: deploymentDays * DAY,
  },
  stations: targetStations,
  groups: [{ id: "imagers", name: "Canal watch", color: "#4ec9ff", network: noNetwork, role: "Imaging constellation" }],
  satellites: deploymentSatellites,
  events: ([
    { timeOffsetS: 0, label: `Release at ${dropAltitudeKm} km`, notes: "Both satellites of each plane are released together." },
    { timeOffsetS: checkoutS, label: "Satellites A start raising", assetId: "canal-1a" },
    { timeOffsetS: Math.round(leaderEnd.endUnixS - epochUnixS), label: `Satellites A reach ${chosenAltitudeKm} km`, assetId: "canal-1a" },
    { timeOffsetS: Math.round(followerStart - epochUnixS), label: "Satellites B start raising", assetId: "canal-1b", notes: "B starts the same climb as A, three days later." },
    { timeOffsetS: Math.round(followerEnd - epochUnixS), label: `Satellites B reach ${chosenAltitudeKm} km`, assetId: "canal-1b" },
  ] as { timeOffsetS: number; label: string; assetId?: string; notes?: string }[]).sort((p, q) => p.timeOffsetS - q.timeOffsetS),
  view: { timeRate: 1800, playing: true, follow: "earth", display: { trails: true, names: false } },
};

// ---------------------------------------------------------------------------------------------
// Write the scenarios, then run them

const steps = [
  ["canal-watch-1-altitude", step1],
  ["canal-watch-2-phasing", step2],
  ["canal-watch-3-bus", step3],
  ["canal-watch-4-crosslinks", step4],
  ["canal-watch-5-deployment", step5],
] as const;

const missions = new Map<string, Mission>();
for (const [file, scenario] of steps) {
  const mission = parseMission(JSON.stringify(scenario));
  missions.set(file, mission);
  writeFileSync(new URL(`../../examples/${file}.json`, import.meta.url), `${serializeMission(mission)}\n`);
  console.log(`wrote examples/${file}.json`);
}
if (!run) process.exit(0);

const compact = (study: StudyRun) => study.results.map(r => ({ analysisId: r.analysisId, caseId: r.caseId, caseName: r.caseName, summary: r.summary, headers: r.table.headers, rows: r.table.rows, ...(r.error ? { error: r.error } : {}) }));
const results: Record<string, unknown> = {};
for (const [file] of steps) {
  if (file === "canal-watch-5-deployment") continue;
  const started = performance.now();
  results[file] = compact(runStudyToCompletion(missions.get(file)!));
  console.log(`ran ${file} in ${((performance.now() - started) / 1000).toFixed(0)} s`);
}

// Bus traces: satellite 1 over two days in operations, and the same bus during orbit raising.
function busTrace(mission: Mission, satelliteId: string, loadW: number, fromS: number, spanS: number, extra: object = {}) {
  const satellite = mission.satellites.find(s => s.id === satelliteId)!;
  const flying = { ...satellite, ...extra, bus: { ...satellite.bus!, power: { ...satellite.bus!.power, loadW } } };
  const propagator = new BusPropagator(flying as never, epochUnixS + fromS, 30);
  const samples = propagator.sample(epochUnixS + fromS, epochUnixS + fromS + spanS, Math.round(spanS / 120) + 1);
  return samples.map(s => [Math.round(s.timeUnixS - epochUnixS), Number(s.stateOfCharge.toFixed(4)), Number((s.busTemperatureK - 273.15).toFixed(2)), Number(s.environment.generatedW.toFixed(1)), Number(s.propulsionW.toFixed(1))]);
}
const operations = busTrace(missions.get("canal-watch-3-bus")!, "imagers-sat-1", designLoadW, 0, 2 * DAY);
const deployMission = missions.get("canal-watch-5-deployment")!;
const raisingSat = deployMission.satellites.find(s => s.id === "canal-1a")!;
const raisingExtra = { orbit: raisingSat.orbit, maneuvers: raisingSat.maneuvers, propulsion: raisingSat.propulsion };
const raising = busTrace(missions.get("canal-watch-3-bus")!, "imagers-sat-1", raisingLoadW, checkoutS, 2 * DAY, raisingExtra);
const raisingHeated = busTrace(missions.get("canal-watch-3-bus")!, "imagers-sat-1", raisingLoadW + raisingHeaterW, checkoutS, 2 * DAY, raisingExtra);

const thrustArcs = Object.fromEntries(deployMission.satellites.filter(s => s.id === "canal-1a" || s.id === "canal-1b").map(s => {
  const timeline = new ManeuverTimeline(s);
  const raise = timeline.maneuvers[0]!;
  // Altitude every hour for the chart.
  const altitude: [number, number][] = [];
  for (let t = 0; t <= deploymentDays * DAY; t += 3600) altitude.push([t, Math.round((timeline.elementsAt(epochUnixS + t).elements.semiMajorAxisM - Re) / 100) / 10]);
  return [s.id, {
    startS: Math.round(raise.startUnixS - epochUnixS), endS: Math.round(raise.endUnixS - epochUnixS),
    deltaVMps: Number(raise.deltaVMps.toFixed(2)), propellantKg: Number(raise.propellantKg.toFixed(3)),
    altitude,
  }];
}));

const data = {
  generatedFrom: "tools/generate/make-canal-study.ts",
  epochUnixS,
  design: {
    inclinationDeg, totalSatellites, altitudeKm: chosenAltitudeKm, planes: chosenPlanes, phasing: chosenPhasing,
    focalLengthMm, pixelPitchUm, ifovUrad: ifovRad * 1e6, fieldOfRegardDeg, gsdRequirementM,
    islRangeKm: islRangeM / 1000, islMinimumHeightKm: islMinimumHeightM / 1000,
  },
  altitudes: altitudesKm.map((km, k) => ({ km, caseId: `alt.${k + 1}`, nadirGsdM: Number(gsdAt(km * 1000, 0).toFixed(2)), edgeGsdM: Number(gsdAt(km * 1000, fieldOfRegardDeg).toFixed(2)), reachKm: Math.round(reachKm(km * 1000, fieldOfRegardDeg)) })),
  patterns: patterns.map(p => ({ ...p, caseId: patternId(p) })),
  power: {
    budget: powerBudget, subtotalW: budgetSubtotalW, marginFraction, designLoadW, raisingLoadW,
    periodMin: periodS / 60, eclipseMin: eclipseS / 60, Xe, Xd, arrayPowerW, cellEfficiency, inherentDegradation, lifeDegradation, effectiveEfficiency,
    arrayAreaM2, depthOfDischarge, batteryDelivery, eclipseEnergyWh, batteryWh, radiatorEmissivity, radiatorTempC: radiatorTempK - 273.15, radiatorAreaM2,
    raisingHeaterW,
    traces: { columns: ["t", "soc", "tempC", "generatedW", "thrusterW"], operations, raising, raisingHeated },
  },
  deployment: { dropAltitudeKm, checkoutS, waitS, finalSeparationDeg, deploymentDays, propulsion, arcs: thrustArcs },
  results,
};
mkdirSync(new URL("../../web/public/canal-study/", import.meta.url), { recursive: true });
writeFileSync(new URL("../../web/public/canal-study/results.json", import.meta.url), JSON.stringify(data));
console.log("wrote web/public/canal-study/results.json");
