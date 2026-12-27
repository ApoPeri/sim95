import assert from "node:assert/strict";
import test from "node:test";
import { directionFromElevationAzimuth } from "../../src/core/imaging/geometry.ts";
import type { GroundElevation } from "../../src/core/imaging/ground-map.ts";
import { opticalRaster, renderOptical, renderOpticalRows, sceneSideFor, sceneSideOver } from "../../src/core/imaging/optical.ts";
import { generateScene } from "../../src/core/imaging/scene.ts";
import type { Vector3 } from "../../src/core/types.ts";

const RAD = Math.PI / 180;
const from = (elevationDeg: number, azimuthDeg: number): Vector3 => { const [e, n, u] = directionFromElevationAzimuth(elevationDeg * RAD, azimuthDeg * RAD); return [e * 6e5, n * 6e5, u * 6e5]; };
/** Heights over 2 km, by east and north, m. */
const ground = (heightAt: (east: number, north: number) => number): GroundElevation => {
  const side = 129, spanM = 2000;
  return { side, spanM, heightsM: Float32Array.from({ length: side * side }, (_, k) => heightAt((k % side / (side - 1) - 0.5) * spanM, (Math.floor(k / side) / (side - 1) - 0.5) * spanM)) };
};
const near = (actual: number, expected: number, withinM: number) => assert.ok(Math.abs(actual - expected) <= withinM, `${actual} is not ${expected}`);

test("a photo of level ground needs no more ground than it shows, however high that lies", () => {
  for (const heightM of [0, 1800]) {
    const level = ground(() => heightM);
    near(sceneSideOver(from(65, 40), 1000, level), 1000, 1);
    const frame = { widthM: 1000, heightM: 900 }, sensor = from(35, 200);
    near(sceneSideOver(sensor, frame, level), sceneSideFor(sensor, frame) / 1.02, 15);
  }
});

test("high ground at a photo's edge brings in ground from nearer the sensor, and low ground from farther off", () => {
  // Seen from the south at 45°: ground 300 m up on the south side is met 300 m nearer.
  const nearHill = ground((_, north) => north < -400 ? 300 : 0), farPit = ground((_, north) => north > 400 ? -300 : 0), sensor = from(45, 180);
  near(sceneSideOver(sensor, 1000, nearHill), 1600, 40);
  near(sceneSideOver(sensor, 1000, farPit), 1600, 40);
  // From overhead nothing leans.
  near(sceneSideOver(from(89.99, 0), 1000, nearHill), 1000, 1);
});

test("the cells round a photo's edge are left out of it and still lean into it", () => {
  const scene = generateScene({ kind: "urban", center: { latitudeRad: 0.5, longitudeRad: 0.5, heightM: 0 }, sizeM: 200, cells: 200, seed: 3 }), marginCells = 40, inner = 120;
  const options = { sensorLocalM: from(70, 90), illumination: { sunLocal: directionFromElevationAzimuth(40 * RAD, 2) } };
  assert.deepEqual(opticalRaster(scene, { ...options, marginCells }), { columns: inner, rows: inner, stepM: scene.cellM });
  const all = renderOpticalRows(scene, options), part = renderOpticalRows(scene, { ...options, marginCells });
  for (let row = 0; row < inner; row += 1) {
    const at = ((row + marginCells) * 200 + marginCells) * 3;
    assert.deepEqual(part.subarray(row * inner * 3, (row + 1) * inner * 3), all.subarray(at, at + inner * 3), `row ${row}`);
  }
  const image = renderOptical(scene, { ...options, marginCells });
  near(image.width * image.pixelM, inner * scene.cellM, 1e-6);
  assert.throws(() => renderOptical(scene, { ...options, marginCells: 100 }), RangeError);
});
