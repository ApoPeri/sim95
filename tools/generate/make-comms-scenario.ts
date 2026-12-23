// Regenerates examples/multi-source-comms.json: five data sources (a ship, an airliner, a UAV,
// a remote sensor site and a stratospheric balloon flown from an ephemeris table) that must
// reach either of two operations centres through a LEO mesh and, in one case, GEO relays.
//   node tools/generate/make-comms-scenario.ts            route-based formula analyses (the default)
//   node tools/generate/make-comms-scenario.ts --pairs    one network analysis per source–sink pair
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { generateWalker } from "../../src/core/propagation/constellations.ts";
import { earthRotationAngle } from "../../src/core/frames/frames.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { createDefaultConstellationNetwork, serializeMission } from "../../src/core/scenario/mission.ts";

const pairsOnly = process.argv.includes("--pairs");
const epochUnixS = Date.parse("2026-09-15T00:00:00Z") / 1000;
const deg = DEG_TO_RAD;

// Relays: a 24-satellite LEO mesh with optical crosslinks, and three GEO relays.
const mesh = generateWalker({ id: "mesh", name: "Mesh", color: "#4ec9ff", pattern: "delta", total: 24, planes: 4, phasing: 1, altitudeM: 1_000_000, inclinationRad: 53 * deg, raanRad: 0, epochUnixS });
const geoRadiusM = 42_164_000;
const geo = [-60, 0, 120].map((longitudeDeg, index) => ({
  id: `geo-${index + 1}`, name: `GEO relay ${longitudeDeg}°`, color: "#c792ea", groupId: "geo", sensors: [],
  propagator: "twoBody" as const,
  // Circular and equatorial, placed over its longitude at the epoch; two-body, so it drifts slowly.
  orbit: { semiMajorAxisM: geoRadiusM, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: ((longitudeDeg * deg + earthRotationAngle(epochUnixS)) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI), epochUnixS },
  "x-slot": `${longitudeDeg}°`,
}));

// The balloon: an Earth-fixed track drifting east at 32 km over the South Atlantic for two days.
const balloonPoints: number[][] = [];
for (let t = 0; t <= 2 * 86400; t += 600) {
  const latitudeRad = (-40 + 2.5 * Math.sin(t / 86400 * Math.PI)) * deg;
  const longitudeRad = (-45 + 18 * t / 86400) * deg;
  balloonPoints.push([t, ...geodeticToEcef({ latitudeRad, longitudeRad, heightM: 32_000 }).map(value => Math.round(value))]);
}

const network = (overrides: Partial<ReturnType<typeof createDefaultConstellationNetwork>>) => ({ ...createDefaultConstellationNetwork(), ...overrides });
const station = (id: string, name: string, latDeg: number, lonDeg: number, role: string) => ({
  id, name, role, position: { latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM: 0, minimumElevationRad: 10 * deg },
});
const leg = (timeS: number, latDeg: number, lonDeg: number, heightM = 0) => ({ timeS, latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM });

const sources = ["ship", "airliner", "uav", "sensor-site", "balloon"] as const;
const sinks = ["ops-east", "ops-europe"] as const;
const sourceNames: Record<string, string> = { ship: "Research ship", airliner: "Airliner", uav: "Pacific UAV", "sensor-site": "Arctic sensor", balloon: "Balloon" };

const pairAnalyses = sources.flatMap(source => sinks.map(sink => ({ id: `${source}-to-${sink}`, kind: "network" as const, fromId: source, toId: sink, stepS: 120 })));
// One formula per source: the latency to whichever sink is nearer (Infinity when neither is reachable).
const routeQuantities = (source: string) => Object.fromEntries(sinks.map(sink => [sink.replace("-", "_"), { of: "routeLatency" as const, from: source, to: sink }]));
const formulaAnalyses = [
  ...sources.map(source => ({
    id: `${source}-delivery`, kind: "metric" as const, name: `${sourceNames[source]} reaches an ops centre`, stepS: 120,
    quantities: routeQuantities(source),
    expression: "min(ops_east, ops_europe) * 1000", unit: "ms",
    condition: "isFinite(min(ops_east, ops_europe))",
  })),
  {
    id: "all-sources", kind: "metric" as const, name: "Every source delivering at once", stepS: 120,
    notes: "Holds when each of the five sources has a route to at least one operations centre. The value is the worst source's latency to its nearer centre.",
    quantities: Object.fromEntries(sources.flatMap(source => sinks.map(sink => [`${source.replace("-", "_")}_${sink.replace("-", "_")}`, { of: "routeLatency" as const, from: source, to: sink }]))),
    expression: `max(${sources.map(source => `min(${sinks.map(sink => `${source.replace("-", "_")}_${sink.replace("-", "_")}`).join(", ")})`).join(", ")}) * 1000`,
    unit: "ms",
    condition: sources.map(source => `isFinite(min(${sinks.map(sink => `${source.replace("-", "_")}_${sink.replace("-", "_")}`).join(", ")}))`).join(" && "),
  },
  {
    id: "uav-hops", kind: "metric" as const, name: "UAV route length", stepS: 120,
    quantities: { hops: { of: "routeHops" as const, from: "uav", to: "ops-east" } },
    expression: "hops", condition: "hops <= 4",
  },
];

const mission = {
  $schema: "../schema/scenario.schema.json",
  version: 1 as const,
  name: "Multi-source comms",
  epochUnixS,
  "x-generatedBy": "tools/generate/make-comms-scenario.ts",
  study: {
    summary: "Five data sources spread across the Atlantic, Pacific and Arctic must deliver to either of two operations centres, in Maryland and Germany. Traffic crosses a 24-satellite LEO mesh with optical crosslinks; one case adds three GEO relays linked to the mesh.",
    objective: "Decide whether the GEO relays are needed for every source to deliver continuously.",
    questions: ["What fraction of the day can each source reach an operations centre?", "How often are all five delivering at once?", "What latency does each source see to its nearer centre?"],
    assumptions: [
      "Links form on geometry: crosslinks up to 5,000 km, ground and mobile links above 10° elevation, Earth and Moon blocking.",
      "Each source uses whichever centre it can reach with the lowest latency; latency is light time plus a fixed per-hop delay.",
    ],
    limitations: ["No capacity, queuing or scheduling: a route counts if it exists.", "GEO relay positions are fixed orbits set at the epoch, not station-kept slots."],
    tags: ["networking", "relay", "multi-source", "ephemeris"],
    durationS: 86400,
  },
  groups: [
    { ...mesh.group, role: "Relay mesh", network: network({ maximumRangeM: 5_000_000, maxIslPerSatellite: 4, downlinkMinimumElevationRad: 10 * deg, interConstellationLinks: [{ targetGroupId: "geo", maxLinks: 1, capacityGbps: 1, maximumRangeM: 45_000_000 }] }) },
    { id: "geo", name: "GEO relays", color: "#c792ea", role: "Wide-area relays", network: network({ linksEnabled: false, linkColor: "#c792ea", maximumRangeM: 42_000_000, maxIslPerSatellite: 0, downlinkMinimumElevationRad: 10 * deg }) },
    { id: "balloon-net", name: "Balloon", color: "#ffd166", role: "Balloon radio", network: network({ maximumRangeM: 3_000_000, downlinksEnabled: false, interConstellationLinks: [{ targetGroupId: "mesh", maxLinks: 2, capacityGbps: 0.1, maximumRangeM: 3_000_000 }] }) },
  ],
  satellites: [
    ...mesh.satellites.map(satellite => ({ ...satellite, propagator: "j2" as const })),
    ...geo,
    { id: "balloon", name: "Balloon", color: "#ffd166", groupId: "balloon-net", sensors: [], role: "Source: stratospheric balloon",
      notes: "Flown from an Earth-fixed ephemeris table: 32 km up, drifting east over the South Atlantic.",
      ephemeris: { frame: "ECEF" as const, epochUnixS, points: balloonPoints } },
  ],
  stations: [
    station("ops-east", "Ops centre, Maryland", 38.99, -76.85, "Sink: operations centre"),
    station("ops-europe", "Ops centre, Germany", 49.87, 8.65, "Sink: operations centre"),
    station("sensor-site", "Arctic sensor", 74.7, -56.0, "Source: remote sensor site"),
  ],
  movers: [
    { id: "ship", name: "Research ship", type: "ship" as const, color: "#7ee787", loop: false, startUnixS: epochUnixS, role: "Source: research vessel",
      waypoints: [leg(0, 45, -35), leg(86400, 46, -30)] },
    { id: "airliner", name: "Airliner", type: "aircraft" as const, color: "#ff8c42", loop: true, startUnixS: epochUnixS, role: "Source: transatlantic flight",
      waypoints: [leg(0, 40.64, -73.78, 11_000), leg(25_200, 51.47, -0.45, 11_000), leg(32_400, 51.47, -0.45, 11_000), leg(57_600, 40.64, -73.78, 11_000), leg(64_800, 40.64, -73.78, 11_000)] },
    { id: "uav", name: "Pacific UAV", type: "uav" as const, color: "#ff6b9d", loop: true, startUnixS: epochUnixS, role: "Source: survey UAV",
      waypoints: [leg(0, 20, -165, 6000), leg(14_400, 20, -150, 6000), leg(28_800, 25, -150, 6000), leg(43_200, 25, -165, 6000), leg(57_600, 20, -165, 6000)] },
  ],
  cases: [
    { id: "mesh", name: "LEO mesh only" },
    { id: "geo", name: "Mesh + GEO relays", description: "The three GEO relays link to the mesh and to every ground and mobile node in view.", set: { "groups[geo].network.linksEnabled": true } },
    {
      id: "geo-arctic", name: "GEO + 3° Arctic mask",
      description: "As Mesh + GEO, with the Arctic site's antenna and the GEO relays allowed down to 3° elevation. From 74.7°N the 60°W relay sits at about 6.7°, below the usual 10° mask.",
      set: { "groups[geo].network.linksEnabled": true, "groups[geo].network.downlinkMinimumElevationRad": 3 * deg, "stations[sensor-site].position.minimumElevationRad": 3 * deg },
    },
  ],
  activeCase: "mesh",
  analyses: pairsOnly ? pairAnalyses : formulaAnalyses,
  events: [{ timeOffsetS: 25_200, label: "Airliner lands in London", assetId: "airliner" }, { timeOffsetS: 57_600, label: "Airliner back in New York", assetId: "airliner" }],
  view: { timeRate: 60, display: { isl: true, downlinks: true, moverLinks: true, route: true, names: true } },
};

const out = new URL(`../../examples/${pairsOnly ? "multi-source-comms-pairs" : "multi-source-comms"}.json`, import.meta.url);
writeFileSync(out, `${serializeMission(mission as never)}\n`);
console.log(`Wrote ${out.pathname}: ${mission.satellites.length} satellites, ${mission.analyses.length} analyses`);
