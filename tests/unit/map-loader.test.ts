import assert from "node:assert/strict";
import test from "node:test";
import { nextStripTexels } from "../../src/app/viewer/map-loader.ts";

test("strips of a map settle at a few milliseconds each, on a quick machine and a slow one", () => {
  for (const texelsPerMs of [2e4, 6e4, 1.2e5]) {
    let texels = 2 ** 19;
    for (let k = 0; k < 12; k += 1) texels = nextStripTexels(texels, texels / texelsPerMs);
    assert.ok(texels / texelsPerMs < 9 && texels / texelsPerMs > 5, `${texelsPerMs}: ${texels / texelsPerMs} ms`);
  }
  // A clock that stood still, and a machine that hung: neither stops the map nor sends it whole.
  assert.equal(nextStripTexels(2 ** 19, 0), 2 ** 20);
  assert.equal(nextStripTexels(2 ** 19, 1e6), 2 ** 16);
});
