import assert from "node:assert/strict";
import { test } from "node:test";
import { filmExposure, FilmScale } from "../../src/app/cinematic/film-scale.ts";
import { solveRelief } from "../../src/app/cinematic/lunar-relief.ts";
import { composeScore, SCORE_RATE } from "../../src/app/cinematic/score.ts";

/** Runs the scale for some seconds against a machine whose frames take `cost(scale)` ms. */
function run(scale: FilmScale, cost: (value: number) => number, seconds: number, from = 0): number {
  let now = from;
  while (now < from + seconds * 1000) now += cost(scale.next(now));
  return now;
}

test("film light lowers its resolution until frames are quick enough, and stays there", () => {
  const scale = new FilmScale(), cost = (value: number): number => 8 + 60 * value * value;
  const later = run(scale, cost, 20);
  assert.ok(cost(scale.value) <= 25, `settled at ${scale.value}`);
  assert.ok(scale.value >= 0.4, `went no lower than it had to: ${scale.value}`);
  const settled = scale.value;
  run(scale, cost, 20, later);
  assert.ok(Math.abs(scale.value - settled) <= 0.051);
});

test("film light keeps full resolution where the system holds the frame rate down", () => {
  const scale = new FilmScale();
  const later = run(scale, () => 33.3, 30);
  assert.equal(scale.value, 1);
  // Back at full speed, a real slowdown is still acted on.
  const again = run(scale, () => 10, 2, later);
  run(scale, value => 60 * value, 10, again);
  assert.ok(scale.value <= 0.45);
});

test("a machine too slow even at the lowest resolution is left there", () => {
  const scale = new FilmScale();
  run(scale, value => 40 + 200 * value, 30);
  assert.equal(scale.value, 0.3);
});

test("exposure falls steadily as more sunlit ground comes into view", () => {
  const values = [0, 0.02, 0.05, 0.1, 0.3, 0.6, 1].map(filmExposure);
  values.forEach((value, index) => { if (index > 0) assert.ok(value <= values[index - 1]!); });
  assert.ok(values[0]! > 5 * values.at(-1)!);
});

test("lunar relief is recovered from its slopes", () => {
  const width = 256, height = 128, radius = 1_737_400, amplitude = 8000; // hills some 200 km across: the solver flattens far wider ones on purpose
  const hill = (latitude: number, longitude: number): number => amplitude * Math.cos(latitude) ** 2 * Math.sin(24 * longitude) * Math.cos(20 * latitude);
  const map = new Uint8ClampedArray(width * height * 4), small = 1e-4;
  const at = (row: number, column: number): [number, number] => [Math.PI / 2 - (row + 0.5) * Math.PI / height, (column + 0.5) / width * 2 * Math.PI - Math.PI];
  for (let row = 0; row < height; row += 1) for (let column = 0; column < width; column += 1) {
    const [latitude, longitude] = at(row, column);
    const east = (hill(latitude, longitude + small) - hill(latitude, longitude - small)) / (2 * small * radius * Math.cos(latitude)), north = (hill(latitude + small, longitude) - hill(latitude - small, longitude)) / (2 * small * radius);
    const length = Math.hypot(east, north, 1);
    [-east, -north, 1].forEach((value, channel) => { map[(row * width + column) * 4 + channel] = Math.round((value / length + 1) * 127.5); });
  }
  const heights = solveRelief(map, width, height);
  let error = 0, size = 0;
  for (let row = 20; row < height - 20; row += 1) for (let column = 0; column < width; column += 1) {
    const [latitude, longitude] = at(row, column), found = heights[row * width + column]! / 65535 * 22_000 - 11_000, truth = hill(latitude, longitude);
    error += (found - truth) ** 2;
    size += truth ** 2;
  }
  assert.ok(Math.sqrt(error / size) < 0.25, `relative error ${Math.sqrt(error / size).toFixed(3)}`);
});

test("the music has the length asked for, never clips, and fades or loops cleanly", () => {
  const [left, right] = composeScore(7, false);
  assert.equal(left.length, 7 * SCORE_RATE);
  assert.equal(right.length, left.length);
  let peak = 0;
  for (const value of left) { assert.ok(Number.isFinite(value)); peak = Math.max(peak, Math.abs(value)); }
  assert.ok(peak > 0.2 && peak <= 0.8);
  assert.ok(Math.abs(left[0]!) < 1e-3 && Math.abs(left.at(-1)!) < 1e-3);
  const [loop] = composeScore(12, true);
  let largest = 0;
  for (let i = 1; i < loop.length; i += 1) largest = Math.max(largest, Math.abs(loop[i]! - loop[i - 1]!));
  assert.ok(Math.abs(loop[0]! - loop.at(-1)!) <= largest);
});
