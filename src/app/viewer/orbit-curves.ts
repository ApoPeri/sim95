// The orbit lines as smooth curves (see smooth-lines.ts): each satellite's orbit is a coarse
// polyline in the shared orbit buffer, and the stretch by the camera is rebuilt from the exact
// curve. A Keplerian orbit is the ellipse itself, C + A cos E + B sin E in eccentric anomaly, so
// any stretch is cheap to resample. A table-driven satellite's path is sampled from its table
// with its velocities as tangents, more finely where it bends.
import type { Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";
import { type CurveChunk, type CurveRun, type CurveSource, chunkNear, curveChunks } from "./smooth-lines.ts";

const TAU = 2 * Math.PI;

export interface KeplerElements {
  readonly semiMajorAxisM: number;
  readonly eccentricity: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly argumentOfPeriapsisRad: number;
}

/** The ellipse in render coordinates: point(E) = c + a cos E + b sin E. */
export interface KeplerBasis { readonly c: Vector3; readonly a: Vector3; readonly b: Vector3 }

export function keplerBasis(elements: KeplerElements): KeplerBasis {
  const { semiMajorAxisM: sma, eccentricity: e, inclinationRad: i, raanRad: raan, argumentOfPeriapsisRad: w } = elements;
  const cO = Math.cos(raan), sO = Math.sin(raan), cw = Math.cos(w), sw = Math.sin(w), ci = Math.cos(i), si = Math.sin(i);
  // Periapsis direction P and the in-plane normal to it Q, in ECI.
  const p: Vector3 = [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si];
  const q: Vector3 = [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si];
  const semiMinor = sma * Math.sqrt(Math.max(0, 1 - e * e));
  const scale = (v: Vector3, k: number): Vector3 => toRenderCoordinates([v[0] * k, v[1] * k, v[2] * k]);
  return { c: scale(p, -sma * e), a: scale(p, sma), b: scale(q, semiMinor) };
}

/** Cosine and sine of k·TAU/samples, k = 0 ... samples: the same for every orbit. */
const circles = new Map<number, { readonly cos: Float64Array; readonly sin: Float64Array }>();
function circle(samples: number): { readonly cos: Float64Array; readonly sin: Float64Array } {
  const known = circles.get(samples);
  if (known) return known;
  const anomalies = Float64Array.from({ length: samples + 1 }, (_, k) => k * TAU / samples), made = { cos: anomalies.map(Math.cos), sin: anomalies.map(Math.sin) };
  circles.set(samples, made);
  return made;
}

/** Points (and tangents d/dE) at eccentric anomalies E_k = k·TAU/samples, k = from ... to. */
export function keplerRun(basis: KeplerBasis, samples: number, from: number, to: number, colorVertex: number): CurveRun {
  const n = to - from + 1, { cos, sin } = circle(samples);
  const points = new Float64Array(n * 3), tangents = new Float64Array(n * 3), params = new Float64Array(n);
  for (let j = 0; j < n; j += 1) {
    const anomaly = (from + j) * TAU / samples;
    const cosE = cos[from + j]!, sinE = sin[from + j]!;
    params[j] = anomaly;
    for (let axis = 0; axis < 3; axis += 1) {
      points[3 * j + axis] = basis.c[axis]! + basis.a[axis]! * cosE + basis.b[axis]! * sinE;
      tangents[3 * j + axis] = -basis.a[axis]! * sinE + basis.b[axis]! * cosE;
    }
  }
  return { points, params, tangents, colorVertex };
}

/** One orbit's place in the coarse buffer and what is needed to rebuild any stretch of it. */
interface OrbitEntry {
  readonly firstVertex: number;
  readonly segments: number;
  readonly chunks: readonly CurveChunk[];
  readonly curve: OrbitCurve;
}

/** What an orbit is drawn from. */
export type OrbitCurve = { readonly kind: "kepler"; readonly basis: KeplerBasis; readonly samples: number } | { readonly kind: "path"; readonly run: Omit<CurveRun, "colorVertex"> };
/** Run over segments from ... to-1 of an orbit, with colours from the coarse buffer. */
const runOf = ({ curve, firstVertex }: OrbitEntry, from: number, to: number): CurveRun => curve.kind === "kepler"
  ? keplerRun(curve.basis, curve.samples, from, to, firstVertex + 2 * from) : sliceRun(curve.run, from, to, firstVertex + 2 * from);
const segmentsOf = (curve: OrbitCurve): number => curve.kind === "kepler" ? curve.samples : curve.run.params.length - 1;

/**
 * Builds the coarse orbit buffer contents and the source of detail for it. Each curve is given
 * as a Kepler basis (sampled at `samples` points) or as a ready run (a table-driven path).
 */
export class OrbitCurves {
  private readonly entries: OrbitEntry[] = [];
  /** Coarse segments: 2 vertices each, positions xyz, and each segment's sag at both its vertices. */
  positions: Float32Array = new Float32Array(0);
  sags: Float32Array = new Float32Array(0);
  vertices = 0;

  /** A number stands for the curve at that place in `before`, which is copied. */
  constructor(curves: readonly (OrbitCurve | number)[], before: OrbitCurves | null = null) {
    const kept = (curve: OrbitCurve | number): OrbitEntry | null => typeof curve === "number" ? before!.entries[curve]! : null;
    let total = 0;
    for (const curve of curves) total += (kept(curve)?.segments ?? segmentsOf(curve as OrbitCurve)) * 2;
    this.positions = new Float32Array(Math.max(2, total) * 3);
    this.sags = new Float32Array(Math.max(2, total));
    for (const curve of curves) {
      const old = kept(curve);
      if (old) {
        const from = old.firstVertex, to = from + 2 * old.segments;
        this.positions.set(before!.positions.subarray(from * 3, to * 3), this.vertices * 3);
        this.sags.set(before!.sags.subarray(from, to), this.vertices);
      }
      const entry = old ? { ...old, firstVertex: this.vertices } : this.fill(curve as OrbitCurve, this.vertices);
      this.entries.push(entry);
      this.vertices += 2 * entry.segments;
    }
  }

  /** Puts another curve in the place of the one at `index`. The vertices written, or null if it does not fit there. */
  replace(index: number, curve: OrbitCurve): { readonly from: number; readonly count: number } | null {
    const old = this.entries[index];
    if (!old || old.segments !== segmentsOf(curve)) return null;
    this.entries[index] = this.fill(curve, old.firstVertex);
    return { from: old.firstVertex, count: 2 * old.segments };
  }

  private fill(curve: OrbitCurve, firstVertex: number): OrbitEntry {
    let vertex = firstVertex;
    const full: CurveRun = curve.kind === "kepler" ? keplerRun(curve.basis, curve.samples, 0, curve.samples, firstVertex) : { ...curve.run, colorVertex: firstVertex };
    const segments = full.params.length - 1;
    const segmentSags = new Float64Array(segments);
    for (let k = 0; k < segments; k += 1) {
      const a = 3 * k, b = a + 3;
      const h = full.params[k + 1]! - full.params[k]!;
      // H(½) − chord midpoint = h (m0 − m1) / 8.
      const sag = Math.hypot(full.tangents[a]! - full.tangents[b]!, full.tangents[a + 1]! - full.tangents[b + 1]!, full.tangents[a + 2]! - full.tangents[b + 2]!) * Math.abs(h) / 8;
      segmentSags[k] = sag;
      for (let axis = 0; axis < 3; axis += 1) {
        this.positions[3 * vertex + axis] = full.points[a + axis]!;
        this.positions[3 * vertex + 3 + axis] = full.points[b + axis]!;
      }
      this.sags[vertex] = this.sags[vertex + 1] = sag;
      vertex += 2;
    }
    const chunks = curveChunks(full.points, segmentSags);
    return { firstVertex, segments, chunks, curve };
  }

  /** The detail source: chunks of orbit near the camera, as runs. */
  readonly source: CurveSource = (camera, kOverTolerance, emit) => {
    for (const entry of this.entries) {
      for (const chunk of entry.chunks) {
        if (!chunkNear(chunk, camera, kOverTolerance)) continue;
        emit(runOf(entry, chunk.from, chunk.to), 0, chunk.to - chunk.from);
      }
    }
  };
}

function sliceRun(run: Omit<CurveRun, "colorVertex">, from: number, to: number, colorVertex: number): CurveRun {
  return {
    points: (run.points as Float64Array).subarray(3 * from, 3 * (to + 1)),
    params: (run.params as Float64Array).subarray(from, to + 1),
    tangents: (run.tangents as Float64Array).subarray(3 * from, 3 * (to + 1)),
    colorVertex,
  };
}

/** Sampled state along a path: position and velocity (ECI, m and m/s). */
export type PathState = (timeUnixS: number) => { readonly positionM: Vector3; readonly velocityMps: Vector3 };

/**
 * A table-driven path from start to end as a run in render coordinates, parameter time (s):
 * `samples` even steps, then halved wherever a step's curve bends more than `bend` of its length,
 * up to `maxPoints` in all.
 */
export function pathRun(state: PathState, startUnixS: number, endUnixS: number, samples: number, bend = 0.002, maxPoints = 16_384): Omit<CurveRun, "colorVertex"> {
  type Sample = { t: number; p: Vector3; m: Vector3 };
  const at = (t: number): Sample => {
    const s = state(t);
    return { t, p: toRenderCoordinates(s.positionM), m: toRenderCoordinates(s.velocityMps) };
  };
  let list: Sample[] = Array.from({ length: samples + 1 }, (_, k) => at(startUnixS + (endUnixS - startUnixS) * k / samples));
  for (let pass = 0; pass < 12 && list.length < maxPoints; pass += 1) {
    const next: Sample[] = [list[0]!];
    let split = false;
    for (let k = 1; k < list.length; k += 1) {
      const a = list[k - 1]!, b = list[k]!;
      const h = b.t - a.t;
      const sag = Math.hypot(a.m[0] - b.m[0], a.m[1] - b.m[1], a.m[2] - b.m[2]) * Math.abs(h) / 8;
      const length = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]);
      if (sag > bend * length && next.length + (list.length - k) < maxPoints) { next.push(at(a.t + h / 2)); split = true; }
      next.push(b);
    }
    list = next;
    if (!split) break;
  }
  const n = list.length;
  const points = new Float64Array(n * 3), tangents = new Float64Array(n * 3), params = new Float64Array(n);
  list.forEach((sample, j) => {
    params[j] = sample.t;
    points.set(sample.p, 3 * j);
    tangents.set(sample.m, 3 * j);
  });
  return { points, params, tangents };
}

