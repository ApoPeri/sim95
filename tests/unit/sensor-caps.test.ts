import assert from "node:assert/strict";
import { test } from "node:test";
import { CapLayout, closedCapEdge, createCapGeometry, MOST_CAP_RINGS, newCapEdge, ringsFor, widestCellRad } from "../../src/app/viewer/sensor-caps.ts";
import { finiteTangents, hermiteSag } from "../../src/app/viewer/smooth-lines.ts";
import { toRenderCoordinates } from "../../src/app/viewer/render-frame.ts";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { seededRandom } from "../../src/core/imaging/scene.ts";
import { capGrid, castCapRays, RAY_MOON, RAY_SPACE } from "../../src/core/sensors/cap-rays.ts";
import type { SensorGeometry, Vector3 } from "../../src/core/types.ts";

const SAMPLES = 64, CORNER = Math.cos(0.5), NADIR = { x: [0, 1, 0] as Vector3, y: [0, 0, 1] as Vector3, z: [-1, 0, 0] as Vector3 };
const cone = (halfAngleRad: number): SensorGeometry => ({ shape: "cone", halfAngleRad });

function edgeOf(geometry: SensorGeometry, altitudeM: number, basis = NADIR) {
  const points = new Float64Array(2 * SAMPLES * 3), bodies = new Uint8Array(2 * SAMPLES), { directions, empty } = capGrid(geometry, 0, SAMPLES, 1), out = newCapEdge(SAMPLES);
  castCapRays([6_378_137 + altitudeM, 0, 0], basis, directions, 2 * SAMPLES, {}, points, bodies);
  return { out, points, bodies, empty, closed: closedCapEdge(out, points, bodies, empty, SAMPLES, SAMPLES, 1.004, [0, 0, 0], WGS84_SEMI_MAJOR_AXIS_M, RAY_SPACE, RAY_MOON, CORNER) };
}

test("a cap's edge has the points, slopes and sags of the general curve through it", () => {
  for (const [half, altitude] of [[0.3, 5e5], [1, 7e5], [0.1, 3.6e7], [0.004, 4e5]] as const) {
    const { out, points, closed } = edgeOf(cone(half), altitude);
    assert.equal(closed, true);
    const at = Array.from({ length: SAMPLES + 1 }, (_, k) => { const p = (SAMPLES + k % SAMPLES) * 3; return toRenderCoordinates([points[p]! * 1.004, points[p + 1]! * 1.004, points[p + 2]! * 1.004]); });
    const flat = at.flat(), slopes = finiteTangents(flat, at.map((_, k) => k), true);
    for (let k = 0; k < flat.length; k += 1) { assert.ok(Math.abs(out.points[k]! - flat[k]!) < 1e-14); assert.ok(Math.abs(out.tangents[k]! - slopes[k]!) < 1e-13); }
    const slope = (k: number): Vector3 => [slopes[k * 3]!, slopes[k * 3 + 1]!, slopes[k * 3 + 2]!];
    for (let k = 0; k < SAMPLES; k += 1) {
      assert.ok(Math.abs(out.sags[k]! - hermiteSag(slope(k), slope(k + 1), 1)) < 1e-13);
      assert.ok(Math.hypot(at[k]![0] - out.cx, at[k]![1] - out.cy, at[k]![2] - out.cz) <= out.radius && out.sags[k]! <= out.sag);
    }
  }
});

test("an edge with corners, or partly out in space, is left to the general curves", () => {
  assert.equal(edgeOf({ shape: "rectangular", alongTrackHalfAngleRad: 0.2, crossTrackHalfAngleRad: 0.5 }, 5e5).closed, false);
  assert.equal(edgeOf(cone(1.3), 5e5).closed, false);
  const turned = { x: NADIR.x, y: [-Math.sin(1.1), 0, Math.cos(1.1)] as Vector3, z: [-Math.cos(1.1), 0, -Math.sin(1.1)] as Vector3 };
  assert.equal(edgeOf(cone(0.3), 5e5, turned).closed, false);
});

test("caps of any fineness share a mesh, which is only written again when one changes", () => {
  const random = seededRandom(5), samples = 8, layout = new CapLayout(samples), geometry = createCapGeometry(20, samples), index = geometry.getIndex()!;
  const lay = (cuts: readonly (readonly [number, boolean])[], fresh = false): boolean[] => { layout.begin(fresh); return cuts.map(([rings, filled]) => layout.add(rings, filled)); };
  const cuts = Array.from({ length: 20 }, () => [1 + Math.floor(random() * MOST_CAP_RINGS), random() < 0.8] as [number, boolean]);
  assert.ok(lay(cuts, true).every(Boolean));
  const drawn = layout.finish(geometry), written = index.version;
  assert.equal(drawn, cuts.reduce((sum, [rings, filled]) => sum + samples * 3 * (2 * rings - 1 + (filled ? 1 : 0)), 0));
  // Every cap's triangles join its own vertices, use them all, and never touch the centre of an open one.
  let at = 0, base = 0;
  for (const [rings, filled] of cuts) {
    const used = new Set<number>();
    for (const end = at + samples * 3 * (2 * rings - 1 + (filled ? 1 : 0)); at < end; at += 1) used.add(index.getX(at) - base);
    assert.equal(Math.min(...used), 0);
    assert.equal(Math.max(...used), 1 + rings * samples);
    assert.equal(used.size, 1 + rings * samples + (filled ? 1 : 0));
    assert.equal(used.has(1), filled);
    base += 2 + rings * samples;
  }
  assert.equal(layout.vertices, base);
  assert.ok(lay(cuts).every(moved => !moved));
  assert.equal(layout.finish(geometry), drawn);
  assert.equal(index.version, written);
  cuts[7] = [cuts[7]![0] % MOST_CAP_RINGS + 1, true];
  assert.deepEqual(lay(cuts).map((moved, k) => moved === k >= 7), cuts.map(() => true));
  layout.finish(geometry);
  assert.ok(index.version > written);
  // Fewer caps draw fewer triangles.
  lay(cuts.slice(0, 3));
  assert.ok(layout.finish(geometry) < drawn);
});

test("a cap is cut finely enough for the ground under it, and settles on one number of rings", () => {
  assert.deepEqual([1, 99, 100, 5000].map(widestCellRad), [0.04, 0.04, 0.08, 0.08]);
  for (const limit of [0.04, 0.08]) for (let total = 0.001; total < 1.4; total *= 1.07) {
    const settle = (from: number): number => { let rings = from; for (let k = 0; k < 5; k += 1) rings = ringsFor(rings, total / rings, limit); assert.equal(ringsFor(rings, total / rings, limit), rings); return rings; };
    for (const from of [1, 5, MOST_CAP_RINGS]) { const rings = settle(from); assert.ok(rings === MOST_CAP_RINGS || total / rings <= limit + 1e-12, `${total} rad in ${rings} rings`); }
  }
});
