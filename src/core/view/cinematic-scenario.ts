import { CinematicScriptError, parseCinematicScript, type CinematicScript, type ScenarioSpec, type SensorSpec } from "./cinematic-script.ts";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { generateWalker } from "../propagation/constellations.ts";
import { createDefaultConstellationNetwork, validateMission } from "../scenario/mission.ts";
import { tleToOrbitalElements } from "../propagation/sgp4.ts";
import type { ConstellationGroup, Mission, SatelliteAsset, Sensor } from "../types.ts";

function toSensor(spec: SensorSpec, id: string, name: string): Sensor {
  const geometry: Sensor["geometry"] = spec.shape === "rectangular"
    ? { shape: "rectangular", alongTrackHalfAngleRad: spec.halfAngleDeg * DEG_TO_RAD, crossTrackHalfAngleRad: (spec.crossHalfAngleDeg ?? spec.halfAngleDeg) * DEG_TO_RAD }
    : { shape: "cone", halfAngleRad: spec.halfAngleDeg * DEG_TO_RAD };
  const pointing: Sensor["pointing"] = typeof spec.pointing === "string" ? { mode: spec.pointing }
    : "track" in spec.pointing ? { mode: "track", targetId: spec.pointing.track }
    : { mode: "custom", offNadirRad: spec.pointing.offNadirDeg * DEG_TO_RAD, azimuthRad: spec.pointing.azimuthDeg * DEG_TO_RAD };
  return {
    id: spec.id ?? id, name: spec.name ?? name, geometry, pointing,
    constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: spec.minElevationDeg * DEG_TO_RAD, innerCutoutHalfAngleRad: 0 },
  };
}

export function cinematicObjectIds(mission: Mission): ReadonlySet<string> {
  return new Set([...mission.satellites.map(asset => asset.id), ...mission.stations.map(asset => asset.id), ...(mission.movers ?? []).map(asset => asset.id), ...mission.groups.map(group => group.id)]);
}

export function buildCinematicMission(scenario: ScenarioSpec): Mission {
  const epochUnixS = Date.parse(scenario.epoch) / 1000;
  const groups: ConstellationGroup[] = [];
  const satellites: SatelliteAsset[] = [];
  scenario.constellations.forEach((spec, index) => {
    const path = `$.scenario.constellations[${index}]`;
    const name = spec.name ?? spec.id;
    const network = { ...createDefaultConstellationNetwork(), linksEnabled: spec.links.enabled, maximumRangeM: spec.links.maxRangeKm * 1000, maxIslPerSatellite: spec.links.maxPerSatellite, topology: spec.links.topology };
    if (!spec.walker) {
      groups.push({ id: spec.id, name, color: spec.color, network });
      return;
    }
    try {
      const walker = generateWalker({
        id: spec.id, name, color: spec.color, pattern: spec.walker.pattern, total: spec.walker.total, planes: spec.walker.planes, phasing: spec.walker.phasing,
        altitudeM: spec.walker.altitudeKm * 1000, inclinationRad: spec.walker.inclinationDeg * DEG_TO_RAD, raanRad: spec.walker.raanDeg * DEG_TO_RAD, epochUnixS,
      });
      groups.push({ ...walker.group, network });
      const sensor = spec.sensor;
      satellites.push(...walker.satellites.map(asset => sensor ? { ...asset, sensors: [toSensor(sensor, `${asset.id}-sensor`, "Sensor")] } : asset));
    } catch (error) {
      throw new CinematicScriptError(`${path}.walker`, error instanceof Error ? error.message : String(error));
    }
  });
  const groupIds = new Set(groups.map(group => group.id));
  scenario.satellites.forEach((spec, index) => {
    const path = `$.scenario.satellites[${index}]`;
    if (spec.constellation !== undefined && !groupIds.has(spec.constellation)) throw new CinematicScriptError(`${path}.constellation`, `unknown constellation "${spec.constellation}"`);
    const group = groups.find(item => item.id === spec.constellation);
    let orbit;
    try {
      orbit = spec.tle ? tleToOrbitalElements({ line1: spec.tle[0], line2: spec.tle[1] }) : {
        semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + spec.orbit!.altitudeKm * 1000, eccentricity: spec.orbit!.eccentricity,
        inclinationRad: spec.orbit!.inclinationDeg * DEG_TO_RAD, raanRad: spec.orbit!.raanDeg * DEG_TO_RAD,
        argumentOfPeriapsisRad: spec.orbit!.argumentOfPerigeeDeg * DEG_TO_RAD, meanAnomalyRad: spec.orbit!.meanAnomalyDeg * DEG_TO_RAD, epochUnixS,
      };
    } catch (error) {
      throw new CinematicScriptError(`${path}.tle`, error instanceof Error ? error.message : String(error));
    }
    satellites.push({
      id: spec.id, name: spec.name ?? spec.id, color: spec.color ?? group?.color ?? "#00ffff", groupId: spec.constellation ?? null, orbit, propagator: spec.propagator,
      ...(spec.tle ? { tle: { line1: spec.tle[0], line2: spec.tle[1] } } : {}),
      sensors: spec.sensors.map((sensor, sensorIndex) => toSensor(sensor, `${spec.id}-sensor-${sensorIndex + 1}`, `Sensor ${sensorIndex + 1}`)),
    });
  });
  const mission: Mission = {
    version: 1, name: scenario.name, epochUnixS, groups, satellites,
    stations: scenario.groundStations.map(spec => ({ id: spec.id, name: spec.name ?? spec.id, position: { latitudeRad: spec.latDeg * DEG_TO_RAD, longitudeRad: spec.lonDeg * DEG_TO_RAD, heightM: spec.altitudeKm * 1000, minimumElevationRad: spec.minElevationDeg * DEG_TO_RAD } })),
    movers: scenario.movers.map(spec => ({
      id: spec.id, name: spec.name ?? spec.id, type: spec.type, color: spec.color, loop: spec.loop, startUnixS: epochUnixS,
      waypoints: spec.waypoints.map(point => ({ timeS: point.atS, latitudeRad: point.latDeg * DEG_TO_RAD, longitudeRad: point.lonDeg * DEG_TO_RAD, heightM: point.altitudeKm * 1000 })),
    })),
  };
  const seen = new Map<string, string>();
  for (const [kind, ids] of [["constellation", mission.groups.map(item => item.id)], ["satellite", mission.satellites.map(item => item.id)], ["ground station", mission.stations.map(item => item.id)], ["mover", mission.movers.map(item => item.id)]] as const) {
    for (const id of ids) {
      if (seen.has(id)) throw new CinematicScriptError("$.scenario", `id "${id}" is used by both a ${seen.get(id)} and a ${kind}; ids must be unique`);
      seen.set(id, kind);
    }
  }
  const ids = cinematicObjectIds(mission);
  mission.satellites.forEach((asset, index) => asset.sensors.forEach(sensor => {
    if (sensor.pointing.mode === "track" && !ids.has(sensor.pointing.targetId)) throw new CinematicScriptError(`$.scenario.satellites[${index}]`, `sensor "${sensor.id}" tracks unknown object "${sensor.pointing.targetId}"`);
  }));
  try {
    validateMission(mission);
  } catch (error) {
    throw new CinematicScriptError("$.scenario", error instanceof Error ? error.message : String(error));
  }
  return mission;
}

export function validateCinematicReferences(script: CinematicScript, mission: Mission): void {
  const positioned = new Set([...mission.satellites.map(asset => asset.id), ...mission.stations.map(asset => asset.id), ...(mission.movers ?? []).map(asset => asset.id)]);
  const groundIds = new Set([...mission.stations.map(asset => asset.id), ...(mission.movers ?? []).map(asset => asset.id)]);
  const require = (id: string, path: string, allowed: ReadonlySet<string> = positioned, kind = "satellite, ground station or mover"): void => {
    if (!allowed.has(id)) throw new CinematicScriptError(path, `unknown ${kind} "${id}"; known ids include ${[...allowed].slice(0, 12).join(", ") || "(none)"}`);
  };
  script.timeline.keyframes.forEach((keyframe, index) => {
    const path = `$.timeline.keyframes[${index}]`;
    const camera = keyframe.camera;
    if (camera?.type === "orbit") require(camera.target, `${path}.camera.target`);
    if (camera?.type === "ground") {
      require(camera.from, `${path}.camera.from`, groundIds, "ground station or mover");
      if (camera.target !== undefined) require(camera.target, `${path}.camera.target`);
    }
    if (typeof keyframe.select === "string") require(keyframe.select, `${path}.select`);
  });
}

export interface PreparedCinematic {
  readonly script: CinematicScript;
  readonly mission: Mission;
  readonly replacesScenario: boolean;
}

export function prepareCinematic(source: string | unknown, currentMission: Mission): PreparedCinematic {
  return prepareParsedCinematic(parseCinematicScript(source), currentMission);
}

/**
 * Whether playing `script` needs its `scenarioFile` opened first: it names one, and the scenario
 * already open is missing an id the script uses.
 */
export function needsScenarioFile(script: CinematicScript, currentMission: Mission): boolean {
  if (script.scenarioFile === undefined || script.scenario) return false;
  try { validateCinematicReferences(script, currentMission); return false; } catch { return true; }
}

/** Prepares a parsed script; `fileMission` is its `scenarioFile`, when that had to be opened. */
export function prepareParsedCinematic(script: CinematicScript, currentMission: Mission, fileMission?: Mission): PreparedCinematic {
  const mission = script.scenario ? buildCinematicMission(script.scenario) : fileMission ?? currentMission;
  try { validateCinematicReferences(script, mission); } catch (error) {
    // Directing the open scenario: say which file the script was written for.
    if (error instanceof CinematicScriptError && !script.scenario && !fileMission) {
      throw new CinematicScriptError(error.path, `${error.message.slice(error.path.length + 2)}. The script directs the scenario that is open; ${script.scenarioFile ? `open ${script.scenarioFile} first` : "open the scenario it was written for first, or name it in \"scenarioFile\""}`);
    }
    throw error;
  }
  return { script, mission, replacesScenario: script.scenario !== undefined || fileMission !== undefined };
}
