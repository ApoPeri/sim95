export const CINEMATIC_FORMAT = "sim95-cinematic";
export const CINEMATIC_VERSION = 1;

export type ObjectId = string;

export type SensorPointingSpec =
  | "nadir" | "zenith" | "velocity"
  | { readonly track: ObjectId }
  | { readonly offNadirDeg: number; readonly azimuthDeg: number };

export interface SensorSpec {
  readonly id?: ObjectId;
  readonly name?: string;
  readonly shape: "cone" | "rectangular";
  readonly halfAngleDeg: number;
  readonly crossHalfAngleDeg?: number;
  readonly pointing: SensorPointingSpec;
  readonly minElevationDeg: number;
}

export interface OrbitSpec {
  readonly altitudeKm: number;
  readonly eccentricity: number;
  readonly inclinationDeg: number;
  readonly raanDeg: number;
  readonly argumentOfPerigeeDeg: number;
  readonly meanAnomalyDeg: number;
}

export interface SatelliteSpec {
  readonly id: ObjectId;
  readonly name?: string;
  readonly constellation?: ObjectId;
  readonly color?: string;
  readonly orbit?: OrbitSpec;
  readonly tle?: readonly [string, string];
  readonly propagator: "j2" | "twoBody" | "numerical";
  readonly sensors: readonly SensorSpec[];
}

export interface WalkerSpec {
  readonly pattern: "delta" | "star";
  readonly total: number;
  readonly planes: number;
  readonly phasing: number;
  readonly altitudeKm: number;
  readonly inclinationDeg: number;
  readonly raanDeg: number;
}

export interface ConstellationSpec {
  readonly id: ObjectId;
  readonly name?: string;
  readonly color: string;
  readonly walker?: WalkerSpec;
  readonly sensor?: SensorSpec;
  readonly links: { readonly enabled: boolean; readonly maxRangeKm: number; readonly maxPerSatellite: number; readonly topology: "none" | "greedy" | "symgreedy" | "ring" | "grid" };
}

export interface GroundStationSpec {
  readonly id: ObjectId;
  readonly name?: string;
  readonly latDeg: number;
  readonly lonDeg: number;
  readonly altitudeKm: number;
  readonly minElevationDeg: number;
}

export interface MoverSpec {
  readonly id: ObjectId;
  readonly name?: string;
  readonly type: "aircraft" | "ship" | "vehicle" | "uav";
  readonly color: string;
  readonly loop: boolean;
  readonly waypoints: readonly { readonly atS: number; readonly latDeg: number; readonly lonDeg: number; readonly altitudeKm: number }[];
}

export interface ScenarioSpec {
  readonly name: string;
  readonly epoch: string;
  readonly constellations: readonly ConstellationSpec[];
  readonly satellites: readonly SatelliteSpec[];
  readonly groundStations: readonly GroundStationSpec[];
  readonly movers: readonly MoverSpec[];
}

/** Field of view of the earth and orbit shots, the viewer's own default (degrees, vertical). */
export const DEFAULT_SHOT_FOV_DEG = 42;
/** Ground shots default wider: a sky view reads better with more of the sky in frame. */
export const DEFAULT_GROUND_FOV_DEG = 60;
/** Sensors may see anything over nothing and under a hemisphere. */
const LEAST_HALF_ANGLE_DEG = 1e-6, MOST_HALF_ANGLE_DEG = 89.99;

export type CameraShot =
  | { readonly type: "earth"; readonly latDeg: number; readonly lonDeg: number; readonly altitudeKm: number; readonly fovDeg: number }
  | { readonly type: "orbit"; readonly target: ObjectId; readonly rangeKm: number; readonly azimuthDeg: number; readonly elevationDeg: number; readonly spinDegPerS: number; readonly fovDeg: number }
  | GroundShot;

/**
 * Ground-to-space view: stands at a ground station or mover and looks up. With `target` it
 * tracks that object, waiting on the horizon below it while it is not yet up; without, it looks
 * at a fixed direction in the sky (`azimuthDeg` from north through east, `elevationDeg` above
 * the horizon), turning the camera slowly by `panDegPerS`.
 */
export interface GroundShot {
  readonly type: "ground";
  readonly from: ObjectId;
  readonly target?: ObjectId;
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  readonly panDegPerS: number;
  readonly fovDeg: number;
  /** Draw the horizon, elevation rings and compass points around the observer. */
  readonly skyGrid: boolean;
}

export type Easing = "linear" | "easeIn" | "easeOut" | "easeInOut";

export interface LayerSpec {
  readonly names?: boolean;
  readonly sensors?: boolean;
  readonly satellites?: boolean;
  readonly trails?: boolean;
  readonly links?: boolean;
  readonly folds?: boolean;
  /** The slower film renderer, the Moon's mountains under it, and music. */
  readonly filmLight?: boolean;
  readonly lunarTerrain?: boolean;
  readonly music?: boolean;
}

export interface Keyframe {
  readonly at: number;
  readonly simTime?: string;
  readonly advanceSimS?: number;
  readonly rate?: number;
  readonly camera?: CameraShot;
  readonly transitionS: number;
  readonly ease: Easing;
  readonly select?: ObjectId;
  readonly layers?: LayerSpec;
  readonly caption?: { readonly text: string; readonly durationS: number } | null;
}

export interface CinematicScript {
  readonly format: typeof CINEMATIC_FORMAT;
  readonly version: typeof CINEMATIC_VERSION;
  readonly title: string;
  readonly scenario?: ScenarioSpec;
  /**
   * A scenario file the script directs, by URL relative to the simulator page: opened before
   * playing unless the scenario already open has every id the script uses.
   */
  readonly scenarioFile?: string;
  readonly timeline: { readonly durationS: number; readonly loop: boolean; readonly keyframes: readonly Keyframe[] };
}

export class CinematicScriptError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "CinematicScriptError";
    this.path = path;
  }
}

type Json = Record<string, unknown>;

const MAX_OBJECTS = 2000;
const MAX_KEYFRAMES = 1000;
const MAX_DURATION_S = 3600;

function fail(path: string, message: string): never {
  throw new CinematicScriptError(path, message);
}

function record(value: unknown, path: string, allowed: readonly string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "must be an object");
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length > 0) fail(`${path}.${unknown[0]}`, `unknown field; allowed fields are ${allowed.join(", ")}`);
  return value as Json;
}

function list(value: unknown, path: string, maximum: number): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(path, "must be an array");
  if (value.length > maximum) fail(path, `must have at most ${maximum} entries`);
  return value;
}

function number(value: unknown, path: string, minimum = -Infinity, maximum = Infinity, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "must be a finite number");
  if (value < minimum || value > maximum) fail(path, `must be between ${minimum} and ${maximum}`);
  return value;
}

function integer(value: unknown, path: string, minimum: number, maximum: number, fallback?: number): number {
  const result = number(value, path, minimum, maximum, fallback);
  if (!Number.isInteger(result)) fail(path, "must be an integer");
  return result;
}

function text(value: unknown, path: string, maximum = 200): string {
  if (typeof value !== "string" || value.trim() === "") fail(path, "must be a nonempty string");
  if (value.length > maximum) fail(path, `must be at most ${maximum} characters`);
  return value;
}

function optionalText(value: unknown, path: string, maximum = 200): string | undefined {
  return value === undefined ? undefined : text(value, path, maximum);
}

function boolean(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(path, "must be true or false");
  return value;
}

function choice<T extends string>(value: unknown, path: string, options: readonly T[], fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !options.includes(value as T)) fail(path, `must be one of ${options.map(option => `"${option}"`).join(", ")}`);
  return value as T;
}

function color(value: unknown, path: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) fail(path, 'must be a six-digit hex color such as "#00ffff"');
  return value;
}

function identifier(value: unknown, path: string): ObjectId {
  const id = text(value, path, 100);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) fail(path, "must start with a letter or digit and contain only letters, digits, '.', '_' or '-'");
  return id;
}

function isoTime(value: unknown, path: string): string {
  const time = text(value, path, 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(time) || !Number.isFinite(Date.parse(time))) fail(path, 'must be a UTC ISO-8601 time such as "2026-03-20T12:00:00Z"');
  return time;
}

function parseSensor(value: unknown, path: string): SensorSpec {
  const json = record(value, path, ["id", "name", "shape", "halfAngleDeg", "crossHalfAngleDeg", "pointing", "minElevationDeg"]);
  const shape = choice(json.shape, `${path}.shape`, ["cone", "rectangular"], "cone");
  const pointingValue = json.pointing ?? "nadir";
  let pointing: SensorPointingSpec;
  if (typeof pointingValue === "string") pointing = choice(pointingValue, `${path}.pointing`, ["nadir", "zenith", "velocity"] as const);
  else if (typeof pointingValue === "object" && pointingValue !== null && "track" in pointingValue) {
    pointing = { track: identifier(record(pointingValue, `${path}.pointing`, ["track"]).track, `${path}.pointing.track`) };
  } else {
    const custom = record(pointingValue, `${path}.pointing`, ["offNadirDeg", "azimuthDeg"]);
    pointing = { offNadirDeg: number(custom.offNadirDeg, `${path}.pointing.offNadirDeg`, 0, 180), azimuthDeg: number(custom.azimuthDeg, `${path}.pointing.azimuthDeg`, -360, 360, 0) };
  }
  const id = json.id === undefined ? undefined : identifier(json.id, `${path}.id`);
  const name = optionalText(json.name, `${path}.name`, 120);
  const crossHalfAngleDeg = shape === "rectangular" ? number(json.crossHalfAngleDeg, `${path}.crossHalfAngleDeg`, LEAST_HALF_ANGLE_DEG, MOST_HALF_ANGLE_DEG) : undefined;
  return {
    ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}), shape,
    halfAngleDeg: number(json.halfAngleDeg, `${path}.halfAngleDeg`, LEAST_HALF_ANGLE_DEG, MOST_HALF_ANGLE_DEG),
    ...(crossHalfAngleDeg !== undefined ? { crossHalfAngleDeg } : {}),
    pointing, minElevationDeg: number(json.minElevationDeg, `${path}.minElevationDeg`, 0, 89, 0),
  };
}

function parseSatellite(value: unknown, path: string): SatelliteSpec {
  const json = record(value, path, ["id", "name", "constellation", "color", "orbit", "tle", "propagator", "sensors"]);
  if ((json.orbit === undefined) === (json.tle === undefined)) fail(path, 'must define exactly one of "orbit" or "tle"');
  const name = optionalText(json.name, `${path}.name`, 120);
  const constellation = json.constellation === undefined ? undefined : identifier(json.constellation, `${path}.constellation`);
  const satelliteColor = json.color === undefined ? undefined : color(json.color, `${path}.color`, "#00ffff");
  let orbit: OrbitSpec | undefined;
  if (json.orbit !== undefined) {
    const elements = record(json.orbit, `${path}.orbit`, ["altitudeKm", "eccentricity", "inclinationDeg", "raanDeg", "argumentOfPerigeeDeg", "meanAnomalyDeg"]);
    orbit = {
      altitudeKm: number(elements.altitudeKm, `${path}.orbit.altitudeKm`, 100, 400000),
      eccentricity: number(elements.eccentricity, `${path}.orbit.eccentricity`, 0, 0.99, 0),
      inclinationDeg: number(elements.inclinationDeg, `${path}.orbit.inclinationDeg`, 0, 180),
      raanDeg: number(elements.raanDeg, `${path}.orbit.raanDeg`, -360, 360, 0),
      argumentOfPerigeeDeg: number(elements.argumentOfPerigeeDeg, `${path}.orbit.argumentOfPerigeeDeg`, -360, 360, 0),
      meanAnomalyDeg: number(elements.meanAnomalyDeg, `${path}.orbit.meanAnomalyDeg`, -360, 360, 0),
    };
  }
  let tle: readonly [string, string] | undefined;
  if (json.tle !== undefined) {
    const lines = list(json.tle, `${path}.tle`, 2);
    if (lines.length !== 2) fail(`${path}.tle`, "must contain exactly two TLE lines");
    tle = [text(lines[0], `${path}.tle[0]`, 80), text(lines[1], `${path}.tle[1]`, 80)];
  }
  return {
    id: identifier(json.id, `${path}.id`), ...(name !== undefined ? { name } : {}),
    ...(constellation !== undefined ? { constellation } : {}), ...(satelliteColor !== undefined ? { color: satelliteColor } : {}),
    ...(orbit ? { orbit } : {}), ...(tle ? { tle } : {}),
    propagator: choice(json.propagator, `${path}.propagator`, ["j2", "twoBody", "numerical"], "j2"),
    sensors: list(json.sensors, `${path}.sensors`, 16).map((sensor, index) => parseSensor(sensor, `${path}.sensors[${index}]`)),
  };
}

function parseConstellation(value: unknown, path: string): ConstellationSpec {
  const json = record(value, path, ["id", "name", "color", "walker", "sensor", "links"]);
  let walker: WalkerSpec | undefined;
  if (json.walker !== undefined) {
    const spec = record(json.walker, `${path}.walker`, ["pattern", "total", "planes", "phasing", "altitudeKm", "inclinationDeg", "raanDeg"]);
    const total = integer(spec.total, `${path}.walker.total`, 1, MAX_OBJECTS);
    const planes = integer(spec.planes, `${path}.walker.planes`, 1, total);
    if (total % planes !== 0) fail(`${path}.walker.planes`, `must divide total (${total})`);
    walker = {
      pattern: choice(spec.pattern, `${path}.walker.pattern`, ["delta", "star"], "delta"), total, planes,
      phasing: integer(spec.phasing, `${path}.walker.phasing`, 0, planes - 1, 0),
      altitudeKm: number(spec.altitudeKm, `${path}.walker.altitudeKm`, 100, 400000),
      inclinationDeg: number(spec.inclinationDeg, `${path}.walker.inclinationDeg`, 0, 180),
      raanDeg: number(spec.raanDeg, `${path}.walker.raanDeg`, -360, 360, 0),
    };
  }
  const links = json.links === undefined ? {} : record(json.links, `${path}.links`, ["enabled", "maxRangeKm", "maxPerSatellite", "topology"]);
  const name = optionalText(json.name, `${path}.name`, 100);
  return {
    id: identifier(json.id, `${path}.id`), ...(name !== undefined ? { name } : {}),
    color: color(json.color, `${path}.color`, "#00ffff"),
    ...(walker ? { walker } : {}),
    ...(json.sensor !== undefined ? { sensor: parseSensor(json.sensor, `${path}.sensor`) } : {}),
    links: {
      enabled: boolean(links.enabled, `${path}.links.enabled`, true),
      maxRangeKm: number(links.maxRangeKm, `${path}.links.maxRangeKm`, 1, 200000, 2000),
      maxPerSatellite: integer(links.maxPerSatellite, `${path}.links.maxPerSatellite`, 1, 64, 4),
      topology: choice(links.topology, `${path}.links.topology`, ["none", "greedy", "symgreedy", "ring", "grid"], "greedy"),
    },
  };
}

function parseScenario(value: unknown, path: string): ScenarioSpec {
  const json = record(value, path, ["name", "epoch", "constellations", "satellites", "groundStations", "movers"]);
  return {
    name: optionalText(json.name, `${path}.name`, 120) ?? "Cinematic scenario",
    epoch: isoTime(json.epoch, `${path}.epoch`),
    constellations: list(json.constellations, `${path}.constellations`, MAX_OBJECTS).map((item, index) => parseConstellation(item, `${path}.constellations[${index}]`)),
    satellites: list(json.satellites, `${path}.satellites`, MAX_OBJECTS).map((item, index) => parseSatellite(item, `${path}.satellites[${index}]`)),
    groundStations: list(json.groundStations, `${path}.groundStations`, MAX_OBJECTS).map((item, index) => {
      const itemPath = `${path}.groundStations[${index}]`;
      const station = record(item, itemPath, ["id", "name", "latDeg", "lonDeg", "altitudeKm", "minElevationDeg"]);
      const name = optionalText(station.name, `${itemPath}.name`, 120);
      return {
        id: identifier(station.id, `${itemPath}.id`), ...(name !== undefined ? { name } : {}),
        latDeg: number(station.latDeg, `${itemPath}.latDeg`, -90, 90), lonDeg: number(station.lonDeg, `${itemPath}.lonDeg`, -180, 180),
        altitudeKm: number(station.altitudeKm, `${itemPath}.altitudeKm`, 0, 10, 0), minElevationDeg: number(station.minElevationDeg, `${itemPath}.minElevationDeg`, 0, 89, 10),
      };
    }),
    movers: list(json.movers, `${path}.movers`, MAX_OBJECTS).map((item, index) => {
      const itemPath = `${path}.movers[${index}]`;
      const mover = record(item, itemPath, ["id", "name", "type", "color", "loop", "waypoints"]);
      const waypoints = list(mover.waypoints, `${itemPath}.waypoints`, 1000).map((waypoint, waypointIndex) => {
        const waypointPath = `${itemPath}.waypoints[${waypointIndex}]`;
        const point = record(waypoint, waypointPath, ["atS", "latDeg", "lonDeg", "altitudeKm"]);
        return {
          atS: number(point.atS, `${waypointPath}.atS`, 0), latDeg: number(point.latDeg, `${waypointPath}.latDeg`, -90, 90),
          lonDeg: number(point.lonDeg, `${waypointPath}.lonDeg`, -180, 180), altitudeKm: number(point.altitudeKm, `${waypointPath}.altitudeKm`, 0, 100, 0),
        };
      });
      if (waypoints.length === 0) fail(`${itemPath}.waypoints`, "must contain at least one waypoint");
      waypoints.forEach((point, pointIndex) => { if (pointIndex > 0 && point.atS <= waypoints[pointIndex - 1]!.atS) fail(`${itemPath}.waypoints[${pointIndex}].atS`, "must be greater than the previous waypoint"); });
      const name = optionalText(mover.name, `${itemPath}.name`, 120);
      return {
        id: identifier(mover.id, `${itemPath}.id`), ...(name !== undefined ? { name } : {}),
        type: choice(mover.type, `${itemPath}.type`, ["aircraft", "ship", "vehicle", "uav"], "aircraft"),
        color: color(mover.color, `${itemPath}.color`, "#ffa500"), loop: boolean(mover.loop, `${itemPath}.loop`, true), waypoints,
      };
    }),
  };
}

function parseCamera(value: unknown, path: string): CameraShot {
  const type = choice(record(value, path, ["type", "latDeg", "lonDeg", "altitudeKm", "target", "rangeKm", "azimuthDeg", "elevationDeg", "spinDegPerS", "from", "panDegPerS", "fovDeg", "skyGrid"]).type, `${path}.type`, ["earth", "orbit", "ground"]);
  if (type === "earth") {
    const json = record(value, path, ["type", "latDeg", "lonDeg", "altitudeKm", "fovDeg"]);
    return {
      type, latDeg: number(json.latDeg, `${path}.latDeg`, -90, 90, 20), lonDeg: number(json.lonDeg, `${path}.lonDeg`, -180, 180, 0), altitudeKm: number(json.altitudeKm, `${path}.altitudeKm`, 500, 1000000, 20000),
      fovDeg: number(json.fovDeg, `${path}.fovDeg`, 1, 120, DEFAULT_SHOT_FOV_DEG),
    };
  }
  if (type === "orbit") {
    const json = record(value, path, ["type", "target", "rangeKm", "azimuthDeg", "elevationDeg", "spinDegPerS", "fovDeg"]);
    return {
      type, target: identifier(json.target, `${path}.target`), rangeKm: number(json.rangeKm, `${path}.rangeKm`, 0.1, 1000000, 2000),
      azimuthDeg: number(json.azimuthDeg, `${path}.azimuthDeg`, -360, 360, 180), elevationDeg: number(json.elevationDeg, `${path}.elevationDeg`, -89, 89, 20),
      spinDegPerS: number(json.spinDegPerS, `${path}.spinDegPerS`, -360, 360, 0), fovDeg: number(json.fovDeg, `${path}.fovDeg`, 1, 120, DEFAULT_SHOT_FOV_DEG),
    };
  }
  const json = record(value, path, ["type", "from", "target", "azimuthDeg", "elevationDeg", "panDegPerS", "fovDeg", "skyGrid"]);
  const target = json.target === undefined ? undefined : identifier(json.target, `${path}.target`);
  if (target !== undefined) {
    for (const key of ["azimuthDeg", "elevationDeg", "panDegPerS"]) if (json[key] !== undefined) fail(`${path}.${key}`, 'a ground shot with a "target" tracks it; leave out the fixed sky direction');
  }
  return {
    type, from: identifier(json.from, `${path}.from`), ...(target !== undefined ? { target } : {}),
    azimuthDeg: number(json.azimuthDeg, `${path}.azimuthDeg`, -360, 360, 0), elevationDeg: number(json.elevationDeg, `${path}.elevationDeg`, 0, 90, 45),
    panDegPerS: number(json.panDegPerS, `${path}.panDegPerS`, -90, 90, 0), fovDeg: number(json.fovDeg, `${path}.fovDeg`, 1, 120, DEFAULT_GROUND_FOV_DEG),
    skyGrid: boolean(json.skyGrid, `${path}.skyGrid`, true),
  };
}

function parseKeyframe(value: unknown, path: string, durationS: number): Keyframe {
  const json = record(value, path, ["at", "simTime", "advanceSimS", "rate", "camera", "transitionS", "ease", "select", "layers", "caption"]);
  if (json.simTime !== undefined && json.advanceSimS !== undefined) fail(path, 'use either "simTime" or "advanceSimS", not both');
  let layers: LayerSpec | undefined;
  if (json.layers !== undefined) {
    const spec = record(json.layers, `${path}.layers`, ["names", "sensors", "satellites", "trails", "links", "folds", "filmLight", "lunarTerrain", "music"]);
    layers = Object.fromEntries(Object.entries(spec).map(([key, flag]) => [key, boolean(flag, `${path}.layers.${key}`, false)]));
  }
  let caption: Keyframe["caption"];
  if (json.caption === null) caption = null;
  else if (typeof json.caption === "string") caption = { text: text(json.caption, `${path}.caption`, 280), durationS: 4 };
  else if (json.caption !== undefined) {
    const spec = record(json.caption, `${path}.caption`, ["text", "durationS"]);
    caption = { text: text(spec.text, `${path}.caption.text`, 280), durationS: number(spec.durationS, `${path}.caption.durationS`, 0.1, MAX_DURATION_S, 4) };
  }
  const simTime = json.simTime === undefined ? undefined : isoTime(json.simTime, `${path}.simTime`);
  const advanceSimS = json.advanceSimS === undefined ? undefined : number(json.advanceSimS, `${path}.advanceSimS`, -3.156e8, 3.156e8);
  const rate = json.rate === undefined ? undefined : number(json.rate, `${path}.rate`, -1e6, 1e6);
  const select = json.select === undefined ? undefined : identifier(json.select, `${path}.select`);
  return {
    at: number(json.at, `${path}.at`, 0, durationS),
    ...(simTime !== undefined ? { simTime } : {}), ...(advanceSimS !== undefined ? { advanceSimS } : {}), ...(rate !== undefined ? { rate } : {}),
    ...(json.camera !== undefined ? { camera: parseCamera(json.camera, `${path}.camera`) } : {}),
    transitionS: number(json.transitionS, `${path}.transitionS`, 0, MAX_DURATION_S, 0),
    ease: choice(json.ease, `${path}.ease`, ["linear", "easeIn", "easeOut", "easeInOut"], "easeInOut"),
    ...(select !== undefined ? { select } : {}), ...(layers ? { layers } : {}), ...(caption !== undefined ? { caption } : {}),
  };
}

export function parseCinematicScript(source: string | unknown): CinematicScript {
  let value = source;
  if (typeof source === "string") {
    try { value = JSON.parse(source); } catch (error) { fail("$", `is not valid JSON (${error instanceof Error ? error.message : String(error)})`); }
  }
  const json = record(value, "$", ["$schema", "format", "version", "title", "scenario", "scenarioFile", "timeline"]);
  if (json.scenario !== undefined && json.scenarioFile !== undefined) fail("$.scenarioFile", 'use either "scenario" or "scenarioFile", not both');
  if (json.format !== CINEMATIC_FORMAT) fail("$.format", `must be "${CINEMATIC_FORMAT}"`);
  if (json.version !== CINEMATIC_VERSION) fail("$.version", `must be ${CINEMATIC_VERSION}`);
  const timeline = record(json.timeline, "$.timeline", ["durationS", "loop", "keyframes"]);
  const durationS = number(timeline.durationS, "$.timeline.durationS", 1, MAX_DURATION_S);
  const keyframes = list(timeline.keyframes, "$.timeline.keyframes", MAX_KEYFRAMES).map((item, index) => parseKeyframe(item, `$.timeline.keyframes[${index}]`, durationS));
  if (keyframes.length === 0) fail("$.timeline.keyframes", "must contain at least one keyframe");
  keyframes.forEach((keyframe, index) => { if (index > 0 && keyframe.at < keyframes[index - 1]!.at) fail(`$.timeline.keyframes[${index}].at`, "keyframes must be sorted by at"); });
  if (keyframes[0]!.at !== 0) fail("$.timeline.keyframes[0].at", "the first keyframe must be at 0");
  if (!keyframes[0]!.camera) fail("$.timeline.keyframes[0].camera", "the first keyframe must set a camera shot");
  return {
    format: CINEMATIC_FORMAT, version: CINEMATIC_VERSION,
    title: optionalText(json.title, "$.title", 120) ?? "Untitled cinematic",
    ...(json.scenario !== undefined ? { scenario: parseScenario(json.scenario, "$.scenario") } : {}),
    ...(json.scenarioFile !== undefined ? { scenarioFile: text(json.scenarioFile, "$.scenarioFile", 2000) } : {}),
    timeline: { durationS, loop: boolean(timeline.loop, "$.timeline.loop", false), keyframes },
  };
}
