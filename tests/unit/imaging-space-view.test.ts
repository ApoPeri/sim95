import assert from "node:assert/strict";
import test from "node:test";
import { type EarthMap, renderSpaceView, type SpaceLook } from "../../src/core/imaging/space-view.ts";

const A = 6_378_137, DEG = Math.PI / 180;
const flat = (rgb: [number, number, number]): EarthMap => ({ data: Uint8ClampedArray.from({ length: 360 * 180 * 4 }, (_, k) => [...rgb, 255][k % 4]!), width: 360, height: 180 });
const maps = { day: flat([120, 120, 120]), night: flat([0, 0, 0]) };
const look = (over: Partial<SpaceLook> = {}): SpaceLook => ({
  positionEcefM: [A + 600_000, 0, 0], boresightEcef: [1, 0, 0], geometry: { shape: "cone", halfAngleRad: 1 * DEG }, sunEcef: [0, -1, 0], moonEcefM: [0, -3.8e8, 0],
  inertial: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], ...over,
});
const N = 200, grey = (rgba: Uint8ClampedArray, x: number, y: number) => rgba[(y * N + x) * 4 + 1]!;
const share = (rgba: Uint8ClampedArray, least: number) => { let n = 0; for (let k = 1; k < rgba.length; k += 4) if (rgba[k]! >= least) n += 1; return n / (N * N); };

test("off the Earth the sky is dark with stars, fixed in inertial space", () => {
  const sky = renderSpaceView(look(), maps, N);
  assert.ok(share(sky, 25) > 0.001 && share(sky, 25) < 0.06, `stars: ${share(sky, 25)}`);
  assert.deepEqual(renderSpaceView(look(), maps, N), sky);
  // A twentieth of the picture to the side: the same stars, ten pixels over.
  const step = 0.1 * Math.tan(1 * DEG), moved = renderSpaceView(look({ boresightEcef: [1, step, 0] }), maps, N);
  let same = 0, all = 0;
  for (let y = 0; y < N; y += 1) for (let x = 12; x < N - 12; x += 1) if (grey(sky, x, y) > 60) { all += 1; if (Math.max(grey(moved, x - 10, y), grey(moved, x + 10, y)) > 30) same += 1; }
  assert.ok(all > 5 && same / all > 0.9, `${same} of ${all}`);
});

test("the Moon shows its phase, the Sun dazzles and the limb comes in from below", () => {
  const moon = renderSpaceView(look({ moonEcefM: [3.8e8, 0, 0], geometry: { shape: "cone", halfAngleRad: 0.4 * DEG } }), maps, N);
  // The Sun is at -y, which is to the right with north up and +x ahead.
  assert.ok(grey(moon, 135, 100) > 80 && grey(moon, 65, 100) < 20, `${grey(moon, 135, 100)} ${grey(moon, 65, 100)}`);
  assert.equal(grey(renderSpaceView(look({ sunEcef: [1, 0, 0] }), maps, N), 100, 100), 255);
  const dip = Math.acos(A / (A + 600_000)), limb = renderSpaceView(look({ boresightEcef: [-Math.sin(dip), 0, Math.cos(dip)], geometry: { shape: "cone", halfAngleRad: 5 * DEG }, sunEcef: [0.6, 0, 0.8] }), maps, N);
  assert.ok(share(limb, 50) > 0.3 && share(limb, 50) < 0.75, `Earth: ${share(limb, 50)}`);
});
