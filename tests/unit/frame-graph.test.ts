import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FrameGraph, frameDefinitions } from "../../src/core/frames/frame-graph.ts";
import { ecefVectorToEci } from "../../src/core/frames/frames.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { enuAxesEci, lvlhAxes, type FrameAxes } from "../../src/core/frames/local-frames.ts";
import { moonPositionEciM } from "../../src/core/environment/moon.ts";
import { moonFixedVectorToEci } from "../../src/core/environment/moon-orientation.ts";
import { createDefaultMission, parseMission, serializeMission, simulateMission, snapshotTargetResolver } from "../../src/core/scenario/mission.ts";
import { checkSchema } from "../../src/core/scenario/schema-check.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { mountedSensors, sensorBasis } from "../../src/core/sensors/sensors.ts";
import { createDefaultBus } from "../../src/core/spacecraft/bus.ts";
import { satelliteBodyAxes } from "../../src/core/spacecraft/attitude.ts";
import { groundSkyFrame } from "../../src/core/view/cinematic-timeline.ts";
import type { Mission, UserFrame, Vector3 } from "../../src/core/types.ts";
import { cross, dot, magnitude, scale, subtract } from "../../src/core/vector.ts";

const base = createDefaultMission(946728000);
// Satellite 2 carries a bus turned off its profile, so its body and sensor frames differ from LVLH.
const mission: Mission = {
  ...base,
  satellites: base.satellites.map(satellite => satellite.id === "satellite-2"
    ? { ...satellite, bus: { ...createDefaultBus(), attitudeOffset: { azimuthRad: 0.4, elevationRad: 0.3 } } }
    : satellite),
};
const snapshot = simulateMission(mission, mission.epochUnixS + 1234);
const graph = new FrameGraph(mission, snapshot);
const t = snapshot.timeUnixS;

const near = (a: Vector3, b: Vector3, tolerance: number, what: string): void => {
  assert.ok(magnitude(subtract(a, b)) <= tolerance, `${what}: ${a} vs ${b}`);
};
const sameAxes = (a: FrameAxes, b: FrameAxes, what: string, tolerance = 1e-12): void => {
  near(a.x, b.x, tolerance, `${what} x`);
  near(a.y, b.y, tolerance, `${what} y`);
  near(a.z, b.z, tolerance, `${what} z`);
};

test("every frame has a unique id and a parent listed before it, rooted at ECI", () => {
  const definitions = frameDefinitions(mission);
  const seen = new Set<string>();
  for (const definition of definitions) {
    assert.ok(!seen.has(definition.id), `duplicate ${definition.id}`);
    if (definition.parent === null) assert.equal(definition.id, "ECI");
    else assert.ok(seen.has(definition.parent), `${definition.id}'s parent ${definition.parent} comes first`);
    seen.add(definition.id);
  }
  for (const id of ["ECI", "ECEF", "MOON", "MOON_FIXED", "satellite-1/lvlh", "satellite-1/sensor-1", "satellite-2/body", "satellite-2/sensor-2", "station-1/enu", "mover-1/enu"]) {
    assert.ok(graph.has(id), id);
  }
  assert.equal(graph.has("satellite-1/body"), false, "no body frame without a bus");
  assert.equal(graph.definition("satellite-2/sensor-2").parent, "satellite-2/body");
  assert.equal(graph.definition("satellite-1/sensor-1").parent, "satellite-1/lvlh");
  assert.throws(() => graph.pose("satellite-9/lvlh"), /Unknown frame/);
  assert.throws(() => graph.transform("ECI", "nowhere"), /Unknown frame/);
});

test("built-in frames match the Earth and Moon rotations they name", () => {
  const ecef = graph.pose("ECEF");
  near(ecef.originM, [0, 0, 0], 0, "ECEF origin");
  sameAxes(ecef.axes, { x: ecefVectorToEci([1, 0, 0], t), y: ecefVectorToEci([0, 1, 0], t), z: ecefVectorToEci([0, 0, 1], t) }, "ECEF");
  const moonFixed = graph.pose("MOON_FIXED");
  near(moonFixed.originM, moonPositionEciM(t), 1e-6, "Moon origin");
  near(graph.pose("MOON").originM, moonPositionEciM(t), 1e-6, "MOON origin");
  sameAxes(moonFixed.axes, { x: moonFixedVectorToEci([1, 0, 0], t), y: moonFixedVectorToEci([0, 1, 0], t), z: moonFixedVectorToEci([0, 0, 1], t) }, "MOON_FIXED");
  // A point on the Earth's surface, given in ECEF, lands where the ECEF→ECI conversion puts it.
  const site = geodeticToEcef({ latitudeRad: 0.6, longitudeRad: -1.4, heightM: 0 });
  near(graph.point(site, "ECEF", "ECI"), ecefVectorToEci(site, t), 1e-6, "ECEF point");
});

test("object frames are the ones the sensor, attitude and camera code use", () => {
  for (const id of ["satellite-1", "satellite-2"]) {
    const satellite = mission.satellites.find(item => item.id === id)!;
    const state = snapshot.satellites.find(item => item.id === id)!.eci;
    const lvlh = graph.pose(`${id}/lvlh`);
    near(lvlh.originM, state.positionM, 0, `${id} origin`);
    sameAxes(lvlh.axes, lvlhAxes(state), `${id}/lvlh`);
    const sensor = mountedSensors(satellite)[0]!;
    sameAxes(graph.pose(`${id}/${sensor.id}`).axes, sensorBasis(sensor, state, snapshotTargetResolver(snapshot)), `${id} sensor`);
  }
  const state = snapshot.satellites.find(item => item.id === "satellite-2")!.eci;
  const body = graph.pose("satellite-2/body").axes;
  sameAxes(body, satelliteBodyAxes(mission.satellites[1]!.bus!, state), "satellite-2/body");
  // The offset tips the body (and so the sensor) away from nadir.
  assert.ok(dot(graph.pose("satellite-2/sensor-2").axes.z, lvlhAxes(state).z) < Math.cos(0.2));
  // Ground camera frames and station frames agree.
  for (const id of ["station-1", "mover-1"]) {
    const sky = groundSkyFrame(id, mission, snapshot);
    sameAxes(graph.pose(`${id}/enu`).axes, { x: sky.east, y: sky.north, z: sky.up }, `${id}/enu`);
  }
});

test("analytic east-north-up agrees with stepping along the surface, poles included", () => {
  // The cinematic ground camera used to difference surface points; the shared frame is analytic.
  const point = (lat: number, lon: number, h: number): Vector3 => ecefVectorToEci(geodeticToEcef({ latitudeRad: lat, longitudeRad: lon, heightM: h }), t);
  const unit = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));
  for (const [lat, lon] of [[0.6, -1.4], [-0.3, 2.2], [Math.PI / 2, 0.7], [-Math.PI / 2, -2.1], [0, 0]] as const) {
    const up = unit(subtract(point(lat, lon, 1200), point(lat, lon, 200)));
    const step = lat > Math.PI / 2 - 1e-4 ? -1e-5 : 1e-5;
    const towards = subtract(point(lat + step, lon, 200), point(lat, lon, 200));
    const flat = step > 0 ? towards : scale(towards, -1);
    const north = unit(subtract(flat, scale(up, dot(flat, up))));
    const axes = enuAxesEci(lat, lon, t);
    near(axes.z, up, 1e-9, `up at ${lat}`);
    near(axes.y, north, 1e-6, `north at ${lat}`);
    near(axes.x, unit(cross(north, up)), 1e-6, `east at ${lat}`);
  }
});

test("transforms invert and compose: A to B to A gets back where it started", () => {
  const ids = ["ECI", "ECEF", "MOON_FIXED", "satellite-2/body", "satellite-2/sensor-2", "station-1/enu"];
  const vector: Vector3 = [0.3, -0.8, 0.52];
  const point: Vector3 = [1200e3, -40e3, 7e6];
  for (const a of ids) {
    for (const b of ids) {
      near(graph.vector(graph.vector(vector, a, b), b, a), vector, 1e-12, `vector ${a}→${b}→${a}`);
      near(graph.point(graph.point(point, a, b), b, a), point, 1e-3, `point ${a}→${b}→${a}`);
      // transform(a, b) places a's origin and axes in b, consistent with point() and vector().
      const transform = graph.transform(a, b);
      near(transform.originM, graph.point([0, 0, 0], a, b), 1e-3, `origin ${a} in ${b}`);
      near(transform.axes.z, graph.vector([0, 0, 1], a, b), 1e-12, `z of ${a} in ${b}`);
    }
  }
  // A station's own position is the origin of its frame.
  const station = snapshot.stations.find(item => item.id === "station-1")!;
  near(graph.point(station.eciPositionM, "ECI", "station-1/enu"), [0, 0, 0], 1e-3, "station at its own origin");
  // Straight up from the station, in its own frame, is +Z.
  near(graph.vector(graph.pose("station-1/enu").axes.z, "ECI", "station-1/enu"), [0, 0, 1], 1e-12, "up is +Z");
});

// ---------------------------------------------------------------------------------------------
// Scenario frames

const schema = JSON.parse(readFileSync(new URL("../../schema/scenario.schema.json", import.meta.url), "utf8")) as Record<string, unknown>;
const epoch = mission.epochUnixS;
const s = Math.SQRT1_2;
const userFrames: UserFrame[] = [
  { id: "antenna", name: "Ka antenna", parent: "satellite-2/body", originM: [0, 0, 2], orientation: { type: "fixed", euler: { sequence: "ZYX", anglesRad: [Math.PI / 2, Math.PI / 2, 0] } }, "x-vendor": "acme" },
  { id: "quarter-turn", parent: "ECI", orientation: { type: "fixed", quaternion: [0, 0, s, s] } },
  { id: "gimbal", parent: "satellite-2/body", orientation: { type: "table", epochUnixS: epoch, rows: [[0, 0, 0, 0, 1], [100, 0, 0, s, s], [200, 0, 0, 1, 0]] } },
  { id: "to-relay", parent: "satellite-2/lvlh", orientation: { type: "alignConstrain", primaryAxis: [0, 0, 1], primaryTarget: { object: "satellite-5" }, secondaryAxis: [1, 0, 0], secondaryTarget: "sun" } },
  // Depends on a frame listed after it, through its target.
  { id: "polar", parent: "station-1/enu", orientation: { type: "alignConstrain", primaryAxis: [1, 0, 0], primaryTarget: { frame: "pole", axis: [0, 0, 1] }, secondaryAxis: [0, 1, 0], secondaryTarget: "earth" } },
  { id: "pole", parent: "quarter-turn", orientation: { type: "fixed", quaternion: [0, 0, 0, 1] } },
];
const withFrames = (frames: unknown[], base: Mission = mission): string => JSON.stringify({ ...base, frames });

test("scenario frames are read, kept through save, accepted by the schema, and listed after what they depend on", () => {
  const parsed = parseMission(withFrames(userFrames));
  assert.equal(parsed.frames?.length, userFrames.length);
  const saved = JSON.parse(serializeMission(parsed)) as Mission;
  assert.deepEqual(saved.frames, JSON.parse(JSON.stringify(userFrames)));
  assert.equal((saved.frames![0] as unknown as Record<string, unknown>)["x-vendor"], "acme");
  assert.deepEqual(checkSchema(saved, schema), []);
  const order = frameDefinitions(parsed).map(item => item.id);
  assert.ok(order.indexOf("pole") < order.indexOf("polar"), "a target frame comes before the frame aimed at it");
  assert.ok(order.indexOf("satellite-2/body") < order.indexOf("antenna"));
});

test("fixed frames: Euler sequences are intrinsic, quaternions map frame vectors to the parent, and they follow their parent", () => {
  const parsed = parseMission(withFrames(userFrames));
  const at = simulateMission(parsed, epoch + 50);
  const frames = new FrameGraph(parsed, at);
  // A quarter turn about +Z: frame +X lies along ECI +Y.
  sameAxes(frames.pose("quarter-turn").axes, { x: [0, 1, 0], y: [-1, 0, 0], z: [0, 0, 1] }, "quaternion", 1e-12);
  // ZYX (90°, 90°, 0): about Z, then about the new Y (which is the old −X), so +X ends on −Z.
  const antenna = frames.transform("antenna", "satellite-2/body");
  sameAxes(antenna.axes, { x: [0, 0, -1], y: [-1, 0, 0], z: [0, 1, 0] }, "euler", 1e-12);
  near(antenna.originM, [0, 0, 2], 1e-6, "origin in the parent");
  // The origin offset turns with the body: 2 m along the body's +Z.
  const body = frames.pose("satellite-2/body");
  near(frames.pose("antenna").originM, [body.originM[0] + 2 * body.axes.z[0], body.originM[1] + 2 * body.axes.z[1], body.originM[2] + 2 * body.axes.z[2]], 1e-6, "origin in ECI");
});

test("table frames interpolate along the shortest arc and hold their end rows", () => {
  const parsed = parseMission(withFrames(userFrames));
  const turn = (seconds: number) => new FrameGraph(parsed, simulateMission(parsed, epoch + seconds)).transform("gimbal", "satellite-2/body").axes.x;
  const angle = (seconds: number) => Math.atan2(turn(seconds)[1], turn(seconds)[0]);
  // Rows are 0°, 90° and 180° about Z: the angle runs evenly between them.
  for (const [seconds, degrees] of [[0, 0], [50, 45], [100, 90], [150, 135], [-30, 0], [999, 180]] as const) {
    assert.ok(Math.abs(Math.abs(angle(seconds)) - degrees * Math.PI / 180) < 1e-9, `${degrees}° at ${seconds} s, got ${angle(seconds) * 180 / Math.PI}`);
  }
});

test("alignConstrain frames aim at objects, bodies and other frames' axes", () => {
  const parsed = parseMission(withFrames(userFrames));
  const at = simulateMission(parsed, epoch + 50);
  const frames = new FrameGraph(parsed, at);
  const pose = frames.pose("to-relay");
  const unit = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));
  const toRelay = unit(subtract(at.satellites.find(item => item.id === "satellite-5")!.eci.positionM, pose.originM));
  near(pose.axes.z, toRelay, 1e-9, "primary axis on the relay");
  // The secondary axis leans toward the Sun as far as it can: no other perpendicular does better.
  const toSun = unit(subtract(sunPositionEciM(at.timeUnixS), pose.originM));
  assert.ok(Math.abs(dot(pose.axes.y, toSun)) < 1e-9, "the Sun lies in the frame's XZ plane");
  assert.ok(dot(pose.axes.x, toSun) >= 0, "on the +X side");
  // The polar frame's +X runs along the pole frame's +Z (ECI +Z, since "pole" is a quarter turn about Z).
  near(frames.pose("polar").axes.x, [0, 0, 1], 1e-12, "aimed along another frame's axis");
  near(frames.pose("polar").originM, at.stations.find(item => item.id === "station-1")!.eciPositionM, 1e-6, "placed at its parent's origin");
});

test("frame mistakes are named: unknown parents and targets, clashes, loops and bad orientations", () => {
  const rejects = (frames: unknown[], message: RegExp, base?: Mission): void => {
    assert.throws(() => parseMission(withFrames(frames, base)), message);
  };
  const fixed = { type: "fixed", quaternion: [0, 0, 0, 1] };
  rejects([{ id: "a", parent: "nowhere", orientation: fixed }], /unknown frame "nowhere"/);
  rejects([{ id: "ECI", parent: "ECEF", orientation: fixed }], /already taken/);
  rejects([{ id: "satellite-1/lvlh", parent: "ECI", orientation: fixed }], /already taken/);
  rejects([{ id: "a", parent: "ECI", orientation: fixed }, { id: "a", parent: "ECI", orientation: fixed }], /Duplicate frame id/);
  rejects([{ id: "a", parent: "b", orientation: fixed }, { id: "b", parent: "a", orientation: fixed }], /loop: a → b → a/);
  rejects([{ id: "a", parent: "a", orientation: fixed }], /itself/);
  rejects([{ id: "a", parent: "satellite-1/body", orientation: fixed }], /unknown frame "satellite-1\/body"/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "fixed" } }], /exactly one of quaternion and euler/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "fixed", quaternion: [0, 0, 0, 2] } }], /unit length/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "fixed", euler: { sequence: "XXY", anglesRad: [0, 0, 0] } } }], /sequence must be one of/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "table", epochUnixS: 0, rows: [[10, 0, 0, 0, 1], [5, 0, 0, 0, 1]] } }], /increase strictly/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "table", epochUnixS: 0, rows: [[0, 0, 0, 0, 0]] } }], /must not be zero/);
  rejects([{ id: "a", parent: "ECI", orientation: { type: "spin" } }], /type must be fixed, table or alignConstrain/);
  const aim = (extra: Record<string, unknown>) => [{ id: "a", parent: "ECI", orientation: { type: "alignConstrain", primaryAxis: [0, 0, 1], primaryTarget: "sun", secondaryAxis: [1, 0, 0], secondaryTarget: "earth", ...extra } }];
  rejects(aim({ secondaryAxis: [0, 0, 2] }), /must not be parallel/);
  rejects(aim({ primaryTarget: { object: "ghost" } }), /satellite, station or mover/);
  rejects(aim({ primaryTarget: "mars" }), /must be sun, moon, earth/);
  rejects(aim({ primaryTarget: { frame: "ghost", axis: [0, 0, 1] } }), /unknown frame "ghost"/);
  rejects(aim({ primaryTarget: { frame: "ECI", axis: [0, 0, 0] } }), /must not be zero/);
  // A case that takes away what a frame hangs from does not produce a valid scenario.
  const cased = { ...mission, cases: [{ id: "no-sensor", name: "No sensor", set: { "satellites[satellite-2].sensors": [] } }] } as Mission;
  rejects([{ id: "a", parent: "satellite-2/sensor-2", orientation: fixed }], /case no-sensor/, cased);
  // With no frames at all, nothing changes.
  assert.equal(parseMission(JSON.stringify(mission)).frames, undefined);
});
