import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildCinematicMission, prepareCinematic } from "../../src/core/view/cinematic-scenario.ts";
import { CinematicScriptError, parseCinematicScript } from "../../src/core/view/cinematic-script.ts";
import { DEFAULT_CINEMATIC_RATE, evaluateCinematic, MINIMUM_CAMERA_ALTITUDE_M, resolveCameraShot } from "../../src/core/view/cinematic-timeline.ts";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import { createDefaultMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { dot, magnitude, subtract } from "../../src/core/vector.ts";

const guide = readFile(new URL("../../docs/cinematic-scripts.md", import.meta.url), "utf8");
const demo = createDefaultMission(946728000);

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
  assert.equal(examples.length, 3);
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
        const station = mission.stations.find(item => item.id === shot.from)!;
        const target = snapshot.satellites.find(item => item.id === shot.target);
        if (target) assert.ok(observeGroundStation(station.position, target.ecef).visible, `${script.title}: ${shot.target} is below ${shot.from}'s horizon at ${t}s`);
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
  const orbit = resolveCameraShot({ type: "orbit", target: "sat", rangeKm: 250, azimuthDeg: 180, elevationDeg: 0, spinDegPerS: 0 }, 0, mission, snapshot);
  assert.ok(Math.abs(magnitude(subtract(orbit.positionM, satellite.eci.positionM)) - 250_000) < 1e-6);
  assert.deepEqual(orbit.targetM, satellite.eci.positionM);
  assert.ok(dot(subtract(orbit.positionM, satellite.eci.positionM), satellite.eci.velocityMps) < 0);
  const earth = resolveCameraShot({ type: "earth", latDeg: 0, lonDeg: 0, altitudeKm: 10000 }, 0, mission, snapshot);
  assert.ok(Math.abs(magnitude(earth.positionM) - (WGS84_SEMI_MAJOR_AXIS_M + 10_000_000)) < 1e-6);
  assert.deepEqual(earth.targetM, [0, 0, 0]);
  const ground = resolveCameraShot({ type: "ground", from: "gs", target: "sat" }, 0, mission, snapshot);
  const station = snapshot.stations[0]!.eciPositionM;
  assert.ok(Math.abs(magnitude(subtract(ground.positionM, station)) - 200) < 1e-3);
  assert.deepEqual(ground.targetM, satellite.eci.positionM);
  assert.ok(Math.abs(dot(ground.up, subtract(ground.targetM, ground.positionM))) < 1e-3 * magnitude(subtract(ground.targetM, ground.positionM)));
  const spun = resolveCameraShot({ type: "orbit", target: "sat", rangeKm: 250, azimuthDeg: 180, elevationDeg: 0, spinDegPerS: 90 }, 1, mission, snapshot);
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
    const pose = resolveCameraShot(shot, 0, mission, snapshot);
    const height = ecefToGeodetic(pose.positionM).heightM;
    assert.ok(height > 0, `height ${height}`);
    assert.ok(height >= MINIMUM_CAMERA_ALTITUDE_M * WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M - 1e-6, `height ${height}`);
    assert.ok(Math.abs(magnitude(pose.up) - 1) < 1e-9);
  }
  const ground = resolveCameraShot({ type: "ground", from: "gs", target: "sat" }, 0, mission, snapshot);
  assert.ok(Math.abs(ecefToGeodetic(ground.positionM).heightM - 200) < 1e-6);
});
