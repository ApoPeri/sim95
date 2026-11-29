import assert from "node:assert/strict";
import { test } from "node:test";
import { TrailCache, trailBend, trailGridS, trailPeriodS, trailPoint } from "../../src/core/view/trail-cache.ts";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import type { Vector3 } from "../../src/core/types.ts";

const mission = createDefaultMission();
// A LEO satellite: about 95 minutes an orbit.
const satellite = { ...mission.satellites[0]!, orbit: { ...mission.satellites[0]!.orbit, semiMajorAxisM: 6_878_137 } };
// Just past a 1024 s boundary (the default epoch follows the wall clock), so a step of a tenth of
// a cell never crosses one.
const t0 = Math.floor((mission.epochUnixS + 7200) / 1024) * 1024 + 1;

const distanceToSegment = (p: Vector3, a: Vector3, b: Vector3): number => {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const lengthSq = ab[0]! ** 2 + ab[1]! ** 2 + ab[2]! ** 2;
  const s = Math.max(0, Math.min(1, (ap[0]! * ab[0]! + ap[1]! * ab[1]! + ap[2]! * ab[2]!) / lengthSq));
  return Math.hypot(ap[0]! - s * ab[0]!, ap[1]! - s * ab[1]!, ap[2]! - s * ab[2]!);
};

test("the trail grid is a power of two near the step, sized by the orbit and never by the window's length alone", () => {
  assert.equal(trailGridS(5400, 30), 32);
  assert.equal(trailGridS(60, 30), 8);
  // A 30-day window on a 95-minute orbit keeps the requested step...
  assert.equal(trailGridS(30 * 86400, 30, 5700), 32);
  // ...a point budget coarsens it to about period / points per orbit...
  assert.equal(trailGridS(30 * 86400, 30, 5700, 96), 64);
  // ...but never past about a sixteenth of an orbit, however coarse the step.
  assert.ok(trailGridS(30 * 86400, 3600, 5700) <= 5700 / 16 * Math.SQRT2);
  for (const grid of [trailGridS(5400, 30), trailGridS(86400 * 4, 60), trailGridS(458, 30)]) assert.equal(Math.log2(grid) % 1, 0);
});

test("the trail period is the osculating period", () => {
  const period = trailPeriodS(satellite, trailPoint(satellite, t0));
  assert.ok(Math.abs(period - 2 * Math.PI * Math.sqrt(6_878_137 ** 3 / 3.986004418e14)) < 30, `${period} s`);
});

test("a 30-day trail on the coarsest budget still follows the orbit: no long chords", () => {
  const period = trailPeriodS(satellite, trailPoint(satellite, t0));
  const window = 30 * 86400;
  const grid = trailGridS(window, 30, period, 96);
  const cache = new TrailCache(time => trailPoint(satellite, time));
  cache.update(t0 - window, t0, grid, Infinity, Date.now, trailBend(96));
  const { eciM, groundEcefM } = cache.body;
  const angle = (a: Vector3, b: Vector3): number => Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / Math.hypot(...a) / Math.hypot(...b))) * 180 / Math.PI;
  let widest = 0;
  for (let index = 1; index < eciM.length; index += 1) widest = Math.max(widest, angle(eciM[index - 1]!, eciM[index]!), angle(groundEcefM[index - 1]!, groundEcefM[index]!));
  assert.ok(widest < 6, `widest piece ${widest.toFixed(1)}°`);
  // About 96 points an orbit, not thousands.
  assert.ok(eciM.length < (window / period) * 200, `${eciM.length} points`);
});

test("trail points stay where they are as the window slides, and only new cells are sampled", () => {
  let samples = 0;
  const cache = new TrailCache(time => { samples += 1; return trailPoint(satellite, time); });
  const grid = trailGridS(5400, 30);
  cache.update(t0 - 5400, t0, grid);
  const before = new Map(cache.body.timesUnixS.map((time, index) => [time, cache.body.eciM[index]]));
  const first = samples;
  // A tenth of a cell later: no cell boundary crossed, so the body is untouched.
  assert.equal(cache.update(t0 - 5400 + grid / 10, t0 + grid / 10, grid), false);
  assert.equal(samples - first, 2, "only the two exact window edges are sampled");
  // Five cells later: the shared points are the very same objects, and few new samples were needed.
  cache.update(t0 - 5400 + 5 * grid, t0 + 5 * grid, grid);
  let shared = 0;
  cache.body.timesUnixS.forEach((time, index) => { if (before.has(time)) { shared += 1; assert.equal(cache.body.eciM[index], before.get(time)); } });
  assert.ok(shared > before.size * 0.9);
  assert.ok(samples - first < first * 0.2, `${samples - first} new samples after ${first}`);
});

test("refinement keeps every piece within a degree of the true path", () => {
  const cache = new TrailCache(time => trailPoint(satellite, time));
  // A deliberately coarse grid: 512 s, a tenth of an orbit (32°) per cell.
  cache.update(t0 - 6000, t0, 512);
  const { timesUnixS, eciM } = cache.body;
  // About 380° of arc at a degree or so a piece.
  assert.ok(timesUnixS.length > 200, `refined to ${timesUnixS.length} points`);
  for (let index = 1; index < timesUnixS.length; index += 1) {
    const a = eciM[index - 1]!, b = eciM[index]!;
    const chord = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const truth = trailPoint(satellite, (timesUnixS[index - 1]! + timesUnixS[index]!) / 2).eci;
    assert.ok(distanceToSegment(truth, a, b) <= 0.003 * chord + 0.01, `piece ${index} strays ${distanceToSegment(truth, a, b).toFixed(1)} m over ${chord.toFixed(0)} m`);
  }
});

test("a long trail fills in from the head within the time budget", () => {
  const cache = new TrailCache(time => trailPoint(satellite, time));
  let clock = 0;
  const grid = trailGridS(86400, 30);
  // Each check of the clock costs a millisecond; the budget allows three.
  cache.update(t0 - 86400, t0, grid, 3, () => clock++);
  assert.equal(cache.isComplete(t0 - 86400), false);
  const partial = cache.body.timesUnixS;
  assert.ok(partial.length > 0 && partial.at(-1)! <= t0 && partial.at(-1)! > t0 - 2 * grid, "the head end comes first");
  for (let frame = 0; frame < 2000 && !cache.isComplete(t0 - 86400); frame += 1) { clock = 0; cache.update(t0 - 86400, t0, grid, 3, () => clock++); }
  assert.equal(cache.isComplete(t0 - 86400), true);
  assert.ok(cache.body.timesUnixS[0]! - (t0 - 86400) < grid);
});
