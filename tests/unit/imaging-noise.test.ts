import assert from "node:assert/strict";
import { test } from "node:test";
import { fbm, RowNoise } from "../../src/core/imaging/scene.ts";

test("noise worked out along rows is the same to the last bit as each cell's on its own", () => {
  const n = 150, cellM = 1.7, sizeM = n * cellM, noise = new RowNoise({ n, cellM, sizeM, seed: 40 }, 37, 21, 5);
  for (let iy = 0; iy < n; iy += 1) {
    // Some of a row's cells, and not always the first ones.
    for (let ix = (iy * 37) % 90; ix < n; ix += 1 + iy % 3) assert.equal(noise.at(ix, iy), fbm((ix + 0.5) * cellM - sizeM / 2, (iy + 0.5) * cellM - sizeM / 2, 37, 61, 5));
  }
});

test("noise worked out along rows is the same to the last bit as each cell's on its own", () => {
  const n = 150, cellM = 1.7, sizeM = n * cellM, noise = new RowNoise({ n, cellM, sizeM, seed: 40 }, 37, 21, 5);
  for (let iy = 0; iy < n; iy += 1) {
    // Some of a row's cells, and not always the first ones.
    for (let ix = (iy * 37) % 90; ix < n; ix += 1 + iy % 3) assert.equal(noise.at(ix, iy), fbm((ix + 0.5) * cellM - sizeM / 2, (iy + 0.5) * cellM - sizeM / 2, 37, 61, 5));
  }
});
