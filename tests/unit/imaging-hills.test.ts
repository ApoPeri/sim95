import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToGeodetic } from "../../src/core/frames/geodesy.ts";
import { tilePosition } from "../../src/core/imaging/ground-map.ts";
import { decodeHeights, HILL_WINDOW, hillTiles, stretchesOf, throughShell } from "../../src/core/imaging/hills.ts";
import { sensorSight, sightGround } from "../../src/core/imaging/sensor-view.ts";
import type { Mission } from "../../src/core/types.ts";

const DEG = Math.PI / 180, example = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8")) as Mission;
function sightAt(offNadirDeg: number, halfDeg: number) {
  const mission = structuredClone(example), satellite = mission.satellites.find(item => item.name === "Imaging-20 2.2")!;
  const sensor = { ...satellite.sensors[0]!, geometry: { shape: "cone" as const, halfAngleRad: halfDeg * DEG }, pointing: { mode: "custom" as const, offNadirRad: offNadirDeg * DEG, azimuthRad: 270 * DEG } };
  (satellite as { sensors: unknown }).sensors = [sensor];
  return sensorSight(mission, satellite.id, sensor.id, mission.epochUnixS + 29_160)!;
}

test("a line of sight goes into raised ground at that height, and nearer than it meets the sea", () => {
  assert.deepEqual(throughShell([WGS84_SEMI_MAJOR_AXIS_M + 500_000, 0, 0], [-1, 0, 0], 4000)!.map(Math.round), [496_000, 2 * (WGS84_SEMI_MAJOR_AXIS_M + 4000) + 496_000]);
  assert.equal(throughShell([WGS84_SEMI_MAJOR_AXIS_M + 500_000, 0, 0], [1, 0, 0], 4000), null, "behind it");
  const sight = sightAt(65, 1);
  for (const heightM of [500, 4000]) {
    const hill = sightGround(sight, 0.3, -0.4, heightM)!, sea = sightGround(sight, 0.3, -0.4)!;
    assert.ok(Math.abs(ecefToGeodetic(hill.pointEcefM).heightM - heightM) < 1);
    assert.ok(hill.rangeM < sea.rangeM - heightM);
  }
});

test("the height tiles take in every place a line of sight may meet a hill, in one window and no more than asked for", () => {
  for (const [off, half] of [[5, 2], [45, 0.25], [62, 1], [66, 2], [69.5, 3]] as const) {
    const sight = sightAt(off, half), middle = tilePosition(sight.center.latitudeRad, sight.center.longitudeRad, 0), tiles = hillTiles(stretchesOf(sight, middle, 4000), middle, 11, 26)!;
    assert.ok(tiles.ids.length > 0 && tiles.ids.length <= 26);
    const have = new Set(tiles.ids.map(({ x, y }) => `${x}/${y}`));
    for (const { x, y } of tiles.ids) assert.ok(x - tiles.x0 < HILL_WINDOW && y - tiles.y0 < HILL_WINDOW && x >= tiles.x0 && y >= tiles.y0);
    let missing = 0, all = 0;
    for (let x = -1; x <= 1; x += 0.05) for (let y = -1; y <= 1; y += 0.05) for (const heightM of [0, 1000, 2500, 4000]) {
      const ground = sightGround(sight, x, y, heightM);
      if (!ground) continue;
      const at = tilePosition(ground.latitudeRad, ground.longitudeRad, tiles.z);
      all += 1;
      if (!have.has(`${Math.floor(at.x)}/${Math.floor(at.y)}`)) missing += 1;
    }
    assert.ok(missing <= 0.01 * all, `${off}° off nadir: ${missing} of ${all} places are in no tile`);
  }
});

test("heights: the sea is level, and what cannot be a height takes its neighbour's", () => {
  const coded = (h: number) => { const v = h + 32768; return [v >> 8, v & 255, (v % 1) * 256, 255]; };
  const { heightM, mostM } = decodeHeights(new Uint8ClampedArray([...coded(4346.5), 0, 0, 0, 0, 255, 255, 0, 255, ...coded(-3000), ...coded(12)]));
  assert.deepEqual([...heightM], [4346.5, 4346.5, 4346.5, 0, 12]);
  assert.equal(mostM, 4346.5);
});
