import assert from "node:assert/strict";
import { test } from "node:test";
import { SimulationClock } from "../../src/core/frames/clock.ts";

test("clock starts paused, advances only when running and resets to its epoch", () => {
  const clock = new SimulationClock(1000);
  clock.advance(5);
  assert.equal(clock.timeUnixS, 1000);
  clock.rate = 60;
  clock.play();
  clock.advance(2);
  assert.equal(clock.timeUnixS, 1120);
  clock.pause();
  clock.advance(10);
  assert.equal(clock.timeUnixS, 1120);
  clock.reset();
  assert.equal(clock.timeUnixS, 1000);
  assert.equal(clock.running, false);
  assert.equal(clock.rate, 60);
});

test("clock can seek backward and resetting can replace the epoch", () => {
  const clock = new SimulationClock(1000);
  clock.play();
  clock.step(-30);
  assert.equal(clock.timeUnixS, 970);
  assert.equal(clock.running, false);
  clock.reset(2000);
  clock.step(1);
  clock.reset();
  assert.equal(clock.timeUnixS, 2000);
});

test("elapsed wall time, not render frame count, controls the clock", () => {
  const single = new SimulationClock(0);
  const split = new SimulationClock(0);
  single.rate = split.rate = 100;
  single.play();
  split.play();
  single.advance(1);
  for (let i = 0; i < 100; i++) split.advance(0.01);
  assert.equal(single.timeUnixS, split.timeUnixS);
});

test("invalid clock inputs are rejected atomically", () => {
  assert.throws(() => new SimulationClock(NaN), RangeError);
  const clock = new SimulationClock(1000);
  for (const value of [-1, NaN, Infinity]) assert.throws(() => clock.advance(value), RangeError);
  for (const value of [0, -1, NaN, Infinity]) assert.throws(() => { clock.rate = value; }, RangeError);
  assert.throws(() => clock.reset(Infinity), RangeError);
  assert.throws(() => clock.step(NaN), RangeError);
  assert.equal(clock.timeUnixS, 1000);
  assert.equal(clock.rate, 1);
  clock.rate = Number.MAX_VALUE;
  clock.play();
  assert.throws(() => clock.advance(2), RangeError);
  assert.equal(clock.timeUnixS, 1000);
});
