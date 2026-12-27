import assert from "node:assert/strict";
import { test } from "node:test";
import { Skim, type SkimTrack, type Stretch } from "../../src/app/imaging/skim.ts";

const TILE_M = 2000, SPEED_M_S = 7000;
/** A line of sight going north by east over tiles 2 km wide. */
const place = (timeS: number) => ({ x: 100.3 + 0.2 * SPEED_M_S * timeS / TILE_M, y: 5000.4 - SPEED_M_S * timeS / TILE_M, tileM: TILE_M });

/** Runs a view for so many seconds at 60 pictures a second, its ground there `lateMs` after it is asked for. */
function run(rate: number, lateMs: number, seconds = 10, sizeM = 500) {
  const skim = new Skim(), asked = new Map<Stretch, number>(), shown: { readonly nowMs: number; readonly timeS: number }[] = [], stretches: Stretch[] = [];
  let nowMs = 0;
  const track: SkimTrack = {
    sizeM, at: place,
    ready: stretch => {
      if (!asked.has(stretch)) { asked.set(stretch, nowMs); stretches.push(stretch); }
      return nowMs - asked.get(stretch)! >= lateMs;
    },
  };
  for (; nowMs < seconds * 1000; nowMs += 1000 / 60) {
    const timeS = skim.time(nowMs, rate * nowMs / 1000, rate, track);
    if (timeS !== null) shown.push({ nowMs, timeS });
  }
  return { shown, stretches };
}

test("a view that skims changes with every picture and keeps to the ground it really crosses", () => {
  for (const rate of [10, 600, -60]) {
    const { shown, stretches } = run(rate, 300);
    assert.ok(shown.length > 0.85 * 600, "it starts as soon as there is ground");
    const same = shown.filter(({ timeS }, k) => k > 0 && timeS === shown[k - 1]!.timeS).length;
    assert.ok(same < 5, `${same} of ${shown.length} pictures stood still`);
    for (const { timeS } of shown) assert.ok(stretches.some(({ fromS, toS }) => timeS >= Math.min(fromS, toS) - 1e-9 && timeS <= Math.max(fromS, toS) + 1e-9));
    // Within a stretch the ground goes by the way the clock runs, slowly enough to be seen.
    for (let k = 1; k < shown.length; k += 1) {
      const stepS = shown[k]!.timeS - shown[k - 1]!.timeS, movedM = Math.abs(stepS) * SPEED_M_S * Math.hypot(1, 0.2);
      if (movedM > 500) continue;
      assert.ok(stepS * rate >= 0);
      assert.ok(movedM < 0.02 * 500, `${movedM} m from one picture to the next`);
    }
  }
});

test("it stays near the clock, however long the ground takes to come", () => {
  for (const [lateMs, mostS] of [[100, 1.2], [300, 1.2], [900, 1.6], [1500, 2.5]] as const) for (const rate of [10, 600]) {
    const { shown } = run(rate, lateMs, 20), late = shown.filter(({ nowMs }) => nowMs > 8000).map(({ nowMs, timeS }) => Math.abs(nowMs / 1000 - timeS / rate));
    const mean = late.reduce((sum, value) => sum + value, 0) / late.length;
    assert.ok(mean < mostS, `${lateMs} ms late at ${rate}×: ${mean.toFixed(2)} s of ours from the clock`);
  }
});

test("a stretch is taken where it lies within one tile", () => {
  const { stretches } = run(60, 300);
  const single = stretches.filter(({ fromS, toS }) => {
    const ends = [place(fromS), place(toS)], half = 250 / TILE_M;
    return new Set(ends.flatMap(({ x, y }) => [-half, half].flatMap(e => [-half, half].map(n => `${Math.floor(x + e)}/${Math.floor(y + n)}`)))).size === 1;
  });
  assert.ok(single.length > 0.8 * stretches.length, `${single.length} of ${stretches.length}`);
});

test("it waits while there is no ground, and starts anew when the clock changes pace", () => {
  const never: SkimTrack = { sizeM: 500, at: place, ready: () => false }, skim = new Skim();
  for (let nowMs = 0; nowMs < 9000; nowMs += 16) assert.equal(skim.time(nowMs, nowMs / 100, 10, never), null);
  const off: SkimTrack = { sizeM: 500, at: () => null, ready: () => true };
  assert.equal(new Skim().time(0, 0, 10, off), null, "looking off the Earth");
  const asked: Stretch[] = [], turning = new Skim(), track: SkimTrack = { sizeM: 500, at: place, ready: stretch => { if (asked.at(-1) !== stretch) asked.push(stretch); return false; } };
  turning.time(0, 0, 10, track);
  turning.time(16, 0.16, 100, track);
  assert.equal(asked.length, 2);
  assert.ok(asked[1]!.dueS > 3 * asked[0]!.dueS, "further ahead for a quicker clock");
});
