import assert from "node:assert/strict";
import test from "node:test";
import { type GroundMap, tilePosition } from "../../src/core/imaging/ground-map.ts";
import { BUILT_FLAG, buildGroundTile, HEADING_KNOWN, HEIGHT_STEP_M, groundAnchor, squareMap, TILE_CELLS, TILE_RIM, TILE_SPAN, tileFrame, tileSceneSideM, tileSideM, tileZoomFor } from "../../src/core/imaging/ground-tile.ts";
import { ecefToLocal, localFrame } from "../../src/core/imaging/geometry.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { MATERIAL } from "../../src/core/imaging/scene.ts";

const DEG = Math.PI / 180, options = { seed: 3, timeS: 0, windSpeedMS: 5 };
const at = tilePosition(51.5 * DEG, -0.1 * DEG, 15), west = { z: 15, x: Math.floor(at.x), y: Math.floor(at.y) }, east = { ...west, x: west.x + 1 };
const box = (e: number, n: number, half: number) => Float32Array.from([e - half, n + half, e + half, n + half, e + half, n - half, e - half, n - half, e - half, n + half]);

/** A hillside that rises to the east, a pond and a tower, seen from one tile. `offsetM` is the tile's place east of the first. */
function ground(tile: typeof west, offsetM: number): GroundMap {
  const { center } = tileFrame(tile), side = 41, spanM = 1200, heightsM = Float32Array.from({ length: side * side }, (_, k) => 100 + 0.05 * (offsetM + (k % side / (side - 1) - 0.5) * spanM));
  return { center, areas: [{ layer: "water", kind: "lake", rings: [box(-150 - offsetM, 100, 60)] }], buildings: [{ key: 9, rings: [box(100 - offsetM, -100, 25)], heightM: 60, baseM: 0 }], lines: [], elevation: { heightsM, side, spanM }, regionRgb: null };
}

test("a tile knows its size on the ground, and which zoom has cells that small", () => {
  const { center, sizeM, northScale } = tileFrame(west), frame = localFrame(center);
  const edge = (dx: number, dy: number) => { const other = tileFrame({ z: 15, x: west.x + dx, y: west.y + dy }).center; return ecefToLocal(frame, geodeticToEcef(other)); };
  assert.ok(Math.abs(edge(1, 0)[0] - sizeM) < 0.05, "east to west");
  assert.ok(Math.abs(edge(0, -1)[1] * northScale - sizeM) < 0.2, "north to south, once squared");
  assert.equal(tileZoomFor(center.latitudeRad, sizeM / TILE_CELLS), 15);
  assert.equal(tileZoomFor(center.latitudeRad, sizeM / TILE_CELLS * 0.99), 16);
  const [a, b] = [groundAnchor(tileFrame(west).center), groundAnchor(tileFrame(east).center)];
  assert.ok(Math.abs(b[0] - a[0] - tileSideM(center.latitudeRad, 15)) < 4 && Math.abs(b[1] - a[1]) < 1e-6, "neighbours share an origin");
});

test("ground tiles meet: heights and colours run on across the edge", () => {
  const side = tileFrame(west).sizeM, [a, b] = [west, east].map((tile, k) => buildGroundTile(squareMap(ground(tile, k * side), tileFrame(tile).northScale), tileFrame(tile), options)) as [ReturnType<typeof buildGroundTile>, ReturnType<typeof buildGroundTile>];
  // Trees and their colours are placed by noise that a neighbour has a metre or two along: a few cells at their edges differ.
  const steps: number[] = [];
  let colour = 0;
  for (let y = TILE_RIM; y < TILE_SPAN - TILE_RIM; y += 1) for (let k = 0; k < TILE_RIM; k += 1) steps.push(Math.abs(a.heightM[y * TILE_SPAN + TILE_RIM + TILE_CELLS + k]! - b.heightM[y * TILE_SPAN + TILE_RIM + k]!));
  steps.sort((p, q) => p - q);
  assert.ok(steps[Math.floor(steps.length * 0.9)]! < 0.3, `heights in the rim differ by ${steps[Math.floor(steps.length * 0.9)]} m`);
  for (let y = 0; y < TILE_CELLS; y += 1) colour += Math.abs(a.colour[(y * TILE_CELLS + TILE_CELLS - 1) * 4 + 1]! - b.colour[y * TILE_CELLS * 4 + 1]!) / TILE_CELLS;
  assert.ok(colour < 6, `greens along the edge differ by ${colour}`);
  assert.ok(Math.abs(a.meanM - 100) < 5, "heights count from the map's zero, not from the middle of the tile");
});

test("a tile carries its buildings and its water", () => {
  const frame = tileFrame(west), tile = buildGroundTile(squareMap(ground(west, 0), frame.northScale), frame, options), cellM = frame.sizeM / TILE_CELLS;
  const cell = (e: number, n: number) => (Math.floor((n + frame.sizeM / 2) / cellM) * TILE_CELLS + Math.floor((e + frame.sizeM / 2) / cellM)) * 4;
  const tower = cell(100, -100), pond = cell(-150, 100), field = cell(0, 250);
  assert.ok(tile.colour[tower + 3]! & BUILT_FLAG);
  assert.ok(tile.shape[tower + 2]! > 55, "the tower stands on the ground");
  assert.ok(Math.abs(tile.made[tower + 1]! * HEIGHT_STEP_M - 60) < 0.1, "and is as high as on the map");
  // Its west wall faces west, a quarter turn back from north.
  const wall = Array.from({ length: 6 }, (_, k) => tile.made[cell(75, -100) - 8 + k * 4 + 2]!).find(value => value & HEADING_KNOWN)!;
  assert.ok(Math.abs((wall & 4095) / 4096 - 0.75) < 0.01, `the wall faces ${(wall & 4095) / 4096 * 360}°`);
  assert.equal(tile.made[tower + 2]! & HEADING_KNOWN, 0, "a cell in the middle of the roof has none");
  assert.ok(tile.made[tower + 3]! > 0 && tile.made[field + 3] === 0, "windows in the tower alone");
  assert.equal(tile.colour[pond + 3], MATERIAL.water);
  assert.ok(tile.waveSlopeVariance !== null && tile.waveSlopeVariance >= 0);
  assert.equal(tile.colour[field + 3]! & BUILT_FLAG, 0);
  const slopes = Array.from({ length: TILE_CELLS }, (_, x) => tile.shape[(200 * TILE_CELLS + x) * 4]!).sort((p, q) => p - q);
  assert.ok(Math.abs(slopes[128]! - 0.05) < 0.01, "the slope of the hillside");
  assert.ok(tile.maxM >= Math.max(...tile.blockMaxM) && tile.maxM > 155);
  assert.ok(Math.abs(tileSceneSideM(frame) - TILE_SPAN * cellM) < 1e-6);
});
