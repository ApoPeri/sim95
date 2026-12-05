import assert from "node:assert/strict";
import test from "node:test";
import { buildFoldGrid, computeFoldCounts } from "../../src/core/access/fold.ts";
import { moonSurface } from "../../src/core/frames/body-surface.ts";
import { MOON_RADIUS_M } from "../../src/core/environment/moon.ts";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import type { CartesianState } from "../../src/core/types.ts";

test("fold of coverage on the Moon counts a satellite over the point beneath it, not the far side", () => {
  const timeUnixS = Date.UTC(2026, 11, 4) / 1000;
  const grid = buildFoldGrid(10, "moon");
  assert.equal(grid.body, "moon");
  // Every grid point lies on the Moon's mean sphere.
  for (let index = 0; index < grid.count; index += 1) {
    const r = Math.hypot(grid.positionsEcefM[index * 3]!, grid.positionsEcefM[index * 3 + 1]!, grid.positionsEcefM[index * 3 + 2]!);
    assert.ok(Math.abs(r - MOON_RADIUS_M) < 1e-6);
  }
  // A satellite 100 km above selenographic 0°N 0°E.
  const eci: CartesianState<"ECI"> = { frame: "ECI", timeUnixS, positionM: moonSurface(timeUnixS).toEci([MOON_RADIUS_M + 100_000, 0, 0]), velocityMps: [0, 0, 0] };
  const counts = new Uint16Array(grid.count);
  computeFoldCounts(grid, [{ eci, ecef: eciToEcef(eci), sensors: [] }], 0, false, undefined, timeUnixS, counts);
  const at = (latDeg: number, lonDeg: number): number => counts[((latDeg + 90) / 10) * (grid.lonSegments + 1) + (lonDeg + 180) / 10]!;
  assert.equal(at(0, 0), 1);
  assert.equal(at(0, 180), 0);
  assert.equal(at(60, 0), 0);
  // The Earth grid is unchanged by default.
  assert.equal(buildFoldGrid(10).body, "earth");
});
