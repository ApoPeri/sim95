import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildCinematicMission, needsScenarioFile, prepareCinematic, prepareParsedCinematic } from "../../src/core/view/cinematic-scenario.ts";
import { CinematicScriptError, parseCinematicScript, type CameraShot } from "../../src/core/view/cinematic-script.ts";
import { DEFAULT_CINEMATIC_RATE, evaluateCinematic, keepCameraClear, MINIMUM_CAMERA_ALTITUDE_M, resolveCameraShot } from "../../src/core/view/cinematic-timeline.ts";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import { createDefaultMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { parseMission } from "../../src/core/index.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { ecefVectorToEci } from "../../src/core/frames/frames.ts";
import { sensorCoversTarget } from "../../src/core/sensors/sensors.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { interpolateCamera, turnCamera } from "../../src/app/viewer/camera-path.ts";
import { cross, dot, magnitude, scale, subtract } from "../../src/core/vector.ts";
import type { Vector3 } from "../../src/core/types.ts";

const guide = readFile(new URL("../../docs/cinematic-scripts.md", import.meta.url), "utf8");
const demo = createDefaultMission(946728000);

/** A camera shot as the parser fills it in, defaults and all. */
function shotOf(camera: Record<string, unknown>): CameraShot {
  return parseCinematicScript(minimal({}, [{ at: 0, camera }])).timeline.keyframes[0]!.camera!;
}

function minimal(overrides: Record<string, unknown> = {}, keyframes: unknown[] = [{ at: 0, camera: { type: "earth" } }]): Record<string, unknown> {
  return { format: "sim95-cinematic", version: 1, timeline: { durationS: 30, keyframes }, ...overrides };
}

function scaledEllipsoidRadius(positionM: readonly number[]): number {
  return Math.hypot(positionM[0]! / WGS84_SEMI_MAJOR_AXIS_M, positionM[1]! / WGS84_SEMI_MAJOR_AXIS_M, positionM[2]! / WGS84_SEMI_MINOR_AXIS_M);
}

function errorPath(action: () => unknown): string {
  try { action(); } catch (error) {
    assert.ok(error instanceof CinematicScriptError, String(error));
    return error.path;
  }
  assert.fail("expected a CinematicScriptError");
}

test("every JSON example in the format guide parses, builds its scenario and resolves every camera shot", async () => {
  const examples = [...(await guide).matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => match[1]!).filter(block => block.includes('"sim95-cinematic"'));
  assert.equal(examples.length, 4);
  for (const example of examples) {
    const { script, mission } = prepareCinematic(example, demo);
    for (let t = 0; t <= script.timeline.durationS; t += 0.5) {
      const frame = evaluateCinematic(script, mission.epochUnixS, t);
      const snapshot = simulateMission(mission, frame.simTimeUnixS);
      for (const part of [frame.camera.to, ...(frame.camera.from ? [frame.camera.from] : [])]) {
        const pose = resolveCameraShot(part.shot, part.elapsedS, mission, snapshot);
        assert.ok([...pose.positionM, ...pose.targetM, ...pose.up].every(Number.isFinite), `${script.title} @ ${t}s`);
        assert.ok(Math.abs(magnitude(pose.up) - 1) < 1e-9);
        assert.ok(scaledEllipsoidRadius(pose.positionM) >= 1, `${script.title} @ ${t}s: camera inside the Earth`);
      }
      const shot = frame.camera.to.shot;
      if (shot.type === "ground" && frame.camera.fraction === 1) {
        const station = mission.stations.find(item => item.id === shot.from);
        const target = snapshot.satellites.find(item => item.id === shot.target);
        if (station && target) assert.ok(observeGroundStation(station.position, target.ecef).visible, `${script.title}: ${shot.target} is below ${shot.from}'s horizon at ${t}s`);
      }
    }
  }
});

test("validation errors name the exact JSON path of the problem", () => {
  assert.equal(errorPath(() => parseCinematicScript("{ nope")), "$");
  assert.equal(errorPath(() => parseCinematicScript(minimal({ format: "other" }))), "$.format");
  assert.equal(errorPath(() => parseCinematicScript(minimal({ extra: 1 }))), "$.extra");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0 }]))), "$.timeline.keyframes[0].camera");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 1, camera: { type: "earth" } }]))), "$.timeline.keyframes[0].at");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "earth" } }, { at: 5, simTime: "2026-01-01T00:00:00Z", advanceSimS: 10 }]))), "$.timeline.keyframes[1]");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "orbit", target: "x", rangeKm: -1 } }]))), "$.timeline.keyframes[0].camera.rangeKm");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "earth" }, layers: { fog: true } }]))), "$.timeline.keyframes[0].layers.fog");
  assert.equal(errorPath(() => parseCinematicScript(minimal({ scenario: { epoch: "yesterday" } }))), "$.scenario.epoch");
  assert.equal(errorPath(() => prepareCinematic(minimal({ scenario: { epoch: "2026-01-01T00:00:00Z", constellations: [{ id: "c", walker: { total: 10, planes: 3, altitudeKm: 500, inclinationDeg: 50 } }] } }), demo)), "$.scenario.constellations[0].walker.planes");
  assert.equal(errorPath(() => prepareCinematic(minimal({ scenario: { epoch: "2026-01-01T00:00:00Z", satellites: [{ id: "a", constellation: "missing", orbit: { altitudeKm: 500, inclinationDeg: 0 } }] } }), demo)), "$.scenario.satellites[0].constellation");
  assert.equal(errorPath(() => prepareCinematic(minimal({}, [{ at: 0, camera: { type: "orbit", target: "iss" } }]), demo)), "$.timeline.keyframes[0].camera.target");
  assert.equal(errorPath(() => prepareCinematic(minimal({}, [{ at: 0, camera: { type: "ground", from: "satellite-1", target: "satellite-2" } }]), demo)), "$.timeline.keyframes[0].camera.from");
  assert.equal(errorPath(() => prepareCinematic(minimal({ scenario: { epoch: "2026-01-01T00:00:00Z", satellites: [{ id: "dup", orbit: { altitudeKm: 500, inclinationDeg: 0 } }], groundStations: [{ id: "dup", latDeg: 0, lonDeg: 0 }] } }), demo)), "$.scenario");
});

test("simulation time integrates rate changes, absolute jumps and relative jumps between keyframes", () => {
  const script = parseCinematicScript(minimal({}, [
    { at: 0, camera: { type: "earth" } },
    { at: 10, rate: 5 },
    { at: 20, simTime: "2030-01-01T00:00:00Z", rate: 0 },
    { at: 25, advanceSimS: 3600, rate: -2 },
  ]));
  const start = 1_000_000;
  assert.equal(evaluateCinematic(script, start, 4).simTimeUnixS, start + 4 * DEFAULT_CINEMATIC_RATE);
  assert.equal(evaluateCinematic(script, start, 15).simTimeUnixS, start + 10 * DEFAULT_CINEMATIC_RATE + 25);
  const jump = Date.parse("2030-01-01T00:00:00Z") / 1000;
  assert.equal(evaluateCinematic(script, start, 22).simTimeUnixS, jump);
  assert.equal(evaluateCinematic(script, start, 28).simTimeUnixS, jump + 3600 - 6);
  assert.equal(evaluateCinematic(script, start, 28).rate, -2);
});

test("camera blends ease between shots, captions expire, layers accumulate and looping wraps", () => {
  const script = parseCinematicScript(minimal({}, [
    { at: 0, camera: { type: "earth" }, layers: { names: true, links: false }, caption: "Hello", select: "satellite-1" },
    { at: 10, camera: { type: "orbit", target: "satellite-1" }, transitionS: 4, ease: "linear", layers: { links: true } },
    { at: 20, camera: { type: "orbit", target: "satellite-2" }, transitionS: 2, ease: "easeInOut", caption: { text: "Later", durationS: 1 }, select: "satellite-2" },
  ]));
  const at2 = evaluateCinematic(script, 0, 2);
  assert.equal(at2.caption, "Hello");
  assert.equal(at2.camera.from, null);
  assert.equal(evaluateCinematic(script, 0, 5).caption, null);
  const blend = evaluateCinematic(script, 0, 11);
  assert.equal(blend.camera.fraction, 0.25);
  assert.equal(blend.camera.from?.shot.type, "earth");
  assert.equal(blend.camera.to.elapsedS, 1);
  assert.deepEqual(blend.layers, { names: true, links: true });
  assert.equal(blend.selection, "satellite-1");
  assert.equal(evaluateCinematic(script, 0, 15).camera.from, null);
  assert.equal(evaluateCinematic(script, 0, 20.5).camera.fraction, 0.125);
  assert.equal(evaluateCinematic(script, 0, 20.5).caption, "Later");
  assert.equal(evaluateCinematic(script, 0, 21.5).caption, null);
  assert.equal(evaluateCinematic(script, 0, 21).selection, "satellite-2");
  assert.equal(evaluateCinematic(script, 0, 40).finished, true);
  const looping = parseCinematicScript({ ...minimal({}, [{ at: 0, camera: { type: "earth" }, caption: "Loop" }]), timeline: { durationS: 30, loop: true, keyframes: [{ at: 0, camera: { type: "earth" }, caption: "Loop" }] } });
  assert.equal(evaluateCinematic(looping, 0, 61).scriptTimeS, 1);
  assert.equal(evaluateCinematic(looping, 0, 61).finished, false);
});

test("camera shots place the camera at the requested range, altitude and viewpoint", () => {
  const mission = buildCinematicMission(parseCinematicScript(minimal({ scenario: {
    epoch: "2026-01-01T00:00:00Z",
    satellites: [{ id: "sat", orbit: { altitudeKm: 700, inclinationDeg: 30 } }],
    groundStations: [{ id: "gs", latDeg: 10, lonDeg: 20 }],
  } })).scenario!);
  const snapshot = simulateMission(mission, mission.epochUnixS + 300);
  const satellite = snapshot.satellites[0]!;
  const orbit = resolveCameraShot(shotOf({ type: "orbit", target: "sat", rangeKm: 250, azimuthDeg: 180, elevationDeg: 0, spinDegPerS: 0 }), 0, mission, snapshot);
  assert.ok(Math.abs(magnitude(subtract(orbit.positionM, satellite.eci.positionM)) - 250_000) < 1e-6);
  assert.deepEqual(orbit.targetM, satellite.eci.positionM);
  assert.ok(dot(subtract(orbit.positionM, satellite.eci.positionM), satellite.eci.velocityMps) < 0);
  const earth = resolveCameraShot(shotOf({ type: "earth", latDeg: 0, lonDeg: 0, altitudeKm: 10000 }), 0, mission, snapshot);
  assert.ok(Math.abs(magnitude(earth.positionM) - (WGS84_SEMI_MAJOR_AXIS_M + 10_000_000)) < 1e-6);
  assert.deepEqual(earth.targetM, [0, 0, 0]);
  const ground = resolveCameraShot(shotOf({ type: "ground", from: "gs", target: "sat" }), 0, mission, snapshot);
  const station = snapshot.stations[0]!.eciPositionM;
  assert.ok(Math.abs(magnitude(subtract(ground.positionM, station)) - 200) < 1e-3);
  assert.ok(Math.abs(dot(ground.up, subtract(ground.targetM, ground.positionM))) < 1e-3 * magnitude(subtract(ground.targetM, ground.positionM)));
  const spun = resolveCameraShot(shotOf({ type: "orbit", target: "sat", rangeKm: 250, azimuthDeg: 180, elevationDeg: 0, spinDegPerS: 90 }), 1, mission, snapshot);
  assert.ok(Math.abs(dot(subtract(spun.positionM, satellite.eci.positionM), subtract(orbit.positionM, satellite.eci.positionM))) < 1);
});

test("shots aimed below the surface skim the Earth instead of passing through it", () => {
  const mission = buildCinematicMission(parseCinematicScript(minimal({ scenario: {
    epoch: "2026-01-01T00:00:00Z",
    satellites: [{ id: "sat", orbit: { altitudeKm: 500, inclinationDeg: 0 } }],
    groundStations: [{ id: "gs", latDeg: 45, lonDeg: -20 }],
  } })).scenario!);
  const snapshot = simulateMission(mission, mission.epochUnixS);
  const underground = [
    { type: "orbit", target: "gs", rangeKm: 2000, azimuthDeg: 0, elevationDeg: -80, spinDegPerS: 0 },
    { type: "orbit", target: "sat", rangeKm: 20000, azimuthDeg: 0, elevationDeg: -60, spinDegPerS: 0 },
    { type: "orbit", target: "sat", rangeKm: 600, azimuthDeg: 0, elevationDeg: -89, spinDegPerS: 0 },
  ] as const;
  for (const shot of underground) {
    const pose = resolveCameraShot(shotOf(shot), 0, mission, snapshot);
    const height = ecefToGeodetic(pose.positionM).heightM;
    assert.ok(height > 0, `height ${height}`);
    assert.ok(height >= MINIMUM_CAMERA_ALTITUDE_M * WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M - 1e-6, `height ${height}`);
    assert.ok(Math.abs(magnitude(pose.up) - 1) < 1e-9);
  }
  const ground = resolveCameraShot(shotOf({ type: "ground", from: "gs", target: "sat" }), 0, mission, snapshot);
  assert.ok(Math.abs(ecefToGeodetic(ground.positionM).heightM - 200) < 1e-6);
});

test("ground shots look up from the observer: tracking, waiting on the horizon, fixed sky directions", () => {
  const mission = buildCinematicMission(parseCinematicScript(minimal({ scenario: {
    epoch: "2026-01-01T00:00:00Z",
    satellites: [{ id: "sat", orbit: { altitudeKm: 500, inclinationDeg: 50 } }],
    groundStations: [{ id: "gs", latDeg: 40, lonDeg: 10 }],
    movers: [{ id: "ship", type: "ship", waypoints: [{ atS: 0, latDeg: -20, lonDeg: 60 }, { atS: 86400, latDeg: -21, lonDeg: 62 }] }],
  } })).scenario!);
  const station = mission.stations[0]!;
  const elevationAt = (t: number): number => observeGroundStation(station.position, simulateMission(mission, t).satellites[0]!.ecef).elevationRad * 180 / Math.PI;
  let up = mission.epochUnixS, down = mission.epochUnixS;
  for (let t = mission.epochUnixS; t < mission.epochUnixS + 86400; t += 30) if (elevationAt(t) > 20) { up = t; break; }
  for (let t = mission.epochUnixS; t < mission.epochUnixS + 86400; t += 30) if (elevationAt(t) < -20) { down = t; break; }
  assert.ok(elevationAt(up) > 20 && elevationAt(down) < -20);
  const look = (pose: { positionM: Vector3; targetM: Vector3 }): Vector3 => {
    const d = subtract(pose.targetM, pose.positionM);
    return scale(d, 1 / magnitude(d));
  };

  // Overhead: aims straight at the satellite, horizon level, sky frame orthonormal.
  const visibleSnapshot = simulateMission(mission, up);
  const tracking = resolveCameraShot(shotOf({ type: "ground", from: "gs", target: "sat" }), 0, mission, visibleSnapshot);
  assert.deepEqual(tracking.targetM, visibleSnapshot.satellites[0]!.eci.positionM);
  assert.equal(tracking.fovDeg, 60);
  const sky = tracking.sky!;
  for (const [a, b] of [[sky.east, sky.north], [sky.north, sky.up], [sky.up, sky.east]] as const) assert.ok(Math.abs(dot(a, b)) < 1e-9);
  assert.ok(Math.abs(Math.asin(dot(look(tracking), sky.up)) * 180 / Math.PI - elevationAt(up)) < 0.05);
  // The camera's right-hand axis stays in the horizon plane: no roll.
  assert.ok(Math.abs(dot(cross(look(tracking), tracking.up), sky.up)) < 1e-9);

  // Below the horizon: waits 2 degrees up at the satellite's azimuth.
  const hiddenSnapshot = simulateMission(mission, down);
  const waiting = resolveCameraShot(shotOf({ type: "ground", from: "gs", target: "sat" }), 0, mission, hiddenSnapshot);
  const w = waiting.sky!;
  assert.ok(Math.abs(Math.asin(dot(look(waiting), w.up)) * 180 / Math.PI - 2) < 1e-6);
  const azimuth = observeGroundStation(station.position, hiddenSnapshot.satellites[0]!.ecef).azimuthRad!;
  assert.ok(Math.abs(Math.atan2(dot(look(waiting), w.east), dot(look(waiting), w.north)) - (azimuth > Math.PI ? azimuth - 2 * Math.PI : azimuth)) < 1e-3);

  // A fixed direction, panning: 90 degrees (east) at 30 degrees up, then south after 9 s at 10 deg/s.
  const fixed = shotOf({ type: "ground", from: "gs", azimuthDeg: 90, elevationDeg: 30, panDegPerS: 10, fovDeg: 20, skyGrid: false });
  const east = resolveCameraShot(fixed, 0, mission, visibleSnapshot);
  assert.equal(east.fovDeg, 20);
  assert.equal(east.sky, undefined);
  const frame = resolveCameraShot(shotOf({ type: "ground", from: "gs", azimuthDeg: 90, elevationDeg: 30 }), 0, mission, visibleSnapshot).sky!;
  assert.ok(Math.abs(dot(look(east), frame.east) - Math.cos(Math.PI / 6)) < 1e-9);
  assert.ok(Math.abs(dot(look(east), frame.up) - 0.5) < 1e-9);
  const south = resolveCameraShot(fixed, 9, mission, visibleSnapshot);
  assert.ok(Math.abs(dot(look(south), frame.north) + Math.cos(Math.PI / 6)) < 1e-9);
  // Straight up: north at the top of the frame.
  const zenith = resolveCameraShot(shotOf({ type: "ground", from: "gs", elevationDeg: 90 }), 0, mission, visibleSnapshot);
  assert.ok(dot(zenith.up, frame.north) > 0.9999);

  // From a mover: the eye rides 200 m above it.
  const ship = resolveCameraShot(shotOf({ type: "ground", from: "ship", elevationDeg: 60 }), 0, mission, visibleSnapshot);
  assert.ok(Math.abs(ecefToGeodetic(ship.positionM).heightM - 200) < 1);
  assert.ok(Math.abs(magnitude(subtract(ship.positionM, visibleSnapshot.movers[0]!.eciPositionM)) - 200) < 1);
});

test("ground shot fields are checked", () => {
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "ground", from: "gs", target: "sat", azimuthDeg: 10 } }]))), "$.timeline.keyframes[0].camera.azimuthDeg");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "ground", from: "gs", elevationDeg: -5 } }]))), "$.timeline.keyframes[0].camera.elevationDeg");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "ground", from: "gs", fovDeg: 170 } }]))), "$.timeline.keyframes[0].camera.fovDeg");
  assert.equal(errorPath(() => parseCinematicScript(minimal({}, [{ at: 0, camera: { type: "earth", skyGrid: true } }]))), "$.timeline.keyframes[0].camera.skyGrid");
  assert.equal(shotOf({ type: "orbit", target: "x" }).fovDeg, 42);
});

test("the shipped evening-pass cinematic directs the imaging example and catches its pass from the ground", async () => {
  const mission = parseMission(await readFile(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  const { script } = prepareCinematic(await readFile(new URL("../../web/public/cinematics/evening-pass-evanston.json", import.meta.url), "utf8"), mission);
  const station = mission.stations.find(item => item.id === "evanston")!;
  let highest = -90;
  for (let t = 0; t <= script.timeline.durationS; t += 0.5) {
    const frame = evaluateCinematic(script, mission.epochUnixS, t);
    const shot = frame.camera.to.shot;
    if (shot.type !== "ground" || !shot.target) continue;
    const snapshot = simulateMission(mission, frame.simTimeUnixS);
    const target = snapshot.satellites.find(item => item.id === shot.target)!;
    highest = Math.max(highest, observeGroundStation(station.position, target.ecef).elevationRad * 180 / Math.PI);
    const pose = resolveCameraShot(shot, frame.camera.to.elapsedS, mission, snapshot);
    assert.ok(pose.sky && dot(subtract(pose.targetM, pose.positionM), pose.sky.up) > 0, `looks below the horizon at ${t}s`);
  }
  // The caption promises a 79° pass.
  assert.ok(highest > 78.5 && highest < 79.5, `peak ${highest}`);
});

test("a script that names its scenario file opens it only when the open scenario lacks the script's ids", async () => {
  const imaging = parseMission(await readFile(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  const script = parseCinematicScript(await readFile(new URL("../../web/public/cinematics/evening-pass-evanston.json", import.meta.url), "utf8"));
  assert.equal(script.scenarioFile, "scenarios/leo-imaging-passes.json");
  assert.equal(needsScenarioFile(script, demo), true);
  assert.equal(needsScenarioFile(script, imaging), false);
  assert.equal(needsScenarioFile({ ...script, scenarioFile: undefined } as never, demo), false);
  // Without its file, the error says what to open.
  assert.match(String((() => { try { prepareParsedCinematic(script, demo); } catch (error) { return error; } })()), /open scenarios\/leo-imaging-passes\.json first/);
  assert.equal(errorPath(() => parseCinematicScript(minimal({ scenarioFile: "a.json", scenario: { epoch: "2026-01-01T00:00:00Z" } }))), "$.scenarioFile");
});

test("the shipped lunar eclipse cinematic looks up at the Moon from Goldstone and finds the crab fleet in Lantern's moonlit view", async () => {
  const mission = parseMission(await readFile(new URL("../../examples/lunar-eclipse-relay.json", import.meta.url), "utf8"));
  const { script } = prepareCinematic(await readFile(new URL("../../web/public/cinematics/lunar-eclipse-relay.json", import.meta.url), "utf8"), mission);
  assert.equal(script.scenarioFile, "scenarios/lunar-eclipse-relay.json");
  const goldstone = mission.stations.find(item => item.id === "goldstone")!;
  const sensor = mission.satellites.find(item => item.id === "lantern")!.sensors[0]!;
  let groundFrames = 0;
  let fleetSeen = false;
  for (let t = 0; t <= script.timeline.durationS; t += 0.5) {
    const frame = evaluateCinematic(script, mission.epochUnixS, t);
    const shot = frame.camera.to.shot;
    const snapshot = simulateMission(mission, frame.simTimeUnixS);
    if (shot.type === "ground" && shot.target) {
      groundFrames += 1;
      const lander = snapshot.satellites.find(item => item.id === shot.target)!;
      assert.ok(observeGroundStation(goldstone.position, lander.ecef).elevationRad > 20 * Math.PI / 180, `Moon low from Goldstone at ${t}s`);
      const pose = resolveCameraShot(shot, frame.camera.to.elapsedS, mission, snapshot);
      assert.ok(pose.sky && dot(subtract(pose.targetM, pose.positionM), pose.sky.up) > 0, `looks below the horizon at ${t}s`);
    }
    if (shot.type === "orbit" && shot.target === "crab-fleet") {
      const lantern = snapshot.satellites.find(item => item.id === "lantern")!;
      const fleet = snapshot.movers.find(item => item.id === "crab-fleet")!;
      const fleetEci = ecefVectorToEci(fleet.ecefPositionM, frame.simTimeUnixS);
      fleetSeen ||= sensorCoversTarget(sensor, lantern.eci, fleetEci);
    }
  }
  assert.ok(groundFrames > 10, "has a ground shot of the Moon");
  // The captions promise the fleet is imaged by moonlight during its shots.
  assert.ok(fleetSeen, "Lantern never images the crab fleet during its shots");
});

test("a camera inside the Moon or the Earth is moved out to just above the surface; a clear one is left alone", () => {
  const t = demo.epochUnixS;
  const moon = moonPositionEciM(t);
  const inside = keepCameraClear([moon[0] + 1000e3, moon[1], moon[2]], t);
  assert.ok(Math.abs(magnitude(subtract(inside, moon)) - (MOON_RADIUS_M + MINIMUM_CAMERA_ALTITUDE_M)) < 1e-3);
  assert.ok(inside[0] > moon[0], "pushed out on its own side");
  const centre = keepCameraClear(moon, t);
  assert.ok(magnitude(subtract(centre, moon)) >= MOON_RADIUS_M + MINIMUM_CAMERA_ALTITUDE_M - 1e-3, "out from the very centre");
  assert.ok(magnitude(centre) < magnitude(moon), "on the Earth-facing side");
  assert.ok(scaledEllipsoidRadius(keepCameraClear([1e6, 0, 0], t)) > 1, "lifted out of the Earth");
  const clear: Vector3 = [moon[0], moon[1], moon[2] + 3000e3];
  assert.deepEqual(keepCameraClear(clear, t), clear);
});

test("orbit shots of lunar objects are framed on the Moon's horizon, and no shot or blend of the lunar cinematic enters the Moon or the Earth", async () => {
  const mission = parseMission(await readFile(new URL("../../examples/lunar-eclipse-relay.json", import.meta.url), "utf8"));
  const { script } = prepareCinematic(await readFile(new URL("../../web/public/cinematics/lunar-eclipse-relay.json", import.meta.url), "utf8"), mission);
  const minimum = MOON_RADIUS_M + MINIMUM_CAMERA_ALTITUDE_M - 1e-3;

  // A positive elevation over a lunar lander stays above the Moon's surface on its own (no
  // push needed), and a steep negative one, which would go through the Moon, is pushed out.
  const snapshot = simulateMission(mission, mission.epochUnixS + 10 * 3600);
  const moon = moonPositionEciM(snapshot.timeUnixS);
  const lander = snapshot.satellites.find(item => item.id === "shackleton")!.eci.positionM;
  const above = resolveCameraShot(shotOf({ type: "orbit", target: "shackleton", rangeKm: 2500, azimuthDeg: 300, elevationDeg: 25 }), 0, mission, snapshot);
  const height = (point: Vector3): number => magnitude(subtract(point, moon)) - MOON_RADIUS_M;
  assert.ok(height(above.positionM) > height(lander) + 2500e3 * Math.sin(25 * Math.PI / 180) * 0.9, "elevation measured from the lunar horizon");
  const below = resolveCameraShot(shotOf({ type: "orbit", target: "shackleton", rangeKm: 2500, elevationDeg: -60 }), 0, mission, snapshot);
  assert.ok(magnitude(subtract(below.positionM, moon)) >= minimum, "steep shot pushed out of the Moon");

  // The whole script, with blends computed as the player does.
  for (let t = 0; t <= script.timeline.durationS; t += 0.25) {
    const frame = evaluateCinematic(script, mission.epochUnixS, t);
    const at = simulateMission(mission, frame.simTimeUnixS);
    const view = (shot: CameraShot, elapsedS: number) => {
      const pose = resolveCameraShot(shot, elapsedS, mission, at);
      return { position: pose.positionM, target: pose.targetM, up: pose.up, fovDeg: pose.fovDeg };
    };
    const to = view(frame.camera.to.shot, frame.camera.to.elapsedS);
    const fromShot = frame.camera.from?.shot;
    const inPlace = fromShot?.type === "ground" && frame.camera.to.shot.type === "ground" && fromShot.from === frame.camera.to.shot.from;
    const from = frame.camera.from ? view(frame.camera.from.shot, frame.camera.from.elapsedS) : null;
    const blended = from ? (inPlace ? turnCamera(from, to, frame.camera.fraction) : interpolateCamera(from, to, frame.camera.fraction)) : to;
    const eye = keepCameraClear(blended.position, at.timeUnixS);
    assert.ok(magnitude(subtract(eye, moonPositionEciM(at.timeUnixS))) >= minimum, `inside the Moon at ${t}s`);
    assert.ok(scaledEllipsoidRadius(eye) >= 1, `inside the Earth at ${t}s`);
  }
});
