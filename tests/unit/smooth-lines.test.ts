import assert from "node:assert/strict";
import test from "node:test";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import type { Vector3 } from "../../src/core/types.ts";
import { keplerBasis, keplerRun, OrbitCurves, pathRun } from "../../src/app/viewer/orbit-curves.ts";
import { toRenderCoordinates } from "../../src/app/viewer/render-frame.ts";
import { type CurveSource, finiteTangents, refineRuns, segmentSag } from "../../src/app/viewer/smooth-lines.ts";

const elements = { semiMajorAxisM: 7_000_000, eccentricity: 0.3, inclinationRad: 1.1, raanRad: 0.7, argumentOfPeriapsisRad: 2.2, epochUnixS: 1.8e9 };
const distance = (a: ArrayLike<number>, i: number, b: Vector3): number => Math.hypot(a[3 * i]! - b[0], a[3 * i + 1]! - b[1], a[3 * i + 2]! - b[2]);

test("Kepler basis: the same points as two-body propagation, and exact tangents", () => {
  const basis = keplerBasis(elements);
  const run = keplerRun(basis, 256, 0, 256, 0);
  for (const k of [0, 17, 128, 201]) {
    const anomaly = k * 2 * Math.PI / 256;
    const mean = anomaly - elements.eccentricity * Math.sin(anomaly);
    const expected = toRenderCoordinates(propagateTwoBody({ ...elements, meanAnomalyRad: mean }, elements.epochUnixS).positionM);
    assert.ok(distance(run.points, k, expected) < 1e-9, `sample ${k}`);
  }
  // Tangent against a central difference.
  const h = 1e-6, k = 40;
  const at = (anomaly: number): Vector3 => { const [x, y, z] = [0, 1, 2].map(axis => basis.c[axis]! + basis.a[axis]! * Math.cos(anomaly) + basis.b[axis]! * Math.sin(anomaly)); return [x!, y!, z!]; };
  const e0 = k * 2 * Math.PI / 256;
  const numeric = [0, 1, 2].map(axis => (at(e0 + h)[axis]! - at(e0 - h)[axis]!) / (2 * h));
  for (let axis = 0; axis < 3; axis += 1) assert.ok(Math.abs(run.tangents[3 * k + axis]! - numeric[axis]!) < 1e-6);
});

test("Hermite segments of an orbit stay on the ellipse to well under a metre", () => {
  const basis = keplerBasis(elements);
  const run = keplerRun(basis, 256, 0, 256, 0);
  // The coarse chord sags by hundreds of metres; the cubic through the same ends is on the ellipse.
  const sagM = segmentSag(run, 10) * 6_378_137;
  assert.ok(sagM > 50, `coarse sag ${sagM} m`);
  const source: CurveSource = (_camera, _k, emit) => emit(run, 10, 11);
  const camera = [run.points[30]!, run.points[31]!, run.points[32]!] as Vector3; // on the line
  const detail = refineRuns(source, camera, 1300, 0.4, null);
  assert.ok(detail.segments > 8, `${detail.segments} pieces`);
  const e0 = 10 * 2 * Math.PI / 256, e1 = 11 * 2 * Math.PI / 256;
  for (let i = 0; i < detail.segments * 2; i += 1) {
    const p: Vector3 = [detail.positions[3 * i]!, detail.positions[3 * i + 1]!, detail.positions[3 * i + 2]!];
    // Nearest point of the true ellipse over the segment's span.
    const off = (anomaly: number): number => {
      const q = [0, 1, 2].map(axis => basis.c[axis]! + basis.a[axis]! * Math.cos(anomaly) + basis.b[axis]! * Math.sin(anomaly));
      return Math.hypot(p[0] - q[0]!, p[1] - q[1]!, p[2] - q[2]!);
    };
    // Ternary search for the nearest anomaly (distance is unimodal over one short segment).
    let lo = e0 - (e1 - e0) * 0.01, hi = e1 + (e1 - e0) * 0.01;
    for (let j = 0; j < 100; j += 1) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (off(m1) < off(m2)) hi = m2; else lo = m1; }
    const best = off((lo + hi) / 2);
    assert.ok(best * 6_378_137 < 0.5, `piece end ${best * 6_378_137} m off`);
  }
  // Every piece keeps the coarse segment's sag, so the shaders split the two lines exactly.
  for (let i = 0; i < detail.segments * 2; i += 1) assert.equal(detail.sags[i], Math.fround(segmentSag(run, 10)));
});

test("refinement follows the camera: dense nearby, nothing far away", () => {
  const curves = new OrbitCurves([{ kind: "kepler", basis: keplerBasis(elements), samples: 256 }]);
  assert.equal(curves.vertices, 512);
  // From far off (100 Earth radii) the coarse chords are already under a pixel.
  const far = refineRuns(curves.source, [100, 0, 0], 1300, 0.4, null);
  assert.equal(far.segments, 0);
  // Beside the orbit, a kilometre off: only the nearby stretch, finely.
  const run = keplerRun(keplerBasis(elements), 256, 0, 256, 0);
  const camera: Vector3 = [run.points[0]! + 1000 / 6_378_137, run.points[1]!, run.points[2]!];
  const near = refineRuns(curves.source, camera, 1300, 0.4, null);
  assert.ok(near.segments > 20 && near.segments < 20_000, `${near.segments} pieces`);
  // No piece's chord shows more than the tolerance from where the camera is.
  for (let s = 0; s < near.segments; s += 1) {
    const a = near.positions.subarray(6 * s, 6 * s + 3), b = near.positions.subarray(6 * s + 3, 6 * s + 6);
    const length = Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!);
    const d = Math.hypot((a[0]! + b[0]!) / 2 - camera[0], (a[1]! + b[1]!) / 2 - camera[1], (a[2]! + b[2]!) / 2 - camera[2]);
    // A piece of an arc of radius ≳ 0.5 Earth radii sags about length² / (8 ρ).
    assert.ok((length * length / 4) * 1300 / d < 1, `piece ${s}`);
  }
});

test("fitted tangents match a smooth curve's derivative, across uneven spacing", () => {
  const params = [0, 0.1, 0.25, 0.3, 0.6, 0.65, 1.0];
  const curve = (t: number): Vector3 => [Math.cos(3 * t), Math.sin(3 * t), t * t];
  const slope = (t: number): Vector3 => [-3 * Math.sin(3 * t), 3 * Math.cos(3 * t), 2 * t];
  const points = new Float64Array(params.flatMap(t => curve(t)));
  const tangents = finiteTangents(points, params, false, { point: curve(-0.1), param: -0.1 }, { point: curve(1.1), param: 1.1 });
  params.forEach((t, i) => { for (let axis = 0; axis < 3; axis += 1) assert.ok(Math.abs(tangents[3 * i + axis]! - slope(t)[axis]!) < 0.2, `t ${t}`); });
});

test("a table-driven path is refined where it bends", () => {
  // A circular orbit of period 100 s sampled 4 times over 400 s needs many more points.
  const state = (t: number) => {
    const w = 2 * Math.PI / 100, r = 7e6;
    return { positionM: [r * Math.cos(w * t), r * Math.sin(w * t), 0] as Vector3, velocityMps: [-r * w * Math.sin(w * t), r * w * Math.cos(w * t), 0] as Vector3 };
  };
  const run = pathRun(state, 0, 400, 4);
  assert.ok(run.params.length > 200, `${run.params.length} points`);
  for (let k = 1; k < run.params.length; k += 1) assert.ok(run.params[k]! > run.params[k - 1]!);
});

test("an orbit put in another's place leaves the buffer as if it had been there from the start", () => {
  const orbit = (semiMajorAxisM: number, raanRad: number) => ({ kind: "kepler", basis: keplerBasis({ semiMajorAxisM, eccentricity: 0.1, inclinationRad: 1, raanRad, argumentOfPeriapsisRad: 0.3 }), samples: 64 }) as const;
  const [a, b, c, other] = [orbit(7e6, 0), orbit(8e6, 1), orbit(9e6, 2), orbit(2e7, 3)] as const, curves = new OrbitCurves([a, b, c]), fresh = new OrbitCurves([a, other, c]);
  assert.deepEqual(curves.replace(1, other), { from: 128, count: 128 });
  assert.deepEqual(curves.positions, fresh.positions);
  assert.deepEqual(curves.sags, fresh.sags);
  const near = (from: OrbitCurves): unknown[] => { const runs: unknown[] = []; from.source([other.basis.c[0] + other.basis.a[0], other.basis.c[1] + other.basis.a[1], other.basis.c[2] + other.basis.a[2]], 1000, (run, first, last) => runs.push([run.colorVertex, first, last, ...Array.from(run.points)])); return runs; };
  assert.ok(near(fresh).length > 0);
  assert.deepEqual(near(curves), near(fresh));
  // Orbits copied from another buffer, some gone and one new, are as good as made afresh.
  const path = { kind: "path", run: pathRun(t => ({ positionM: [7e6 * Math.cos(t), 7e6 * Math.sin(t), 0], velocityMps: [-7e6 * Math.sin(t), 7e6 * Math.cos(t), 0] }), 0, 3, 8) } as const;
  const before = new OrbitCurves([a, path, b, c]), copied = new OrbitCurves([3, other, 1, 0], before), made = new OrbitCurves([c, other, path, a]);
  assert.deepEqual(copied.positions, made.positions);
  assert.deepEqual(copied.sags, made.sags);
  assert.equal(copied.vertices, made.vertices);
  assert.deepEqual(near(copied), near(made));
  // Another number of points does not fit.
  assert.equal(curves.replace(1, { ...other, samples: 32 }), null);
  assert.equal(curves.replace(3, other), null);
});
