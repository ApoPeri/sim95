import assert from "node:assert/strict";
import test from "node:test";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { applyStudyCase, parameterAssignment, parameterChoices, parameterValue, resolveStudyCases, studyBase, studyCaseBaseline, withParameters, type StudyParameter } from "../../src/core/study/study.ts";
import { embedParameters } from "../../src/app/embed/embed.ts";
import type { Mission } from "../../src/core/types.ts";

const DEG = Math.PI / 180;

function file(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1, name: "Parameter study", epochUnixS: 1_780_000_000,
    groups: [{
      id: "imagers", name: "Imager", color: "#33aaff",
      walker: {
        total: 6, planes: 3, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG,
        member: { sensors: [{ id: "cam", name: "Camera", geometry: { shape: "cone", halfAngleRad: 30 * DEG }, pointing: { mode: "nadir" } }] },
      },
    }],
    satellites: [], stations: [], movers: [],
    parameters: [
      { id: "sats", label: "Satellites", path: "groups[imagers].walker.total", values: [3, 6, 12, 24] },
      { id: "fov", label: "Camera half-angle", unit: "deg", path: "groups[imagers].walker.member.sensors[0].geometry.halfAngleRad", min: 5, max: 60, step: 5, scale: DEG },
      { id: "alt", label: "Altitude", unit: "km", path: "groups[imagers].walker.altitudeM", min: 400, max: 1200, scale: 1000 },
    ],
    ...extra,
  });
}

test("a parameter reads and sets its value in its own units", () => {
  const mission = parseMission(file());
  const [sats, fov, alt] = mission.parameters!;
  assert.equal(parameterValue(mission, sats!), 6);
  assert.equal(parameterValue(mission, fov!), 30);
  assert.equal(parameterValue(mission, alt!), 550);
  assert.deepEqual(parameterAssignment(fov!, 10), ["groups[imagers].walker.member.sensors[0].geometry.halfAngleRad", 10 * DEG]);
  assert.deepEqual(parameterChoices(fov!), [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
  assert.equal(parameterChoices(alt!), null);
});

test("values outside a parameter's choices or range are refused", () => {
  const [sats, fov, alt] = parseMission(file()).parameters!;
  assert.throws(() => parameterAssignment(sats!, 7), /one of 3, 6, 12, 24/);
  assert.throws(() => parameterAssignment(fov!, 12), /multiple of 5/);
  assert.throws(() => parameterAssignment(fov!, 90), /between 5 and 60/);
  assert.throws(() => parameterAssignment(alt!, "high"), /must be a number/);
  assert.deepEqual(parameterAssignment(alt!, 812.5), ["groups[imagers].walker.altitudeM", 812_500]);
});

test("setting a parameter resizes a generated constellation and applies over a case", () => {
  const base = parseMission(file({ cases: [{ id: "wide", name: "Wide camera", set: { "groups[imagers].walker.member.sensors[0].geometry.halfAngleRad": 45 * DEG } }] }));
  const wide = resolveStudyCases(base.cases, base.parameters)[0]!;
  const shown = withParameters(base, wide, { sats: 24 })!;
  const mission = applyStudyCase(base, shown);
  assert.equal(mission.satellites.length, 24);
  // The new members carry the case's wider camera.
  assert.equal(parameterValue(mission, base.parameters![1]!), 45);
  assert.equal((mission.satellites[23]!.sensors[0]!.geometry as { halfAngleRad: number }).halfAngleRad, 45 * DEG);
  // A parameter wins over the case where both set the same value.
  assert.equal(parameterValue(applyStudyCase(base, withParameters(base, wide, { fov: 10 })!), base.parameters![1]!), 10);
  // Undoing it restores the base, and the file never stores the parameter's value.
  assert.deepEqual(studyBase(mission, studyCaseBaseline(base, shown)).satellites, base.satellites);
  assert.equal(withParameters(base, null, {}), null);
  assert.throws(() => withParameters(base, null, { nope: 1 }), /Unknown parameter: nope/);
});

test("a case can sweep a parameter, over its choices or values of its own", () => {
  const mission = parseMission(file({ cases: [
    { id: "size", name: "Size", sweep: { parameter: "sats" } },
    { id: "cam", name: "Camera", sweep: { parameter: "fov", values: [10, 20] } },
  ] }));
  const cases = resolveStudyCases(mission.cases, mission.parameters);
  assert.deepEqual(cases.map(item => item.id), ["size.1", "size.2", "size.3", "size.4", "cam.1", "cam.2"]);
  assert.equal(cases[3]!.name, "Size: Satellites = 24");
  assert.equal(cases[5]!.name, "Camera: Camera half-angle = 20 deg");
  assert.deepEqual(cases.slice(0, 4).map(item => applyStudyCase(mission, item).satellites.length), [3, 6, 12, 24]);
  assert.throws(() => parseMission(file({ cases: [{ id: "x", name: "X", sweep: { parameter: "alt" } }] })), /parameter alt has no short list/);
  assert.throws(() => parseMission(file({ cases: [{ id: "x", name: "X", sweep: { parameter: "fov", values: [7] } }] })), /multiple of 5/);
});

test("parameters are checked when the file opens", () => {
  const bad = (parameters: unknown[]): string => file({ parameters });
  assert.throws(() => parseMission(bad([{ id: "n", label: "N", path: "groups[imagers].walker.total", values: [6, 7] }])), /parameter n = 7: .*multiple of planes/);
  assert.throws(() => parseMission(bad([{ id: "n", label: "N", path: "groups[imagers].walker.total" }])), /needs either values or min and max/);
  assert.throws(() => parseMission(bad([{ id: "n", label: "N", path: "groups[imagers].walker.total", min: 3, max: 3 }])), /max must be greater than min/);
  assert.throws(() => parseMission(bad([{ id: "n", label: "N", path: "nowhere.at.all", min: 1, max: 2 }])), /parameter n = 1/);
  assert.throws(() => parseMission(bad([{ id: "n", label: "N", path: "a", values: [1] }, { id: "n", label: "M", path: "b", values: [1] }])), /Duplicate parameter id/);
  assert.throws(() => parseMission(file({ cases: [{ id: "c", name: "C", set: { "parameters[0].label": "x" } }] })), /cannot change parameters/);
});

test("parameters survive a save and are described to an embedding page", () => {
  const mission = parseMission(file());
  const saved = JSON.parse(serializeMission(mission)) as Mission;
  assert.deepEqual(saved.parameters, mission.parameters);
  const described = embedParameters(applyStudyCase(mission, withParameters(mission, null, { fov: 15 })!), { fov: 15 });
  assert.deepEqual(described[0], { id: "sats", label: "Satellites", values: [3, 6, 12, 24], value: 6, set: false });
  assert.deepEqual(described[1], { id: "fov", label: "Camera half-angle", unit: "deg", min: 5, max: 60, step: 5, value: 15, set: true });
  assert.deepEqual((described[2] as { min: number; max: number }).max, 1200);
  const parameter: StudyParameter = mission.parameters![2]!;
  assert.equal(parameter.scale, 1000);
});
