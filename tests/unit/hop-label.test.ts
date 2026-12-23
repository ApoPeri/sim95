import assert from "node:assert/strict";
import { test } from "node:test";
import { hopLabelOffset } from "../../src/app/viewer/network-chain.ts";

test("a link never runs through its range, whichever way it points", () => {
  for (let degrees = 0; degrees < 360; degrees += 5) {
    const across = Math.cos(degrees * Math.PI / 180), down = Math.sin(degrees * Math.PI / 180), [dx, dy] = hopLabelOffset(across, down, 8, 0);
    // Every corner of the text's box (48 × 10 px) is on one side of the line.
    const sides = [[-24, -5], [24, -5], [-24, 5], [24, 5]].map(([x, y]) => across * (dy + y!) - down * (dx + x!));
    assert.ok(sides.every(v => v > 3) || sides.every(v => v < -3), `${degrees}°: ${sides}`);
    assert.ok(dy < 1e-9, "above the link");
  }
});

test("a link swinging past upright keeps its range on the same side for a while", () => {
  const [, , side] = hopLabelOffset(0.1, -0.995, 8, 0);
  assert.equal(hopLabelOffset(-0.1, -0.995, 8, side)[2], side);
  assert.equal(hopLabelOffset(-0.6, -0.8, 8, side)[2], -side);
});
