import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { changeTo, satelliteEdits } from "../../src/app/satellite-edits.ts";
import { keepPlannedTimeline, ManeuverTimeline, maneuverTimeline } from "../../src/core/maneuvers/propulsion.ts";
import { parseMission } from "../../src/core/scenario/mission.ts";
import type { Mission, SatelliteAsset } from "../../src/core/types.ts";

const example = (name: string) => parseMission(readFileSync(new URL(`../../examples/${name}`, import.meta.url), "utf8"));

/** A page with one mission, whose planner works when it is told to. */
function page(mission: Mission) {
  const said: string[] = [], plans: (() => void)[] = [];
  let failures = 0;
  const host = { signal: new AbortController().signal, getMission: () => mission, commitMission: (next: Mission, message: string) => { mission = next; said.push(message); }, report: (message: string) => { said.push(message); } };
  const edits = satelliteEdits(host, flights => new Promise<void>(resolve => plans.push(() => {
    for (const [key, satellite] of flights) keepPlannedTimeline(key, { ...new ManeuverTimeline(satellite) });
    resolve();
  })));
  edits.onFailure(() => { failures += 1; });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { edits, said, host, satellite: (id: string) => mission.satellites.find(item => item.id === id)!, replace: (next: Mission) => { mission = next; }, plan: async () => { plans.shift()!(); await settle(); }, asked: () => plans.length, failures: () => failures };
}
const thrust = (factor: number) => (asset: SatelliteAsset): SatelliteAsset => ({ ...asset, propulsion: { ...asset.propulsion!, electricThrustN: asset.propulsion!.electricThrustN * factor } });

test("an edit that changes no low-thrust flight applies at once, and one that fails then throws", () => {
  const mission = example("leo-imaging-passes.json"), { edits, said, satellite, asked } = page(mission), { id } = mission.satellites[0]!;
  edits.edit(id, asset => ({ ...asset, name: "Renamed" }), "Done");
  assert.equal(satellite(id).name, "Renamed");
  assert.deepEqual(said, ["Done"]);
  assert.equal(asked(), 0);
  assert.throws(() => edits.edit(id, () => { throw new RangeError("No"); }, ""), /No/);
  assert.throws(() => edits.edit("nobody", asset => asset, ""), /gone/);
});

test("edits wait for their flight to be planned and apply in order, each to what the one before left", async () => {
  const mission = example("lowthrust-moon-spiral.json"), { edits, said, satellite, plan, asked } = page(mission), before = mission.satellites.find(item => item.maneuvers?.length)!, { id } = before, was = before.propulsion!.electricThrustN;
  maneuverTimeline(before);
  edits.edit(id, thrust(1.1), "Thrust");
  edits.edit(id, asset => ({ ...asset, name: "Second" }), "Name");
  assert.equal(satellite(id), before);
  assert.deepEqual([said, asked()], [["Planning the flight…"], 1]);
  await plan();
  assert.equal(satellite(id).name, "Second");
  assert.equal(satellite(id).propulsion!.electricThrustN, was * 1.1);
  assert.deepEqual([said, asked()], [["Planning the flight…", "Thrust", "Name"], 0]);
  // Undoing and doing it again finds the plan still there.
  edits.edit(id, thrust(1 / 1.1 * 1.1), "Again");
  assert.equal(said.at(-1), "Again");
});

test("an edit is not made to a satellite that changed meanwhile, nor to another scenario", async () => {
  const mission = example("lowthrust-moon-spiral.json"), { edits, said, satellite, plan, replace, failures } = page(mission), { id } = mission.satellites.find(item => item.maneuvers?.length)!;
  edits.edit(id, thrust(1.2), "Thrust");
  const dragged = { ...mission, satellites: mission.satellites.map(item => ({ ...item, name: "Dragged" })) };
  replace(dragged);
  await plan();
  assert.equal(satellite(id), dragged.satellites.find(item => item.id === id));
  assert.match(said.at(-1)!, /changed while/);
  assert.equal(failures(), 1);
  edits.edit(id, thrust(1.3), "Thrust");
  replace({ ...mission, satellites: [] });
  await plan();
  assert.equal(said.at(-1), "Planning the flight…");
  assert.equal(failures(), 1);
});

test("flights are planned one after the other where each depends on the last", async () => {
  const mission = example("lowthrust-moon-spiral.json"), { edits, plan, asked } = page(mission), base = mission.satellites.find(item => item.maneuvers?.length)!, seen: string[] = [];
  let done = false;
  edits.solve(base.id, function* (asset) {
    for (const factor of [1.41, 1.42]) { const next = thrust(factor)(asset); yield next; seen.push(maneuverTimeline(next).maneuvers[0]!.status); }
  }, () => { done = true; });
  // The planner is asked for the first alone.
  assert.deepEqual([asked(), done], [1, false]);
  await plan();
  assert.deepEqual([asked(), done, seen.length], [1, false, 1]);
  await plan();
  assert.deepEqual([done, seen.length], [true, 2]);
});

test("a newer edit of the same fields takes the place of one that waits, and one of other fields does not wait for it", async () => {
  const mission = example("lowthrust-moon-spiral.json"), { edits, said, satellite, plan, asked } = page(mission), before = mission.satellites.find(item => item.maneuvers?.length)!, { id } = before;
  maneuverTimeline(before);
  const propulsion = (factor: number, name: string) => { const { update, fields } = changeTo(before, thrust(factor)(before)); edits.edit(id, update, name, fields); };
  propulsion(1.51, "First");
  propulsion(1.52, "Second");
  const { update, fields } = changeTo(before, { ...before, color: "#123456" });
  assert.deepEqual(fields, ["color"]);
  edits.edit(id, update, "Colour", fields);
  assert.deepEqual([satellite(id).color, satellite(id).propulsion, said.at(-1)], ["#123456", before.propulsion, "Colour"]);
  await plan();
  assert.equal(satellite(id).propulsion, before.propulsion);
  await plan();
  assert.equal(satellite(id).propulsion!.electricThrustN, before.propulsion!.electricThrustN * 1.52);
  assert.equal(satellite(id).color, "#123456");
  assert.ok(!said.includes("First") && asked() === 0);
  // Back to what is planned already, while another waits: it is not undone by that one.
  propulsion(1.53, "Third");
  propulsion(1.52, "Fourth");
  assert.equal(said.at(-1), "Fourth");
  await plan();
  assert.equal(satellite(id).propulsion!.electricThrustN, before.propulsion!.electricThrustN * 1.52);
  assert.ok(!said.includes("Third"));
});
