// One trail line on the GPU, updated by the cell rather than rebuilt.
//
// A trail's cells never change once made (src/core/view/trail-cache.ts), and LineSegments
// draws each pair of vertices on its own, so the buffer need not be in order. Each cell is
// written once, at the buffer's write head, when it enters the window; when it leaves, its
// vertices are collapsed to a point (an empty segment) and left as garbage. Only those two runs
// are uploaded each frame. When the buffer fills, or garbage outgrows the live cells, every live
// cell is rewritten from the start: amortised over the appends that came before, so the cost per
// frame follows what entered the window, not the trail's length.
//
// Vertices are stored relative to an origin near the selected vehicle and the line is moved
// there, so float32 keeps fine detail where a close-up camera looks. The origin is moved (a full
// rewrite) only once the vehicle has gone far enough from it, compared with the camera's
// distance, for rounding to show.
//
// Each segment is drawn as a curve, not a chord: the buffer holds each segment's ends, their
// tangents (the true velocity where the owner gives one, else fitted through the neighbours)
// and its time step, and the vertex shader draws the cubic Hermite curve through them as N
// pieces (an instanced template; N is chosen each frame from how close the camera is). The
// little error left at extreme close range is redrawn on the CPU by a detail line (smooth-lines.ts)
// for the few cells by the camera.
import {
  type BufferGeometry, DynamicDrawUsage, Float32BufferAttribute, InstancedBufferGeometry, InstancedInterleavedBuffer, InterleavedBufferAttribute,
  type LineBasicMaterial, type LineSegments, type Material, Vector3 as ThreeVector3,
} from "three";
import type { TrailPoint } from "../../core/view/trail-cache.ts";
import type { Vector3 } from "../../core/types.ts";
import type { TrailSpan } from "./trail-set.ts";
import { type CurveRun, type CurveSource, SMOOTH_TOLERANCE_PX, SmoothDetail, finiteTangents, smoothLineMaterial } from "./smooth-lines.ts";

/** Most pieces the shader draws per segment. */
export const MAX_CURVE_PIECES = 16;
/** One template for every arena: vertex 2k at piece boundary k, 2k + 1 at k + 1 (x holds it). */
const curveTemplate = new Float32BufferAttribute(Array.from({ length: MAX_CURVE_PIECES * 2 }, (_, v) => [Math.floor(v / 2) + (v % 2), 0, 0]).flat(), 3);

/** The per-segment buffers behind a trail: each segment's two vertices, interleaved per instance. */
interface Storage {
  readonly capacity: number;
  readonly positions: InstancedInterleavedBuffer;
  readonly tangents: InstancedInterleavedBuffer;
  readonly colors: InstancedInterleavedBuffer | null;
  /** Per vertex: [time step h, sag]; both vertices of a segment alike. */
  readonly aux: InstancedInterleavedBuffer;
}

type Color = { readonly r: number; readonly g: number; readonly b: number };
/** A trail's colour: fixed, or varying along the trail with time (sampled at each segment's midpoint). */
export type TrailColor = Color | ((timeUnixS: number) => Color);

/** Rewrite about the vehicle once it is this many camera distances from the origin (~0.1 px of float32 rounding). */
const REBASE_RATIO = 2000;

interface Drawn {
  readonly span: TrailSpan;
  /** Buffer offset (vertices) and vertex count of each drawn cell, with its bounding sphere (absolute) and largest sag. */
  readonly cells: Map<number, CellSlot>;
  /** Bounds over each run of BLOCK cells (index >> BLOCK_SHIFT), for skipping far trails quickly; undefined: to recompute. */
  readonly blocks: Map<number, Bound | undefined>;
  lo: number;
  hi: number;
}

interface Bound { readonly cx: number; readonly cy: number; readonly cz: number; readonly radius: number; readonly sag: number }
const BLOCK_SHIFT = 4;

interface CellSlot { readonly offset: number; readonly count: number; readonly cx: number; readonly cy: number; readonly cz: number; readonly radius: number; readonly sag: number }

const segmentsOf = (span: TrailSpan, index: number): number => Math.max(0, span.cache.cell(index)!.points.length - 1) * 2;

export class TrailArena {
  private readonly drawn = new Map<string, Drawn>();
  private origin: Vector3 = [0, 0, 0];
  private head = 0;
  private live = 0;
  private spans: readonly TrailSpan[] | null = null;
  private readonly scratch = new ThreeVector3();

  readonly line: LineSegments<BufferGeometry, Material>;
  private readonly colored: boolean;
  private storage: Storage;
  /** The material the owner styles (shared with other lines); the line draws with a curve-drawing copy kept in step. */
  private readonly sourceMaterial: LineBasicMaterial;
  private readonly pieces = { value: 1 };
  private readonly curveCamera = { value: new ThreeVector3() };
  /** Render coordinates of a point in the line's parent frame (unscaled). */
  private readonly project: (point: TrailPoint) => Vector3;
  /** d(project)/dt where known exactly (render units per second); otherwise fitted through neighbours. */
  private readonly tangent: ((point: TrailPoint) => Vector3) | null;
  /** Redraws the cells by the camera as smooth curves. */
  readonly detail: SmoothDetail;

  constructor(line: LineSegments<BufferGeometry, Material>, colored: boolean, project: (point: TrailPoint) => Vector3, tangent: ((point: TrailPoint) => Vector3) | null = null) {
    this.line = line;
    this.colored = colored;
    this.project = project;
    this.tangent = tangent;
    this.sourceMaterial = line.material as LineBasicMaterial;
    const material = smoothLineMaterial(this.sourceMaterial.clone(), "coarse", { curve: { colored, pieces: this.pieces, camera: this.curveCamera } });
    line.material = material;
    line.frustumCulled = false; // the template's bounds say nothing about where the trail is
    this.storage = this.allocate(1024);
    this.detail = new SmoothDetail(line);
  }

  private allocate(capacity: number): Storage {
    const buffer = (stride: number) => new InstancedInterleavedBuffer(new Float32Array(capacity * stride / 2), stride, 1).setUsage(DynamicDrawUsage);
    const storage: Storage = { capacity, positions: buffer(6), tangents: buffer(6), colors: this.colored ? buffer(6) : null, aux: buffer(4) };
    const previous = this.line.geometry;
    const geometry = new InstancedBufferGeometry();
    geometry.setAttribute("position", curveTemplate);
    geometry.setAttribute("curveP0", new InterleavedBufferAttribute(storage.positions, 3, 0));
    geometry.setAttribute("curveP1", new InterleavedBufferAttribute(storage.positions, 3, 3));
    geometry.setAttribute("curveM0", new InterleavedBufferAttribute(storage.tangents, 3, 0));
    geometry.setAttribute("curveM1", new InterleavedBufferAttribute(storage.tangents, 3, 3));
    if (storage.colors) {
      geometry.setAttribute("curveC0", new InterleavedBufferAttribute(storage.colors, 3, 0));
      geometry.setAttribute("curveC1", new InterleavedBufferAttribute(storage.colors, 3, 3));
    }
    geometry.setAttribute("curveStep", new InterleavedBufferAttribute(storage.aux, 1, 0));
    geometry.setAttribute("curveSag", new InterleavedBufferAttribute(storage.aux, 1, 1));
    geometry.instanceCount = 0;
    geometry.setDrawRange(0, 2 * this.pieces.value);
    this.line.geometry = geometry;
    previous.dispose();
    return storage;
  }

  /** Vertex v's colour, for the detail line. */
  private colorAt(vertex: number): [number, number, number] {
    const array = this.storage.colors!.array as Float32Array;
    return [array[3 * vertex]!, array[3 * vertex + 1]!, array[3 * vertex + 2]!];
  }

  /**
   * Once a frame before drawing: keeps the copy of the owner's material in step, picks how many
   * pieces the shader draws per segment from how near the camera is, and rebuilds the CPU detail.
   */
  updateFrame(cameraWorld: ThreeVector3, k: number): void {
    const source = this.sourceMaterial, material = this.line.material as LineBasicMaterial;
    material.opacity = source.opacity; material.color.copy(source.color); material.transparent = source.transparent;
    material.depthTest = source.depthTest; material.depthWrite = source.depthWrite; material.blending = source.blending; material.visible = source.visible;
    if (!this.line.visible || this.head === 0) { this.detail.update(cameraWorld, k, null); return; }
    // Worst chord error on screen over the trail's blocks: sag · K / distance.
    this.line.updateWorldMatrix(true, false);
    const local = this.line.worldToLocal(this.curveCamera.value.copy(cameraWorld));
    const [ox, oy, oz] = this.origin;
    const x = local.x + ox, y = local.y + oy, z = local.z + oz;
    let worst = 0;
    for (const drawn of this.drawn.values()) {
      for (const [block, cached] of drawn.blocks) {
        const bound = cached ?? this.blockBound(drawn, block);
        if (!bound || bound.sag === 0) continue;
        const distance = Math.max(1e-12, Math.hypot(x - bound.cx, y - bound.cy, z - bound.cz) - bound.radius);
        worst = Math.max(worst, bound.sag * k / distance);
      }
    }
    // A segment cut into N pieces sags N² less.
    const pieces = Math.max(1, Math.min(MAX_CURVE_PIECES, Math.ceil(Math.sqrt(worst / SMOOTH_TOLERANCE_PX))));
    this.pieces.value = pieces;
    this.line.geometry.setDrawRange(0, 2 * pieces);
    this.detail.update(cameraWorld, k, this.source, 1 / (pieces * pieces), this.colored ? (_run, vertex) => this.colorAt(vertex) : null);
  }

  /** A drawn cell as a curve: projected points, times, and tangents, in absolute render coordinates. */
  private cellCurve(span: TrailSpan, index: number): { points: Float64Array; params: Float64Array; tangents: Float64Array } {
    const cellPoints = span.cache.cell(index)!.points;
    const n = cellPoints.length;
    const points = new Float64Array(n * 3), params = new Float64Array(n);
    for (let k = 0; k < n; k += 1) { points.set(this.project(cellPoints[k]!), 3 * k); params[k] = cellPoints[k]!.t; }
    let tangents: Float64Array;
    if (this.tangent) {
      tangents = new Float64Array(n * 3);
      for (let k = 0; k < n; k += 1) tangents.set(this.tangent(cellPoints[k]!), 3 * k);
    } else {
      // The neighbours across each boundary, so both cells give a boundary point the same tangent.
      const previous = span.cache.cell(index - 1)?.points, next = span.cache.cell(index + 1)?.points;
      const beforePoint = previous && previous.length >= 2 ? previous[previous.length - 2]! : undefined;
      const afterPoint = next && next.length >= 2 ? next[1]! : undefined;
      tangents = finiteTangents(points, params, false,
        beforePoint ? { point: this.project(beforePoint), param: beforePoint.t } : undefined,
        afterPoint ? { point: this.project(afterPoint), param: afterPoint.t } : undefined);
    }
    return { points, params, tangents };
  }

  /** The detail source: drawn cells near the camera (camera in the line's buffer coordinates). */
  readonly source: CurveSource = (camera, kOverTolerance, emit) => {
    const [ox, oy, oz] = this.origin;
    const x = camera[0] + ox, y = camera[1] + oy, z = camera[2] + oz;
    // Within reach: nearer than its largest sag can show from (squared, no roots).
    const near = (bound: Bound): boolean => {
      if (bound.sag === 0) return false;
      const reach = bound.radius + bound.sag * kOverTolerance;
      const dx = x - bound.cx, dy = y - bound.cy, dz = z - bound.cz;
      return dx * dx + dy * dy + dz * dz < reach * reach;
    };
    for (const drawn of this.drawn.values()) {
      for (const [block, cached] of drawn.blocks) {
        const bound = cached ?? this.blockBound(drawn, block);
        if (!bound || !near(bound)) continue;
        const first = block << BLOCK_SHIFT;
        for (let index = first; index < first + (1 << BLOCK_SHIFT); index += 1) {
          const slot = drawn.cells.get(index);
          if (!slot || !near(slot)) continue;
          const curve = this.cellCurve(drawn.span, index);
          const points = curve.points;
          for (let k = 0; k < points.length; k += 3) { points[k]! -= ox; points[k + 1]! -= oy; points[k + 2]! -= oz; }
          const run: CurveRun = { points, params: curve.params, tangents: curve.tangents, colorVertex: this.colored ? slot.offset : -1 };
          emit(run, 0, curve.params.length - 1);
        }
      }
    }
  };

  /** Recomputes (and caches) the bound over one block of a trail's cells; null when it has none. */
  private blockBound(drawn: Drawn, block: number): Bound | null {
    const first = block << BLOCK_SHIFT;
    const slots: CellSlot[] = [];
    for (let index = first; index < first + (1 << BLOCK_SHIFT); index += 1) { const slot = drawn.cells.get(index); if (slot) slots.push(slot); }
    if (slots.length === 0) { drawn.blocks.delete(block); return null; }
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, sag = 0;
    for (const slot of slots) {
      x0 = Math.min(x0, slot.cx - slot.radius); y0 = Math.min(y0, slot.cy - slot.radius); z0 = Math.min(z0, slot.cz - slot.radius);
      x1 = Math.max(x1, slot.cx + slot.radius); y1 = Math.max(y1, slot.cy + slot.radius); z1 = Math.max(z1, slot.cz + slot.radius);
      sag = Math.max(sag, slot.sag);
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    let radius = 0;
    for (const slot of slots) radius = Math.max(radius, Math.hypot(slot.cx - cx, slot.cy - cy, slot.cz - cz) + slot.radius);
    const bound = { cx, cy, cz, radius, sag };
    drawn.blocks.set(block, bound);
    return bound;
  }


  /** Forgets everything drawn; the next sync rewrites the buffer. */
  reset(): void {
    this.drawn.clear();
    this.spans = null;
    this.head = this.live = 0;
    (this.line.geometry as InstancedBufferGeometry).instanceCount = 0;
  }

  /**
   * Brings the buffer to `spans`. `anchor` is the selected vehicle in the line's frame (render
   * units) and `cameraWorld` the camera's world position, for the origin's precision.
   */
  sync(spans: readonly TrailSpan[], colorOf: (span: TrailSpan) => TrailColor, anchor: Vector3 | null, cameraWorld: ThreeVector3): void {
    const rebase = anchor !== null && this.needsRebase(anchor, cameraWorld);
    if (spans === this.spans && !rebase) return;
    this.spans = spans;
    if (rebase || this.drawn.size === 0) { this.rewrite(spans, colorOf, anchor); return; }

    // Plan: what leaves, and how many vertices enter.
    const keep = new Set<string>();
    let entering = 0;
    for (const span of spans) {
      keep.add(span.satelliteId);
      const drawn = this.drawn.get(span.satelliteId);
      if (!drawn || drawn.span.cache !== span.cache) { for (let i = span.first; i < span.last; i += 1) entering += segmentsOf(span, i); continue; }
      for (let i = span.first; i < Math.min(drawn.lo, span.last); i += 1) entering += segmentsOf(span, i);
      for (let i = Math.max(drawn.hi, span.first); i < span.last; i += 1) entering += segmentsOf(span, i);
    }
    if (this.head + entering > this.storage.capacity || (this.head - this.live) > Math.max(4096, this.live)) { this.rewrite(spans, colorOf, anchor); return; }

    const { positions, aux } = this.storage;
    let blankLo = Infinity, blankHi = -Infinity;
    const blank = (slot: { offset: number; count: number }): void => {
      // A zero-length segment with no time step draws nothing.
      (positions.array as Float32Array).fill(0, slot.offset * 3, (slot.offset + slot.count) * 3);
      (aux.array as Float32Array).fill(0, slot.offset * 2, (slot.offset + slot.count) * 2);
      blankLo = Math.min(blankLo, slot.offset);
      blankHi = Math.max(blankHi, slot.offset + slot.count);
      this.live -= slot.count;
    };
    for (const [id, drawn] of this.drawn) {
      if (!keep.has(id)) { for (const slot of drawn.cells.values()) blank(slot); this.drawn.delete(id); }
    }
    const appendFrom = this.head;
    for (const span of spans) {
      let drawn = this.drawn.get(span.satelliteId);
      if (drawn && drawn.span.cache !== span.cache) { for (const slot of drawn.cells.values()) blank(slot); drawn = undefined; }
      if (!drawn) {
        drawn = { span, cells: new Map(), blocks: new Map(), lo: span.first, hi: span.first };
        this.drawn.set(span.satelliteId, drawn);
      }
      // Drawn cells are always one run, lo ... hi-1: blank what left either end, add what entered.
      const leave = (from: number, to: number): void => {
        for (let i = from; i < to; i += 1) { const slot = drawn!.cells.get(i); if (slot) { blank(slot); drawn!.cells.delete(i); drawn!.blocks.set(i >> BLOCK_SHIFT, undefined); } }
      };
      leave(drawn.lo, Math.min(drawn.hi, span.first));
      leave(Math.max(drawn.lo, span.last), drawn.hi);
      const color = colorOf(span);
      for (let i = span.first; i < Math.min(span.last, drawn.lo); i += 1) this.writeCell(drawn, span, i, color);
      for (let i = Math.max(span.first, drawn.hi); i < span.last; i += 1) this.writeCell(drawn, span, i, color);
      (drawn as { span: TrailSpan }).span = span;
      drawn.lo = span.first;
      drawn.hi = Math.max(span.first, span.last);
    }
    const buffers = [this.storage.positions, this.storage.tangents, this.storage.aux, this.storage.colors];
    for (const buffer of buffers) buffer?.clearUpdateRanges();
    if (blankHi > blankLo) {
      positions.addUpdateRange(blankLo * 3, (blankHi - blankLo) * 3); positions.needsUpdate = true;
      aux.addUpdateRange(blankLo * 2, (blankHi - blankLo) * 2); aux.needsUpdate = true;
    }
    if (this.head > appendFrom) {
      for (const buffer of buffers) {
        if (!buffer) continue;
        const perVertex = buffer.stride / 2;
        buffer.addUpdateRange(appendFrom * perVertex, (this.head - appendFrom) * perVertex);
        buffer.needsUpdate = true;
      }
    }
    (this.line.geometry as InstancedBufferGeometry).instanceCount = this.head / 2;
  }

  private needsRebase(anchor: Vector3, cameraWorld: ThreeVector3): boolean {
    const drift = Math.hypot(anchor[0] - this.origin[0], anchor[1] - this.origin[1], anchor[2] - this.origin[2]);
    if (drift === 0) return false;
    const parent = this.line.parent;
    const scale = this.line.scale.x;
    const world = this.scratch.set(anchor[0] * scale, anchor[1] * scale, anchor[2] * scale);
    if (parent) parent.localToWorld(world);
    return drift * scale > REBASE_RATIO * world.distanceTo(cameraWorld);
  }

  /** Rewrites every live cell from the start, about a new origin. */
  private rewrite(spans: readonly TrailSpan[], colorOf: (span: TrailSpan) => TrailColor, anchor: Vector3 | null): void {
    if (anchor) this.origin = anchor;
    let vertices = 0;
    for (const span of spans) for (let i = span.first; i < span.last; i += 1) vertices += segmentsOf(span, i);
    // Room to append about as much again before the next rewrite.
    const capacity = 2 ** Math.ceil(Math.log2(Math.max(1024, vertices * 2)));
    if (this.storage.capacity !== capacity) this.storage = this.allocate(capacity);
    this.drawn.clear();
    this.head = this.live = 0;
    for (const span of spans) {
      const drawn: Drawn = { span, cells: new Map(), blocks: new Map(), lo: span.first, hi: Math.max(span.first, span.last) };
      this.drawn.set(span.satelliteId, drawn);
      const color = colorOf(span);
      for (let i = span.first; i < span.last; i += 1) this.writeCell(drawn, span, i, color);
    }
    // Clear the tail so stale segments past the head never draw.
    (this.storage.positions.array as Float32Array).fill(0, this.head * 3);
    (this.storage.aux.array as Float32Array).fill(0, this.head * 2);
    this.line.position.set(...this.origin).multiplyScalar(this.line.scale.x);
    for (const buffer of [this.storage.positions, this.storage.tangents, this.storage.aux, this.storage.colors]) {
      if (!buffer) continue;
      buffer.clearUpdateRanges();
      buffer.needsUpdate = true;
    }
    (this.line.geometry as InstancedBufferGeometry).instanceCount = this.head / 2;
  }

  private writeCell(drawn: Drawn, span: TrailSpan, index: number, color: TrailColor): void {
    const curve = this.cellCurve(span, index);
    const { points, params, tangents } = curve;
    const n = params.length;
    const offset = this.head;
    const array = this.storage.positions.array as Float32Array;
    const tangentArray = this.storage.tangents.array as Float32Array;
    const auxArray = this.storage.aux.array as Float32Array;
    const [ox, oy, oz] = this.origin;
    let vertex = offset, maxSag = 0;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < n; k += 1) {
      const x = points[3 * k]!, y = points[3 * k + 1]!, z = points[3 * k + 2]!;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z); x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
    }
    for (let k = 1; k < n; k += 1) {
      const a = 3 * (k - 1), b = 3 * k;
      array[vertex * 3] = points[a]! - ox; array[vertex * 3 + 1] = points[a + 1]! - oy; array[vertex * 3 + 2] = points[a + 2]! - oz;
      array[vertex * 3 + 3] = points[b]! - ox; array[vertex * 3 + 4] = points[b + 1]! - oy; array[vertex * 3 + 5] = points[b + 2]! - oz;
      for (let axis = 0; axis < 3; axis += 1) { tangentArray[vertex * 3 + axis] = tangents[a + axis]!; tangentArray[vertex * 3 + 3 + axis] = tangents[b + axis]!; }
      // Offset of the Hermite curve's middle from the chord's: h (m0 − m1) / 8.
      const h = params[k]! - params[k - 1]!;
      const sag = Math.hypot(tangents[a]! - tangents[b]!, tangents[a + 1]! - tangents[b + 1]!, tangents[a + 2]! - tangents[b + 2]!) * Math.abs(h) / 8;
      auxArray[vertex * 2] = auxArray[vertex * 2 + 2] = h;
      auxArray[vertex * 2 + 1] = auxArray[vertex * 2 + 3] = sag;
      maxSag = Math.max(maxSag, sag);
      vertex += 2;
    }
    if (this.storage.colors) {
      const c = this.storage.colors.array as Float32Array;
      for (let v = offset, k = 1; v < vertex; v += 2, k += 1) {
        const at = typeof color === "function" ? color((params[k - 1]! + params[k]!) / 2) : color;
        c[v * 3] = c[v * 3 + 3] = at.r; c[v * 3 + 1] = c[v * 3 + 4] = at.g; c[v * 3 + 2] = c[v * 3 + 5] = at.b;
      }
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    let radius = 0;
    for (let k = 0; k < n; k += 1) radius = Math.max(radius, Math.hypot(points[3 * k]! - cx, points[3 * k + 1]! - cy, points[3 * k + 2]! - cz));
    drawn.cells.set(index, { offset, count: vertex - offset, cx, cy, cz, radius: radius + maxSag, sag: maxSag });
    drawn.blocks.set(index >> BLOCK_SHIFT, undefined);
    this.head = vertex;
    this.live += vertex - offset;
  }
}
