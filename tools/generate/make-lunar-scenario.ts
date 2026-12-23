// Regenerates examples/lunar-eclipse-relay.json: two lunar landers (one on the rim of Shackleton
// crater near the south pole, one in Schrödinger basin on the far side, which never sees Earth),
// two relays on elliptical Moon-centred orbits, the three Deep Space Network complexes, and an
// Earth night imager whose custom sensor contour maps moonlight. It is set on the total lunar
// eclipse of 3 March 2026, when the whole Moon passes through Earth's shadow.
//   node tools/generate/make-lunar-scenario.ts
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { moonFixedVectorToEci, moonPoleEci, selenographicToMoonFixed } from "../../src/core/environment/moon-orientation.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { elementsFromState } from "../../src/core/propagation/orbit.ts";
import { createDefaultConstellationNetwork, serializeMission } from "../../src/core/scenario/mission.ts";
import type { Sensor, Vector3 } from "../../src/core/types.ts";

const deg = DEG_TO_RAD;
const epochUnixS = Date.parse("2026-03-03T00:00:00Z") / 1000;
const durationS = 86400;

const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const scale = (a: Vector3, k: number): Vector3 => [a[0] * k, a[1] * k, a[2] * k];
const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vector3, b: Vector3): Vector3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vector3): Vector3 => scale(a, 1 / Math.hypot(...a));

// Sanity check: the near side (selenographic 0°, 0°) faces Earth to within the libration.
const nearSide = moonFixedVectorToEci([1, 0, 0], epochUnixS);
const towardEarth = unit(scale(moonPositionEciM(epochUnixS), -1));
const nearSideOffDeg = Math.acos(dot(nearSide, towardEarth)) / deg;
if (nearSideOffDeg > 10) throw new Error(`lunar orientation is off: the near side points ${nearSideOffDeg.toFixed(1)}° from Earth`);

// Each lander is a MOON_FIXED table: two rows at the same Moon-fixed position, so it turns with the
// Moon and stays put on the surface for as long as the clock runs, in either direction.
function surfaceTable(latitudeDeg: number, longitudeDeg: number, heightM: number): number[][] {
  const position = selenographicToMoonFixed(latitudeDeg * deg, longitudeDeg * deg, heightM, MOON_RADIUS_M).map(value => Math.round(value * 10) / 10);
  return [[0, ...position], [60, ...position]];
}
// Shackleton's rim (89.67°S, 129.8°E), 1.5 km above the mean radius: near the pole, where the Sun
// skims the horizon and, this week, Earth stays just above it.
const shackleton = { latitudeDeg: -89.67, longitudeDeg: 129.8, heightM: 1500 };
// Schrödinger basin (75°S, 132.4°E), 42° beyond the eastern limb: Earth never rises there.
const schrodinger = { latitudeDeg: -75, longitudeDeg: 132.4, heightM: 100 };

// The relays: an elliptical lunar frozen orbit (880 km × 8,730 km altitude, 13.2 h), apolune over
// the south pole so a relay hangs over the southern far side for hours at a time. The orbit plane
// holds the lunar pole and faces Earth, so neither relay ever passes behind the Moon as seen from
// Earth. Relay B trails half an orbit behind relay A, so one of the two is always high in the south.
const periluneM = MOON_RADIUS_M + 880e3;
const apoluneM = MOON_RADIUS_M + 8730e3;
const semiMajorAxisM = (periluneM + apoluneM) / 2;
const northPole = moonPoleEci(epochUnixS);
const southPole = scale(northPole, -1);
const earthFromMoon = unit(scale(moonPositionEciM(epochUnixS), -1));
const planeNormal = unit(sub(earthFromMoon, scale(northPole, dot(earthFromMoon, northPole))));
const apoluneSpeed = Math.sqrt(MOON_GM_M3_S2 * (2 / apoluneM - 1 / semiMajorAxisM));
const relayOrbit = (meanAnomalyRad: number) => {
  const atApolune = elementsFromState({
    frame: "ECI", timeUnixS: epochUnixS,
    positionM: scale(southPole, apoluneM),
    velocityMps: scale(unit(cross(planeNormal, southPole)), apoluneSpeed),
  }, MOON_GM_M3_S2);
  return { ...atApolune, meanAnomalyRad };
};
const relayForceModel = {
  gravityDegree: 0, gravityOrder: 0, sunGravity: true, moonGravity: true, drag: false, solarRadiationPressure: true,
  massKg: 650, dragAreaM2: 0, dragCoefficient: 2.2, srpAreaM2: 8, reflectivityCoefficient: 1.4,
};

// The night imager: a day–night-band radiometer in an 830 km sun-synchronous orbit crossing the
// equator northbound at 01:30 local time, so it sees the night side on every ascending pass.
const sunEci = sunPositionEciM(epochUnixS);
const sunRightAscension = Math.atan2(sunEci[1], sunEci[0]);
const ascendingNodeLocalHour = 1.5;
const imagerRaan = ((sunRightAscension + (ascendingNodeLocalHour - 12) * 15 * deg) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
const imagerSemiMajorAxisM = 6378137 + 830e3;
// Sun-synchronous inclination: cos i = −(2/3)·(a/Re)²·ω_s / (n·J2), with ω_s one turn a year.
const n = Math.sqrt(3.986004418e14 / imagerSemiMajorAxisM ** 3);
const imagerInclination = Math.acos(-((2 / 3) * (imagerSemiMajorAxisM / 6378137) ** 2 * (2 * Math.PI / (365.2422 * 86400))) / (n * 1.08262668e-3));

// Moonlight on the ground, as a percentage of what an overhead full Moon gives: zero while the
// Sun is less than 12° below the horizon (daylight and nautical twilight swamp it), otherwise the
// lit fraction of the Moon's disc times the sine of the Moon's elevation. The same formula is the
// sensor's access gate: it images a point only where the scene has at least half of full moonlight.
const moonlightExpression = "sunElevationDeg < -12 && moonElevationDeg > 0 ? 100 * moonIllumination * sind(moonElevationDeg) : 0";
const dayNightBand = {
  id: "lantern-dnb", name: "Day–night band",
  geometry: { shape: "cone", halfAngleRad: 52 * deg },
  pointing: { mode: "nadir" },
  constraints: {
    minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 15 * deg, innerCutoutHalfAngleRad: 0,
    expressionGate: { minValue: 50, maxValue: 100 },
  },
  advanced: {
    maskByPointing: true, renderMode: "mesh",
    gsd: { enabled: false, usePixelParams: false, wavelengthNm: 700, focalLengthMm: 0, mirrorDiameterMm: 0, sensorWidthMm: 0, pixelCountX: 0, resolutionDeg: 1, colorScale: "viridis", minGsd: 0, maxGsd: 1000, steps: 8 },
    rf: { enabled: false, frequencyMHz: 8400, targetSnrDb: 10, rxGainDbi: 0, noiseFigureDb: 2, bandwidthMHz: 10, dataRateMbps: 10, totalLossesDb: 2, atmospheric: false, rain: false, ionospheric: false, resolutionDeg: 1, colorScale: "rdylgn", minEirpDbm: 0, maxEirpDbm: 0, steps: 8 },
    custom: {
      enabled: true, expression: moonlightExpression,
      example: "Moonlight on the ground, % of an overhead full Moon (0 in daylight and twilight)",
      resolutionDeg: 0.75, colorScale: "plasma", minValue: 0, maxValue: 100, steps: 10,
    },
  },
  "x-instrument": "VIIRS-class day–night band: images by moonlight",
} as unknown as Sensor;

// Each relay keeps a narrow cone locked on the far-side lander: its link antenna, drawn as a beam.
const relayAntenna = (id: string): Sensor => ({
  id, name: "Proximity link antenna",
  geometry: { shape: "cone", halfAngleRad: 1.5 * deg },
  pointing: { mode: "track", targetId: "schrodinger" },
  constraints: { minimumRangeM: 0, maximumRangeM: 15_000_000, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 },
});

const network = (overrides: Partial<ReturnType<typeof createDefaultConstellationNetwork>>) => ({ ...createDefaultConstellationNetwork(), ...overrides });
const station = (id: string, name: string, latDeg: number, lonDeg: number, heightM: number, role: string, minimumElevationDeg = 10) => ({
  id, name, role, position: { latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM, minimumElevationRad: minimumElevationDeg * deg },
});
const dsn = ["goldstone", "madrid", "canberra"] as const;
const fleet = (id: string, name: string, latDeg: number, lonDeg: number, endLatDeg: number, endLonDeg: number) => ({
  id, name, type: "ship" as const, color: "#ffe28a", loop: false, startUnixS: epochUnixS, role: "Night imaging target",
  waypoints: [
    { timeS: 0, latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM: 0 },
    { timeS: durationS, latitudeRad: endLatDeg * deg, longitudeRad: endLonDeg * deg, heightM: 0 },
  ],
});
const routeTo = (from: string) => Object.fromEntries(dsn.map(id => [id, { of: "routeLatency" as const, from, to: id }]));

// Eclipse contacts (NASA eclipse bulletin, 3 March 2026): penumbral 08:44, partial 09:50,
// total 11:04–12:03, partial ends 13:17, penumbral ends 14:23 UTC.
const at = (hhmm: string): number => (Date.parse(`2026-03-03T${hhmm}:00Z`) - epochUnixS * 1000) / 1000;

const lander = (id: string, name: string, site: typeof shackleton, role: string, notes: string, xSite: string) => ({
  id, name, color: id === "shackleton" ? "#ffd166" : "#ff9f43", groupId: "surface", sensors: [], role, notes,
  shape: { kind: "box" as const, lengthM: 4, diameterM: 3, axis: "radial" as const },
  ephemeris: { frame: "MOON_FIXED" as const, epochUnixS, points: surfaceTable(site.latitudeDeg, site.longitudeDeg, site.heightM) },
  "x-site": { name: xSite, selenographicLatDeg: site.latitudeDeg, selenographicLonDeg: site.longitudeDeg, heightAboveMeanRadiusM: site.heightM },
});

const mission = {
  $schema: "../schema/scenario.schema.json",
  version: 1 as const,
  name: "Lunar eclipse relay",
  epochUnixS,
  "x-generatedBy": "tools/generate/make-lunar-scenario.ts",
  study: {
    summary: "On 3 March 2026 the full Moon passes through Earth's shadow. A lander on the rim of Shackleton crater, near the lunar south pole, loses the Sun for nearly three hours. A second lander, in Schrödinger basin on the far side, is deep in its two-week night and never sees Earth at all: everything it sends goes through one of two relays on elliptical orbits that hang over the lunar south, then on to whichever Deep Space Network complex has the Moon up. On Earth, a night imager uses the same full Moon as its light source. Its sensor draws a custom contour of moonlight on the ground and only images where there is enough of it.",
    objective: "Show how long the eclipse darkens the near-side lander and the relays, how much of the day the relays connect the far-side lander to Earth, and where full moonlight lets a day–night band image the night side.",
    questions: [
      "How long is the Shackleton lander in Earth's shadow, and when?",
      "What fraction of the day can each lander reach a DSN complex, with and without the relays?",
      "How many relays can the far-side lander see at once?",
      "How often can the night imager see three fishing fleets by moonlight, and how much does the moonlight threshold matter?",
    ],
    assumptions: [
      "Landers are fixed to the Moon (frame MOON_FIXED), which turns by the IAU orientation model. The Moon is a sphere of mean radius.",
      "Relays fly a numerical orbit about the Moon with Earth and Sun gravity and solar radiation pressure. The Moon itself is a point mass.",
      "DSN complexes see a lander or relay above 10° elevation. Links are geometric: line of sight past Earth and Moon, with no link budget.",
      "Moonlight on the ground is the Moon's lit fraction times the sine of its elevation, as a share of an overhead full Moon, and only counts once the Sun is 12° below the horizon.",
    ],
    limitations: [
      "The moonlight formula reads the Moon's phase, not Earth's shadow on it: during totality it still reports a full Moon's light, where the real scene goes dark.",
      "No lunar terrain: crater rims and Schrödinger's 2.5 km ring of peaks would block some of the low views counted here.",
      "Without the Moon's own gravity field the relay orbits are not truly frozen; over one day the drift is small.",
    ],
    references: [
      { title: "NASA eclipse bulletin: total lunar eclipse of 2026 March 03", url: "https://eclipse.gsfc.nasa.gov/LEplot/LEplot2001/LE2026Mar03T.pdf" },
      { title: "IAU WGCCRE report on cartographic coordinates and rotational elements (2015)", url: "https://doi.org/10.1007/s10569-017-9805-5" },
    ],
    tags: ["cislunar", "Moon", "eclipse", "relay", "custom sensor", "network"],
    durationS,
  },
  groups: [
    {
      id: "surface", name: "Lunar surface", color: "#ffd166", role: "Landers",
      network: network({
        linksEnabled: true, linkColor: "#ffd166", downlinkColor: "#ffd166", maximumRangeM: 15_000_000, maxIslPerSatellite: 0, maxCrossLinks: 0, maxDownlinks: 1,
        linkType: "rf", linkCapacityGbps: 0.002, role: "Surface terminals: X-band direct to Earth, S-band to the relays",
        interConstellationLinks: [{ targetGroupId: "relays", maxLinks: 4, capacityGbps: 0.01, maximumRangeM: 15_000_000 }],
      }),
    },
    {
      id: "relays", name: "Lunar relays", color: "#7fdbff", role: "Relay pair", centralBody: "moon" as const,
      network: network({
        linkColor: "#7fdbff", downlinkColor: "#4ec9ff", maximumRangeM: 25_000_000, maxIslPerSatellite: 1, maxCrossLinks: 1, maxDownlinks: 1,
        linkType: "rf", linkCapacityGbps: 0.05, role: "Relay: Ka-band trunk to the DSN",
      }),
    },
  ],
  satellites: [
    lander("shackleton", "Shackleton lander", shackleton, "Near-pole lander",
      "On the rim of Shackleton crater (89.67°S, 129.8°E), 1.5 km above the mean radius, held there by a Moon-fixed ephemeris (frame MOON_FIXED) that turns with the Moon. Earth stays just above its horizon this week.",
      "Shackleton crater rim"),
    lander("schrodinger", "Schrödinger lander", schrodinger, "Far-side lander",
      "On the floor of Schrödinger basin (75°S, 132.4°E) on the far side, 100 m above the mean radius. Earth never rises here, and at full Moon it is the middle of the lunar night.",
      "Schrödinger basin"),
    ...(["a", "b"] as const).map((letter, index) => ({
      id: `relay-${letter}`, name: `Relay ${letter.toUpperCase()}`, color: index === 0 ? "#7fdbff" : "#b39ddb", groupId: "relays",
      role: index === 0 ? "Relay, at apolune over the south pole at the epoch" : "Relay, half an orbit behind",
      orbit: relayOrbit(index === 0 ? Math.PI : 0),
      propagator: "numerical" as const, centralBody: "moon" as const, forceModel: relayForceModel,
      shape: { kind: "cylinder" as const, lengthM: 3, diameterM: 2.2 },
      sensors: [relayAntenna(`relay-${letter}-antenna`)],
    })),
    {
      id: "lantern", name: "Lantern night imager", color: "#ff79c6", groupId: null,
      role: "Earth night imager",
      notes: "Sun-synchronous, 830 km, ascending node at 01:30 local time. Select it to see the moonlight contour under its sensor.",
      orbit: { semiMajorAxisM: imagerSemiMajorAxisM, eccentricity: 0.0001, inclinationRad: imagerInclination, raanRad: imagerRaan, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS },
      propagator: "j2" as const,
      sensors: [dayNightBand],
    },
  ],
  stations: [
    station("goldstone", "Goldstone DSCC", 35.4267, -116.89, 1000, "Deep Space Network"),
    station("madrid", "Madrid DSCC", 40.4314, -4.2481, 830, "Deep Space Network"),
    station("canberra", "Canberra DSCC", -35.4014, 148.9817, 690, "Deep Space Network"),
  ],
  // The night imager's targets: fishing fleets, whose deck lights a day–night band picks out at
  // night. As movers they stay out of the lunar network, whose links reach only 15,000–25,000 km.
  movers: [
    fleet("squid-fleet", "Squid fleet, Sea of Japan", 39.4, 133.6, 39.9, 134.5),
    fleet("crab-fleet", "Crab fleet, Bering Sea", 57.0, -170.4, 57.4, -169.2),
    fleet("trawlers", "Trawlers, Barents Sea", 71.2, 24.0, 71.6, 26.5),
  ],
  events: [
    { timeOffsetS: at("08:44"), label: "Penumbral eclipse begins" },
    { timeOffsetS: at("09:50"), label: "Partial eclipse begins", notes: "The Moon enters the umbra" },
    { timeOffsetS: at("11:04"), label: "Totality begins", assetId: "shackleton" },
    { timeOffsetS: at("11:33"), label: "Greatest eclipse", assetId: "shackleton" },
    { timeOffsetS: at("12:03"), label: "Totality ends", assetId: "shackleton" },
    { timeOffsetS: at("13:17"), label: "Partial eclipse ends" },
    { timeOffsetS: at("14:23"), label: "Penumbral eclipse ends" },
  ],
  cases: [
    { id: "relays", name: "With relays", description: "Both landers can link through either relay; Shackleton can also go straight to Earth." },
    { id: "direct", name: "No relays", description: "The relays are switched off: each lander has only its own direct-to-Earth link.", set: { "groups[relays].network.linksEnabled": false, "groups[surface].network.interConstellationLinks": [] } },
    {
      id: "gate", name: "Imager moonlight threshold",
      description: "The night imager's access gate at 25%, 50% and 75% of an overhead full Moon's light.",
      sweep: { path: "satellites[lantern].sensors[lantern-dnb].constraints.expressionGate.minValue", values: [25, 50, 75] },
    },
  ],
  activeCase: "relays",
  analyses: [
    {
      id: "shackleton-sunlight", kind: "metric" as const, name: "Sunlight on the Shackleton lander", cases: ["relays"], stepS: 60,
      notes: "Lit fraction of the solar disc at the lander, counting Earth's and the Moon's shadows. The condition is less than half the disc.",
      quantities: { lit: { of: "sunlit" as const, asset: "shackleton" } },
      expression: "lit * 100", unit: "%", condition: "lit < 0.5",
    },
    {
      id: "relay-sunlight", kind: "metric" as const, name: "Both relays in sunlight", cases: ["relays"], stepS: 60,
      notes: "The smaller of the two relays' lit fractions: the eclipse darkens both, a little after the Moon's surface.",
      quantities: { a: { of: "sunlit" as const, asset: "relay-a" }, b: { of: "sunlit" as const, asset: "relay-b" } },
      expression: "min(a, b) * 100", unit: "%", condition: "min(a, b) > 0.99",
    },
    {
      id: "shackleton-link", kind: "metric" as const, name: "Shackleton reaches the DSN", cases: ["relays", "direct"], stepS: 120,
      notes: "Fastest route through the live network to any DSN complex, Earth and Moon blocking included. The value is the one-way latency.",
      quantities: routeTo("shackleton"),
      expression: "min(goldstone, madrid, canberra) * 1000", unit: "ms",
      condition: "isFinite(min(goldstone, madrid, canberra))",
    },
    {
      id: "schrodinger-link", kind: "metric" as const, name: "Schrödinger reaches the DSN", cases: ["relays", "direct"], stepS: 120,
      notes: "As above, for the far-side lander: without the relays it has no route at all.",
      quantities: routeTo("schrodinger"),
      expression: "min(goldstone, madrid, canberra) * 1000", unit: "ms",
      condition: "isFinite(min(goldstone, madrid, canberra))",
    },
    {
      id: "relays-in-view", kind: "metric" as const, name: "Relays in view of Schrödinger", cases: ["relays"], stepS: 120,
      notes: "How many of the two relays have a clear line of sight to the far-side lander. The condition is both at once.",
      quantities: { a: { of: "lineOfSight" as const, from: "schrodinger", to: "relay-a" }, b: { of: "lineOfSight" as const, from: "schrodinger", to: "relay-b" } },
      expression: "a + b", unit: "relays", condition: "a + b > 1.5",
    },
    {
      id: "earth-above-landers", kind: "metric" as const, name: "Earth above each lander's horizon", cases: ["relays"], stepS: 300,
      notes: "The value is 1 for Shackleton and 2 for Schrödinger, summed, when each has a line of sight to Earth's centre. Expect 1 all day: Earth hangs just above Shackleton's horizon this week and never rises at Schrödinger.",
      quantities: { near: { of: "lineOfSight" as const, from: "shackleton", to: "earth" }, far: { of: "lineOfSight" as const, from: "schrodinger", to: "earth" } },
      expression: "near + 2 * far", unit: "", condition: "far > 0.5",
    },
    {
      id: "relay-altitude", kind: "metric" as const, name: "Relay A height above the Moon", cases: ["relays"], stepS: 300,
      quantities: { r: { of: "moonRange" as const, asset: "relay-a" } },
      expression: "(r - 1737.4e3) / 1000", unit: "km",
    },
    {
      id: "moonlit-imaging", kind: "sensorContacts" as const, name: "Moonlit imaging of the targets", cases: ["gate.1", "gate.2", "gate.3"], stepS: 30,
      notes: "Windows in which the day–night band sees each target with enough moonlight: the custom expression is the sensor's access gate.",
      observerIds: ["lantern"], targetIds: ["squid-fleet", "crab-fleet", "trawlers"],
    },
    {
      id: "moonlit-coverage", kind: "coverage" as const, name: "Moonlit coverage, 30°N–75°N", cases: ["relays"], stepS: 60,
      latitudeMinRad: 30 * deg, latitudeMaxRad: 75 * deg, longitudeMinRad: -180 * deg, longitudeMaxRad: 180 * deg, gridStepRad: 3 * deg,
      useSensors: true, sweep: true,
      notes: "Northern mid and high latitudes imaged by moonlight over the day, sweeping the footprint between steps.",
    },
  ],
  view: {
    startOffsetS: at("11:36"), timeRate: 60, playing: false, selectedId: "lantern", follow: "lantern",
    display: { moon: true, names: true, sensors: true, trails: true, isl: true, downlinks: true, route: true },
  },
};

writeFileSync(new URL("../../examples/lunar-eclipse-relay.json", import.meta.url), `${serializeMission(mission as never)}\n`);
console.log(`Wrote examples/lunar-eclipse-relay.json: near side ${nearSideOffDeg.toFixed(1)}° off Earth, relay period ${(2 * Math.PI * Math.sqrt(semiMajorAxisM ** 3 / MOON_GM_M3_S2) / 3600).toFixed(2)} h, imager inclination ${(imagerInclination / deg).toFixed(2)}°`);
