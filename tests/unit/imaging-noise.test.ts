import assert from "node:assert/strict";
import { test } from "node:test";
import { fbm, fbmAlong } from "../../src/core/imaging/scene.ts";

test("noise taken point after point is the same to the last bit as each point on its own", () => {
  const along = fbmAlong(180, 61, 5);
  for (let k = 0; k < 5000; k += 1) {
    // Slowly along, with jumps, across zero.
    const x = -900 + 0.37 * k + (k % 700 === 0 ? 5e5 : 0), y = 40 * Math.sin(k / 90);
    assert.equal(along(x, y), fbm(x, y, 180, 61, 5));
  }
});
