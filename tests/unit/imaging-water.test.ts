import assert from "node:assert/strict";
import test from "node:test";
import { rayBlocked } from "../../src/core/imaging/geometry.ts";
import { seaState, shipWake } from "../../src/core/imaging/ocean.ts";
import { finishOptical, renderOptical, renderOpticalRows, type OpticalRenderOptions } from "../../src/core/imaging/optical.ts";
import { generateScene } from "../../src/core/imaging/scene.ts";
import type { Vector3 } from "../../src/core/types.ts";
import { parsePlace } from "../../src/app/imaging/place.ts";
import { rowBands } from "../../src/app/imaging/imaging-client.ts";

const center = { latitudeRad: 0, longitudeRad: 0, heightM: 0 };
const options: OpticalRenderOptions = { sensorLocalM: [100e3, -80e3, 500e3], illumination: { sunLocal: [0.5, -0.4, 0.768] }, sensor: { exposure: "auto" } };

test("the sea grows with the wind and repeats from its seed", () => {
  const sea = (windSpeedMS: number) => seaState({ windSpeedMS, windFromRad: 1, fetchM: 50_000, seed: 4 });
  const calm = sea(4), gale = sea(15);
  assert.ok(gale.significantHeightM > 2 * calm.significantHeightM && gale.peakWavelengthM > calm.peakWavelengthM);
  assert.ok(calm.slopeVariance > 0 && calm.slopeVariance < 0.1);
  assert.deepEqual(sea(4).tiles[0]!.height, calm.tiles[0]!.height);
});

test("a ship's waves trail behind it inside the Kelvin wedge", () => {
  const wake = shipWake({ lengthM: 60, beamM: 12, draftM: 4, speedMS: 7, extentM: 1024, grid: 256 }), n = wake.grid;
  let astern = 0, ahead = 0, outside = 0;
  for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) {
    const along = (x - wake.centreColumn) * wake.cellM, across = Math.abs(y - n / 2) * wake.cellM, energy = wake.height[y * n + x]! ** 2;
    if (along > 60) ahead += energy;
    else if (along < -100 && along > -500) { if (across < 40 - along * Math.tan(25 * Math.PI / 180)) astern += energy; else outside += energy; }
  }
  assert.ok(astern > 5 * ahead && astern > 5 * outside, `astern ${astern}, ahead ${ahead}, outside ${outside}`);
});

test("skipping blocks of cells never changes whether a ray is blocked", () => {
  const scene = generateScene({ kind: "urban", center, sizeM: 400, cells: 200, seed: 2 }), n = scene.cells;
  const stepped = (e: number, north: number, h: number, d: Vector3): boolean => {
    const flat = Math.hypot(d[0], d[1]), dx = 0.5 * d[0] / flat, dy = 0.5 * d[1] / flat, dz = 0.5 * scene.cellM * d[2] / flat;
    const x0 = (e + 200) / scene.cellM + dx / 2, y0 = (north + 200) / scene.cellM + dy / 2, z0 = h + 0.3 + dz / 2;
    for (let k = 0; ; k += 1) {
      const x = x0 + k * dx, y = y0 + k * dy, z = z0 + k * dz;
      if (z > scene.maxSurfaceM || x < 0 || y < 0 || x >= n || y >= n) return false;
      if (scene.surfaceM[Math.floor(y) * n + Math.floor(x)]! > z) return true;
    }
  };
  let blocked = 0;
  for (let k = 0; k < 6000; k += 1) {
    const index = k * 6 % (n * n), azimuth = k * 0.61, elevation = 0.05 + (k % 29) / 25, c = Math.cos(elevation);
    const e = (index % n + 0.5) * scene.cellM - 200, north = (Math.floor(index / n) + 0.5) * scene.cellM - 200, d: Vector3 = [c * Math.sin(azimuth), c * Math.cos(azimuth), Math.sin(elevation)];
    const answer = rayBlocked(scene, e, north, scene.surfaceM[index]!, d);
    assert.equal(answer, stepped(e, north, scene.surfaceM[index]!, d));
    if (answer) blocked += 1;
  }
  assert.ok(blocked > 500 && blocked < 5500);
});

test("an image rendered in bands is the image rendered whole", () => {
  for (const kind of ["canal", "urban"] as const) {
    const scene = generateScene({ kind, center, sizeM: 400, cells: 150, seed: 6 }), whole = renderOptical(scene, options);
    const joined = new Float32Array(150 * 150 * 3), bands = rowBands(150, 7);
    assert.equal(bands[0]!.start, 0); assert.equal(bands.at(-1)!.end, 150);
    // Each band from a scene of its own, as each worker has.
    for (const band of bands) joined.set(renderOpticalRows(generateScene({ kind, center, sizeM: 400, cells: 150, seed: 6 }), options, band.start, band.end), band.start * 150 * 3);
    assert.deepEqual(finishOptical(scene, options, joined).dn, whole.dn, kind);
  }
});

test("finer cells sharpen a scene without moving what is in it", () => {
  const coarse = generateScene({ kind: "port", center, sizeM: 800, cells: 200, seed: 3 }), fine = generateScene({ kind: "port", center, sizeM: 800, cells: 400, seed: 3 });
  assert.deepEqual(fine.objects, coarse.objects);
});

test("places parse from the ways people write them", () => {
  const degrees = (value: string) => { const p = parsePlace(value); return [p.latitudeRad, p.longitudeRad].map(v => Math.round(v * 180 / Math.PI * 1e4) / 1e4); };
  assert.deepEqual(degrees("48.8584, 2.2945"), [48.8584, 2.2945]);
  assert.deepEqual(degrees("22.95° S 43.21° W"), [-22.95, -43.21]);
  assert.deepEqual(degrees("-33.86,151.21"), [-33.86, 151.21]);
  for (const bad of ["", "Paris", "91, 0", "10, 181", "12"]) assert.throws(() => parsePlace(bad), Error, bad);
});
