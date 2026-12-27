import assert from "node:assert/strict";
import test from "node:test";
import { directionFromElevationAzimuth, localFrame, type PlatformTrack } from "../../src/core/imaging/geometry.ts";
import type { GroundElevation } from "../../src/core/imaging/ground-map.ts";
import { opticalRaster, renderOptical, renderOpticalRows, sceneSideFor, sceneSideOver } from "../../src/core/imaging/optical.ts";
import { type SarCollectionOptions, sarSceneSide, simulateSar } from "../../src/core/imaging/sar.ts";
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

test("a radar picture needs the high ground beyond it that shows inside it, and the low ground before it", () => {
  // A radar in the east at 45°: 300 m up shows 300 m nearer it, 300 m down as much farther.
  const radar = from(45, 90);
  near(sarSceneSide(radar, 1000, ground(() => 700)), 1000, 1);
  near(sarSceneSide(radar, 1000, ground(east => east < -450 ? 300 : 0)), 1600, 40);
  near(sarSceneSide(radar, 1000, ground(east => east > 450 ? -300 : 0)), 1600, 40);
  assert.equal(sarSceneSide([0, 0, 1], 1000, ground(east => east)), 1000);
});

test("a radar picture of the middle of a scene is the middle of the whole picture", () => {
  const center = { latitudeRad: 0.5, longitudeRad: 0.5, heightM: 0 }, scene = generateScene({ kind: "urban", center, sizeM: 256, cells: 256, seed: 3 }), frame = localFrame(center), look = from(50, 90);
  const track: PlatformTrack = { id: "radar", name: "Radar", kind: "satellite", positionEcefM: t => [0, 1, 2].map(k => frame.originEcefM[k]! + look[0] * frame.east[k]! + (look[1] + 7500 * t) * frame.north[k]! + look[2] * frame.up[k]!) as unknown as Vector3 };
  const options: SarCollectionOptions = { timeUnixS: 0, transmitter: track, transmitterSystem: { bandwidthHz: 100e6 }, receivers: [{ track }], crossRangeResolutionM: 2, pixelM: 1, thermalNoise: false };
  const whole = simulateSar(scene, options), middle = simulateSar(scene, { ...options, pictureM: 128 });
  assert.deepEqual([whole.width, middle.width], [256, 128]);
  let most = 0, off = 0;
  for (let row = 0; row < 128; row += 1) for (let col = 0; col < 128; col += 1) {
    const a = whole.sigma0[(row + 64) * 256 + col + 64]!, b = middle.sigma0[row * 128 + col]!;
    most = Math.max(most, a); off = Math.max(off, Math.abs(a - b));
  }
  assert.ok(most > 0 && off < 1e-4 * most, `${off} of ${most}`);
  assert.throws(() => simulateSar(scene, { ...options, pictureM: 300 }), RangeError);
});
