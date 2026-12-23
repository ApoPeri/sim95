import assert from "node:assert/strict";
import { test } from "node:test";
import { BufferGeometry, type InstancedBufferGeometry, type InterleavedBufferAttribute, LineBasicMaterial, LineSegments, Vector3 as ThreeVector3 } from "three";
import { moonPositionEciM } from "../../src/core/environment/moon.ts";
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
  // Each segment is an instance: its two ends interleaved in one buffer.
  const ends = () => (line.geometry.getAttribute("curveP0") as InterleavedBufferAttribute).data;
  const segments = (): number => (line.geometry as InstancedBufferGeometry).instanceCount;
  const vertices = (): number => {
    const array = ends().array;
    let live = 0;
    for (let s = 0; s < segments(); s += 1) if (array[s * 6] !== array[s * 6 + 3] || array[s * 6 + 1] !== array[s * 6 + 4] || array[s * 6 + 2] !== array[s * 6 + 5]) live += 2;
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
  const ranges = ends().updateRanges;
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
  assert.ok(segments() * 2 <= 4 * expected());
});

test("an edited satellite's whole trail stays up until the new one is whole", () => {
  const set = new TrailSet();
  set.update(mission, [leo], t0, lengths, Infinity);
  const old = set.spans.eci[0]!;
  const edit = (raanRad: number) => { const satellite = { ...leo, orbit: { ...leo.orbit, raanRad } }; return { satellite, mission: { ...mission, satellites: [satellite] } }; };
  // A drag: a new definition every frame, with no time to fill a trail in.
  for (let frame = 1; frame <= 5; frame += 1) {
    const next = edit(leo.orbit.raanRad + frame * 0.01);
    set.update(next.mission, [next.satellite], t0, lengths, -1);
    assert.equal(set.spans.eci[0]!.cache, old.cache, "the old trail is still drawn");
    assert.equal(set.spans.eci[0]!.last - set.spans.eci[0]!.first, old.last - old.first, "and whole");
    assert.equal(set.complete, false, "so the caller keeps drawing");
  }
  // Time to finish the fill under way, then the latest edit.
  const last = edit(leo.orbit.raanRad + 0.05);
  set.update(last.mission, [last.satellite], t0, lengths, Infinity);
  set.update(last.mission, [last.satellite], t0, lengths, Infinity);
  assert.notEqual(set.spans.eci[0]!.cache, old.cache);
  assert.equal(set.complete, true);
  const head = trailPoint(last.satellite, t0).eci;
  assert.deepEqual(set.ends.eci[0]!.pairs.at(-1)![1].eci, head, "joined to the edited satellite");
});

test("another scenario reusing an id never shows the old trail", () => {
  const set = new TrailSet();
  set.update(mission, [leo], t0, lengths, Infinity);
  const old = set.spans.eci[0]!.cache;
  const other = { ...leo, orbit: { ...leo.orbit, inclinationRad: 1 } };
  set.update({ ...mission, satellites: [other] }, [other], t0 + 40 * 86400, lengths, -1);
  assert.notEqual(set.spans.eci[0]!.cache, old);
});

test("a copied satellite that flies the same path keeps its cells; the store copies on every commit", () => {
  const set = new TrailSet();
  set.update(mission, [leo], t0, lengths, Infinity);
  const old = set.spans.eci[0]!.cache;
  const copy = { ...structuredClone(leo), name: "Renamed", color: "#123456" };
  set.update({ ...mission, satellites: [copy] }, [copy], t0, lengths, -1);
  assert.equal(set.spans.eci[0]!.cache, old);
  assert.equal(set.spans.eci[0]!.color, "#123456");
  assert.equal(set.complete, true);
});

test("the Moon-centred trail holds only the stretch near the Moon", () => {
  const at = mission.epochUnixS + 86_400, moonM = moonPositionEciM(at);
  // Nowhere near the Moon: asked for, and empty.
  const far = new TrailSet();
  far.update(mission, [leo], at, { eci: 1, ecef: null, ground: null, moon: 1, lead: 0, stepS: 30 }, Infinity);
  assert.ok(far.spans.eci[0]!.last > far.spans.eci[0]!.first);
  assert.equal(far.spans.moon[0]!.first, far.spans.moon[0]!.last);
  assert.equal(far.ends.moon[0]!.pairs.length, 0);
  // In lunar orbit: the whole of it, always within reach of the Moon.
  const orbiter = { ...leo, id: "lunar", centralBody: "moon" as const, propagator: "numerical" as const, forceModel: { gravityDegree: 0, gravityOrder: 0, sunGravity: false, moonGravity: true, drag: false, solarRadiationPressure: false, massKg: 500, dragAreaM2: 0, dragCoefficient: 2.2, srpAreaM2: 0, reflectivityCoefficient: 1.4 }, orbit: { ...leo.orbit, semiMajorAxisM: 2_500_000, eccentricity: 0.01, epochUnixS: mission.epochUnixS } };
  const near = new TrailSet();
  near.update({ ...mission, satellites: [orbiter] }, [orbiter], at, { eci: 1, ecef: null, ground: null, moon: 1, lead: 0, stepS: 60 }, Infinity);
  const [span] = near.spans.moon, [whole] = near.spans.eci;
  assert.deepEqual([span!.first, span!.last], [whole!.first, whole!.last]);
  for (let index = span!.first; index < span!.last; index += 1) for (const point of span!.cache.cell(index)!.points) {
    const moon = moonPositionEciM(point.t), distance = Math.hypot(point.eci[0] - moon[0], point.eci[1] - moon[1], point.eci[2] - moon[2]);
    assert.ok(Math.abs(distance - 2_500_000) < 200_000);
  }
  assert.ok(Math.hypot(...moonM) > 3.5e8);
});
