// The frame graph: every coordinate frame in a scenario, by name, with its parent, and the
// transform between any two of them at one moment.
//
// Built-in frames, always present:
//   ECI          inertial, Earth-centred (the root)
//   ECEF         Earth-fixed, Earth-centred
//   MOON         inertial axes, centred on the Moon
//   MOON_FIXED   the Moon's body-fixed axes (IAU 2009), centred on the Moon
// Frames each object brings with it ("<object id>/<name>"):
//   <satellite>/lvlh       +Z nadir, +X along track, +Y against the orbit normal
//   <satellite>/body       the bus attitude, with the attitude offset (satellites with a bus)
//   <satellite>/<sensor>   the sensor's axes, +Z along the boresight
//   <station>/enu, <mover>/enu   x east, y north, z up, at the site
// and the scenario's own frames (Mission.frames: fixed, table and alignConstrain), each placed
// in a parent frame.
//
// Each frame is defined once, by the code that owns it (lvlhAxes, satelliteBodyAxes,
// sensorBasis, enuAxesEci); the graph only names them, places them and composes them. Poses
// are computed on demand for one snapshot and kept, so asking for many transforms in a step
// costs one evaluation per frame.

import { moonPositionEciM } from "../environment/moon.ts";
import { moonFixedVectorToEci } from "../environment/moon-orientation.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import { mountedSensors, sensorBasis, type SensorTargetResolver } from "../sensors/sensors.ts";
import { alignConstrainAxes, quaternionAxes, satelliteBodyAxes } from "../spacecraft/attitude.ts";
import { attitudeCentre } from "../scenario/central-body.ts";
import type { FrameOrientation, FrameTarget, Mission, MissionSnapshot, UserFrame, Vector3 } from "../types.ts";
import { extensionFields, validateExtensionFields } from "../scenario/extension-fields.ts";
import { add, cross, magnitude, scale, subtract } from "../vector.ts";
import { ecefVectorToEci } from "./frames.ts";
import { composeAxes, enuAxesEci, eulerAxes, IDENTITY_AXES, lvlhAxes, normalizeQuaternion, slerpQuaternion, vectorFromAxes, vectorToAxes, type FrameAxes } from "./local-frames.ts";

export type FrameKind = "inertial" | "earthFixed" | "moonInertial" | "moonFixed" | "lvlh" | "body" | "sensor" | "enu" | "user";

export interface FrameDefinition {
  readonly id: string;
  /** The frame this one is described relative to; null only for ECI. */
  readonly parent: string | null;
  readonly kind: FrameKind;
  /** The object the frame is attached to, for object frames. */
  readonly objectId?: string;
  readonly description: string;
  /** The scenario's definition, for user frames. */
  readonly frame?: UserFrame;
}

/** Where a frame is at one moment, relative to ECI: its origin and its axes. */
export interface FramePose {
  readonly originM: Vector3;
  readonly axes: FrameAxes;
}

/** Frame `from` as seen in frame `to`: its origin in `to`'s coordinates and its axes in `to`'s axes. */
export interface FrameTransform {
  readonly originM: Vector3;
  readonly axes: FrameAxes;
}

export const BUILT_IN_FRAME_IDS = ["ECI", "ECEF", "MOON", "MOON_FIXED"] as const;

/** Every frame a mission has, parents before children. Depends only on the mission, not the time. */
export function frameDefinitions(mission: Mission): readonly FrameDefinition[] {
  const frames = [...builtInFrameDefinitions(mission)];
  for (const frame of userFramesInOrder(mission.frames ?? [], new Set(frames.map(item => item.id)))) {
    frames.push({ id: frame.id, parent: frame.parent, kind: "user", description: frame.name ?? frame.id, frame });
  }
  return frames;
}

/** The built-in and per-object frames, which exist whatever the scenario's own frames are. */
function builtInFrameDefinitions(mission: Mission): readonly FrameDefinition[] {
  const frames: FrameDefinition[] = [
    { id: "ECI", parent: null, kind: "inertial", description: "Earth-centred inertial" },
    { id: "ECEF", parent: "ECI", kind: "earthFixed", description: "Earth-centred, Earth-fixed" },
    { id: "MOON", parent: "ECI", kind: "moonInertial", description: "Moon-centred, with ECI axes" },
    { id: "MOON_FIXED", parent: "MOON", kind: "moonFixed", description: "Moon-centred, Moon-fixed (IAU 2009)" },
  ];
  for (const satellite of mission.satellites) {
    const lvlh = `${satellite.id}/lvlh`;
    frames.push({ id: lvlh, parent: "ECI", kind: "lvlh", objectId: satellite.id, description: `${satellite.name}: local vertical, local horizontal` });
    const body = satellite.bus ? `${satellite.id}/body` : null;
    if (body) frames.push({ id: body, parent: "ECI", kind: "body", objectId: satellite.id, description: `${satellite.name}: body axes (attitude and offset)` });
    for (const sensor of satellite.sensors) {
      frames.push({ id: `${satellite.id}/${sensor.id}`, parent: body ?? lvlh, kind: "sensor", objectId: satellite.id, description: `${satellite.name}: ${sensor.name}` });
    }
  }
  for (const station of mission.stations) frames.push({ id: `${station.id}/enu`, parent: "ECEF", kind: "enu", objectId: station.id, description: `${station.name}: east, north, up` });
  for (const mover of mission.movers) frames.push({ id: `${mover.id}/enu`, parent: "ECEF", kind: "enu", objectId: mover.id, description: `${mover.name}: east, north, up` });
  return frames;
}

/** The frames of one mission at one moment. Build one per snapshot. */
export class FrameGraph {
  readonly definitions: readonly FrameDefinition[];
  private readonly byId: ReadonlyMap<string, FrameDefinition>;
  private readonly poses = new Map<string, FramePose>();
  private readonly mission: Mission;
  private readonly snapshot: MissionSnapshot;

  constructor(mission: Mission, snapshot: MissionSnapshot) {
    this.mission = mission;
    this.snapshot = snapshot;
    this.definitions = frameDefinitions(mission);
    const byId = new Map<string, FrameDefinition>();
    for (const definition of this.definitions) {
      if (byId.has(definition.id)) throw new RangeError(`Two frames are named "${definition.id}"`);
      byId.set(definition.id, definition);
    }
    this.byId = byId;
  }

  get timeUnixS(): number { return this.snapshot.timeUnixS; }

  has(id: string): boolean { return this.byId.has(id); }

  definition(id: string): FrameDefinition {
    const found = this.byId.get(id);
    if (!found) throw new RangeError(`Unknown frame "${id}"`);
    return found;
  }

  /** The frame's origin and axes in ECI. */
  pose(id: string): FramePose {
    const known = this.poses.get(id);
    if (known) return known;
    const pose = this.evaluate(this.definition(id));
    this.poses.set(id, pose);
    return pose;
  }

  /** Frame `from` expressed in frame `to`. */
  transform(from: string, to: string): FrameTransform {
    const a = this.pose(from), b = this.pose(to);
    return {
      originM: vectorToAxes(b.axes, subtract(a.originM, b.originM)),
      axes: { x: vectorToAxes(b.axes, a.axes.x), y: vectorToAxes(b.axes, a.axes.y), z: vectorToAxes(b.axes, a.axes.z) },
    };
  }

  /** A direction given in frame `from`, in frame `to`'s coordinates (origins do not matter). */
  vector(vector: Vector3, from: string, to: string): Vector3 {
    return vectorToAxes(this.pose(to).axes, vectorFromAxes(this.pose(from).axes, vector));
  }

  /** A point given in frame `from`, in frame `to`'s coordinates. */
  point(pointM: Vector3, from: string, to: string): Vector3 {
    const a = this.pose(from), b = this.pose(to);
    const eci = vectorFromAxes(a.axes, pointM);
    return vectorToAxes(b.axes, [eci[0] + a.originM[0] - b.originM[0], eci[1] + a.originM[1] - b.originM[1], eci[2] + a.originM[2] - b.originM[2]]);
  }

  private evaluate(definition: FrameDefinition): FramePose {
    const t = this.snapshot.timeUnixS;
    switch (definition.kind) {
      case "inertial": return { originM: [0, 0, 0], axes: IDENTITY_AXES };
      case "earthFixed": return { originM: [0, 0, 0], axes: rotated(IDENTITY_AXES, v => ecefVectorToEci(v, t)) };
      case "moonInertial": return { originM: moonPositionEciM(t), axes: IDENTITY_AXES };
      case "moonFixed": return { originM: this.pose("MOON").originM, axes: rotated(IDENTITY_AXES, v => moonFixedVectorToEci(v, t)) };
      case "lvlh": {
        // About the body the satellite orbits: the Moon for a lunar satellite.
        const state = this.satelliteState(definition.objectId!);
        const centre = attitudeCentre(this.satellite(definition.objectId!), t);
        const relative = centre ? { ...state, positionM: subtract(state.positionM, centre.positionM), velocityMps: subtract(state.velocityMps, centre.velocityMps) } : state;
        return { originM: state.positionM, axes: lvlhAxes(relative) };
      }
      case "body": {
        const satellite = this.satellite(definition.objectId!);
        const state = this.satelliteState(satellite.id);
        return { originM: state.positionM, axes: satelliteBodyAxes(satellite.bus!, state, attitudeCentre(satellite, t)) };
      }
      case "sensor": {
        const satellite = this.satellite(definition.objectId!);
        const sensorId = definition.id.slice(satellite.id.length + 1);
        const sensor = mountedSensors(satellite).find(item => item.id === sensorId);
        if (!sensor) throw new RangeError(`Unknown frame "${definition.id}"`);
        const state = this.satelliteState(satellite.id);
        const resolve: SensorTargetResolver = id => objectPosition(this.snapshot, id);
        return { originM: state.positionM, axes: sensorBasis(sensor, state, resolve) };
      }
      case "enu": {
        const id = definition.objectId!;
        const station = this.mission.stations.find(item => item.id === id);
        const mover = station ? null : this.snapshot.movers.find(item => item.id === id);
        const position = station?.position ?? mover?.position;
        const originM = station ? this.snapshot.stations.find(item => item.id === id)?.eciPositionM : mover?.eciPositionM;
        if (!position || !originM) throw new RangeError(`No position for frame "${definition.id}" at this time`);
        return { originM, axes: enuAxesEci(position.latitudeRad, position.longitudeRad, t) };
      }
      case "user": return this.evaluateUser(definition.frame!);
    }
  }

  private evaluateUser(frame: UserFrame): FramePose {
    const parent = this.pose(frame.parent);
    const originM = frame.originM ? add(parent.originM, vectorFromAxes(parent.axes, frame.originM)) : parent.originM;
    const orientation = frame.orientation;
    switch (orientation.type) {
      case "fixed": return { originM, axes: composeAxes(parent.axes, fixedAxes(orientation)) };
      case "table": return { originM, axes: composeAxes(parent.axes, quaternionAxes(tableQuaternion(orientation, this.snapshot.timeUnixS))) };
      case "alignConstrain": {
        const toward = (target: FrameTarget): Vector3 => {
          const direction = this.targetDirection(target, originM);
          if (!(magnitude(direction) > 0)) throw new RangeError(`Frame ${frame.id}: its target is at its own origin, so it has no direction`);
          return direction;
        };
        // When the two targets line up, ECI +Z (or +X) settles the turn about the primary axis.
        const primary = toward(orientation.primaryTarget);
        const fallback: Vector3 = magnitude(cross(primary, [0, 0, 1])) > 1e-6 * magnitude(primary) ? [0, 0, 1] : [1, 0, 0];
        return { originM, axes: alignConstrainAxes(orientation.primaryAxis, primary, orientation.secondaryAxis, toward(orientation.secondaryTarget), fallback) };
      }
    }
  }

  private targetDirection(target: FrameTarget, originM: Vector3): Vector3 {
    const t = this.snapshot.timeUnixS;
    if (target === "sun") return subtract(sunPositionEciM(t), originM);
    if (target === "moon") return subtract(moonPositionEciM(t), originM);
    if (target === "earth") return scale(originM, -1);
    if ("object" in target) {
      const position = objectPosition(this.snapshot, target.object);
      if (!position) throw new RangeError(`No position for "${target.object}" at this time`);
      return subtract(position, originM);
    }
    return vectorFromAxes(this.pose(target.frame).axes, target.axis);
  }

  private satellite(id: string) {
    const satellite = this.mission.satellites.find(item => item.id === id);
    if (!satellite) throw new RangeError(`Unknown satellite "${id}"`);
    return satellite;
  }

  private satelliteState(id: string) {
    const state = this.snapshot.satellites.find(item => item.id === id)?.eci;
    if (!state) throw new RangeError(`Satellite "${id}" has no state at this time`);
    return state;
  }
}

function rotated(axes: FrameAxes, map: (vector: Vector3) => Vector3): FrameAxes {
  return { x: map(axes.x), y: map(axes.y), z: map(axes.z) };
}

function objectPosition(snapshot: MissionSnapshot, id: string): Vector3 | null {
  return snapshot.satellites.find(item => item.id === id)?.eci.positionM
    ?? snapshot.stations.find(item => item.id === id)?.eciPositionM
    ?? snapshot.movers.find(item => item.id === id)?.eciPositionM
    ?? null;
}

function fixedAxes(orientation: Extract<FrameOrientation, { type: "fixed" }>): FrameAxes {
  if (orientation.quaternion) return quaternionAxes(normalizeQuaternion(orientation.quaternion));
  return eulerAxes(orientation.euler!.sequence, orientation.euler!.anglesRad);
}

/** The table's quaternion at a time: slerp between the rows around it, end rows held outside. */
function tableQuaternion(orientation: Extract<FrameOrientation, { type: "table" }>, timeUnixS: number): readonly [number, number, number, number] {
  const rows = orientation.rows;
  const at = (row: readonly number[]): readonly [number, number, number, number] => [row[1]!, row[2]!, row[3]!, row[4]!];
  const t = timeUnixS - orientation.epochUnixS;
  if (t <= rows[0]![0]!) return normalizeQuaternion(at(rows[0]!));
  if (t >= rows[rows.length - 1]![0]!) return normalizeQuaternion(at(rows[rows.length - 1]!));
  let low = 0, high = rows.length - 1;
  while (high - low > 1) { const middle = (low + high) >> 1; if (rows[middle]![0]! <= t) low = middle; else high = middle; }
  const a = rows[low]!, b = rows[high]!;
  return slerpQuaternion(at(a), at(b), (t - a[0]!) / (b[0]! - a[0]!));
}

// ---------------------------------------------------------------------------------------------
// Scenario frames: validation, order and copying.

export const MAX_USER_FRAMES = 256;
export const MAX_FRAME_TABLE_ROWS = 100_000;
const EULER_SEQUENCES = ["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX", "XYX", "XZX", "YXY", "YZY", "ZXZ", "ZYZ"];
const NAMED_TARGETS = ["sun", "moon", "earth"];

/** The frames a user frame needs before it can be placed: its parent and any frame it aims an axis along. */
function frameDependencies(frame: UserFrame): string[] {
  const dependencies = [frame.parent];
  if (frame.orientation.type === "alignConstrain") {
    for (const target of [frame.orientation.primaryTarget, frame.orientation.secondaryTarget]) {
      if (typeof target === "object" && target !== null && "frame" in target) dependencies.push(target.frame);
    }
  }
  return dependencies;
}

/** User frames with every frame they depend on first. Throws on an unknown frame or a cycle. */
function userFramesInOrder(frames: readonly UserFrame[], known: ReadonlySet<string>): UserFrame[] {
  const byId = new Map(frames.map(frame => [frame.id, frame]));
  const ordered: UserFrame[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (frame: UserFrame, path: string[]): void => {
    const mark = state.get(frame.id);
    if (mark === "done") return;
    if (mark === "visiting") throw new RangeError(`Frames depend on each other in a loop: ${[...path, frame.id].join(" → ")}`);
    state.set(frame.id, "visiting");
    for (const dependency of frameDependencies(frame)) {
      if (dependency === frame.id) throw new RangeError(`Frame ${frame.id} cannot depend on itself`);
      const user = byId.get(dependency);
      if (user) visit(user, [...path, frame.id]);
      else if (!known.has(dependency)) throw new RangeError(`Frame ${frame.id} refers to an unknown frame "${dependency}"`);
    }
    state.set(frame.id, "done");
    ordered.push(frame);
  };
  for (const frame of frames) visit(frame, []);
  return ordered;
}

function vector3(value: unknown, where: string, nonzero = false): void {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(item => typeof item === "number" && Number.isFinite(item))) throw new RangeError(`${where} must be three finite numbers`);
  if (nonzero && !(Math.hypot(...(value as number[])) > 0)) throw new RangeError(`${where} must not be zero`);
}

function validateTarget(target: unknown, where: string, objectIds: ReadonlySet<string>): void {
  if (typeof target === "string") {
    if (!NAMED_TARGETS.includes(target)) throw new RangeError(`${where} must be sun, moon, earth, { "object": id } or { "frame": id, "axis": [x, y, z] }`);
    return;
  }
  if (typeof target !== "object" || target === null || Array.isArray(target)) throw new RangeError(`${where} must be sun, moon, earth, { "object": id } or { "frame": id, "axis": [x, y, z] }`);
  const record = target as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys === "object") {
    if (typeof record.object !== "string" || !objectIds.has(record.object)) throw new RangeError(`${where}.object must be the id of a satellite, station or mover`);
  } else if (keys === "axis,frame") {
    if (typeof record.frame !== "string") throw new RangeError(`${where}.frame must be a frame id`);
    vector3(record.axis, `${where}.axis`, true);
  } else {
    throw new RangeError(`${where} must be { "object": id } or { "frame": id, "axis": [x, y, z] }`);
  }
}

function validateOrientation(orientation: FrameOrientation, where: string, objectIds: ReadonlySet<string>): void {
  if (typeof orientation !== "object" || orientation === null || Array.isArray(orientation)) throw new RangeError(`${where} must be an object`);
  switch (orientation.type) {
    case "fixed": {
      if ((orientation.quaternion === undefined) === (orientation.euler === undefined)) throw new RangeError(`${where} needs exactly one of quaternion and euler`);
      if (orientation.quaternion !== undefined) {
        const q = orientation.quaternion;
        if (!Array.isArray(q) || q.length !== 4 || !q.every(item => typeof item === "number" && Number.isFinite(item))) throw new RangeError(`${where}.quaternion must be four finite numbers [x, y, z, w]`);
        if (Math.abs(Math.hypot(...q) - 1) > 1e-6) throw new RangeError(`${where}.quaternion must be unit length`);
      } else {
        const euler = orientation.euler!;
        if (typeof euler !== "object" || euler === null || !EULER_SEQUENCES.includes(euler.sequence)) throw new RangeError(`${where}.euler.sequence must be one of ${EULER_SEQUENCES.join(", ")}`);
        vector3(euler.anglesRad, `${where}.euler.anglesRad`);
      }
      return;
    }
    case "table": {
      if (typeof orientation.epochUnixS !== "number" || !Number.isFinite(orientation.epochUnixS)) throw new RangeError(`${where}.epochUnixS must be a finite number`);
      const rows = orientation.rows;
      if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_FRAME_TABLE_ROWS) throw new RangeError(`${where}.rows must hold 1 to ${MAX_FRAME_TABLE_ROWS} rows`);
      let previous = -Infinity;
      rows.forEach((row, index) => {
        if (!Array.isArray(row) || row.length !== 5 || !row.every(item => typeof item === "number" && Number.isFinite(item))) throw new RangeError(`${where}.rows[${index}] must be [t, x, y, z, w], five finite numbers`);
        if (!(row[0]! > previous)) throw new RangeError(`${where}.rows[${index}]: times must increase strictly`);
        if (!(Math.hypot(row[1]!, row[2]!, row[3]!, row[4]!) > 1e-9)) throw new RangeError(`${where}.rows[${index}]: the quaternion must not be zero`);
        previous = row[0]!;
      });
      return;
    }
    case "alignConstrain": {
      vector3(orientation.primaryAxis, `${where}.primaryAxis`, true);
      vector3(orientation.secondaryAxis, `${where}.secondaryAxis`, true);
      const p = orientation.primaryAxis, s = orientation.secondaryAxis;
      if (magnitude(cross(p, s)) < 1e-6 * magnitude(p) * magnitude(s)) throw new RangeError(`${where}: primaryAxis and secondaryAxis must not be parallel`);
      validateTarget(orientation.primaryTarget, `${where}.primaryTarget`, objectIds);
      validateTarget(orientation.secondaryTarget, `${where}.secondaryTarget`, objectIds);
      return;
    }
    default:
      throw new RangeError(`${where}.type must be fixed, table or alignConstrain`);
  }
}

/** Checks a scenario's frames: shapes, unique ids, known parents and targets, and no loops. */
export function validateUserFrames(mission: Mission): void {
  const frames = mission.frames;
  if (frames === undefined) return;
  if (!Array.isArray(frames) || frames.length > MAX_USER_FRAMES) throw new RangeError(`Mission frames must be an array with at most ${MAX_USER_FRAMES} entries`);
  const known = new Set(builtInFrameDefinitions(mission).map(item => item.id));
  const objectIds = new Set([...mission.satellites, ...mission.stations, ...mission.movers].map(item => item.id));
  const ids = new Set<string>();
  for (const frame of frames) {
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) throw new RangeError("Each frame must be an object");
    if (typeof frame.id !== "string" || frame.id.length === 0 || frame.id.length > 128 || frame.id.trim() !== frame.id) throw new RangeError("Frame id must be 1 to 128 characters without surrounding spaces");
    const where = `Frame ${frame.id}`;
    if (known.has(frame.id)) throw new RangeError(`${where}: the name is already taken by a built-in or object frame`);
    if (ids.has(frame.id)) throw new RangeError(`Duplicate frame id: ${frame.id}`);
    ids.add(frame.id);
    if (frame.name !== undefined && (typeof frame.name !== "string" || frame.name.length > 200)) throw new RangeError(`${where}: name must be text of at most 200 characters`);
    if (typeof frame.parent !== "string") throw new RangeError(`${where}: parent must be a frame id`);
    if (frame.originM !== undefined) vector3(frame.originM, `${where}.originM`);
    validateOrientation(frame.orientation, `${where}.orientation`, objectIds);
    validateExtensionFields(frame, where);
  }
  userFramesInOrder(frames, known);
}

const copy3 = (v: Vector3): Vector3 => [v[0], v[1], v[2]];

/** A deep copy of a frame (tables are shared: they can be large and are never edited in place). */
export function cloneUserFrame(frame: UserFrame): UserFrame {
  const orientation = frame.orientation;
  const copy: FrameOrientation = orientation.type === "fixed"
    ? { type: "fixed", ...(orientation.quaternion ? { quaternion: [orientation.quaternion[0], orientation.quaternion[1], orientation.quaternion[2], orientation.quaternion[3]] as const } : {}), ...(orientation.euler ? { euler: { sequence: orientation.euler.sequence, anglesRad: copy3(orientation.euler.anglesRad) } } : {}) }
    : orientation.type === "table"
      ? { type: "table", epochUnixS: orientation.epochUnixS, rows: orientation.rows }
      : { type: "alignConstrain", primaryAxis: copy3(orientation.primaryAxis), primaryTarget: cloneTarget(orientation.primaryTarget), secondaryAxis: copy3(orientation.secondaryAxis), secondaryTarget: cloneTarget(orientation.secondaryTarget) };
  return {
    id: frame.id, ...(frame.name !== undefined ? { name: frame.name } : {}), parent: frame.parent,
    ...(frame.originM ? { originM: copy3(frame.originM) } : {}),
    orientation: copy, ...extensionFields(frame),
  };
}

function cloneTarget(target: FrameTarget): FrameTarget {
  if (typeof target === "string") return target;
  return "object" in target ? { object: target.object } : { frame: target.frame, axis: copy3(target.axis) };
}
