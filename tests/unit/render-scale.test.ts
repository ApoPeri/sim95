import assert from "node:assert/strict";
import { test } from "node:test";
import { RenderScale } from "../../src/app/viewer/render-scale.ts";

/** Draws `frames` frames, each taking what `cost` says for the scale it is drawn at. */
function draw(scale: RenderScale, frames: number, cost: (at: number) => number, ratio = 1, clock = { now: 0, at: 0 }, width = 1600, height = 900) {
  for (let k = 0; k < frames; k += 1) { clock.at = scale.next(clock.now, ratio, width, height); clock.now += cost(clock.at); }
  return clock;
}

test("an ordinary screen is drawn sharper, a dense one and a software one as they are", () => {
  assert.equal(draw(new RenderScale(false), 300, () => 16).at, 1.5);
  assert.equal(draw(new RenderScale(false), 300, () => 16, 2).at, 2);
  assert.equal(draw(new RenderScale(false), 300, () => 16, 3).at, 2);
  assert.equal(draw(new RenderScale(true), 300, () => 16).at, 1);
  assert.equal(draw(new RenderScale(false), 10, () => 16, 1, undefined, 3840, 2160).at, 1);
});

test("sharpness is given up where that makes frames quicker, and kept where it does not", () => {
  assert.equal(draw(new RenderScale(false), 1000, at => at > 1 ? 40 : 17).at, 1);
  // Held to 30 frames a second by something else.
  const scale = new RenderScale(false), clock = draw(scale, 1000, () => 33);
  assert.equal(clock.at, 1.5);
  // A much heavier scene later puts it in question again.
  assert.equal(draw(scale, 400, at => at > 1 ? 90 : 33, 1, clock).at, 1);
  // Another screen starts afresh.
  assert.equal(draw(scale, 5, () => 16, 2, clock).at, 2);
});

test("a slow start is not held against it", () => {
  let k = 0;
  assert.equal(draw(new RenderScale(false), 1000, () => ++k < 120 ? 40 : 16).at, 1.5);
});

test("time spent hidden is not a slow frame", () => {
  let k = 0;
  assert.equal(draw(new RenderScale(false), 300, () => ++k % 2 ? 16 : 5000).at, 1.5);
});
