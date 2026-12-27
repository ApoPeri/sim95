import assert from "node:assert/strict";
import { test } from "node:test";
import { coneWallDistance, leastConeWallDistance } from "../../src/app/viewer/near-plane.ts";
import { seededRandom } from "../../src/core/imaging/scene.ts";
import type { Vector3 } from "../../src/core/types.ts";

const deg = Math.PI / 180;
// Render units are Earth radii. A GEO satellite on +x, its 5° sensor reaching the Earth.
const apex: Vector3 = [6.61, 0, 0];
const base: Vector3 = [1, 0, 0];

test("a camera a few metres from a GEO satellite is a few metres from its sensor cone, not inside its base", () => {
  const fiveMetres = 5 / 6_378_137;
  // Beside the satellite, and just behind it along the boresight.
  for (const camera of [[6.61, fiveMetres, 0], [6.61 + fiveMetres, 0, 0], [6.61 - fiveMetres * 0.2, fiveMetres, 0]] as Vector3[]) {
    const distance = coneWallDistance(camera, apex, base, 5 * deg);
    assert.ok(distance > 0.5 * fiveMetres * Math.cos(5 * deg) && distance <= fiveMetres * 1.01, `distance ${distance * 6_378_137} m`);
  }
});

test("cone wall distance outside, inside and along the cone", () => {
  // Halfway down, 1 unit from the axis: the wall there is at 2.805 × tan 5°.
  const halfway: Vector3 = [3.805, 1, 0];
  const radius = 2.805 * Math.tan(5 * deg);
  assert.ok(Math.abs(coneWallDistance(halfway, apex, base, 5 * deg) - (1 - radius) * Math.cos(5 * deg)) < 1e-9);
  // On the axis, inside: the wall is all around.
  const inside = coneWallDistance([3.805, 0, 0], apex, base, 5 * deg);
  assert.ok(Math.abs(inside - radius * Math.cos(5 * deg)) < 1e-9);
  // On the wall itself.
  assert.ok(coneWallDistance([3.805, radius, 0], apex, base, 5 * deg) < 1e-12);
  // A degenerate cone (apex at its base) is the distance to the point.
  assert.ok(Math.abs(coneWallDistance([0, 2, 0], [0, 0, 0], [0, 0, 0], 10 * deg) - 2 * Math.cos(10 * deg)) < 1e-12);
});

test("no cone along an axis comes nearer than its least distance, and a long one comes as near", () => {
  const random = seededRandom(3), pick = (): Vector3 => [random() * 8 - 4, random() * 8 - 4, random() * 8 - 4];
  let outside = 0;
  for (let k = 0; k < 2000; k += 1) {
    const camera = pick(), from = pick(), axis = pick(), half = random() * 80 * deg, size = Math.hypot(...axis), least = leastConeWallDistance(camera, from, axis, half);
    const to = (length: number): Vector3 => [from[0] + axis[0] / size * length, from[1] + axis[1] / size * length, from[2] + axis[2] / size * length];
    for (const length of [1e-3, 0.1, 1, 3, 10, 100]) assert.ok(coneWallDistance(camera, from, to(length), half) >= least - 1e-9);
    if (least > 0) { outside += 1; assert.ok(Math.abs(coneWallDistance(camera, from, to(100), half) - least) < 1e-9); }
  }
  assert.ok(outside > 500);
});
