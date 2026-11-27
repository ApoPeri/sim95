import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { analyzeCoverage, type CoverageOptions, type CoverageResult } from "../../src/core/access/coverage.ts";
import { GRID_POINT_STRIDE, packCoverageGrid, type CoverageVisibilityKernel } from "../../src/core/access/coverage-kernel.ts";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import type { Mission } from "../../src/core/types.ts";
import { instantiateCoverageVisibilityKernel } from "../../src/wasm/coverage-visibility-kernel.ts";

const epoch = 946728000;
const kernelBytes = readFile(new URL("../../src/wasm/build/coverage-visibility.wasm", import.meta.url)).then(bytes => new Uint8Array(bytes));

function run(mission: Mission, options: CoverageOptions, kernel?: CoverageVisibilityKernel): CoverageResult {
  const analysis = analyzeCoverage(mission, options, kernel);
  for (;;) {
    const next = analysis.next();
    if (next.done) return next.value;
  }
}

function mixedSensorMission(): Mission {
  const base = createDefaultMission(epoch);
  const deg = DEG_TO_RAD;
  return {
    ...base,
    satellites: base.satellites.map((satellite, index) => {
      if (index === 3) return { ...satellite, sensors: [{ ...satellite.sensors[0]!, constraints: { minimumRangeM: 800_000, maximumRangeM: 2_500_000, minimumElevationRad: 15 * deg, innerCutoutHalfAngleRad: 10 * deg } }] };
      if (index === 4) return { ...satellite, sensors: [{ ...satellite.sensors[0]!, pointing: { mode: "custom", offNadirRad: 25 * deg, azimuthRad: 90 * deg } }] };
      if (index === 5) return { ...satellite, sensors: [{ ...satellite.sensors[0]!, pointing: { mode: "track", targetId: "station-1" } }] };
      if (index === 6) return { ...satellite, sensors: [] };
      // Off-limb, dipped 3° below the limb so the footprint grazes the Earth's edge.
      if (index === 7) return { ...satellite, sensors: [{ ...satellite.sensors[0]!, pointing: { mode: "limb", aboveLimbRad: -3 * deg, azimuthRad: 0 } }] };
      return satellite;
    }),
  };
}

const global: CoverageOptions = {
  startUnixS: epoch, durationS: 3 * 3600, stepS: 300,
  latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI,
  gridStepRad: 5 * DEG_TO_RAD, minimumElevationRad: 0, useSensors: true,
};

test("WASM coverage kernel matches the TypeScript reference for every sensor shape, pointing mode and constraint", async () => {
  const kernel = await instantiateCoverageVisibilityKernel(await kernelBytes);
  const mission = mixedSensorMission();
  const reference = run(mission, global);
  const accelerated = run(mission, global, kernel);
  assert.ok(reference.cells.some(cell => cell.accessCount > 0));
  assert.ok(reference.cells.some(cell => cell.accessCount === 0));
  assert.deepEqual(accelerated, reference);
});

test("WASM coverage kernel matches geometric visibility with an elevation mask across the antimeridian", async () => {
  const kernel = await instantiateCoverageVisibilityKernel(await kernelBytes);
  const mission = mixedSensorMission();
  const regional: CoverageOptions = { ...global, useSensors: false, minimumElevationRad: 10 * DEG_TO_RAD, latitudeMinRad: -40 * DEG_TO_RAD, latitudeMaxRad: 60 * DEG_TO_RAD, longitudeMinRad: 150 * DEG_TO_RAD, longitudeMaxRad: -120 * DEG_TO_RAD, gridStepRad: 2 * DEG_TO_RAD };
  const reference = run(mission, regional);
  assert.ok(reference.cells.some(cell => cell.coverageFraction > 0 && cell.coverageFraction < 1));
  assert.deepEqual(run(mission, regional, kernel), reference);
});

test("one kernel instance can be reused across grids of different sizes", async () => {
  const kernel = await instantiateCoverageVisibilityKernel(await kernelBytes);
  const mission = mixedSensorMission();
  const coarse = { ...global, gridStepRad: 20 * DEG_TO_RAD, durationS: 600 };
  const fine = { ...global, gridStepRad: 2 * DEG_TO_RAD, durationS: 600 };
  assert.deepEqual(run(mission, coarse, kernel), run(mission, coarse));
  assert.deepEqual(run(mission, fine, kernel), run(mission, fine));
  assert.deepEqual(run(mission, coarse, kernel), run(mission, coarse));
});

test("kernel rejects a covered buffer that does not match the prepared grid", async () => {
  const kernel = await instantiateCoverageVisibilityKernel(await kernelBytes);
  const grid = packCoverageGrid([{ positionEcefM: [6378137, 0, 0], radiusM: 6378137, up: [1, 0, 0], east: [0, 1, 0], north: [0, 0, 1] }]);
  assert.equal(grid.length, GRID_POINT_STRIDE);
  kernel.prepareGrid(grid, 1);
  assert.throws(() => kernel.evaluate({ satellites: new Float64Array(0), satelliteCount: 0, sensors: new Float64Array(0) }, 0, false, new Uint8Array(2)), /grid point count/);
});

test("swept and whole-cell coverage: WASM matches the TypeScript reference for every sensor shape, pointing mode and constraint", async () => {
  const kernel = await instantiateCoverageVisibilityKernel(await kernelBytes);
  const mission = mixedSensorMission();
  for (const options of [{ ...global, sweep: true }, { ...global, wholeCell: true }, { ...global, sweep: true, wholeCell: true, stepS: 120 }]) {
    const reference = run(mission, options);
    const accelerated = run(mission, options, kernel);
    assert.ok(reference.cells.some(cell => cell.accessCount > 0));
    assert.deepEqual(accelerated, reference, JSON.stringify({ sweep: options.sweep, wholeCell: options.wholeCell }));
  }
});
