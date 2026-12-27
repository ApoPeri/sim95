import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { planFlights, unplannedFlights } from "../../src/app/flight-plans.ts";
import { maneuverScenePlan } from "../../src/app/panels/maneuver-timeline-view.ts";
import { keepPlannedTimeline, ManeuverTimeline, maneuverTimeline } from "../../src/core/maneuvers/propulsion.ts";
import { parseMission } from "../../src/core/scenario/mission.ts";

const example = (name: string) => parseMission(readFileSync(new URL(`../../examples/${name}`, import.meta.url), "utf8"));

test("a flight planned in a worker flies as one planned here", () => {
  const mission = example("canal-watch-5-deployment.json"), flights = [...unplannedFlights(mission)];
  assert.ok(flights.length > 1);
  const [key, satellite] = flights[0]!, own = new ManeuverTimeline(satellite);
  keepPlannedTimeline(key, structuredClone({ ...own }));
  assert.ok(!unplannedFlights(mission).has(key), "it is not planned again");
  const kept = maneuverTimeline(satellite);
  assert.notEqual(kept, own);
  assert.deepEqual(kept, own);
  assert.deepEqual(maneuverScenePlan(satellite, kept), maneuverScenePlan(satellite, own));
  const { startUnixS, endUnixS } = own.maneuvers[0]!;
  for (let k = -2; k <= 50; k += 1) {
    const t = startUnixS + (endUnixS - startUnixS) * k / 47;
    assert.deepEqual([kept.stateAt(t), kept.massAt(t), kept.thrustAt(t)], [own.stateAt(t), own.massAt(t), own.thrustAt(t)]);
  }
});

test("only spirals are planned ahead, and without workers they are left to the page", async () => {
  assert.equal(unplannedFlights(example("leo-imaging-passes.json")).size, 0);
  const mission = example("lowthrust-moon-spiral.json"), flights = unplannedFlights(mission);
  assert.equal(flights.size, 1);
  await planFlights(flights);
  assert.equal(unplannedFlights(mission).size, 1);
});

test("mass falls and thrust shows only while the thruster fires", () => {
  const satellite = example("canal-watch-5-deployment.json").satellites.find(item => item.maneuvers?.length)!, timeline = maneuverTimeline(satellite), arcs = timeline.thrustIntervals();
  assert.equal(timeline.thrustAt(arcs[0]!.startUnixS - 1), null);
  assert.equal(timeline.massAt(arcs[0]!.startUnixS - 1), timeline.dryMassKg + timeline.initialPropellantKg);
  let mass = Infinity;
  for (const [k, { startUnixS, endUnixS }] of arcs.entries()) {
    assert.ok(timeline.thrustAt((startUnixS + endUnixS) / 2), `arc ${k}`);
    const gap = arcs[k + 1] && arcs[k + 1]!.startUnixS > endUnixS + 1 ? (endUnixS + arcs[k + 1]!.startUnixS) / 2 : null;
    if (gap !== null) assert.equal(timeline.thrustAt(gap), null, `after arc ${k}`);
    const after = timeline.massAt(endUnixS);
    assert.ok(after < mass);
    mass = after;
  }
});
