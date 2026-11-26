import { createRkf78Workspace, rkf78Step } from "../propagation/integrator.ts";
import { moonPositionEciM } from "../environment/moon.ts";
import { earthMoonLineOfSight, stationReaches } from "../environment/occultation.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { pointMassAccelerationInto } from "../environment/point-mass.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import type { CartesianState, GroundStation, Mission, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";

/**
 * A closed control loop between spacecraft: followers try to hold a standoff on a target that
 * manoeuvres, and every command they fly has to travel a command path first.
 *
 * A path is a chain of nodes from a sensor to the follower: satellites, "ground" (any of the
 * listed ground stations, within the scheduled windows) or "follower" (the follower itself). The
 * first node measures the target, one node decides (computes the command, after its processing
 * time) and the last node is the follower. A hop between nodes needs line of sight (the Earth and
 * the Moon block it; a ground hop needs a station that sees the satellite) and takes light time.
 * A message waits at a node until the next hop opens; a newer message for the same follower
 * replaces one that is waiting (latest-only queueing). Several paths are flown on the same
 * engagement so they can be compared.
 *
 * Guidance is the same for every path: an outer loop asks for a closing velocity toward the aim
 * point (the target plus a standoff offset) no faster than the follower can brake from with half
 * its acceleration (√(a·|e|)), capped and linear near zero; an inner loop drives the relative
 * velocity to it with gain k, saturated at the maximum acceleration. The measured state is
 * predicted forward to when the command will be applied. Each path uses the gain its nominal loop
 * delay supports (k = min(kmax, κ / τ)), so none is handicapped by gains tuned for another. A
 * command older than commandTimeoutS (since it arrived) is dropped and the follower coasts.
 *
 * Dynamics: every body is integrated in geocentric ECI with Earth, Moon and Sun point masses,
 * fixed-step RKF7(8), control held over each step. The target flies scripted impulsive burns in
 * its radial / along-track / cross-track frame about `frameBody`. Measurements are exact and the
 * deciding node knows the followers' own states, so paths differ only by latency and by link or
 * sensor availability.
 */

export const SPEED_OF_LIGHT_MPS = 299_792_458;

/** Offsets from the start of the run. */
export interface TimeWindow {
  readonly startOffsetS: number;
  readonly endOffsetS: number;
}

export interface TargetBurn {
  readonly timeOffsetS: number;
  /** Impulsive Δv in the target's radial / along-track / cross-track frame about `frameBody` (m/s). */
  readonly deltaVRtnMps: Vector3;
}

export interface CommandPathNode {
  /** A satellite id, "ground" or "follower". */
  readonly at: string;
  /** Time spent at this node before the message moves on (s). */
  readonly processingS?: number;
  /** This node computes the command. Exactly one node of a path decides. */
  readonly decides?: boolean;
}

export interface CommandPath {
  readonly id: string;
  readonly name?: string;
  /** From the sensor (first) to the follower (last). */
  readonly nodes: readonly CommandPathNode[];
  /** The sensor sees the target only within this range. */
  readonly sensorRangeM?: number;
}

export interface ControlLoopConfig {
  readonly targetId: string;
  readonly followerIds: readonly string[];
  /** Body whose radial / along-track / cross-track frame orients standoffs and target burns. Default "earth". */
  readonly frameBody?: "earth" | "moon";
  /** Run length from the mission epoch. */
  readonly durationS: number;
  /** Integration and control step. */
  readonly stepS: number;
  /** One target measurement every this many seconds. */
  readonly measurementIntervalS: number;
  /** A follower coasts when no new command has arrived for this long. */
  readonly commandTimeoutS: number;
  readonly maxAccelerationMps2: number;
  /** Fastest closing speed the guidance will command toward the aim point. */
  readonly maxClosingSpeedMps: number;
  /** Distance from the target of each follower's aim point. */
  readonly standoffM: number;
  /** A follower holds the target while within this range of it. */
  readonly holdRangeM: number;
  readonly targetBurns: readonly TargetBurn[];
  /** Stations a "ground" node may use (all of them when empty or absent). */
  readonly groundStationIds?: readonly string[];
  /** Scheduled ground time; empty or absent means whenever geometry allows. */
  readonly groundWindows?: readonly TimeWindow[];
  readonly paths: readonly CommandPath[];
  /** The path this scenario represents (the first by default). */
  readonly pathId?: string;
  /**
   * Re-fly one path with continuous ground time and other processing times at its deciding node,
   * to separate latency from gaps in ground time.
   */
  readonly sweep?: { readonly pathId: string; readonly processingS: readonly number[] };
}

/** Loop-gain rule: k·τ = κ keeps a sampled, delayed velocity loop well damped. */
const GAIN_DELAY_PRODUCT = 0.25;
const MAX_VELOCITY_GAIN_PER_S = 0.05;
const MAX_FOLLOWERS = 8;
const MAX_PATHS = 8;
const MAX_NODES = 8;
const MAX_STEPS = 200_000;
const GROUND = "ground";
const FOLLOWER = "follower";

function vectorOk(value: unknown, name: string): void {
  if (!Array.isArray(value) || value.length !== 3) throw new RangeError(`${name} must be a 3-vector`);
  finiteVector(value as unknown as Vector3, name);
}

function idOk(value: unknown, name: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) throw new RangeError(`${name} must be a non-empty string`);
}

export function validateControlLoop(config: ControlLoopConfig, mission: Pick<Mission, "satellites" | "stations">): void {
  const at = "controlLoop";
  if (config === null || typeof config !== "object" || Array.isArray(config)) throw new RangeError(`${at} must be an object`);
  const satellites = new Set(mission.satellites.map(satellite => satellite.id));
  const stations = new Set(mission.stations.map(station => station.id));
  if (typeof config.targetId !== "string" || !satellites.has(config.targetId)) throw new RangeError(`${at}.targetId must name a satellite`);
  if (!Array.isArray(config.followerIds) || config.followerIds.length < 1 || config.followerIds.length > MAX_FOLLOWERS) throw new RangeError(`${at}.followerIds must list 1–${MAX_FOLLOWERS} satellites`);
  const followers = new Set<string>();
  for (const id of config.followerIds) {
    if (typeof id !== "string" || !satellites.has(id)) throw new RangeError(`${at}.followerIds must name satellites`);
    if (id === config.targetId || followers.has(id)) throw new RangeError(`${at}: the target and each follower must be different satellites`);
    followers.add(id);
  }
  if (config.frameBody !== undefined && config.frameBody !== "earth" && config.frameBody !== "moon") throw new RangeError(`${at}.frameBody must be earth or moon`);
  inRange(config.durationS, 60, 7 * 86400, `${at}.durationS`);
  inRange(config.stepS, 0.5, 600, `${at}.stepS`);
  if (config.durationS / config.stepS > MAX_STEPS) throw new RangeError(`${at} needs at most ${MAX_STEPS} steps; lengthen stepS or shorten durationS`);
  inRange(config.measurementIntervalS, config.stepS, 3600, `${at}.measurementIntervalS`);
  inRange(config.commandTimeoutS, config.stepS, 86400, `${at}.commandTimeoutS`);
  positive(config.maxAccelerationMps2, `${at}.maxAccelerationMps2`);
  inRange(config.maxAccelerationMps2, 0, 10, `${at}.maxAccelerationMps2`);
  positive(config.maxClosingSpeedMps, `${at}.maxClosingSpeedMps`);
  inRange(config.standoffM, 0, 1e7, `${at}.standoffM`);
  positive(config.holdRangeM, `${at}.holdRangeM`);
  if (!Array.isArray(config.targetBurns) || config.targetBurns.length > 64) throw new RangeError(`${at}.targetBurns must be an array with at most 64 burns`);
  for (const burn of config.targetBurns) {
    if (burn === null || typeof burn !== "object") throw new RangeError(`${at} target burn must be an object`);
    inRange(burn.timeOffsetS, 0, config.durationS, `${at} target burn timeOffsetS`);
    vectorOk(burn.deltaVRtnMps, `${at} target burn deltaVRtnMps`);
  }
  if (config.groundStationIds !== undefined) {
    if (!Array.isArray(config.groundStationIds)) throw new RangeError(`${at}.groundStationIds must be an array`);
    for (const id of config.groundStationIds) if (!stations.has(id)) throw new RangeError(`${at}.groundStationIds must name ground stations`);
  }
  if (config.groundWindows !== undefined) {
    if (!Array.isArray(config.groundWindows) || config.groundWindows.length > 256) throw new RangeError(`${at}.groundWindows must be an array with at most 256 windows`);
    for (const window of config.groundWindows) {
      if (window === null || typeof window !== "object") throw new RangeError(`${at} ground window must be an object`);
      inRange(window.startOffsetS, 0, config.durationS, `${at} ground window startOffsetS`);
      inRange(window.endOffsetS, window.startOffsetS, config.durationS, `${at} ground window endOffsetS`);
    }
  }
  if (!Array.isArray(config.paths) || config.paths.length < 1 || config.paths.length > MAX_PATHS) throw new RangeError(`${at}.paths must list 1–${MAX_PATHS} command paths`);
  const pathIds = new Set<string>();
  for (const path of config.paths) {
    if (path === null || typeof path !== "object") throw new RangeError(`${at} path must be an object`);
    idOk(path.id, `${at} path id`);
    if (pathIds.has(path.id)) throw new RangeError(`${at} path id ${path.id} is used twice`);
    pathIds.add(path.id);
    const where = `${at} path ${path.id}`;
    if (path.name !== undefined && typeof path.name !== "string") throw new RangeError(`${where} name must be a string`);
    if (path.sensorRangeM !== undefined) positive(path.sensorRangeM, `${where} sensorRangeM`);
    if (!Array.isArray(path.nodes) || path.nodes.length < 1 || path.nodes.length > MAX_NODES) throw new RangeError(`${where} must list 1–${MAX_NODES} nodes`);
    let deciding = 0;
    path.nodes.forEach((node: CommandPathNode, index: number) => {
      if (node === null || typeof node !== "object") throw new RangeError(`${where} node must be an object`);
      if (node.at !== GROUND && node.at !== FOLLOWER && !satellites.has(node.at)) throw new RangeError(`${where} node at must be a satellite id, "ground" or "follower"`);
      if (node.at === config.targetId) throw new RangeError(`${where} cannot pass through the target`);
      if (followers.has(node.at)) throw new RangeError(`${where}: use "follower" for the follower itself`);
      if (node.at === GROUND && path.nodes[index - 1]?.at === GROUND) throw new RangeError(`${where} has two ground nodes in a row`);
      if (node.processingS !== undefined) inRange(node.processingS, 0, 86400, `${where} node processingS`);
      if (node.decides !== undefined && typeof node.decides !== "boolean") throw new RangeError(`${where} node decides must be a boolean`);
      if (node.decides) deciding += 1;
    });
    if (path.nodes.at(-1)!.at !== FOLLOWER) throw new RangeError(`${where} must end at "follower"`);
    if (deciding !== 1) throw new RangeError(`${where} needs exactly one node that decides`);
  }
  if (config.pathId !== undefined && !pathIds.has(config.pathId)) throw new RangeError(`${at}.pathId must name one of its paths`);
  if (config.sweep !== undefined) {
    if (config.sweep === null || typeof config.sweep !== "object" || !pathIds.has(config.sweep.pathId)) throw new RangeError(`${at}.sweep.pathId must name one of its paths`);
    if (!Array.isArray(config.sweep.processingS) || config.sweep.processingS.length > 8) throw new RangeError(`${at}.sweep.processingS must be an array of at most 8 times`);
    for (const value of config.sweep.processingS) inRange(value, 0, 86400, `${at}.sweep.processingS`);
  }
}

export function cloneControlLoop(config: ControlLoopConfig): ControlLoopConfig {
  return {
    ...config,
    followerIds: [...config.followerIds],
    targetBurns: config.targetBurns.map(burn => ({ timeOffsetS: burn.timeOffsetS, deltaVRtnMps: [...burn.deltaVRtnMps] as unknown as Vector3 })),
    ...(config.groundStationIds ? { groundStationIds: [...config.groundStationIds] } : {}),
    ...(config.groundWindows ? { groundWindows: config.groundWindows.map(window => ({ ...window })) } : {}),
    paths: config.paths.map(path => ({ ...path, nodes: path.nodes.map(node => ({ ...node })) })),
    ...(config.sweep ? { sweep: { pathId: config.sweep.pathId, processingS: [...config.sweep.processingS] } } : {}),
  };
}

export function commandPathName(path: CommandPath): string {
  return path.name ?? path.id;
}

/** The path the scenario represents. */
export function scenarioPath(config: ControlLoopConfig): CommandPath {
  return config.paths.find(path => path.id === config.pathId) ?? config.paths[0]!;
}

// ---------------------------------------------------------------------------
// Geometry

const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = (a: Vector3): number => Math.hypot(a[0], a[1], a[2]);
const distance = (a: Vector3, b: Vector3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Radial / along-track / cross-track basis of a state relative to a body (rows). */
function rtnBasis(positionM: Vector3, velocityMps: Vector3, bodyM: Vector3, bodyVelocityMps: Vector3): [Vector3, Vector3, Vector3] {
  const r = sub(positionM, bodyM);
  const v = sub(velocityMps, bodyVelocityMps);
  const rn = norm(r);
  const radial: Vector3 = [r[0] / rn, r[1] / rn, r[2] / rn];
  const h: Vector3 = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
  const hn = norm(h);
  const crossTrack: Vector3 = [h[0] / hn, h[1] / hn, h[2] / hn];
  const along: Vector3 = [crossTrack[1] * radial[2] - crossTrack[2] * radial[1], crossTrack[2] * radial[0] - crossTrack[0] * radial[2], crossTrack[0] * radial[1] - crossTrack[1] * radial[0]];
  return [radial, along, crossTrack];
}

function rtnToEci(basis: readonly [Vector3, Vector3, Vector3], rtn: Vector3): Vector3 {
  return [0, 1, 2].map(i => basis[0][i]! * rtn[0] + basis[1][i]! * rtn[1] + basis[2][i]! * rtn[2]) as unknown as Vector3;
}

/** Moon and Sun positions by time; each integration step re-uses the 13 stage times across bodies. */
class BodyCache {
  private readonly cache = new Map<number, { moon: Vector3; sun: Vector3 }>();
  at(t: number): { moon: Vector3; sun: Vector3 } {
    let entry = this.cache.get(t);
    if (!entry) {
      entry = { moon: moonPositionEciM(t), sun: sunPositionEciM(t) };
      if (this.cache.size > 64) this.cache.clear();
      this.cache.set(t, entry);
    }
    return entry;
  }
}

// ---------------------------------------------------------------------------
// Run

interface Measurement {
  readonly timeUnixS: number;
  readonly aimM: Vector3;
  readonly aimVelocityMps: Vector3;
  readonly followerM: Vector3;
  readonly followerVelocityMps: Vector3;
}

interface Message {
  readonly follower: number;
  readonly measurement: Measurement;
  /** Index of the node the message is travelling to or waiting at. */
  node: number;
  /** When it has reached the node and finished its processing there; +∞ once consumed or replaced. */
  readyAt: number;
  command: Vector3 | null;
  delivered: boolean;
}

interface ActiveCommand {
  readonly measurementTimeUnixS: number;
  readonly arrivedUnixS: number;
  readonly accelerationMps2: Vector3;
}

export interface ControlLoopOptions {
  /** The path to fly (the scenario's by default). */
  readonly pathId?: string;
  /** Override the deciding node's processing time. */
  readonly processingS?: number;
  /** Ignore the ground windows: the ground is available whenever geometry allows. */
  readonly continuousGround?: boolean;
  /** Keep one sample every this many seconds in the returned series (default 60 s). */
  readonly sampleIntervalS?: number;
}

export interface FollowerOutcome {
  readonly id: string;
  readonly name: string;
  /** Seconds from start until first within hold range; null if never. */
  readonly firstHoldS: number | null;
  /** Fraction of the time after first hold spent within hold range. */
  readonly holdFraction: number;
  /** Number of times the hold was lost after it was first gained. */
  readonly holdLosses: number;
  /** Longest continuous time outside hold range after first hold (s). */
  readonly longestGapS: number;
  readonly finalRangeM: number;
  readonly maxRangeAfterHoldM: number;
  readonly deltaVMps: number;
  /** Mean and maximum age of the measurement behind the command in force (s). */
  readonly meanCommandAgeS: number;
  readonly maxCommandAgeS: number;
  /** Fraction of the run spent coasting with no valid command. */
  readonly coastFraction: number;
}

export interface ControlLoopSeries {
  readonly timesUnixS: readonly number[];
  /** Range to the target per follower (m). */
  readonly rangeM: readonly (readonly number[])[];
  /** Age of the measurement behind each follower's command; NaN while coasting (s). */
  readonly commandAgeS: readonly (readonly number[])[];
  /** Whether the whole path, sensor to every follower, is open. */
  readonly pathOpen: readonly boolean[];
}

export interface ControlLoopResult {
  readonly pathId: string;
  readonly pathName: string;
  /** Processing time at the deciding node (s). */
  readonly processingS: number;
  /** True when the path uses the ground and ran with continuous ground time instead of the windows. */
  readonly continuousGround: boolean;
  readonly startUnixS: number;
  readonly durationS: number;
  /** Inner velocity-loop gain (1/s). */
  readonly velocityGainPerS: number;
  readonly nominalDelayS: number;
  readonly followers: readonly FollowerOutcome[];
  /** Fraction of steps with the whole path (sensing, links) open. */
  readonly pathAvailability: number;
  /** Fraction of steps the path's sensor sees the target (for at least one follower). */
  readonly sensingAvailability: number;
  /** Measurement-to-command latency of delivered commands (s). */
  readonly meanLatencyS: number;
  readonly p95LatencyS: number;
  readonly maxLatencyS: number;
  readonly deliveredCommands: number;
  /** Mean hold fraction over all followers. */
  readonly meanHoldFraction: number;
  readonly targetBurnTimesUnixS: readonly number[];
  readonly series: ControlLoopSeries;
}

/** Flies the run along one command path. Deterministic for a given mission. */
export function simulateControlLoop(mission: Mission, config: ControlLoopConfig, options: ControlLoopOptions = {}): ControlLoopResult {
  validateControlLoop(config, mission);
  const path = options.pathId === undefined ? scenarioPath(config) : config.paths.find(item => item.id === options.pathId);
  if (!path) throw new RangeError(`Unknown command path ${options.pathId}`);
  const nodes = path.nodes;
  const last = nodes.length - 1;
  const decider = nodes.findIndex(node => node.decides);
  const processing = nodes.map((node, index) => index === decider && options.processingS !== undefined ? options.processingS : node.processingS ?? 0);
  if (options.processingS !== undefined) inRange(options.processingS, 0, 86400, "processingS");
  const usesGround = nodes.some(node => node.at === GROUND);
  const windows = config.groundWindows ?? [];
  const continuousGround = options.continuousGround === true || windows.length === 0;
  const start = mission.epochUnixS;
  const scheduled = (t: number): boolean => continuousGround || windows.some(window => t - start >= window.startOffsetS && t - start < window.endOffsetS);
  const sampleIntervalS = options.sampleIntervalS ?? 60;
  positive(sampleIntervalS, "sampleIntervalS");
  const h = config.stepS;
  const steps = Math.round(config.durationS / h);
  const measureEvery = Math.max(1, Math.round(config.measurementIntervalS / h));
  const sampleEvery = Math.max(1, Math.round(sampleIntervalS / h));
  const byId = new Map(mission.satellites.map(satellite => [satellite.id, satellite]));
  const followerCount = config.followerIds.length;
  const relays = [...new Set(nodes.map(node => node.at).filter(id => id !== GROUND && id !== FOLLOWER))];
  // Bodies: the target, the followers, then every satellite the path passes through.
  const ids = [config.targetId, ...config.followerIds, ...relays];
  const TARGET = 0, FIRST_FOLLOWER = 1;
  const relayIndex = new Map(relays.map((id, index) => [id, FIRST_FOLLOWER + followerCount + index]));
  const states = ids.map(id => {
    const initial: CartesianState<"ECI"> = propagateSatellite(byId.get(id)!, start);
    return Float64Array.from([...initial.positionM, ...initial.velocityMps]);
  });
  const stationIds = config.groundStationIds ?? [];
  const stations: GroundStation[] = (stationIds.length ? mission.stations.filter(station => stationIds.includes(station.id)) : mission.stations).map(station => station.position);
  if (usesGround && stations.length === 0) throw new RangeError(`Command path ${path.id} goes through the ground but the scenario has no ground stations`);

  const bodies = new BodyCache();
  const work = createRkf78Workspace(6);
  const k0 = new Float64Array(6), yNew = new Float64Array(6), err = new Float64Array(6);
  const control = new Float64Array(3);
  const derivative = (t: number, y: Float64Array, out: Float64Array): void => {
    const { moon, sun } = bodies.at(t);
    out[0] = y[3]!; out[1] = y[4]!; out[2] = y[5]!;
    pointMassAccelerationInto(y, moon, sun, out, 3);
    out[3] = out[3]! + control[0]!; out[4] = out[4]! + control[1]!; out[5] = out[5]! + control[2]!;
  };
  const position = (index: number): Vector3 => [states[index]![0]!, states[index]![1]!, states[index]![2]!];
  const velocity = (index: number): Vector3 => [states[index]![3]!, states[index]![4]!, states[index]![5]!];
  const frameBody = (t: number): { positionM: Vector3; velocityMps: Vector3 } => {
    if (config.frameBody !== "moon") return { positionM: [0, 0, 0], velocityMps: [0, 0, 0] };
    const a = bodies.at(t + 30).moon, b = bodies.at(t - 30).moon;
    return { positionM: bodies.at(t).moon, velocityMps: [(a[0] - b[0]) / 60, (a[1] - b[1]) / 60, (a[2] - b[2]) / 60] };
  };
  /** Where a node is for a follower; null for the ground. */
  const nodePosition = (node: number, follower: number): Vector3 | null => {
    const id = nodes[node]!.at;
    if (id === GROUND) return null;
    return position(id === FOLLOWER ? FIRST_FOLLOWER + follower : relayIndex.get(id)!);
  };
  const hopLightS = (from: number, follower: number): number => {
    const a = nodePosition(from, follower), b = nodePosition(from + 1, follower);
    return (a && b ? distance(a, b) : norm((a ?? b)!)) / SPEED_OF_LIGHT_MPS;
  };
  const sensorLightS = (follower: number): number => {
    const sensor = nodePosition(0, follower);
    return (sensor ? distance(sensor, position(TARGET)) : norm(position(TARGET))) / SPEED_OF_LIGHT_MPS;
  };
  const remainingLightS = (from: number, follower: number): number => {
    let total = 0;
    for (let node = from; node < last; node++) total += hopLightS(node, follower);
    return total;
  };

  // Nominal loop delay: sampling, processing and light time along the path at the start.
  const delayS = config.measurementIntervalS / 2 + h + processing.reduce((a, b) => a + b, 0) + sensorLightS(0) + remainingLightS(0, 0);
  const gain = Math.min(MAX_VELOCITY_GAIN_PER_S, GAIN_DELAY_PRODUCT / delayS);
  const limit = config.maxAccelerationMps2;
  const predictCommand = (measurement: Measurement, applyAt: number): Vector3 => {
    const dt = applyAt - measurement.timeUnixS;
    // e: aim point relative to the follower; ė: its rate (aim velocity − follower velocity).
    const rate = sub(measurement.aimVelocityMps, measurement.followerVelocityMps);
    const error = sub(measurement.aimM, measurement.followerM).map((value, i) => value + rate[i]! * dt) as unknown as Vector3;
    const size = norm(error);
    // Wanted ė: shrink e at a speed the follower can brake from with half its acceleration,
    // capped, and linear (gain/4) close in so the two loops stay well separated.
    const speed = Math.min(config.maxClosingSpeedMps, Math.sqrt(limit * size), (gain / 4) * size);
    const wanted: Vector3 = size > 0 ? [-error[0] * speed / size, -error[1] * speed / size, -error[2] * speed / size] : [0, 0, 0];
    // The follower's own acceleration lowers ė, so push in the direction of ė − ė_wanted.
    const a: Vector3 = [0, 1, 2].map(i => gain * (rate[i]! - wanted[i]!)) as unknown as Vector3;
    const magnitude = norm(a);
    return magnitude > limit ? [a[0] * limit / magnitude, a[1] * limit / magnitude, a[2] * limit / magnitude] : a;
  };

  // Standoff aim offsets in the target's RTN frame: trail, lead, above, below, ...
  const offsetsRtn: Vector3[] = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0.7, -0.7, 0], [-0.7, 0.7, 0]];
  const burns = [...config.targetBurns].sort((a, b) => a.timeOffsetS - b.timeOffsetS);
  let nextBurn = 0;

  let messages: Message[] = [];
  const active: (ActiveCommand | null)[] = Array.from({ length: followerCount }, () => null);
  const latencies: number[] = [];
  const zeros = (): number[] => Array<number>(followerCount).fill(0);
  const firstHold: (number | null)[] = Array<number | null>(followerCount).fill(null);
  const holdSteps = zeros(), stepsAfterHold = zeros(), losses = zeros(), maxRangeAfter = zeros(), deltaV = zeros();
  const ageSum = zeros(), ageSteps = zeros(), maxAge = zeros(), coastSteps = zeros();
  const gapStart: (number | null)[] = Array<number | null>(followerCount).fill(null);
  const longestGap = zeros();
  const holding = Array<boolean>(followerCount).fill(false);
  let openSteps = 0;
  let sensingSteps = 0;

  const series = {
    timesUnixS: [] as number[],
    rangeM: Array.from({ length: followerCount }, () => [] as number[]),
    commandAgeS: Array.from({ length: followerCount }, () => [] as number[]),
    pathOpen: [] as boolean[],
  };

  for (let step = 0; step <= steps; step++) {
    const t = start + step * h;
    const { moon } = bodies.at(t);
    const targetM = position(TARGET);

    // Scripted burns of the target.
    while (nextBurn < burns.length && start + burns[nextBurn]!.timeOffsetS <= t + 1e-9) {
      const body = frameBody(t);
      const dv = rtnToEci(rtnBasis(targetM, velocity(TARGET), body.positionM, body.velocityMps), burns[nextBurn]!.deltaVRtnMps);
      for (let i = 0; i < 3; i++) states[TARGET]![3 + i]! += dv[i]!;
      nextBurn++;
    }

    // Link state this step, worked out once per pair of places.
    const links = new Map<string, boolean>();
    const groundReaches = (pointM: Vector3, key: string): boolean => {
      let open = links.get(`ground|${key}`);
      if (open === undefined) {
        open = scheduled(t) && stations.some(station => stationReaches(station, t, pointM, moon));
        links.set(`ground|${key}`, open);
      }
      return open;
    };
    const placeKey = (node: number, follower: number): string => nodes[node]!.at === FOLLOWER ? `f${follower}` : nodes[node]!.at;
    const hopOpen = (from: number, follower: number): boolean => {
      const a = nodePosition(from, follower), b = nodePosition(from + 1, follower);
      if (!a || !b) return groundReaches((a ?? b)!, placeKey(a ? from : from + 1, follower));
      const keyA = placeKey(from, follower), keyB = placeKey(from + 1, follower);
      if (keyA === keyB) return true;
      const key = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
      let open = links.get(key);
      if (open === undefined) { open = earthMoonLineOfSight(a, b, moon); links.set(key, open); }
      return open;
    };
    const sees = Array.from({ length: followerCount }, (_, follower) => {
      const sensor = nodePosition(0, follower);
      if (!sensor) return groundReaches(targetM, "target");
      if (path.sensorRangeM !== undefined && distance(sensor, targetM) > path.sensorRangeM) return false;
      const key = `${placeKey(0, follower)}|target`;
      let open = links.get(key);
      if (open === undefined) { open = earthMoonLineOfSight(sensor, targetM, moon); links.set(key, open); }
      return open;
    });
    const followerOpen = sees.map((seen, follower) => {
      if (!seen) return false;
      for (let node = 0; node < last; node++) if (!hopOpen(node, follower)) return false;
      return true;
    });
    const open = followerOpen.every(Boolean);
    if (open) openSteps++;
    if (sees.some(Boolean)) sensingSteps++;

    // New measurements, one per follower whose sensor sees the target.
    if (step % measureEvery === 0) {
      const targetVelocity = velocity(TARGET);
      const body = frameBody(t);
      const basis = rtnBasis(targetM, targetVelocity, body.positionM, body.velocityMps);
      for (let i = 0; i < followerCount; i++) {
        if (!sees[i]) continue;
        const offset = rtnToEci(basis, offsetsRtn[i % offsetsRtn.length]!);
        const measurement: Measurement = {
          timeUnixS: t,
          aimM: [targetM[0] + offset[0] * config.standoffM, targetM[1] + offset[1] * config.standoffM, targetM[2] + offset[2] * config.standoffM],
          aimVelocityMps: targetVelocity,
          followerM: position(FIRST_FOLLOWER + i),
          followerVelocityMps: velocity(FIRST_FOLLOWER + i),
        };
        messages.push({ follower: i, measurement, node: 0, readyAt: t + sensorLightS(i) + processing[0]!, command: null, delivered: false });
      }
    }

    // Move messages along the path; several hops may complete within one step when nothing blocks them.
    for (const message of messages) {
      for (let guard = 0; guard <= 2 * nodes.length && !message.delivered && message.readyAt <= t + 1e-9; guard++) {
        const node = message.node, i = message.follower;
        if (node === decider && message.command === null) message.command = predictCommand(message.measurement, message.readyAt + remainingLightS(node, i));
        if (node === last) { message.delivered = true; break; }
        if (!hopOpen(node, i)) break;
        message.readyAt = Math.max(message.readyAt, t) + hopLightS(node, i) + processing[node + 1]!;
        message.node = node + 1;
      }
    }
    // Latest-only queueing: of the messages waiting at (or relayed through) a node, keep the newest per follower.
    const waiting = (message: Message): boolean => !message.delivered && message.node !== last && message.readyAt !== Number.POSITIVE_INFINITY
      && (message.readyAt <= t + 1e-9 || (message.node !== decider && processing[message.node] === 0));
    const newest = new Map<string, number>();
    for (const message of messages) {
      if (!waiting(message)) continue;
      const key = `${message.follower}|${message.node}`;
      newest.set(key, Math.max(newest.get(key) ?? -Infinity, message.measurement.timeUnixS));
    }
    for (const message of messages) {
      if (waiting(message) && message.measurement.timeUnixS < newest.get(`${message.follower}|${message.node}`)!) message.readyAt = Number.POSITIVE_INFINITY;
    }
    // Deliveries take effect if newer than the command in force.
    for (const message of messages) {
      if (!message.delivered || message.readyAt > t + 1e-9) continue;
      const current = active[message.follower];
      latencies.push(message.readyAt - message.measurement.timeUnixS);
      if (!current || message.measurement.timeUnixS > current.measurementTimeUnixS) {
        active[message.follower] = { measurementTimeUnixS: message.measurement.timeUnixS, arrivedUnixS: message.readyAt, accelerationMps2: message.command! };
      }
      message.readyAt = Number.POSITIVE_INFINITY;
    }
    messages = messages.filter(message => message.readyAt !== Number.POSITIVE_INFINITY);

    // Metrics at this instant.
    const sample = step % sampleEvery === 0 || step === steps;
    if (sample) { series.timesUnixS.push(t); series.pathOpen.push(open); }
    for (let i = 0; i < followerCount; i++) {
      const range = distance(position(FIRST_FOLLOWER + i), targetM);
      const command = active[i] ?? null;
      const valid = command !== null && t - command.arrivedUnixS <= config.commandTimeoutS;
      const age = command !== null && valid ? t - command.measurementTimeUnixS : Number.NaN;
      if (valid) { ageSum[i]! += age; ageSteps[i]!++; maxAge[i] = Math.max(maxAge[i]!, age); } else coastSteps[i]!++;
      const within = range <= config.holdRangeM;
      if (within && firstHold[i] === null) firstHold[i] = t - start;
      if (firstHold[i] !== null) {
        stepsAfterHold[i]!++;
        if (within) {
          holdSteps[i]!++;
          if (gapStart[i] !== null) { longestGap[i] = Math.max(longestGap[i]!, t - gapStart[i]!); gapStart[i] = null; }
        } else {
          if (holding[i]) { losses[i]!++; gapStart[i] = t; }
          if (gapStart[i] !== null) longestGap[i] = Math.max(longestGap[i]!, t - gapStart[i]!);
        }
        maxRangeAfter[i] = Math.max(maxRangeAfter[i]!, range);
      }
      holding[i] = within;
      if (sample) { series.rangeM[i]!.push(range); series.commandAgeS[i]!.push(age); }
    }
    if (step === steps) break;

    // Integrate one step: target and relays ballistic, followers under their command.
    for (let b = 0; b < ids.length; b++) {
      control.fill(0);
      const follower = b - FIRST_FOLLOWER;
      if (follower >= 0 && follower < followerCount) {
        const command = active[follower];
        if (command && t - command.arrivedUnixS <= config.commandTimeoutS) {
          control.set(command.accelerationMps2);
          deltaV[follower]! += norm(command.accelerationMps2) * h;
        }
      }
      const y = states[b]!;
      derivative(t, y, k0);
      rkf78Step(derivative, t, y, h, k0, work, yNew, err);
      y.set(yNew);
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const followers = config.followerIds.map((id, i): FollowerOutcome => ({
    id, name: byId.get(id)!.name,
    firstHoldS: firstHold[i]!,
    holdFraction: stepsAfterHold[i] ? holdSteps[i]! / stepsAfterHold[i]! : 0,
    holdLosses: losses[i]!,
    longestGapS: longestGap[i]!,
    finalRangeM: series.rangeM[i]!.at(-1)!,
    maxRangeAfterHoldM: maxRangeAfter[i]!,
    deltaVMps: deltaV[i]!,
    meanCommandAgeS: ageSteps[i] ? ageSum[i]! / ageSteps[i]! : Number.NaN,
    maxCommandAgeS: maxAge[i]!,
    coastFraction: coastSteps[i]! / (steps + 1),
  }));
  return {
    pathId: path.id, pathName: commandPathName(path), processingS: processing[decider]!,
    continuousGround: usesGround && continuousGround, startUnixS: start, durationS: steps * h,
    velocityGainPerS: gain, nominalDelayS: delayS,
    followers,
    pathAvailability: openSteps / (steps + 1),
    sensingAvailability: sensingSteps / (steps + 1),
    meanLatencyS: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : Number.NaN,
    p95LatencyS: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))]! : Number.NaN,
    maxLatencyS: sorted.length ? sorted.at(-1)! : Number.NaN,
    deliveredCommands: sorted.length,
    meanHoldFraction: followers.reduce((sum, follower) => sum + follower.holdFraction, 0) / followers.length,
    targetBurnTimesUnixS: burns.map(burn => start + burn.timeOffsetS),
    series,
  };
}

export interface ControlLoopComparison {
  /** The path the scenario represents. */
  readonly pathId: string;
  /** One run per path, in the order the scenario lists them. */
  readonly results: readonly ControlLoopResult[];
  /** The swept path re-flown with continuous ground time and other processing times. */
  readonly sweep: readonly ControlLoopResult[];
}

/** Flies every command path, plus the sweep if the scenario asks for one. */
export function compareControlLoop(mission: Mission, config: ControlLoopConfig): ControlLoopComparison {
  validateControlLoop(config, mission);
  const results = config.paths.map(path => simulateControlLoop(mission, config, { pathId: path.id }));
  const sweep: ControlLoopResult[] = [];
  if (config.sweep) {
    const path = config.paths.find(item => item.id === config.sweep!.pathId)!;
    const configured = path.nodes.find(node => node.decides)!.processingS ?? 0;
    const usesGround = path.nodes.some(node => node.at === GROUND);
    if (usesGround && config.groundWindows?.length) sweep.push(simulateControlLoop(mission, config, { pathId: path.id, continuousGround: true }));
    for (const value of config.sweep.processingS) {
      finite(value, "sweep processing time");
      if (value !== configured) sweep.push(simulateControlLoop(mission, config, { pathId: path.id, processingS: value, continuousGround: true }));
    }
  }
  return { pathId: scenarioPath(config).id, results, sweep };
}
