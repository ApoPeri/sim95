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
import { BufferAttribute, BufferGeometry, DynamicDrawUsage, type LineSegments, type Material, Vector3 as ThreeVector3 } from "three";
import type { TrailPoint } from "../../core/view/trail-cache.ts";
import type { Vector3 } from "../../core/types.ts";
import type { TrailSpan } from "./trail-set.ts";

type Color = { readonly r: number; readonly g: number; readonly b: number };
/** A trail's colour: fixed, or varying along the trail with time (sampled at each segment's midpoint). */
export type TrailColor = Color | ((timeUnixS: number) => Color);

/** Rewrite about the vehicle once it is this many camera distances from the origin (~0.1 px of float32 rounding). */
const REBASE_RATIO = 2000;

interface Drawn {
  readonly span: TrailSpan;
  /** Buffer offset (vertices) and vertex count of each drawn cell. */
  readonly cells: Map<number, { readonly offset: number; readonly count: number }>;
  lo: number;
  hi: number;
}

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
  /** Render coordinates of a point in the line's parent frame (unscaled). */
  private readonly project: (point: TrailPoint) => Vector3;

  constructor(line: LineSegments<BufferGeometry, Material>, colored: boolean, project: (point: TrailPoint) => Vector3) {
    this.line = line;
    this.colored = colored;
    this.project = project;
  }

  /** Forgets everything drawn; the next sync rewrites the buffer. */
  reset(): void {
    this.drawn.clear();
    this.spans = null;
    this.head = this.live = 0;
    this.line.geometry.setDrawRange(0, 0);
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
    const capacity = (this.line.geometry.getAttribute("position") as BufferAttribute).count;
    if (this.head + entering > capacity || (this.head - this.live) > Math.max(4096, this.live)) { this.rewrite(spans, colorOf, anchor); return; }

    const positions = this.line.geometry.getAttribute("position") as BufferAttribute;
    const colors = this.line.geometry.getAttribute("color") as BufferAttribute | undefined;
    let blankLo = Infinity, blankHi = -Infinity;
    const blank = (slot: { offset: number; count: number }): void => {
      (positions.array as Float32Array).fill(0, slot.offset * 3, (slot.offset + slot.count) * 3);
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
        drawn = { span, cells: new Map(), lo: span.first, hi: span.first };
        this.drawn.set(span.satelliteId, drawn);
      }
      // Drawn cells are always one run, lo ... hi-1: blank what left either end, add what entered.
      const leave = (from: number, to: number): void => {
        for (let i = from; i < to; i += 1) { const slot = drawn!.cells.get(i); if (slot) { blank(slot); drawn!.cells.delete(i); } }
      };
      leave(drawn.lo, Math.min(drawn.hi, span.first));
      leave(Math.max(drawn.lo, span.last), drawn.hi);
      const color = colorOf(span);
      for (let i = span.first; i < Math.min(span.last, drawn.lo); i += 1) this.writeCell(drawn, span, i, positions, colors, color);
      for (let i = Math.max(span.first, drawn.hi); i < span.last; i += 1) this.writeCell(drawn, span, i, positions, colors, color);
      (drawn as { span: TrailSpan }).span = span;
      drawn.lo = span.first;
      drawn.hi = Math.max(span.first, span.last);
    }
    positions.clearUpdateRanges();
    colors?.clearUpdateRanges();
    if (blankHi > blankLo) positions.addUpdateRange(blankLo * 3, (blankHi - blankLo) * 3);
    if (this.head > appendFrom) {
      positions.addUpdateRange(appendFrom * 3, (this.head - appendFrom) * 3);
      colors?.addUpdateRange(appendFrom * 3, (this.head - appendFrom) * 3);
      if (colors) colors.needsUpdate = true;
    }
    if (blankHi > blankLo || this.head > appendFrom) positions.needsUpdate = true;
    this.line.geometry.setDrawRange(0, this.head);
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
    if ((this.line.geometry.getAttribute("position") as BufferAttribute | undefined)?.count !== capacity) {
      const previous = this.line.geometry;
      const geometry = new BufferGeometry();
      const positions = new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
      geometry.setAttribute("position", positions);
      if (this.colored) geometry.setAttribute("color", new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage));
      this.line.geometry = geometry;
      previous.dispose();
    }
    const positions = this.line.geometry.getAttribute("position") as BufferAttribute;
    const colors = this.line.geometry.getAttribute("color") as BufferAttribute | undefined;
    this.drawn.clear();
    this.head = this.live = 0;
    for (const span of spans) {
      const drawn: Drawn = { span, cells: new Map(), lo: span.first, hi: Math.max(span.first, span.last) };
      this.drawn.set(span.satelliteId, drawn);
      const color = colorOf(span);
      for (let i = span.first; i < span.last; i += 1) this.writeCell(drawn, span, i, positions, colors, color);
    }
    // Clear the tail so stale vertices past the head never draw.
    (positions.array as Float32Array).fill(0, this.head * 3);
    this.line.position.set(...this.origin).multiplyScalar(this.line.scale.x);
    positions.clearUpdateRanges();
    colors?.clearUpdateRanges();
    positions.needsUpdate = true;
    if (colors) colors.needsUpdate = true;
    this.line.geometry.setDrawRange(0, this.head);
  }

  private writeCell(drawn: Drawn, span: TrailSpan, index: number, positions: BufferAttribute, colors: BufferAttribute | undefined, color: TrailColor): void {
    const points = span.cache.cell(index)!.points;
    const offset = this.head;
    const array = positions.array as Float32Array;
    const [ox, oy, oz] = this.origin;
    let previous = this.project(points[0]!);
    let vertex = offset;
    for (let k = 1; k < points.length; k += 1) {
      const current = this.project(points[k]!);
      array[vertex * 3] = previous[0] - ox; array[vertex * 3 + 1] = previous[1] - oy; array[vertex * 3 + 2] = previous[2] - oz;
      array[vertex * 3 + 3] = current[0] - ox; array[vertex * 3 + 4] = current[1] - oy; array[vertex * 3 + 5] = current[2] - oz;
      previous = current;
      vertex += 2;
    }
    if (colors) {
      const c = colors.array as Float32Array;
      for (let v = offset, k = 1; v < vertex; v += 2, k += 1) {
        const at = typeof color === "function" ? color((points[k - 1]!.t + points[k]!.t) / 2) : color;
        c[v * 3] = c[v * 3 + 3] = at.r; c[v * 3 + 1] = c[v * 3 + 4] = at.g; c[v * 3 + 2] = c[v * 3 + 5] = at.b;
      }
    }
    drawn.cells.set(index, { offset, count: vertex - offset });
    this.head = vertex;
    this.live += vertex - offset;
  }
}
