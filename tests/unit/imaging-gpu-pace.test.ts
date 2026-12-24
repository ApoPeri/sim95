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
  rounds(pace, 3, 90);
  pace.took(17);
  assert.deepEqual([pace.atOnce, pace.scale], [MOST_AT_ONCE, 1], "a hiccup changes nothing");
  rounds(pace, 8, 90);
  assert.deepEqual([pace.atOnce, pace.scale], [1, 1]);
  rounds(pace, 500, 90);
  assert.deepEqual([pace.atOnce, pace.scale, pace.hopeless], [1, 0.5, false]);
});

test("a chip that recovers gets its work back", () => {
  const pace = new Pace();
  rounds(pace, 40, 90);
  assert.deepEqual([pace.atOnce, pace.scale], [1, 0.5]);
  rounds(pace, 180, 17);
  assert.deepEqual([pace.atOnce, pace.scale], [MOST_AT_ONCE, 1], "within some three seconds");
});

test("a chip is given up only after several hopeless rounds in a row at its easiest", () => {
  const pace = new Pace();
  rounds(pace, 8 + 12, 2000);
  rounds(pace, 4, 2000);
  assert.equal(pace.hopeless, false);
  pace.took(100);
  rounds(pace, 4, 2000);
  assert.equal(pace.hopeless, false, "one round in between starts the count again");
  pace.took(2000);
  assert.equal(pace.hopeless, true);
});

test("a chip at its limit is not pushed over it again and again", () => {
  const pace = new Pace();
  let slow = 0;
  for (let k = 0; k < 20_000; k += 1) { const over = pace.atOnce > 3; slow += over ? 1 : 0; pace.took(over ? 80 : 30); }
  assert.ok(slow < 200, `${slow} slow rounds of 20,000`);
});
