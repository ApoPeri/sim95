import assert from "node:assert/strict";
import { test } from "node:test";
import { spreadLabels } from "../../src/app/viewer/network-chain.ts";
import { starDirection, starField } from "../../src/app/viewer/star-field.ts";
import { earthShadowRadiiM } from "../../src/core/environment/eclipse.ts";
import { parseCinematicScript } from "../../src/core/view/cinematic-script.ts";

test("the bright stars stand where they do in the sky", () => {
  const stars = starField(500), near = (ra: number, dec: number): number | undefined => {
    const at = starDirection(ra, dec);
    return stars.filter(star => star.direction[0] * at[0] + star.direction[1] * at[1] + star.direction[2] * at[2] > Math.cos(0.5 * Math.PI / 180)).map(star => star.magnitude).sort((a, b) => a - b)[0];
  };
  assert.ok(near(6.752, -16.72)! < -1.3, "Sirius");
  assert.ok(near(18.616, 38.78)! < 0.2, "Vega");
  assert.ok(near(2.53, 89.26)! < 2.2, "Polaris");
  for (const star of stars) assert.ok(Math.abs(Math.hypot(...star.direction) - 1) < 1e-9);
  assert.deepEqual(starField(500), stars, "the same sky every time");
});

test("the Earth's shadow at the Moon is about 1.4 Earth radii wide at the core and 2.6 at the edge", () => {
  const { umbraM, penumbraM } = earthShadowRadiiM(384_400_000, 149_597_870_700);
  assert.ok(umbraM > 4.5e6 && umbraM < 4.9e6);
  assert.ok(penumbraM > 8.1e6 && penumbraM < 8.5e6);
  assert.ok(earthShadowRadiiM(1.5e9, 149_597_870_700).umbraM < 0, "past the shadow's tip there is no full shadow");
});

test("range readouts that would overlap are moved apart, evenly and no further than needed", () => {
  const [a, b] = spreadLabels([{ x: 100, y: 100 }, { x: 104, y: 104 }]) as [number, number];
  assert.ok(b - a > 10, "no longer on top of each other");
  assert.ok(Math.abs((a + b) / 2 - 102) < 1e-6);
  assert.deepEqual(spreadLabels([{ x: 0, y: 50 }, { x: 900, y: 50 }]), [50, 50], "far apart sideways: left alone");
  // Too many for the room: those pushed far from their links are dropped, not left misleading.
  const crowd = spreadLabels(Array.from({ length: 12 }, (_, index) => ({ x: 10, y: 10 + index * 0.1 })));
  assert.ok(crowd.some(height => height === null) && crowd.some(height => height !== null));
});

test("a script can switch on the cinematic look", () => {
  const script = parseCinematicScript({ format: "sim95-cinematic", version: 1, timeline: { durationS: 5, keyframes: [{ at: 0, camera: { type: "earth" }, layers: { filmLight: true, lunarTerrain: true, music: false } }] } });
  assert.deepEqual(script.timeline.keyframes[0]!.layers, { filmLight: true, lunarTerrain: true, music: false });
});
