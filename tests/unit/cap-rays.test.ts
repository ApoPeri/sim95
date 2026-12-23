import assert from "node:assert/strict";
import { test } from "node:test";
import { capGrid, castCapRays, RAY_EARTH, RAY_MOON, RAY_SPACE } from "../../src/core/sensors/cap-rays.ts";
import { seededRandom } from "../../src/core/imaging/scene.ts";
import { boundaryDirection, sensorRayEnd, type SensorSurfaces } from "../../src/core/sensors/sensors.ts";
import type { Vector3 } from "../../src/core/types.ts";

const AXES = { x: [1, 0, 0] as Vector3, y: [0, 1, 0] as Vector3, z: [0, 0, 1] as Vector3 };

test("rays cast together end where sensorRayEnd puts each", () => {
  const random = seededRandom(7), pick = (size: number): Vector3 => [(random() - 0.5) * size, (random() - 0.5) * size, (random() - 0.5) * size];
  const moon = { positionM: [3.6e8, 1e8, 5e7] as Vector3, velocityMps: [0, 0, 0] as Vector3 };
  const cases: { origin: Vector3; surfaces: SensorSurfaces }[] = [];
  for (let k = 0; k < 60; k += 1) {
    const from = pick(1), size = Math.hypot(...from), out = (6_378_137 + 10 ** (5 + 2.6 * random())) / size;
    cases.push({ origin: [from[0] * out, from[1] * out, from[2] * out], surfaces: k % 2 ? {} : { moon, centralBody: "earth" } as SensorSurfaces });
    const near = (1_737_400 + 10 ** (4.5 + 2 * random())) / size;
    cases.push({ origin: [moon.positionM[0] + from[0] * near, moon.positionM[1] + from[1] * near, moon.positionM[2] + from[2] * near], surfaces: { moon, centralBody: "moon" } as SensorSurfaces });
  }
  const seen = new Set<number>();
  for (const { origin, surfaces } of cases) {
    // Some at random, most toward the Earth or the Moon and about their limbs.
    const directions = new Float64Array(200 * 3), points = new Float64Array(200 * 3), bodies = new Uint8Array(200);
    for (let ray = 0; ray < 200; ray += 1) {
      const aim = ray % 5 === 0 ? pick(1) : ray % 5 === 1 && surfaces.moon ? moon.positionM.map((v, i) => v + pick(5e6)[i]! - origin[i]!) : pick(1.5e7).map((v, i) => v - origin[i]!);
      directions.set(aim, ray * 3);
    }
    castCapRays(origin, AXES, directions, 200, surfaces, points, bodies);
    for (let ray = 0; ray < 200; ray += 1) {
      const end = sensorRayEnd(origin, [directions[ray * 3]!, directions[ray * 3 + 1]!, directions[ray * 3 + 2]!], surfaces);
      assert.equal(bodies[ray], end.body === "earth" ? RAY_EARTH : end.body === "moon" ? RAY_MOON : RAY_SPACE);
      assert.ok(Math.hypot(points[ray * 3]! - end.pointM[0], points[ray * 3 + 1]! - end.pointM[1], points[ray * 3 + 2]! - end.pointM[2]) < 0.01);
      seen.add(bodies[ray]!);
    }
  }
  assert.deepEqual([...seen].sort(), [RAY_SPACE, RAY_EARTH, RAY_MOON]);
});

test("a cap's grid runs from its inner edge to its boundary and is kept for its geometry", () => {
  const cone = { shape: "cone", halfAngleRad: 0.5 } as const, grid = capGrid(cone, 0, 16, 4);
  assert.deepEqual([...grid.directions.slice(0, 3)], [0, 0, 1]);
  const edge = boundaryDirection(cone, 3 / 16);
  for (let axis = 0; axis < 3; axis += 1) assert.ok(Math.abs(grid.directions[(4 * 16 + 3) * 3 + axis]! - edge[axis]!) < 1e-12);
  assert.equal(capGrid(cone, 0, 16, 4), grid);
  assert.notEqual(capGrid(cone, 0.1, 16, 4), grid);
  assert.ok(capGrid({ shape: "axeBlade", halfAngleRad: 0.6, cutoutHalfAngleRad: 0.2, bladeAngleRad: 0.5 } as never, 0.2, 64, 4).empty.includes(1));
});
