import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import { MissionStore } from "../../src/app/mission-store.ts";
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

test("CSV output quotes separators and escapes formula-like labels without altering numeric signs", () => {
  const csv = toCsv(["Name", "Value"], [["comma, and \"quotes\"", -1.2], ["=SUM(A1)", 3], [" +cmd", null], ["two\nlines", 0]]);
  assert.equal(csv, 'Name,Value\r\n"comma, and ""quotes""",-1.2\r\n\'=SUM(A1),3\r\n\' +cmd,\r\n"two\nlines",0\r\n');
  assert.throws(() => toCsv(["a"], [[NaN]]), RangeError);
  assert.throws(() => toCsv(["a"], [[1, 2]]), RangeError);
});
