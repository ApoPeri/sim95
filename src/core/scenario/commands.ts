import { analyzeCoverage } from "../access/coverage.ts";
import { eciToEcef, ecefToEci } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { moverPosition } from "../propagation/movers.ts";
import { buildNetwork, routeNetwork } from "../network/network.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { Frame, Mission, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";
import { magnitude, subtract } from "../vector.ts";

export interface ReplResult {
  readonly type: "table" | "value" | "error";
  readonly title: string;
  readonly rows?: readonly (readonly (string | number | boolean | null)[])[];
  readonly headers?: readonly string[];
  readonly value?: unknown;
  readonly message?: string;
}

const commands = new Map<string, (mission: Mission, timeUnixS: number, args: unknown[]) => ReplResult>();

function find(mission: Mission, kind: "satellite" | "station", id: string): { id: string; name: string } | undefined {
  if (kind === "satellite") return mission.satellites.find(asset => asset.id === id);
  return mission.stations.find(asset => asset.id === id) ?? (mission.movers ?? []).find(asset => asset.id === id);
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new RangeError(`${name} must be a nonempty string`);
  return value.trim();
}

function number(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${name} must be a finite number`);
  return value;
}

function idArg(args: unknown[], index: number, name: string): string {
  if (index >= args.length) throw new RangeError(`${name} argument required`);
  return string(args[index], name);
}

commands.set("help", () => ({ type: "value", title: "REPL help", value: { commands: Array.from(commands.keys()), note: "Commands accept JSON arguments like command(arg1, arg2). No arbitrary JavaScript is executed." } }));

commands.set("summary", (mission, timeUnixS) => {
  const sensors = mission.satellites.reduce((count, satellite) => count + satellite.sensors.length, 0);
  return { type: "value", title: "Mission summary", value: { timeUnixS, groups: mission.groups.length, satellites: mission.satellites.length, stations: mission.stations.length, sensors } };
});

commands.set("listSatellites", (mission) => ({
  type: "table", title: "Satellites", headers: ["id", "name", "group", "sensors"],
  rows: mission.satellites.map(asset => [asset.id, asset.name, mission.groups.find(group => group.id === asset.groupId)?.name ?? "Ungrouped", asset.sensors.length]),
}));

commands.set("listTargets", (mission) => ({
  type: "table", title: "Ground targets", headers: ["id", "name", "latitude_deg", "longitude_deg", "height_m"],
  rows: mission.stations.map(asset => [asset.id, asset.name, asset.position.latitudeRad * 180 / Math.PI, asset.position.longitudeRad * 180 / Math.PI, asset.position.heightM]),
}));

commands.set("listSensors", (mission) => {
  const rows: (string | number)[][] = [];
  for (const satellite of mission.satellites) for (const sensor of satellite.sensors) rows.push([sensor.id, sensor.name, "satellite", satellite.id, satellite.name, sensor.geometry.shape]);
  return { type: "table", title: "Sensors", headers: ["id", "name", "parent_type", "parent_id", "parent_name", "shape"], rows };
});

commands.set("getObject", (mission, _time, args) => {
  const kind = string(args[0], "type");
  const id = idArg(args, 1, "id");
  if (kind === "satellite") {
    const satellite = mission.satellites.find(asset => asset.id === id);
    if (!satellite) throw new RangeError(`Unknown satellite: ${id}`);
    return { type: "value", title: satellite.name, value: { ...satellite, orbit: { ...satellite.orbit, semiMajorAxisKm: satellite.orbit.semiMajorAxisM / 1000, epochUnixS: satellite.orbit.epochUnixS } } };
  }
  if (kind === "target") {
    const station = mission.stations.find(asset => asset.id === id);
    if (!station) throw new RangeError(`Unknown target: ${id}`);
    return { type: "value", title: station.name, value: { ...station, latitudeDeg: station.position.latitudeRad * 180 / Math.PI, longitudeDeg: station.position.longitudeRad * 180 / Math.PI } };
  }
  throw new RangeError(`Unsupported object type: ${kind}`);
});

function positionFor(mission: Mission, timeUnixS: number, kind: string, id: string, frame: Frame): Vector3 {
  if (kind === "satellite") {
    const satellite = mission.satellites.find(asset => asset.id === id);
    if (!satellite) throw new RangeError(`Unknown satellite: ${id}`);
    const state = propagateSatellite(satellite, timeUnixS);
    return frame === "ECEF" ? eciToEcef(state).positionM : state.positionM;
  }
  if (kind === "target") {
    const station = mission.stations.find(asset => asset.id === id);
    if (!station) throw new RangeError(`Unknown target: ${id}`);
    const ecef = geodeticToEcef(station.position);
    return frame === "ECEF" ? ecef : ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecef, velocityMps: [0, 0, 0] }).positionM;
  }
  if (kind === "mover") {
    const mover = (mission.movers ?? []).find(asset => asset.id === id);
    if (!mover) throw new RangeError(`Unknown mover: ${id}`);
    const ecef = geodeticToEcef(moverPosition(mover, timeUnixS).position);
    return frame === "ECEF" ? ecef : ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecef, velocityMps: [0, 0, 0] }).positionM;
  }
  throw new RangeError(`Unsupported object type: ${kind}`);
}

commands.set("getSatellitePosition", (mission, timeUnixS, args) => {
  const id = idArg(args, 0, "id");
  const frame = string(args[1] ?? "ECI", "frame").toUpperCase() as Frame;
  if (frame !== "ECI" && frame !== "ECEF") throw new RangeError('frame must be "ECI" or "ECEF"');
  const satellite = mission.satellites.find(asset => asset.id === id);
  if (!satellite) throw new RangeError(`Unknown satellite: ${id}`);
  const state = propagateSatellite(satellite, timeUnixS);
  const converted = frame === "ECEF" ? eciToEcef(state) : state;
  return { type: "value", title: `Satellite position (${frame})`, value: { timeUnixS, frame, x: converted.positionM[0], y: converted.positionM[1], z: converted.positionM[2] } };
});

commands.set("distanceBetween", (mission, timeUnixS, args) => {
  const a = parseRef(args[0]);
  const b = parseRef(args[1]);
  const pa = positionFor(mission, timeUnixS, a.kind, a.id, "ECI");
  const pb = positionFor(mission, timeUnixS, b.kind, b.id, "ECI");
  const rangeM = magnitude(subtract(pb, pa));
  return { type: "value", title: "Distance", value: { a, b, timeUnixS, rangeM } };
});

commands.set("network", (mission, timeUnixS, args) => {
  const maxRangeM = number(args[0] ?? 1000000, "maxRangeM");
  const fromId = idArg(args, 1, "fromId");
  const toId = idArg(args, 2, "toId");
  if (maxRangeM <= 0) throw new RangeError("maxRangeM must be positive");
  const satellites = mission.satellites.map(satellite => {
    const eci = propagateSatellite(satellite, timeUnixS);
    const ecef = eciToEcef(eci);
    return { id: satellite.id, eci, ecef, subSatellite: { latitudeRad: 0, longitudeRad: 0, heightM: 0 } };
  });
  const stations = mission.stations.map(station => {
    const ecefPositionM = geodeticToEcef(station.position);
    const eci = ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecefPositionM, velocityMps: [0, 0, 0] as Vector3 });
    return { id: station.id, ecefPositionM, eciPositionM: eci.positionM };
  });
  const movers = (mission.movers ?? []).map(mover => {
    const { position, headingRad } = moverPosition(mover, timeUnixS);
    const ecefPositionM = geodeticToEcef(position);
    const eci = ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecefPositionM, velocityMps: [0, 0, 0] as Vector3 });
    return { id: mover.id, position, headingRad, ecefPositionM, eciPositionM: eci.positionM };
  });
  const snapshot = { timeUnixS, earthAngleRad: 0, satellites, stations, movers };
  const edges = buildNetwork(mission, snapshot, { maxRangeM, processingDelayS: 0, maxLinksPerSatellite: 4 });
  const route = routeNetwork(edges, fromId, toId);
  const rows = edges.map(edge => ({
    fromId: edge.fromId, toId: edge.toId, fromName: find(mission, edge.kind === "ground" ? "station" : "satellite", edge.fromId)?.name ?? edge.fromId,
    toName: find(mission, edge.kind === "ground" ? "station" : "satellite", edge.toId)?.name ?? edge.toId, rangeM: edge.rangeM, latencyS: edge.latencyS, kind: edge.kind,
  }));
  return { type: "value", title: "Network", value: { edges: rows, route: route ? { nodes: route.nodeIds, hops: route.edgeCount, latencyS: route.latencyS, rangeM: route.rangeM } : null } };
});

commands.set("coverage", (mission, timeUnixS, args) => {
  const durationHours = args[0] === undefined ? 1 : number(args[0], "durationHours");
  const gridDeg = args[1] === undefined ? 10 : number(args[1], "gridDeg");
  const useSensors = args[2] === undefined ? true : args[2] === true;
  if (durationHours <= 0 || durationHours > 24) throw new RangeError("durationHours must be in (0, 24]");
  if (gridDeg < 2 || gridDeg > 45) throw new RangeError("gridDeg must be between 2 and 45; use the Coverage tab for finer grids");
  const analysis = analyzeCoverage(mission, {
    startUnixS: timeUnixS, durationS: durationHours * 3600, stepS: 60,
    latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI,
    gridStepRad: gridDeg * Math.PI / 180, minimumElevationRad: 0, useSensors,
  });
  let next = analysis.next();
  while (!next.done) next = analysis.next();
  const cells = next.value.cells;
  const observed = cells.filter(cell => cell.accessCount > 0);
  return { type: "value", title: "Global coverage", value: {
    gridPoints: cells.length, samples: next.value.sampleCount, useSensors,
    observedFraction: observed.length / cells.length,
    meanCoverageFraction: cells.reduce((sum, cell) => sum + cell.coverageFraction, 0) / cells.length,
    worstMaxGapS: observed.reduce((worst, cell) => Math.max(worst, cell.maxGapS), 0),
  } };
});

function parseRef(value: unknown): { kind: string; id: string } {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const type = string(record.type ?? record.kind, "type/kind");
    const id = string(record.id, "id");
    return { kind: type, id };
  }
  if (typeof value === "string") {
    const [kind, id] = value.split(":");
    if (!kind || !id) throw new RangeError("Reference must be object or 'satellite:id' / 'target:id' string");
    return { kind, id };
  }
  throw new RangeError("Reference must be an object with type and id or a 'kind:id' string");
}

export function executeReplCommand(command: string, mission: Mission, timeUnixS: number): ReplResult {
  const match = command.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*(?:\((.*)\))?\s*$/s);
  if (!match) return { type: "error", title: "Parse error", message: "Commands must look like name() or name(arg1, arg2)" };
  const name = match[1]!;
  const argsSource = (match[2] ?? "").trim();
  let args: unknown[] = [];
  if (argsSource !== "") {
    try { args = JSON.parse(`[${argsSource}]`); } catch (error) {
      return { type: "error", title: "Argument parse error", message: error instanceof Error ? error.message : String(error) };
    }
  }
  const handler = commands.get(name);
  if (!handler) return { type: "error", title: "Unknown command", message: `Unknown command: ${name}` };
  try {
    finite(timeUnixS, "timeUnixS");
    return handler(mission, timeUnixS, args);
  } catch (error) {
    return { type: "error", title: "Command error", message: error instanceof Error ? error.message : String(error) };
  }
}

export function replCommandList(): readonly string[] { return Array.from(commands.keys()); }
