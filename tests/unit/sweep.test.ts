import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtInSweepAnalyses, MAX_SWEEP_RUNS, runSweepPoint, sweepCsv, sweepInputs, sweepMission, sweepSize, sweepSubjects, sweepValues, type SweepAxis, type SweepVariable } from "../../src/core/study/sweep.ts";
import { parseMission } from "../../src/core/scenario/mission.ts";

const open = (file: string) => parseMission(readFileSync(new URL(`../../examples/${file}`, import.meta.url), "utf8"));
const axis = (variable: SweepVariable, values: readonly number[]): SweepAxis => ({ id: variable.id, label: variable.label, unit: variable.unit, paths: variable.paths, scale: variable.scale, values });

test("a sweep finds what can be varied: parameters, generated and listed constellations, sites", () => {
  const rings = sweepSubjects(open("staggered-rings.json"));
  assert.deepEqual(rings.find(item => item.id === "parameters")!.variables.map(item => item.id), ["stagger", "fov", "inclination"]);
  const walker = rings.find(item => item.id === "rings")!.variables;
  assert.deepEqual(walker.slice(0, 4).map(item => item.label), ["Satellites", "Planes", "Altitude", "Inc"]);
  assert.ok(!rings.some(item => item.id.startsWith("rings-sat")), "generated members are not varied one by one");
  const listed = sweepSubjects(open("leo-imaging-passes.json")).find(item => item.id === "imaging-20")!.variables;
  assert.equal(listed[0]!.paths.length, 20);
});

test("sweep values keep to what the variable allows, and combinations count through every one", () => {
  assert.deepEqual(sweepValues({}, 0, 10, 5), [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(sweepValues({ multipleOf: 3 }, 3, 12, 5), [3, 6, 9, 12]);
  assert.deepEqual(sweepValues({ choices: [1, 2, 3, 4, 6, 12] }, 2, 12, 3), [2, 6, 12]);
  assert.deepEqual(sweepValues({ choices: [1, 2, 3] }, 1, 3, 9), [1, 2, 3]);
  assert.throws(() => sweepValues({}, NaN, 1, 2), RangeError);
  assert.throws(() => sweepValues({}, 0, 1, 0), RangeError);
  const axes = [{ values: [1, 2] }, { values: [10, 20, 30] }] as unknown as SweepAxis[];
  assert.equal(sweepSize(axes), 6);
  assert.deepEqual([0, 1, 3, 5].map(index => sweepInputs(axes, index)), [[1, 10], [1, 20], [2, 10], [2, 30]]);
  assert.ok(MAX_SWEEP_RUNS >= 1000);
});

test("a run applies its values to every satellite named, and an impossible one reports why", () => {
  const mission = open("staggered-rings.json");
  const [total, planes, altitude] = sweepSubjects(mission).find(item => item.id === "rings")!.variables;
  const swept = sweepMission(mission, [axis(total!, [40]), axis(altitude!, [700])], [40, 700]);
  assert.equal(swept.satellites.length, 40);
  assert.ok(Math.abs(swept.satellites[39]!.orbit.semiMajorAxisM - 6378137 - 700e3) < 1);
  const bad = runSweepPoint(mission, [axis(planes!, [7])], [], 0);
  assert.match(bad.error!, /multiple of planes/);
  assert.deepEqual(bad.outputs, []);
});

test("sweep figures are the study's figures as numbers: higher satellites see more", () => {
  const mission = open("leo-imaging-passes.json");
  const variable = sweepSubjects(mission).find(item => item.id === "imaging-20")!.variables[0]!;
  const axes = [axis(variable, [6878.137, 7378.137])];
  const analyses = builtInSweepAnalyses(mission, 7200).filter(item => item.id === "sweep-contacts" || item.id === "sweep-coverage");
  const runs = [0, 1].map(index => runSweepPoint(mission, axes, analyses, index));
  const value = (run: number, id: string): number => runs[run]!.outputs.find(item => item.id === id)!.value!;
  assert.ok(value(1, "sweep-coverage/Time covered") > value(0, "sweep-coverage/Time covered"));
  assert.ok(value(1, "sweep-contacts/Total contact") > value(0, "sweep-contacts/Total contact"));
  const lines = sweepCsv(axes, runs).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^Run,SMA \(km\),Ground contacts: Passes/);
  assert.match(lines[1]!, /^1,6878.137,/);
});
