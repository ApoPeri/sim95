// Writes examples/lowthrust-moon-spiral.json: a solar-electric spacecraft spiralling out of GTO
// and into a polar lunar orbit under Q-law guidance. The timeline events are the milestones of the
// transfer as the solver actually flies it, so the generator solves the transfer before writing.
//
//   node tools/generate/make-lowthrust-moon-scenario.ts
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { moonPositionEciM } from "../../src/core/environment/moon.ts";
import { MOON_SOI_RADIUS_M, solveLunarArrival } from "../../src/core/maneuvers/qlaw-lunar.ts";
import { serializeMission } from "../../src/core/scenario/mission.ts";

const deg = DEG_TO_RAD;
const epochUnixS = Date.parse("2026-03-01T00:00:00Z") / 1000;

// The departure: a standard GTO, as a launcher would leave the spacecraft. This is how SMART-1
// started its own spiral in 2003. The Q-law first circularises and inclines into the Moon's plane,
// then stretches the apoapsis out to the Moon's distance, phased so an apoapsis meets the Moon.
const orbit = {
  semiMajorAxisM: 24396e3, eccentricity: 0.73, inclinationRad: 27 * deg,
  raanRad: 20 * deg, argumentOfPeriapsisRad: 180 * deg, meanAnomalyRad: 0, epochUnixS,
};
const lunarTarget = { semiMajorAxisM: 4000e3, eccentricity: 0.1, inclinationRad: 90 * deg };
const propulsion = {
  dryMassKg: 300, propellantMassKg: 700, chemicalIspS: 220,
  electricThrustN: 1, electricIspS: 1800, electricPowerW: 15000,
};

const t0 = performance.now();
const flown = solveLunarArrival(orbit, {
  startUnixS: epochUnixS, maxDurationS: 400 * 86400,
  thrustN: propulsion.electricThrustN, ispS: propulsion.electricIspS,
  initialMassKg: propulsion.dryMassKg + propulsion.propellantMassKg, dryMassKg: propulsion.dryMassKg,
  lunarTarget,
});
if (flown.status !== "arrived") throw new Error(`the baseline transfer does not arrive: ${flown.status} in the ${flown.mode} phase`);
const day = (t: number): number => (t - epochUnixS) / 86400;

// First sample inside the Moon's sphere of influence (the numerical phase records every step).
let soiUnixS: number | null = null;
for (let k = 0; k < flown.samples.count; k++) {
  const t = flown.samples.timesUnixS[k]!;
  const moon = moonPositionEciM(t);
  const s = flown.samples.states;
  const distance = Math.hypot(s[6 * k]! - moon[0], s[6 * k + 1]! - moon[1], s[6 * k + 2]! - moon[2]);
  if (distance < MOON_SOI_RADIUS_M) { soiUnixS = t; break; }
}
if (soiUnixS === null || flown.captureUnixS === null) throw new Error("the transfer never enters the sphere of influence");

const studyDays = Math.ceil(day(flown.endUnixS)) + 7;
const utc = (t: number): string => `${new Date(t * 1000).toISOString().slice(0, 13)}:00 UTC`;
const at = (t: number): number => Math.round((t - epochUnixS) * 10) / 10;

// The destination: a lander on the rim of Shackleton crater near the lunar south pole, held on the
// surface by a Moon-fixed ephemeris (the same site as in lunar-eclipse-relay.json). The polar
// mission orbit passes over it every two hours.
const shackleton = {
  id: "shackleton",
  name: "Shackleton lander",
  color: "#ffd166",
  groupId: null,
  orbit: {
    semiMajorAxisM: 393549238.7474561,
    eccentricity: 0.05258031089717669,
    inclinationRad: 0.49450988334782287,
    raanRad: 6.204891764684116,
    argumentOfPeriapsisRad: 1.8416108007063396,
    meanAnomalyRad: 0.8749857570966864,
    epochUnixS,
  },
  ephemeris: {
    frame: "MOON_FIXED",
    epochUnixS,
    points: [
      [0, -6410.9, 7694.6, -1738871.2],
      [60, -6410.9, 7694.6, -1738871.2],
    ],
  },
  sensors: [],
  shape: { kind: "box", lengthM: 4, diameterM: 3, axis: "radial" },
  role: "Polar lander, the orbiter's destination",
  notes: "On the rim of Shackleton crater (89.67°S, 129.8°E), 1.5 km above the mean radius, held there by a Moon-fixed ephemeris that turns with the Moon. The mission orbit is polar, so the orbiter passes overhead every revolution.",
  "x-site": { name: "Shackleton crater rim", selenographicLatDeg: -89.67, selenographicLonDeg: 129.8, heightAboveMeanRadiusM: 1500 },
};

const network = {
  linksEnabled: true,
  linkColor: "#7cf2c4",
  downlinkColor: "#4ec9ff",
  minimumRangeM: 0,
  maximumRangeM: 500000000,
  topology: "greedy",
  maxIslPerSatellite: 0,
  linkCapacityGbps: 0.002,
  linkType: "rf",
  updateRateS: 300,
  role: "X-band direct to Earth throughout the spiral",
  maxCrossLinks: 0,
  maxDownlinks: 1,
  downlinkMinimumElevationRad: 10 * deg,
  storeForward: { enabled: false, windowS: 3600, stepS: 60, objective: "latency" },
  interConstellationLinks: [],
};

const station = (id: string, name: string, latDeg: number, lonDeg: number, heightM: number) => ({
  id, name, role: "Deep Space Network",
  position: { latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM, minimumElevationRad: 10 * deg },
});

// A solar-electric craft: two big tracking wings feeding the Hall thruster, a small battery for
// eclipse exits (the thruster itself is off in shadow), nadir-aligned with the arrays on the Sun.
const wing = (side: 1 | -1) => ({
  id: side > 0 ? "array-plus-y" : "array-minus-y", name: side > 0 ? "+Y wing" : "−Y wing",
  areaM2: 20, efficiency: 0.29, normalBody: [0, 0, -1], tracking: "singleAxis", axisBody: [0, side, 0],
  absorptivity: 0.9, emissivity: 0.85, heatCapacityJPerK: 4000,
});
const bus = {
  attitude: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "sun" },
  solarArrays: [wing(1), wing(-1)],
  radiators: [{ id: "radiator-plus-y", name: "+Y radiator", areaM2: 2, normalBody: [0, 1, 0], absorptivity: 0.2, emissivity: 0.85 }],
  power: { batteryCapacityWh: 2000, initialStateOfCharge: 0.9, loadW: 400, chargeEfficiency: 0.95, dischargeEfficiency: 0.95 },
  thermal: { heatCapacityJPerK: 60000, initialTemperatureK: 293.15 },
};

const mission = {
  $schema: "../schema/scenario.schema.json",
  version: 1,
  name: "Electric spiral to the Moon",
  epochUnixS,
  groups: [
    {
      id: "cislunar",
      name: "Cislunar cruise",
      color: "#7cf2c4",
      network,
      role: "The transfer stage",
    },
  ],
  satellites: [
    {
      id: "orbiter",
      name: "Lunar electric orbiter",
      color: "#7cf2c4",
      groupId: "cislunar",
      orbit,
      propagator: "j2",
      propulsion,
      maneuvers: [
        {
          id: "cruise",
          name: "Electric spiral to the Moon",
          kind: "lunarTransfer",
          startUnixS: epochUnixS,
          maxDurationS: 400 * 86400,
          target: lunarTarget,
        },
      ],
      sensors: [],
      shape: { kind: "box", lengthM: 3, diameterM: 2.2, axis: "velocity" },
      bus,
      role: "Solar-electric orbiter, SMART-1 class",
      notes: "A 1,000 kg solar-electric spacecraft with a 1 N Hall thruster at 1,800 s Isp (1 mm/s² at departure). Released in GTO, it thrusts only in sunlight: the Q-law picks the steering law that closes on the Moon-phased target fastest each revolution. Capture and the final shaping are flown under Earth, Moon and Sun gravity. Open the Maneuvers panel for the flown timeline.",
      "x-propulsion": "Hall thruster, 1 N at 1,800 s; roughly five times SMART-1's thrust-to-mass",
    },
    shackleton,
  ],
  stations: [
    station("goldstone", "Goldstone DSCC", 35.4267, -116.89, 1000),
    station("madrid", "Madrid DSCC", 40.4314, -4.248, 830),
    station("canberra", "Canberra DSCC", -35.3985, 148.9819, 690),
  ],
  movers: [],
  study: {
    summary: `A solar-electric spacecraft is dropped in geostationary transfer orbit and left to reach the Moon on a 1 N Hall thruster. It cannot burn its way there in one go: instead it spirals. Every sunlit revolution the Q-law guidance picks the steering law that closes fastest on an orbit phased with the Moon — raising the apoapsis, circularising, tipping into the Moon's plane — until, after ${day(flown.handoffUnixS).toFixed(0)} days and hundreds of revolutions, the apoapsis stretches out to the Moon's distance and meets the Moon itself. The encounter is then flown under Earth, Moon and Sun gravity: the spacecraft slips inside the Moon's sphere of influence on ${utc(soiUnixS)}, thrusts against its Moon-relative velocity until it is captured on ${utc(flown.captureUnixS)}, and spirals down to a polar orbit 2,260 km above the surface, arriving on ${utc(flown.endUnixS)} — ${day(flown.endUnixS).toFixed(0)} days after separation, on ${Math.round(flown.propellantKg)} kg of xenon.`,
    objective: "Show how a low-thrust electric spacecraft can reach the Moon at all: the long spiral, the phasing with the Moon's motion, the powered capture, and what thrust level and eclipses do to the timeline.",
    questions: [
      "How long does the transfer take, and how much of it is the Earth spiral versus the lunar capture?",
      "How much sooner does 50% more thrust arrive — and why does twice the thrust not arrive at all?",
      "How much xenon does the transfer cost, out of the 700 kg loaded?",
      "What does firing through eclipse buy, and why is the thruster off in shadow at all?",
    ],
    assumptions: [
      "The Earth spiral is orbit-averaged Q-law guidance on mean elements with secular J2; the encounter, capture and lunar phases are numerical integration under Earth, Moon and Sun point-mass gravity.",
      "The thruster is off whenever the spacecraft is in Earth's or the Moon's shadow: the arrays cannot feed 15 kW from the battery.",
      "Capture is retro-thrust against the Moon-relative velocity; the lunar shaping is the same Q-law applied in the Moon-centred frame.",
      "The Moon moves on its analytic ephemeris; lunar gravity is a point mass, so the frozen-orbit behaviour of real low lunar orbits is not modelled.",
    ],
    limitations: [
      "The spacecraft is a point for collision purposes: 'impact' cases end at the mean surface, with no terrain.",
      "No navigation errors, thruster outages or momentum management — the guidance flies the plan exactly.",
      "The 2 N case is not a targeting failure of the solver: with that much thrust the phasing loop simply meets the Moon at a speed and geometry the capture cannot survive, so the timeline refuses to fly it.",
    ],
    references: [
      { title: "ESA SMART-1: Europe's first Moon mission, powered by electric propulsion", url: "https://www.esa.int/Science_Exploration/Space_Science/SMART-1" },
      { title: "Petropoulos, Low-thrust orbit transfers using Q-law, NASA JPL", url: "https://trs.jpl.nasa.gov/handle/2014/8008" },
    ],
    tags: ["cislunar", "Moon", "low-thrust", "electric propulsion", "Q-law", "GTO"],
    durationS: studyDays * 86400,
  },
  events: [
    { timeOffsetS: 0, label: "Separation in GTO — the spiral begins", assetId: "orbiter", notes: "The launcher drops the orbiter in a standard geostationary transfer orbit. From here, 1 N of thrust does everything." },
    { timeOffsetS: at(flown.handoffUnixS), label: "Spiral complete — leaving Earth", assetId: "orbiter", notes: `${day(flown.handoffUnixS).toFixed(0)} days of sunlit arcs have stretched the apoapsis out to the Moon's distance, phased with the Moon's own motion. The averaged guidance hands over to the numerical encounter.` },
    { timeOffsetS: at(soiUnixS), label: "Inside the Moon's sphere of influence", assetId: "orbiter", notes: "The Moon's pull now exceeds the perturbation of Earth's. The thruster turns against the Moon-relative velocity." },
    { timeOffsetS: at(flown.captureUnixS), label: "Captured by the Moon", assetId: "orbiter", notes: "The Moon-centred orbit is bound with its apoapsis inside the sphere of influence: the spacecraft is a lunar satellite from here on." },
    { timeOffsetS: at(flown.endUnixS), label: "Mission orbit — polar, 2,260 km", assetId: "orbiter", notes: `The lunar Q-law has wound the capture orbit down to the target: ${(lunarTarget.semiMajorAxisM / 1000).toFixed(0)} km semi-major axis, eccentricity ${lunarTarget.eccentricity}, polar. Total cost ${Math.round(flown.propellantKg)} kg of xenon in ${day(flown.endUnixS).toFixed(0)} days.` },
  ],
  parameters: [
    {
      id: "thrust",
      label: "Electric thrust",
      path: "satellites[orbiter].propulsion.electricThrustN",
      unit: "mN",
      description: "The Hall thruster's rated thrust. The departure acceleration is thrust over the 1,000 kg wet mass; capture needs roughly 0.5 mm/s² or more.",
      values: [600, 1000, 1500],
      scale: 0.001,
    },
  ],
  cases: [
    {
      id: "baseline",
      name: "Baseline: 1 N, eclipse-aware",
      description: `The reference transfer: spiral ${day(flown.handoffUnixS).toFixed(0)} days, capture ${day(flown.captureUnixS).toFixed(0)}, in mission orbit at day ${day(flown.endUnixS).toFixed(0)} on ${Math.round(flown.propellantKg)} kg of xenon.`,
    },
    {
      id: "thrust",
      name: "Thrust level",
      description: "The same transfer at three thrust levels. Less thrust takes much longer; more thrust shortens the whole timeline — but note the spirals look nothing alike, because the phasing with the Moon is re-planned every revolution.",
      sweep: { parameter: "thrust" },
    },
    {
      id: "no-eclipses",
      name: "Thrust through eclipse",
      description: "What a much bigger battery (or a nuclear source) would buy: the thruster never shuts down in shadow. The spiral is only marginally faster — GTO spends little time in shadow — but every day counts on a five-month transfer.",
      set: { "satellites[orbiter].maneuvers[cruise].eclipses": false },
    },
    {
      id: "hotrod",
      name: "Over-powered: 2 N",
      description: "Twice the thrust, and the spacecraft never arrives: the faster spiral meets the Moon at a speed and angle the powered capture cannot survive, and the timeline reports the impact instead of flying it. Open the Maneuvers panel and read why nothing leaves GTO — more thrust is not always more mission.",
      set: { "satellites[orbiter].propulsion.electricThrustN": 2 },
    },
  ],
  analyses: [
    {
      id: "first-week-spiral",
      kind: "metric",
      name: "Height above Earth, first week",
      cases: ["baseline", "thrust.1", "thrust.2", "thrust.3"],
      stepS: 300,
      durationS: 7 * 86400,
      notes: "Each oscillation is one GTO revolution; the slow growth of the troughs and crests is the Q-law at work. Compare the thrust levels — the differences are already visible in week one.",
      quantities: { h: { of: "altitude", asset: "orbiter" } },
      expression: "h / 1000",
      unit: "km",
    },
    {
      id: "closing-on-the-moon",
      kind: "metric",
      name: "Distance to the Moon, encounter week",
      cases: ["baseline"],
      stepS: 600,
      startOffsetS: at(flown.captureUnixS) - 5 * 86400,
      durationS: 7 * 86400,
      notes: "The end of the long fall-in: the range collapses through the sphere of influence into the capture. The baseline case only; other cases meet the Moon on different days.",
      quantities: { r: { of: "moonRange", asset: "orbiter" } },
      expression: "r / 1000",
      unit: "km",
    },
    {
      id: "capture-week-speed",
      kind: "metric",
      name: "Speed through the capture",
      cases: ["baseline"],
      stepS: 600,
      startOffsetS: at(flown.captureUnixS) - 3 * 86400,
      durationS: 7 * 86400,
      notes: "Earth-centred speed during capture week. The slow drift before capture becomes the fast, tight motion of a lunar orbit.",
      quantities: { v: { of: "speed", asset: "orbiter" } },
      expression: "v / 1000",
      unit: "km/s",
    },
    {
      id: "mission-orbit-range",
      kind: "metric",
      name: "Lunar range in the mission orbit",
      cases: ["baseline"],
      stepS: 300,
      startOffsetS: at(flown.endUnixS) - 2 * 86400,
      durationS: 7 * 86400,
      notes: "Range from the Moon's centre across arrival week: the capture orbit's huge swings wind down to the tight 2,260–2,860 km oscillation of the mission orbit.",
      quantities: { r: { of: "moonRange", asset: "orbiter" } },
      expression: "(r - 1737.4e3) / 1000",
      unit: "km altitude",
    },
  ],
  view: {
    startOffsetS: 0,
    timeRate: 2000,
    playing: true,
    selectedId: "orbiter",
    follow: "orbiter",
    display: { moon: true, names: true, trails: true, downlinks: true, model: true, sensors: false },
  },
  activeCase: "baseline",
  "x-generatedBy": "tools/generate/make-lowthrust-moon-scenario.ts",
};

writeFileSync(new URL("../../examples/lowthrust-moon-spiral.json", import.meta.url), `${serializeMission(mission as never)}\n`);
console.log(`Wrote examples/lowthrust-moon-spiral.json in ${((performance.now() - t0) / 1000).toFixed(1)} s: spiral ${day(flown.handoffUnixS).toFixed(1)} d, capture ${day(flown.captureUnixS).toFixed(1)} d, arrived ${day(flown.endUnixS).toFixed(1)} d, dV ${Math.round(flown.deltaVMps)} m/s, propellant ${Math.round(flown.propellantKg)} kg`);
