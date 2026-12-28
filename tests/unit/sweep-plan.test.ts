import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analysisFigures, runAnalysis } from "../../src/core/study/study-runner.ts";
import { judgeSweep, planSweep, sweepAnalyses, sweepPlanCsv, sweepResults, type SweepPlan } from "../../src/core/study/sweep-plan.ts";
import { sweepName, validateSweepSetup, type SweepSetup } from "../../src/core/study/sweep-setup.ts";
import { runSweepPoint, sweepMission, sweepPathVariable, sweepSubjects, sweepValues, type SweepRun } from "../../src/core/study/sweep.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";

const open = (file: string) => parseMission(readFileSync(new URL(`../../examples/${file}`, import.meta.url), "utf8"));
const rings = open("staggered-rings.json");
/** Runs with made-up results, to judge without running anything. */
const runs = (rows: readonly (readonly [readonly number[], Record<string, number | null>])[]): SweepRun[] => rows.map(([inputs, outputs], index) => ({
  index, inputs, outputs: Object.entries(outputs).map(([id, value]) => ({ id, analysis: "", label: id, unit: "", value })),
}));
const plan = (names: readonly string[], results: readonly string[]): Pick<SweepPlan, "axes" | "results"> => ({
  axes: names.map(name => ({ id: name, name, label: name, unit: "", paths: [], scale: 1, values: [] })),
  results: results.map(name => ({ name, id: name, analysisId: "a", analysis: "A", label: name, unit: "" })),
});

test("every analysis reports the figures it says it will, in every example", () => {
  const kinds = new Set<string>();
  for (const file of ["leo-imaging-passes.json", "multi-source-comms.json", "sounding-rocket-tracking.json", "lunar-eclipse-relay.json", "staggered-rings.json"]) {
    const mission = open(file);
    for (const analysis of sweepAnalyses(mission, 3600)) {
      if (kinds.has(analysis.kind) && analysis.kind !== "metric") continue;
      kinds.add(analysis.kind);
      const told = analysisFigures(mission, analysis).map(item => `${item.label}|${item.unit}`);
      const given = runAnalysis(mission, { ...analysis, durationS: 1800, stepS: 300 }).figures.map(item => `${item.label}|${item.unit}`);
      // A route has a link margin only where there are radios.
      assert.deepEqual(told.filter(item => given.includes(item) || !item.startsWith("Worst link margin")), given, `${file} ${analysis.id}`);
    }
  }
  assert.ok(kinds.size >= 5, [...kinds].join());
});

test("names for formulas come from labels, stay apart, and avoid functions", () => {
  assert.equal(sweepName("Longest gap, São Paulo"), "longest_gap_sao_paulo");
  assert.equal(sweepName("Inc", new Set(["inc"])), "inc_2");
  assert.equal(sweepName("Log"), "log_");
  assert.equal(sweepName("95th"), "x95th");
  const names = sweepResults(rings, sweepAnalyses(rings)).map(item => item.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("coverage_time_covered"));
});

test("any number can vary by its path, angles in degrees, and values can go by equal ratios", () => {
  const variable = sweepPathVariable(rings, "groups[rings].walker.inclinationRad");
  assert.equal(variable.unit, "deg");
  assert.ok(Math.abs(variable.current! * Math.PI / 180 - rings.groups[0]!.walker!.inclinationRad) < 1e-9);
  assert.equal(sweepPathVariable(rings, "groups[rings].walker.altitudeM").label, "Altitude");
  assert.throws(() => sweepPathVariable(rings, "groups[rings].name"), /not a number/);
  assert.deepEqual(sweepValues({}, 1, 1000, 4, "log"), [1, 10, 100, 1000]);
  assert.throws(() => sweepValues({}, 0, 10, 4, "log"), /above 0/);
});

test("a variable of the user's own drives settings through formulas", () => {
  const setup: SweepSetup = {
    variables: [{ name: "planes", from: 2, to: 4, steps: 3 }, { name: "each", values: [3, 5] }],
    // `total` uses `spare`, which is listed after it.
    values: [{ name: "total", formula: "planes * (each + spare)" }, { name: "spare", formula: "1" }],
    settings: [{ object: "rings", setting: "satellites", formula: "total" }, { object: "rings", setting: "planes", formula: "planes" }, { path: "groups[rings].walker.altitudeM", formula: "500000 + 1000 * each" }],
  };
  const made = planSweep(rings, setup);
  assert.equal(made.points.length, 6);
  const last = made.points.at(-1)!, mission = sweepMission(rings, made.axes, last.inputs, last.set);
  assert.deepEqual(last.inputs, [4, 5]);
  assert.equal(mission.satellites.length, 24);
  assert.equal(mission.groups[0]!.walker!.planes, 4);
  assert.equal(mission.groups[0]!.walker!.altitudeM, 505000);
  assert.equal(runSweepPoint(rings, made.axes, [], 5, undefined, last).error, undefined);
});

test("constraints on variables rule combinations out before they run; those on results do not", () => {
  const variables = [{ name: "a", from: 1, to: 4, steps: 4 }, { name: "b", from: 1, to: 4, steps: 4 }];
  const early = planSweep(rings, { variables, constraints: [{ of: "a * b", max: 6 }, { of: "a != 3" }] });
  assert.deepEqual(early.points.map(item => item.inputs.join("")), ["11", "12", "13", "14", "21", "22", "23", "41"]);
  assert.equal(early.ruledOut, 8);
  const late = planSweep(rings, { variables, analyses: ["sweep-coverage"], constraints: [{ of: "coverage_time_covered", min: 50 }] });
  assert.equal(late.points.length, 16);
  assert.throws(() => planSweep(rings, { variables, constraints: [{ of: "a", min: 9 }] }), /No combination/);
});

test("a random sample is repeatable, spreads over each range, and keeps to the constraints", () => {
  const setup: SweepSetup = { variables: [{ name: "a", from: 0, to: 10 }, { name: "b", from: 1, to: 1000, spacing: "log" }, { object: "rings", setting: "planes", from: 1, to: 6 }], sampling: "random", runs: 100 };
  const made = planSweep(rings, setup);
  assert.deepEqual(planSweep(rings, setup).points, made.points);
  assert.notDeepEqual(planSweep(rings, { ...setup, seed: 2 }).points, made.points);
  assert.equal(made.points.length, 100);
  for (let k = 0; k < 10; k += 1) assert.equal(made.points.filter(item => item.inputs[0]! >= k && item.inputs[0]! < k + 1).length, 10);
  for (const decade of [1, 10, 100]) assert.ok(Math.abs(made.points.filter(item => item.inputs[1]! >= decade && item.inputs[1]! < decade * 10).length - 33) <= 1);
  const total = rings.groups[0]!.walker!.total;
  assert.ok(made.points.every(item => total % item.inputs[2]! === 0));
  const kept = planSweep(rings, { ...setup, constraints: [{ of: "a", max: 2 }] });
  assert.equal(kept.points.length, 100);
  assert.ok(kept.points.every(item => item.inputs[0]! <= 2) && kept.ruledOut > 0);
});

test("runs are judged: values, constraints, score, Pareto front", () => {
  const setup: SweepSetup = {
    variables: [], values: [{ name: "cost", formula: "2 * n" }, { name: "per", formula: "gain / cost" }],
    constraints: [{ of: "gain", min: 10 }, { of: "per > 1 && n < 9" }],
    objectives: [{ of: "gain", goal: "max", weight: 3 }, { of: "cost", goal: "min" }],
  };
  const verdicts = judgeSweep(plan(["n"], ["gain"]), setup, runs([[[1], { gain: 10 }], [[3], { gain: 30 }], [[4], { gain: 20 }], [[1], { gain: 5 }], [[2], { gain: null }], [[2], {}]]));
  assert.deepEqual([...verdicts.values()].map(item => item.meets), [true, true, true, false, false, false]);
  assert.deepEqual(verdicts.get(3)!.constraints, [false, true]);
  assert.equal(verdicts.get(1)!.values.get("per"), 5);
  // Run 3 costs more than run 2 and gains less, so it is off the front.
  assert.deepEqual([0, 1, 2, 3].map(index => verdicts.get(index)!.pareto), [true, true, false, false]);
  assert.equal(verdicts.get(0)!.score, 25);
  assert.ok(Math.abs(verdicts.get(1)!.score! - (300 + 100 / 3) / 4) < 1e-9);
  assert.equal(verdicts.get(3)!.score, null);
  const near = judgeSweep(plan(["n"], []), { variables: [], objectives: [{ of: "n", goal: "target", target: 5 }] }, runs([[[1], { x: 0 }], [[6], { x: 0 }], [[4], { x: 0 }]]));
  assert.deepEqual([...near.values()].map(item => [item.score, item.pareto]), [[0, false], [100, true], [100, true]]);
});

test("what is wrong with a setup is named", () => {
  const variables = [{ name: "a", from: 1, to: 2 }];
  const fails = (setup: Partial<SweepSetup>, message: RegExp): void => assert.throws(() => planSweep(rings, { variables, ...setup }), message);
  fails({ variables: [] }, /Add a variable/);
  fails({ variables: [{ name: "sin", from: 1, to: 2 }] }, /function or constant/);
  fails({ variables: [{ from: 1, to: 2 }] }, /needs a name/);
  fails({ values: [{ name: "a", formula: "1" }] }, /two are named a/);
  fails({ values: [{ name: "x", formula: "y" }, { name: "y", formula: "x" }] }, /depends on itself/);
  fails({ values: [{ name: "x", formula: "a +" }] }, /^RangeError: x: /);
  fails({ constraints: [{ of: "coverage_time_covered", min: 1 }] }, /choose the analysis Coverage/);
  fails({ constraints: [{ of: "a", min: 3, max: 1 }] }, /min is above max/);
  fails({ objectives: [{ of: "a", goal: "target" }] }, /needs a target/);
  fails({ analyses: ["nope"] }, /No analysis nope/);
  fails({ variables: [{ object: "rings", setting: "nope", from: 1, to: 2 }] }, /has no nope; it has satellites/);
  fails({ analyses: ["sweep-coverage"], settings: [{ object: "rings", setting: "altitude", formula: "coverage_time_covered" }] }, /only follow variables/);
  fails({ variables: [{ object: "rings", setting: "altitude", from: 500, to: 600 }], settings: [{ path: "groups[rings].walker.altitudeM", formula: "1" }] }, /Altitude is set twice/);
  fails({ settings: [{ object: "rings", setting: "altitude", formula: "1 / (a - 1)" }] }, /gives no number for a = 1/);
  fails({ variables: Array.from({ length: 4 }, (_, k) => ({ name: `v${k}`, from: 0, to: 1, steps: 10 })) }, /10,000 runs; the most is 2,000/);
  assert.throws(() => validateSweepSetup({ variables: [{ object: "rings", from: 1, to: 2 }] }), /both object and setting/);
});

test("a sweep is kept in the file, and a stale one does not stop it opening", () => {
  const sweep: SweepSetup = { variables: [{ name: "a", from: 1, to: 2 }], values: [{ name: "b", formula: "a * 2" }], constraints: [{ of: "b", max: 3 }] };
  assert.deepEqual(parseMission(serializeMission({ ...rings, sweep })).sweep, sweep);
  assert.ok(parseMission(serializeMission({ ...rings, sweep: { variables: [{ object: "gone", setting: "altitude", from: 1, to: 2 }] } })).sweep);
  assert.throws(() => serializeMission({ ...rings, sweep: { variables: [{ name: "a" }] } }), /needs values, or from and to/);
});

test("a whole sweep runs, and its table has the user's values and how each run was judged", () => {
  const setup: SweepSetup = {
    variables: [{ object: "rings", setting: "altitude", from: 500, to: 900, steps: 2 }], values: [{ name: "double", unit: "km", formula: "2 * altitude" }],
    analyses: ["sweep-coverage"], durationS: 3600, constraints: [{ of: "double", max: 1000 }], objectives: [{ of: "coverage_time_covered", goal: "max" }],
  };
  const made = planSweep(rings, { ...setup, constraints: [] });
  const done = made.points.map((point, index) => runSweepPoint(rings, made.axes, made.analyses, index, undefined, point));
  const lines = sweepPlanCsv(made, setup, done).split("\n");
  assert.match(lines[0]!, /^Run,Altitude \(km\),Coverage: Time covered \(%\),.*,double \(km\),Meets constraints,Score,Pareto front,Error$/);
  assert.match(lines[1]!, /,1000,yes,100,yes,$/);
  assert.match(lines[2]!, /,1800,no,,no,$/);
});

test("each setting on an object has its own name", () => {
  for (const file of ["leo-imaging-passes.json", "multi-source-comms.json", "staggered-rings.json"]) for (const subject of sweepSubjects(open(file))) {
    const keys = subject.variables.map(item => item.key);
    assert.equal(new Set(keys).size, keys.length);
  }
});
