import assert from "node:assert/strict";
import { test } from "node:test";
import { BufferAttribute, BufferGeometry, LineBasicMaterial, LineSegments, Vector3 as ThreeVector3 } from "three";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";
import { trailPeriodS, trailPoint } from "../../src/core/view/trail-cache.ts";
import { TrailArena } from "../../src/app/viewer/trail-arena.ts";
import { TrailSet, type TrailLengths } from "../../src/app/viewer/trail-set.ts";

const base = createDefaultMission();
const leo = { ...base.satellites[0]!, orbit: { ...base.satellites[0]!.orbit, semiMajorAxisM: 6_878_137 } };
const mission = { ...base, satellites: [leo] };
const t0 = Math.floor((mission.epochUnixS + 7200) / 1024) * 1024 + 1;
const period = trailPeriodS(leo, trailPoint(leo, t0));
const lengths: TrailLengths = { eci: 1, ecef: 0.25, ground: 1, lead: 0, stepS: 30 };

test("each trail kind covers its own number of orbits from one shared cache", () => {
  const set = new TrailSet();
  set.update(mission, [leo], t0, lengths, Infinity);
  assert.equal(set.complete, true);
  const [eci] = set.spans.eci, [ecef] = set.spans.ecef, [ground] = set.spans.ground;
  assert.equal(eci!.cache, ecef!.cache);
  assert.equal(eci!.last, ecef!.last);
  const grid = eci!.cache.grid;
  assert.ok(Math.abs((eci!.last - eci!.first) * grid - period) < 2 * grid, "ECI: one orbit");
  assert.ok(Math.abs((ecef!.last - ecef!.first) * grid - period / 4) < 2 * grid, "ECEF: a quarter orbit");
  assert.equal(ground!.first, eci!.first);
  // Joined to the exact window edges: the start a whole orbit back, the head on the vehicle.
  const pairs = set.ends.eci[0]!.pairs;
  assert.ok(Math.abs(pairs[0]![0].t - (t0 - period)) < 1e-6);
  assert.equal(pairs.at(-1)![1].t, t0);
});

test("a hidden kind gets no spans, and many satellites shorten rather than coarsen", () => {
  const set = new TrailSet();
  set.update(mission, [leo], t0, { ...lengths, ecef: null }, Infinity);
  assert.equal(set.spans.ecef.length, 0);
  assert.equal(set.shortenedToRevs, null);
  // 2000 satellites at 10 orbits each would need far more points than the budget allows.
  const many = Array.from({ length: 2000 }, (_, index) => ({ ...leo, id: `s${index}`, orbit: { ...leo.orbit, meanAnomalyRad: index * 0.01 } }));
  const big = { ...mission, satellites: many };
  const crowd = new TrailSet();
  crowd.update(big, many, t0, { ...lengths, eci: 10 }, 0);
  assert.ok(crowd.shortenedToRevs !== null && crowd.shortenedToRevs < 10, `shortened to ${crowd.shortenedToRevs}`);
});

test("the arena uploads only the cells that enter or leave the window", () => {
  const line = new LineSegments(new BufferGeometry(), new LineBasicMaterial());
  const arena = new TrailArena(line, false, point => [point.eci[0] / 6378137, point.eci[2] / 6378137, -point.eci[1] / 6378137]);
  const camera = new ThreeVector3(0, 0, 10);
  const set = new TrailSet();
  const vertices = (): number => {
    const { start, count } = line.geometry.drawRange;
    const array = (line.geometry.getAttribute("position") as BufferAttribute).array;
    let live = 0;
    for (let v = start; v < start + count; v += 2) if (array[v * 3] !== array[v * 3 + 3] || array[v * 3 + 1] !== array[v * 3 + 4] || array[v * 3 + 2] !== array[v * 3 + 5]) live += 2;
    return live;
  };
  const expected = (): number => { const span = set.spans.eci[0]!; let n = 0; for (let i = span.first; i < span.last; i += 1) n += (span.cache.cell(i)!.points.length - 1) * 2; return n; };
  set.update(mission, [leo], t0, lengths, Infinity);
  arena.sync(set.spans.eci, () => ({ r: 1, g: 1, b: 1 }), null, camera);
  assert.equal(vertices(), expected());
  const geometry = line.geometry;
  // Slide three cells on: the same buffer, one upload range for what entered and one for what left.
  const grid = set.spans.eci[0]!.cache.grid;
  set.update(mission, [leo], t0 + 3 * grid, lengths, Infinity);
  arena.sync(set.spans.eci, () => ({ r: 1, g: 1, b: 1 }), null, camera);
  assert.equal(line.geometry, geometry, "no reallocation");
  const ranges = (line.geometry.getAttribute("position") as BufferAttribute).updateRanges;
  assert.equal(ranges.length, 2);
  const uploaded = ranges.reduce((sum, range) => sum + range.count, 0) / 3;
  assert.ok(uploaded < expected() / 4, `uploaded ${uploaded} of ${expected()} vertices`);
  assert.equal(vertices(), expected());
  // Many slides later the garbage is compacted away and the live set is still exact.
  for (let k = 1; k <= 400; k += 1) {
    set.update(mission, [leo], t0 + (3 + k) * grid, lengths, Infinity);
    arena.sync(set.spans.eci, () => ({ r: 1, g: 1, b: 1 }), null, camera);
  }
  assert.equal(vertices(), expected());
  assert.ok(line.geometry.drawRange.count <= 4 * expected());
});
