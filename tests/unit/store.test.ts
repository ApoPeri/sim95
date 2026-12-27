import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import { MissionStore, sameValue } from "../../src/app/mission-store.ts";
import { toCsv } from "../../src/core/export.ts";

test("mission history is immutable, validates atomically, and supports undo/redo", () => {
  const initial = createDefaultMission();
  const store = new MissionStore(initial);
  assert.notEqual(store.mission, initial);
  assert.equal(store.canUndo, false);
  store.commit({ ...initial, name: "Changed" });
  assert.equal(store.mission.name, "Changed");
  assert.equal(store.revision, 1);
  assert.equal(store.canUndo, true);
  assert.throws(() => store.commit({ ...initial, name: "" }), RangeError);
  assert.equal(store.mission.name, "Changed");
  assert.equal(store.revision, 1);
  assert.equal(store.undo(), true);
  assert.equal(store.mission.name, initial.name);
  assert.equal(store.redo(), true);
  assert.equal(store.mission.name, "Changed");
  assert.equal(Object.isFrozen(store.mission.satellites[0]!.orbit), true);
});

test("editing after undo clears redo and identical commits do not add history", () => {
  const store = new MissionStore(createDefaultMission());
  store.commit({ ...store.mission, name: "First" });
  store.commit(store.mission);
  assert.equal(store.revision, 1);
  store.undo();
  store.commit({ ...store.mission, name: "Branch" });
  assert.equal(store.redo(), false);
  assert.equal(store.canRedo, false);
  store.undo();
  assert.equal(store.undo(), false);
});

test("commits sharing a coalesce key make one undo step", () => {
  const store = new MissionStore(createDefaultMission());
  const original = store.mission.name;
  store.commit({ ...store.mission, name: "Before" });
  for (const name of ["Drag 1", "Drag 2", "Drag 3"]) store.commit({ ...store.mission, name }, { coalesce: "orbit:1" });
  assert.equal(store.mission.name, "Drag 3");
  store.commit({ ...store.mission, name: "Next gesture" }, { coalesce: "orbit:2" });
  assert.equal(store.undo(), true);
  assert.equal(store.mission.name, "Drag 3");
  assert.equal(store.undo(), true);
  assert.equal(store.mission.name, "Before");
  // After an undo the same key starts a new step rather than overwriting history.
  store.commit({ ...store.mission, name: "Again" }, { coalesce: "orbit:1" });
  assert.equal(store.undo(), true);
  assert.equal(store.mission.name, "Before");
  assert.equal(store.undo(), true);
  assert.equal(store.mission.name, original);
});

test("an edit leaves the assets it did not touch as they are, through undo and redo", () => {
  const store = new MissionStore(createDefaultMission()), before = store.mission, [first, ...rest] = before.satellites;
  store.commit({ ...before, satellites: [{ ...first!, name: "Renamed" }, ...rest.map(asset => ({ ...asset, orbit: { ...asset.orbit } }))] });
  const after = store.mission;
  assert.notEqual(after.satellites[0], first);
  rest.forEach((asset, k) => assert.equal(after.satellites[k + 1], asset));
  assert.equal(after.stations, before.stations);
  assert.equal(after.groups, before.groups);
  // Also where others came or went before them.
  store.commit({ ...after, satellites: after.satellites.slice(1) });
  rest.forEach((asset, k) => assert.equal(store.mission.satellites[k], asset));
  store.undo();
  assert.equal(store.mission, after);
  store.undo();
  assert.equal(store.mission, before);
  assert.equal(Object.isFrozen(after.satellites[0]!.sensors), true);
  // The same values in other objects are no change.
  store.commit(structuredClone(before));
  assert.equal(store.mission, before);
  assert.equal(store.revision, 4);
});

test("two values are the same when their JSON would say so", () => {
  const cases: [unknown, unknown, boolean][] = [
    [{ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 }, true], [{ a: 1 }, { a: 1, b: undefined }, true], [{ a: 1, b: undefined }, { a: 1 }, true],
    [{ a: 1 }, { a: 1, b: null }, false], [{ a: 1, b: null }, { a: 1 }, false], [[1, 2], [1, 2, 3], false], [[1, 2, 3], [1, 2], false], [[], {}, false], [null, {}, false], [0, -0, true], [NaN, NaN, true], ["1", 1, false], [{ a: { b: 1 } }, { a: { b: 2 } }, false],
  ];
  for (const [a, b, same] of cases) { assert.equal(sameValue(a, b), same, JSON.stringify([a, b])); assert.equal(sameValue(b, a), same); }
});

test("CSV output quotes separators and escapes formula-like labels without altering numeric signs", () => {
  const csv = toCsv(["Name", "Value"], [["comma, and \"quotes\"", -1.2], ["=SUM(A1)", 3], [" +cmd", null], ["two\nlines", 0]]);
  assert.equal(csv, 'Name,Value\r\n"comma, and ""quotes""",-1.2\r\n\'=SUM(A1),3\r\n\' +cmd,\r\n"two\nlines",0\r\n');
  assert.throws(() => toCsv(["a"], [[NaN]]), RangeError);
  assert.throws(() => toCsv(["a"], [[1, 2]]), RangeError);
});
