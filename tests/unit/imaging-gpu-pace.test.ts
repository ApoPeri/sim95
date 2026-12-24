import assert from "node:assert/strict";
import { test } from "node:test";
import { MOST_AT_ONCE, Pace } from "../../src/app/imaging/gpu-pace.ts";

const rounds = (pace: Pace, count: number, ms: number): void => { for (let k = 0; k < count; k += 1) pace.took(ms); };

test("a quick chip draws everything at once and at full size", () => {
  const pace = new Pace();
  rounds(pace, 1000, 17);
  assert.deepEqual([pace.atOnce, pace.scale, pace.hopeless], [MOST_AT_ONCE, 1, false]);
});

test("a slow chip gets fewer pictures, then smaller ones, and is kept", () => {
  const pace = new Pace();
  rounds(pace, 2, 90);
  assert.deepEqual([pace.atOnce, pace.scale], [1, 1]);
  rounds(pace, 500, 90);
  assert.deepEqual([pace.atOnce, pace.scale, pace.hopeless], [1, 0.5, false]);
});

test("a chip that recovers gets its work back", () => {
  const pace = new Pace();
  rounds(pace, 20, 90);
  rounds(pace, 8000, 17);
  assert.deepEqual([pace.atOnce, pace.scale], [MOST_AT_ONCE, 1]);
});

test("a chip is given up only after several hopeless rounds in a row at its easiest", () => {
  const pace = new Pace();
  rounds(pace, 5, 2000);
  rounds(pace, 4, 2000);
  assert.equal(pace.hopeless, false);
  pace.took(100);
  rounds(pace, 4, 2000);
  assert.equal(pace.hopeless, false, "one round in between starts the count again");
  pace.took(2000);
  assert.equal(pace.hopeless, true);
});
