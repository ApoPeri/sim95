import assert from "node:assert/strict";
import { test } from "node:test";
import { type Patch, patchSideM, RadarStrip } from "../../src/app/imaging/radar-strip.ts";
import type { Stretch } from "../../src/app/imaging/skim.ts";

const SPEED_M_S = 7000, SIZE_M = 500, track = { sizeM: SIZE_M, at: (timeS: number) => ({ x: 9.5, y: 40 - SPEED_M_S * timeS / 2000, tileM: 2000 }) };
const north = (timeS: number) => SPEED_M_S * timeS;
const settled = () => new Promise(resolve => setImmediate(resolve));

test("a radar strip shows only finished patches, and all it shows is on them", async () => {
  const asked: Stretch[] = [], waiting: { readonly dueMs: number; readonly finish: () => void }[] = [];
  let nowMs = 0;
  const strip = new RadarStrip(stretch => new Promise<Patch>(resolve => {
    asked.push(stretch);
    const middleS = (stretch.fromS + stretch.toS) / 2, reach = (timeS: number) => [0, north(timeS) - north(middleS)] as const, sideM = patchSideM([reach(stretch.fromS), reach(stretch.toS)], SIZE_M, 2);
    waiting.push({ dueMs: nowMs + 400, finish: () => resolve({ picture: null as never, width: sideM / 2, height: sideM / 2, pixelM: 2, reach }) });
  }));
  const times: number[] = [];
  for (; nowMs < 10_000; nowMs += 16) {
    for (let k = waiting.length - 1; k >= 0; k -= 1) if (waiting[k]!.dueMs <= nowMs) waiting.splice(k, 1)[0]!.finish();
    await settled();
    const shown = strip.at(nowMs, 10 * nowMs / 1000, 10, track);
    if (!shown) continue;
    times.push(shown.timeS);
    const [e, n] = shown.patch.reach(shown.timeS), half = shown.patch.width * shown.patch.pixelM / 2;
    assert.ok(Math.max(Math.abs(e), Math.abs(n)) + SIZE_M / 2 <= half + 1e-6, "the view stays on its patch");
    assert.ok(Math.abs(shown.timeS / 10 - nowMs / 1000) < 1.6, "near the clock");
  }
  assert.ok(times.length > 0.85 * 10_000 / 16, `${times.length} pictures`);
  assert.equal(times.filter((timeS, k) => timeS === times[k - 1]).length, 0, "every one differs from the last");
  assert.equal(new Set(asked).size, asked.length, "no patch is made twice");
});

test("a strip waits when no tiles may be fetched, and says what stopped it", async () => {
  let calls = 0;
  const poor = new RadarStrip(() => { calls += 1; return Promise.resolve(null); });
  for (let nowMs = 0; nowMs < 1000; nowMs += 16) { assert.equal(poor.at(nowMs, 0, 10, track), null); await settled(); }
  assert.ok(calls >= 3 && calls <= 5, `${calls} attempts in a second`);
  assert.equal(poor.failed, null);
  const blind = new RadarStrip(() => Promise.reject(new RangeError("below the horizon")));
  blind.at(0, 0, 10, track);
  await settled();
  assert.match(String(blind.failed), /below the horizon/);
});

test("a patch is whole cells wide and holds its path with room for the view", () => {
  for (const [e, n] of [[0, 230], [-180, 95.5], [3, 0]] as const) {
    const side = patchSideM([[e, n], [-e, -n]], 500, 4.17);
    assert.ok(Math.abs(side / 4.17 / 2 - Math.round(side / 4.17 / 2)) < 1e-9);
    assert.ok(side / 2 >= 250 + Math.max(Math.abs(e), Math.abs(n)) && side / 2 < 250 + Math.max(Math.abs(e), Math.abs(n)) + 4.18);
  }
});
