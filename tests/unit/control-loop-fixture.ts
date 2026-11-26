// A small control loop for the unit tests: a target in a 30 000 km orbit, two followers a few tens
// of kilometres behind and ahead of it, a relay in geostationary orbit and two ground stations.
// Three command paths: each follower decides for itself, the relay decides, or the ground decides
// through the relay.
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import type { ControlLoopConfig } from "../../src/core/maneuvers/control-loop.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import type { GroundAsset, Mission, NumericalForceModel, OrbitalElements, SatelliteAsset } from "../../src/core/types.ts";

const deg = DEG_TO_RAD;
export const epochUnixS = Date.parse("2026-12-01T00:00:00Z") / 1000;
const forceModel: NumericalForceModel = {
  gravityDegree: 0, gravityOrder: 0, sunGravity: true, moonGravity: true, drag: false, solarRadiationPressure: false,
  massKg: 250, dragAreaM2: 0, dragCoefficient: 2.2, srpAreaM2: 0, reflectivityCoefficient: 1.8,
};
const targetOrbit: OrbitalElements = { semiMajorAxisM: 30_000_000, eccentricity: 0.001, inclinationRad: 20 * deg, raanRad: 40 * deg, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS };
const satellite = (id: string, name: string, color: string, orbit: OrbitalElements): SatelliteAsset => ({
  id, name, color, groupId: null, orbit, propagator: "numerical", forceModel, sensors: [],
});

const satellites: SatelliteAsset[] = [
  satellite("target", "Target", "#ff5c5c", targetOrbit),
  satellite("relay", "Relay", "#ffd166", { semiMajorAxisM: 42_164_000, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 60 * deg, epochUnixS }),
  satellite("follower-a", "Follower A", "#4ec9ff", { ...targetOrbit, meanAnomalyRad: -0.04 * deg }),
  satellite("follower-b", "Follower B", "#7ee081", { ...targetOrbit, meanAnomalyRad: 0.05 * deg, raanRad: targetOrbit.raanRad + 0.02 * deg }),
];
const station = (id: string, name: string, latDeg: number, lonDeg: number): GroundAsset => ({
  id, name, position: { latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM: 100, minimumElevationRad: 10 * deg },
});
const stations = [station("north", "North Station", 40, 10), station("south", "South Station", -30, 30)];

export const loop: ControlLoopConfig = {
  targetId: "target", followerIds: ["follower-a", "follower-b"], frameBody: "earth",
  durationS: 3 * 3600, stepS: 10, measurementIntervalS: 30, commandTimeoutS: 900,
  maxAccelerationMps2: 2e-3, maxClosingSpeedMps: 10, standoffM: 2_000, holdRangeM: 10_000,
  targetBurns: [],
  groundStationIds: stations.map(item => item.id),
  paths: [
    { id: "self", name: "Follower decides", sensorRangeM: 100_000, nodes: [{ at: "follower", processingS: 30, decides: true }] },
    { id: "relay", name: "Relay decides", nodes: [{ at: "relay", processingS: 10, decides: true }, { at: "follower" }] },
    { id: "ground", name: "Ground decides", nodes: [{ at: "relay" }, { at: "ground", processingS: 60, decides: true }, { at: "relay" }, { at: "follower" }] },
  ],
  pathId: "relay",
};

/** The loop as a scenario file would hold it, read back through the scenario parser. */
export function loopScenario(changes: Partial<ControlLoopConfig> = {}): Mission {
  const mission: Mission = { version: 1, name: "Control loop", epochUnixS, groups: [], satellites, stations, movers: [], controlLoop: { ...loop, ...changes } };
  return parseMission(serializeMission(mission));
}
