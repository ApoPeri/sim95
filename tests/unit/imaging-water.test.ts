import assert from "node:assert/strict";
import test from "node:test";
import { rayBlocked } from "../../src/core/imaging/geometry.ts";
import { seaState, shipWake } from "../../src/core/imaging/ocean.ts";
import { exposeOptical, finishOptical, framedGround, meanStretch, opticalHeight, opticalPart, opticalRaster, opticalStretch, opticalToRgba, renderOptical, renderOpticalRows, sceneSideFor, type OpticalRenderOptions } from "../../src/core/imaging/optical.ts";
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

test("the camera's own view renders in bands too, and is as wide and high as its frame", () => {
  const low: OpticalRenderOptions = { ...options, sensorLocalM: [800e3, -500e3, 340e3], frame: { widthM: 300, heightM: 150 }, maxPixels: 120 };
  const sizeM = sceneSideFor(low.sensorLocalM, low.frame!), make = () => generateScene({ kind: "urban", center, sizeM, cells: 400, seed: 6 });
  const scene = make(), whole = renderOptical(scene, low), { columns, rows } = opticalRaster(scene, low), joined = new Float32Array(columns * rows * 3);
  for (const band of rowBands(rows, 5)) joined.set(renderOpticalRows(make(), low, band.start, band.end), band.start * columns * 3);
  assert.deepEqual(finishOptical(scene, low, joined).dn, whole.dn);
  assert.equal(whole.width, 2 * whole.height);
});

test("a photo put together from parts of its rows is the whole one, blur and all", () => {
  const scene = generateScene({ kind: "port", center, sizeM: 400, cells: 150, seed: 6 }), up: OpticalRenderOptions["sensorLocalM"] = [1e5, 2e4, 6e5], slant: OpticalRenderOptions["sensorLocalM"] = [5e5, 0, 2e5];
  const views: OpticalRenderOptions[] = [
    { sensorLocalM: up, illumination: { sunLocal: [0, -0.7, 0.714] } }, { sensorLocalM: up, illumination: { sunLocal: [0.2, 0.2, -0.9] }, maxPixels: 64 },
    { sensorLocalM: up, illumination: { sunLocal: [0, -0.7, 0.714] }, sensor: { apertureDiameterM: 0.12, ifovRad: 1e-6 } }, { sensorLocalM: slant, illumination: { sunLocal: [0, -0.7, 0.714] }, frame: { widthM: 200, heightM: 150 } },
  ];
  for (const view of views) {
    const whole = renderOptical(scene, view), parts = rowBands(opticalHeight(scene, view), 5).map(({ start, end }) => opticalPart(scene, view, start, end)), joined = new Float32Array(whole.radiance.length);
    let at = 0;
    for (const part of parts) { joined.set(part, at); at += part.length; }
    assert.equal(at, joined.length);
    const image = exposeOptical(scene, view, joined);
    assert.deepEqual(image.dn, whole.dn);
    assert.deepEqual(image.radiance, whole.radiance);
  }
});

test("seen low, a tower stands up in the picture and hides what is behind it", () => {
  // From the south at 20°: right is east, up is north.
  const el = 20 * Math.PI / 180, sensorLocalM: Vector3 = [0, -900e3 * Math.cos(el), 900e3 * Math.sin(el)], cells = 400, sizeM = 800, n = cells * cells;
  const surfaceM = new Float32Array(n), material = new Uint8Array(n).fill(4), albedo = new Float32Array(n * 3).fill(0.05), built = new Uint32Array(n);
  // 20 m wide, 100 m high, its near wall 10 m south of the middle.
  for (let y = 195; y < 205; y += 1) for (let x = 195; x < 205; x += 1) { surfaceM[y * cells + x] = 100; built[y * cells + x] = 1; }
  const scene = { ...generateScene({ kind: "rural", center, sizeM, cells }), terrainM: new Float32Array(n), surfaceM, material, albedo, built, lights: new Float32Array(n * 3), maxSurfaceM: 100, meanTerrainM: 0,
    objects: [{ kind: "warehouse" as const, eastM: 0, northM: 0, lengthM: 20, widthM: 20, heightM: 100, headingRad: 0, key: 0.4 }] };
  const image: OpticalRenderOptions = { sensorLocalM, illumination: { sunLocal: [0, -0.7, 0.714] }, frame: { widthM: 200, heightM: 200 } }, { columns, rows, stepM } = opticalRaster(scene, image);
  const seen = renderOpticalRows(scene, image), ground = seen[(10 * columns + 10) * 3]!;
  const wall = (rightM: number, upM: number) => seen[(Math.floor(upM / stepM + rows / 2) * columns + Math.floor(rightM / stepM + columns / 2)) * 3]! > ground * 1.15;
  const foot = -10 * Math.sin(el), head = foot + 100 * Math.cos(el);
  assert.ok(wall(0, foot + 3) && wall(0, head / 2) && wall(-7, head - 5) && wall(7, head - 5), "one upright wall");
  assert.ok(!wall(0, foot - 4) && !wall(-14, 40) && !wall(14, 40) && !wall(0, head + 12), "and nothing about it");
});

test("a point of the camera's picture is found on the ground", () => {
  const near = (point: readonly number[], east: number, north: number) => assert.ok(Math.hypot(point[0]! - east, point[1]! - north) < 1e-6, String(point));
  // From the west at 30°: up the picture is east, twice as far; right is south.
  const look: Vector3 = [-Math.cos(Math.PI / 6), 0, 0.5];
  near(framedGround(look, 10, 0), 0, -10);
  near(framedGround(look, 0, 10), 20, 0);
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

test("frames recorded at different detector gains share a display stretch without flickering", () => {
  const scene = generateScene({ kind: "urban", center, sizeM: 300, cells: 200, seed: 2 });
  const frames = (["fixed", "auto"] as const).map(exposure => renderOptical(scene, { ...options, sensor: { exposure } }));
  const [first, second] = frames as [typeof frames[0], typeof frames[0]], shared = meanStretch(frames.map(opticalStretch));
  assert.ok(Math.abs(second.radiometry.exposureGain / first.radiometry.exposureGain - 1) > 0.05, "the gains differ");
  const brightness = (image: typeof first) => { const rgba = opticalToRgba(image, shared); let sum = 0; for (let i = 0; i < rgba.length; i += 4) sum += rgba[i + 1]!; return sum / (rgba.length / 4); };
  assert.ok(Math.abs(brightness(first) - brightness(second)) < 1, `${brightness(first)} and ${brightness(second)}`);
});
