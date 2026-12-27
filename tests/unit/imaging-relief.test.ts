import assert from "node:assert/strict";
import test from "node:test";
import { directionFromElevationAzimuth, localFrame, type PlatformTrack } from "../../src/core/imaging/geometry.ts";
import type { GroundElevation } from "../../src/core/imaging/ground-map.ts";
import { type OpticalPicture, opticalRaster, opticalToRgba, renderOptical, renderOpticalRows, sceneSideFor, sceneSideOver } from "../../src/core/imaging/optical.ts";
import { type SarCollectionOptions, sarSceneSide, simulateSar } from "../../src/core/imaging/sar.ts";
import { generateMapScene, generateScene, MATERIAL, snowLineM } from "../../src/core/imaging/scene.ts";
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

test("the snow line is highest in the dry subtropics and comes down to the sea at the poles", () => {
  const at = (degrees: number) => snowLineM(degrees * RAD);
  for (const [degrees, low, high] of [[28, 4800, 6000], [46, 2700, 3200], [78, 300, 600], [-3, 4600, 5600], [-43, 1600, 2700], [67, 1000, 1500]] as const) assert.ok(at(degrees) >= low && at(degrees) <= high, `${degrees}°: ${at(degrees)} m`);
  assert.equal(at(90), 0);
  assert.equal(at(-90), 0);
});

test("blank land high up is snow and stones, by latitude, and the rest is as it was", () => {
  const cover = (degrees: number, heightM: number, options: { snowM?: number } = {}) => {
    const scene = generateMapScene({ center: { latitudeRad: degrees * RAD, longitudeRad: 0, heightM: 0 }, areas: [], buildings: [], lines: [], elevation: ground(() => heightM), regionRgb: [0.2, 0.36, 0.26] }, { sizeM: 800, cells: 200, seed: 3, ...options });
    const share = (of: (index: number) => boolean) => scene.material.reduce((sum, _value, index) => sum + (of(index) ? 1 : 0), 0) / scene.material.length;
    return { snow: share(index => scene.albedo[index * 3 + 2]! > 0.6), trees: share(index => scene.material[index] === MATERIAL.forest), stones: share(index => scene.material[index] === MATERIAL.rock && scene.albedo[index * 3 + 2]! < 0.4) };
  };
  const summit = cover(28, 8000), slope = cover(28, 5200), valley = cover(28, 1500);
  assert.deepEqual([summit.snow, summit.trees], [1, 0]);
  assert.ok(slope.snow < 0.1 && slope.trees === 0 && slope.stones > 0.2 && slope.stones < 0.8, JSON.stringify(slope));
  assert.ok(valley.snow === 0 && valley.stones === 0 && valley.trees > 0.1, JSON.stringify(valley));
  assert.ok(cover(46, 4500).snow > 0.9 && cover(0, 4000).snow < 0.05);
  assert.ok(cover(28, 5200, { snowM: -1500 }).snow > 0.9 && cover(28, 8000, { snowM: 3000 }).snow < 0.5);
});

test("a slope steeper than it is wide is evenly lit, with no walls or shadows drawn across it", () => {
  // 60°, facing the sensor and away from a Sun higher than that.
  for (const [azimuth, elevation] of [[180, 45], [0, 70]] as const) {
    const scene = generateMapScene({ center: { latitudeRad: 0.8, longitudeRad: 0, heightM: 0 }, areas: [], buildings: [], lines: [], elevation: ground((_east, north) => 1000 + 1.7 * north), regionRgb: [0.45, 0.5, 0.35] }, { sizeM: 200, cells: 200, seed: 3, scrub: 0 });
    const light = renderOpticalRows(scene, { sensorLocalM: from(80, 180), illumination: { sunLocal: directionFromElevationAzimuth(elevation * RAD, azimuth * RAD) } });
    const row = (y: number) => { let sum = 0; for (let x = 40; x < 160; x += 1) sum += light[(y * 200 + x) * 3 + 1]!; return sum; };
    let most = 0;
    for (let y = 40; y < 160; y += 1) most = Math.max(most, Math.abs(Math.log(row(y) / row(y - 1))));
    assert.ok(most < 0.12, `${most} with the Sun at ${azimuth}°`);
  }
});

test("what is too bright for the sensor shows white, not the colour of its last band to fill", () => {
  const pixels = 64 * 64, dn = new Uint16Array(pixels * 3);
  for (let index = 0; index < pixels; index += 1) dn.set(index < pixels / 2 ? [600, 700, 650] : [2047, 2047, 2047], index * 3);
  const rgba = opticalToRgba({ width: 64, height: 64, bits: 11, dn, whiteBalance: [1.1, 1, 0.8], geometry: { sunElevationRad: 1, viewZenithRad: 0 } } as unknown as OpticalPicture), last = [...rgba.slice(-4, -1)];
  assert.ok(Math.max(...last) - Math.min(...last) <= 1, `${last}`);
});
