// Smooth curves at any zoom: orbit lines, trails and rings stay cheap polylines, and only the
// stretch near the camera is redrawn as a true curve.
//
// Every coarse segment carries its sag, how far the curve it stands for strays from its straight
// chord (`smoothSag`, a per-vertex attribute, the same at both ends). Seen from distance d that
// chord is wrong by about sag·K/d pixels (K: pixels per radian). The coarse line's shader drops
// every fragment where that is over SMOOTH_TOLERANCE_PX, and a detail line, a child of the coarse
// one, draws exactly those fragments and no others: the same test, inverted, on the same sag. So
// the two never overlap or leave a gap, whatever the camera does between CPU updates.
//
// The detail line is rebuilt on the CPU each frame from cubic Hermite curves through the coarse
// points (with the true velocity as the tangent where the owner has it), subdivided only as far
// as the camera's distance asks for. Owners find the few segments near the camera through
// bounding spheres over runs of segments, so the cost follows what is near, not the line's size.
// A geometry with no smoothSag attribute reads 0 and draws as before.
import {
  BufferAttribute, BufferGeometry, DynamicDrawUsage, Line, LineBasicMaterial, LineSegments, type Material,
  type PerspectiveCamera, Vector2, Vector3 as ThreeVector3, type WebGLRenderer,
} from "three";
import type { Vector3 } from "../../core/types.ts";

/** Largest chord error left on screen, px. */
export const SMOOTH_TOLERANCE_PX = 0.4;
/** Segments per bounding sphere in the owners' indexes. */
export const SMOOTH_CHUNK = 32;
/** Most detail segments drawn per line; beyond it the rest keep their coarse chords. */
const MAX_DETAIL_SEGMENTS = 60_000;
/** Deepest halving of one coarse segment (2^18 pieces). */
const MAX_DEPTH = 18;

/** Shared by every smooth material: pixels per radian of the frame being drawn, and the tolerance. */
export const smoothUniforms = { smoothPixelK: { value: 1000 }, smoothTolerance: { value: SMOOTH_TOLERANCE_PX } };

const drawingBuffer = new Vector2();
/** Pixels per radian at the centre of the view, for `camera` drawn by `renderer`. */
export function pixelsPerRadian(renderer: WebGLRenderer, camera: PerspectiveCamera): number {
  renderer.getDrawingBufferSize(drawingBuffer);
  return drawingBuffer.y * camera.zoom / (2 * Math.tan(camera.fov * Math.PI / 360));
}

type SmoothMode = "coarse" | "detail";

/**
 * Draws each instance as a cubic Hermite curve in `pieces` chords: instance attributes curveP0/P1
 * (ends), curveM0/M1 (tangents per unit parameter), curveStep (the parameter step), curveSag (the
 * whole segment's sag) and, when colored, curveC0/C1. The template's position.x is the piece boundary.
 */
export interface CurveDrawing {
  readonly colored: boolean;
  /** Most pieces per segment this frame (the template draws this many). */
  readonly pieces: { value: number };
  /** The camera in the line's own coordinates, so each segment can take only the pieces it needs. */
  readonly camera: { value: ThreeVector3 };
}

/** Makes a line material drop (coarse) or keep only (detail) the fragments whose chord error shows. */
export function smoothLineMaterial<M extends Material>(material: M, mode: SmoothMode, options: { readonly curve?: CurveDrawing } = {}): M {
  const flagged = material as M & { smoothMode?: SmoothMode; defaultAttributeValues?: Record<string, number[]> };
  if (flagged.smoothMode) return material;
  flagged.smoothMode = mode;
  // A geometry without the attribute reads this, not whatever another program left there.
  flagged.defaultAttributeValues = { ...(flagged.defaultAttributeValues ?? {}), smoothSag: [0], ...(options.curve ? { color: [1, 1, 1] } : {}) };
  const curve = options.curve;
  const previousCompile = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, renderer) => {
    previousCompile.call(material, shader, renderer);
    shader.uniforms.smoothPixelK = smoothUniforms.smoothPixelK;
    shader.uniforms.smoothTolerance = smoothUniforms.smoothTolerance;
    if (curve) { shader.uniforms.curvePieces = curve.pieces; shader.uniforms.curveCamera = curve.camera; }
    const declarations = curve
      ? ["attribute vec3 curveP0;", "attribute vec3 curveP1;", "attribute vec3 curveM0;", "attribute vec3 curveM1;", "attribute float curveStep;", "attribute float curveSag;",
        ...(curve.colored ? ["attribute vec3 curveC0;", "attribute vec3 curveC1;"] : []),
        "uniform float curvePieces;", "uniform vec3 curveCamera;", "uniform float smoothPixelK;", "uniform float smoothTolerance;"]
      : ["attribute float smoothSag;"];
    // The curve parameter first: three's colour chunk runs before begin_vertex.
    const prelude = curve
      ? [
        // Pieces this segment needs: its sag over its nearest possible distance, on screen, at
        // most curvePieces. Spare template vertices collapse onto the end and draw nothing.
        "float curveNear = max( length( 0.5 * ( curveP0 + curveP1 ) - curveCamera ) - 0.5 * length( curveP1 - curveP0 ) - curveSag, 1e-12 );",
        "float curveN = clamp( ceil( sqrt( curveSag * smoothPixelK / ( curveNear * smoothTolerance ) ) ), 1.0, curvePieces );",
        "float curveT = min( position.x, curveN ) / curveN;",
        "float curveT2 = curveT * curveT, curveT3 = curveT2 * curveT;",
      ].join("\n\t")
      : "";
    const begin = curve
      ? [
        "vec3 transformed = ( 2.0 * curveT3 - 3.0 * curveT2 + 1.0 ) * curveP0 + ( curveT3 - 2.0 * curveT2 + curveT ) * curveStep * curveM0",
        "\t+ ( 3.0 * curveT2 - 2.0 * curveT3 ) * curveP1 + ( curveT3 - curveT2 ) * curveStep * curveM1;",
        // Below the cap its pieces are within the tolerance by construction: never hand over. At the
        // cap, each piece sags curvePieces² less than the segment, and the CPU detail takes what still shows.
        "float smoothSagValue = curveN < curvePieces ? 0.0 : curveSag / ( curvePieces * curvePieces );",
      ].join("\n\t")
      : "#include <begin_vertex>\n\tfloat smoothSagValue = smoothSag;";
    shader.vertexShader = shader.vertexShader
      .replace("void main() {", [...declarations, "varying float vSmoothSag;", "varying vec3 vSmoothView;", "void main() {", `\t${prelude}`].join("\n"))
      .replace("#include <begin_vertex>", begin)
      .replace("#include <project_vertex>", "#include <project_vertex>\n\tvSmoothView = mvPosition.xyz;\n\tvSmoothSag = smoothSagValue * length( modelViewMatrix[ 0 ].xyz );");
    if (curve?.colored) shader.vertexShader = shader.vertexShader.replace("#include <color_vertex>", "#include <color_vertex>\n\tvColor.xyz *= mix( curveC0, curveC1, curveT );");
    const test = mode === "coarse" ? "smoothError > smoothTolerance" : "smoothError <= smoothTolerance";
    shader.fragmentShader = shader.fragmentShader.replace("void main() {", [
      "uniform float smoothPixelK;", "uniform float smoothTolerance;", "varying float vSmoothSag;", "varying vec3 vSmoothView;",
      "void main() {",
      "\tfloat smoothError = vSmoothSag * smoothPixelK / max( length( vSmoothView ), 1e-12 );",
      `\tif ( ${test} ) discard;`,
    ].join("\n"));
  };
  material.customProgramCacheKey = () => `${previousKey.call(material)}|smooth-${mode}${curve ? `-curve${curve.colored ? "-colored" : ""}` : ""}`;
  material.needsUpdate = true;
  return material;
}

// --- Curves --------------------------------------------------------------------------------

/** A polyline with a parameter and a tangent (d point / d parameter) at each point. */
export interface CurveRun {
  /** n × 3, in the coarse line's own buffer coordinates. */
  readonly points: ArrayLike<number>;
  readonly params: ArrayLike<number>;
  readonly tangents: ArrayLike<number>;
  /**
   * Where segment k's colours are in the coarse buffer: vertex colorVertex + 2k and the one after
   * (segment layout), or colorVertex + k and the one after (strip layout). -1: no colours.
   */
  readonly colorVertex: number;
  readonly strip?: boolean;
}

/** Hands over the runs that may need detail: those with a segment within sag·kOverTolerance of `camera`. */
export type CurveSource = (camera: Vector3, kOverTolerance: number, emit: (run: CurveRun, fromSegment: number, toSegment: number) => void) => void;

/** Point on the cubic Hermite segment k of a run at τ ∈ [0, 1], into out. */
function hermiteAt(run: CurveRun, k: number, tau: number, out: number[]): void {
  const p = run.points, m = run.tangents;
  const h = run.params[k + 1]! - run.params[k]!;
  const t2 = tau * tau, t3 = t2 * tau;
  const h00 = 2 * t3 - 3 * t2 + 1, h10 = (t3 - 2 * t2 + tau) * h, h01 = -2 * t3 + 3 * t2, h11 = (t3 - t2) * h;
  const a = 3 * k, b = a + 3;
  out[0] = h00 * p[a]! + h10 * m[a]! + h01 * p[b]! + h11 * m[b]!;
  out[1] = h00 * p[a + 1]! + h10 * m[a + 1]! + h01 * p[b + 1]! + h11 * m[b + 1]!;
  out[2] = h00 * p[a + 2]! + h10 * m[a + 2]! + h01 * p[b + 2]! + h11 * m[b + 2]!;
}

const mid: number[] = [0, 0, 0];
/** How far segment k's curve strays from its chord: the offset at its middle. */
export function segmentSag(run: CurveRun, k: number): number {
  hermiteAt(run, k, 0.5, mid);
  const p = run.points, a = 3 * k, b = a + 3;
  return Math.hypot(mid[0]! - (p[a]! + p[b]!) / 2, mid[1]! - (p[a + 1]! + p[b + 1]!) / 2, mid[2]! - (p[a + 2]! + p[b + 2]!) / 2);
}

/** Sag of a Hermite segment with end tangents m0, m1 over a parameter step h: H(½) − chord middle = h(m0 − m1)/8. */
export function hermiteSag(m0: Vector3, m1: Vector3, h: number): number {
  return Math.hypot(m0[0] - m1[0], m0[1] - m1[1], m0[2] - m1[2]) * Math.abs(h) / 8;
}

/** Distance from c to the segment a–b (flat arrays at offsets). */
function segmentDistance(c: Vector3, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const wx = c[0] - ax, wy = c[1] - ay, wz = c[2] - az;
  const lengthSq = ux * ux + uy * uy + uz * uz;
  const s = lengthSq > 0 ? Math.max(0, Math.min(1, (wx * ux + wy * uy + wz * uz) / lengthSq)) : 0;
  return Math.hypot(wx - s * ux, wy - s * uy, wz - s * uz);
}

/**
 * Tangents for points sampled at params: the slope of the quadratic through each point and its
 * neighbours (one-sided at the ends, unless the neighbours beyond are given).
 */
export function finiteTangents(points: ArrayLike<number>, params: ArrayLike<number>, closed = false,
  before?: { point: Vector3; param: number }, after?: { point: Vector3; param: number }): Float64Array {
  const n = params.length;
  const out = new Float64Array(n * 3);
  if (n < 2) return out;
  const period = closed ? params[n - 1]! - params[0]! : 0;
  // Neighbour j of the run (may be outside 0..n-1): its point and parameter.
  const at = (j: number, axis: number): number => {
    if (j >= 0 && j < n) return points[3 * j + axis]!;
    if (closed) return points[3 * (((j % (n - 1)) + (n - 1)) % (n - 1)) + axis]!;
    return (j < 0 ? before!.point : after!.point)[axis]!;
  };
  const param = (j: number): number => {
    if (j >= 0 && j < n) return params[j]!;
    if (closed) return j < 0 ? params[n - 1 + j]! - period : params[j - (n - 1)]! + period;
    return j < 0 ? before!.param : after!.param;
  };
  const has = (j: number): boolean => (j >= 0 && j < n) || closed || (j < 0 ? before !== undefined : after !== undefined);
  for (let i = 0; i < n; i += 1) {
    let a = i - 1, b = i, c = i + 1;
    if (!has(a)) { a = i; b = i + 1; c = i + 2; }
    else if (!has(c)) { a = i - 2; b = i - 1; c = i; }
    if (!has(a) || !has(c)) {
      // Two points: the chord.
      const j = i === n - 1 ? i - 1 : i;
      const h = param(j + 1) - param(j);
      for (let axis = 0; axis < 3; axis += 1) out[3 * i + axis] = h !== 0 ? (at(j + 1, axis) - at(j, axis)) / h : 0;
      continue;
    }
    const ta = param(a), tb = param(b), tc = param(c), t = param(i);
    // Derivative at t of the Lagrange quadratic through (ta, tb, tc).
    const la = (2 * t - tb - tc) / ((ta - tb) * (ta - tc));
    const lb = (2 * t - ta - tc) / ((tb - ta) * (tb - tc));
    const lc = (2 * t - ta - tb) / ((tc - ta) * (tc - tb));
    for (let axis = 0; axis < 3; axis += 1) out[3 * i + axis] = la * at(a, axis) + lb * at(b, axis) + lc * at(c, axis);
  }
  if (closed) for (let axis = 0; axis < 3; axis += 1) out[3 * (n - 1) + axis] = out[axis]!;
  return out;
}

/** A bounding sphere and the largest sag over segments from ... to-1 of a run. */
export interface CurveChunk { readonly cx: number; readonly cy: number; readonly cz: number; readonly radius: number; readonly sag: number; readonly from: number; readonly to: number }

/** Chunks of SMOOTH_CHUNK segments over a run, given each segment's sag. */
export function curveChunks(points: ArrayLike<number>, sags: ArrayLike<number>): CurveChunk[] {
  const chunks: CurveChunk[] = [];
  const segments = sags.length;
  for (let from = 0; from < segments; from += SMOOTH_CHUNK) {
    const to = Math.min(segments, from + SMOOTH_CHUNK);
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, sag = 0;
    for (let i = from; i <= to; i += 1) {
      const x = points[3 * i]!, y = points[3 * i + 1]!, z = points[3 * i + 2]!;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
      x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
      if (i < to) sag = Math.max(sag, sags[i]!);
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    let radius = 0;
    for (let i = from; i <= to; i += 1) radius = Math.max(radius, Math.hypot(points[3 * i]! - cx, points[3 * i + 1]! - cy, points[3 * i + 2]! - cz));
    // The curve bulges off its chords by at most the sag.
    chunks.push({ cx, cy, cz, radius: radius + sag, sag, from, to });
  }
  return chunks;
}

/** Whether a chunk may hold a segment whose chord error shows from camera. */
export function chunkNear(chunk: CurveChunk, camera: Vector3, kOverTolerance: number): boolean {
  if (chunk.sag === 0) return false;
  const distance = Math.hypot(camera[0] - chunk.cx, camera[1] - chunk.cy, camera[2] - chunk.cz) - chunk.radius;
  return distance < chunk.sag * kOverTolerance;
}

// --- Detail line ---------------------------------------------------------------------------

/** The output of one refinement pass: segment endpoints, each with the coarse sag and a colour. */
export interface DetailBuffers { positions: Float64Array; colors: Float32Array | null; sags: Float32Array; segments: number }

const pa: number[] = [0, 0, 0], pb: number[] = [0, 0, 0], pm: number[] = [0, 0, 0];

/**
 * Refines every segment whose chord error from `camera` exceeds the tolerance at `k` pixels per
 * radian; writes the pieces into out (growing it) and returns it. Pure: no GPU.
 */
export function refineRuns(source: CurveSource, camera: Vector3, k: number, tolerance: number, colorsOf: ((run: CurveRun, vertex: number) => [number, number, number]) | null, out?: DetailBuffers, sagScale = 1): DetailBuffers {
  const buffers = out ?? { positions: new Float64Array(6 * 1024), colors: colorsOf ? new Float32Array(6 * 1024) : null, sags: new Float32Array(2 * 1024), segments: 0 };
  buffers.segments = 0;
  const kOverTolerance = k / tolerance;
  const fine = tolerance * 0.5; // aim under the switch-over, so the seam never shows a kink
  let full = false;
  const push = (run: CurveRun, k0: number, ta: number, tb: number, sag: number): void => {
    if (buffers.segments >= MAX_DETAIL_SEGMENTS) { full = true; return; }
    if ((buffers.segments + 1) * 6 > buffers.positions.length) {
      const positions = new Float64Array(buffers.positions.length * 2); positions.set(buffers.positions); buffers.positions = positions;
      const sags = new Float32Array(buffers.sags.length * 2); sags.set(buffers.sags); buffers.sags = sags;
      if (buffers.colors) { const colors = new Float32Array(buffers.colors.length * 2); colors.set(buffers.colors); buffers.colors = colors; }
    }
    const s = buffers.segments;
    buffers.positions.set(pa, 6 * s);
    buffers.positions.set(pb, 6 * s + 3);
    buffers.sags[2 * s] = buffers.sags[2 * s + 1] = sag;
    if (buffers.colors && colorsOf && run.colorVertex >= 0) {
      const v0 = run.colorVertex + (run.strip ? k0 : 2 * k0);
      const c0 = colorsOf(run, v0), c1 = colorsOf(run, v0 + 1);
      for (let axis = 0; axis < 3; axis += 1) {
        buffers.colors[6 * s + axis] = c0[axis]! + (c1[axis]! - c0[axis]!) * ta;
        buffers.colors[6 * s + 3 + axis] = c0[axis]! + (c1[axis]! - c0[axis]!) * tb;
      }
    }
    buffers.segments += 1;
  };
  const refine = (run: CurveRun, k0: number, ta: number, tb: number, sag: number, depth: number): void => {
    // pa, pb hold the ends on entry.
    const tm = (ta + tb) / 2;
    hermiteAt(run, k0, tm, pm);
    const offset = Math.hypot(pm[0]! - (pa[0]! + pb[0]!) / 2, pm[1]! - (pa[1]! + pb[1]!) / 2, pm[2]! - (pa[2]! + pb[2]!) / 2);
    const distance = Math.min(segmentDistance(camera, pa[0]!, pa[1]!, pa[2]!, pb[0]!, pb[1]!, pb[2]!), Math.hypot(camera[0] - pm[0]!, camera[1] - pm[1]!, camera[2] - pm[2]!));
    if (depth >= MAX_DEPTH || full || offset * k <= fine * distance) { push(run, k0, ta, tb, sag); return; }
    const bx = pb[0]!, by = pb[1]!, bz = pb[2]!;
    const mx = pm[0]!, my = pm[1]!, mz = pm[2]!;
    pb[0] = mx; pb[1] = my; pb[2] = mz;
    refine(run, k0, ta, tm, sag, depth + 1);
    pa[0] = mx; pa[1] = my; pa[2] = mz; pb[0] = bx; pb[1] = by; pb[2] = bz;
    refine(run, k0, tm, tb, sag, depth + 1);
  };
  // Sources test their raw sags: scale the reach to match.
  source(camera, kOverTolerance * sagScale, (run, fromSegment, toSegment) => {
    const p = run.points;
    for (let s = fromSegment; s < toSegment && !full; s += 1) {
      // The coarse line's chord error: its sag, less when the shader cuts each segment into pieces.
      const sag = segmentSag(run, s) * sagScale;
      if (sag === 0) continue;
      const a = 3 * s, b = a + 3;
      const distance = segmentDistance(camera, p[a]!, p[a + 1]!, p[a + 2]!, p[b]!, p[b + 1]!, p[b + 2]!);
      // The coarse shader hides this segment's fragments nearer than sag·K/tolerance: cover them.
      if (sag * kOverTolerance <= distance) continue;
      pa[0] = p[a]!; pa[1] = p[a + 1]!; pa[2] = p[a + 2]!;
      pb[0] = p[b]!; pb[1] = p[b + 1]!; pb[2] = p[b + 2]!;
      refine(run, s, 0, 1, sag, 0);
    }
  });
  return buffers;
}

/**
 * The detail half of a smooth line: a child of the coarse line, drawn with a copy of its material.
 * Call update() once a frame before rendering, with whatever source the owner keeps.
 */
export class SmoothDetail {
  readonly line: LineSegments<BufferGeometry, LineBasicMaterial>;
  private readonly coarse: LineSegments | Line;
  private buffers: DetailBuffers | undefined;
  private readonly cameraLocal = new ThreeVector3();

  constructor(coarse: LineSegments | Line) {
    this.coarse = coarse;
    const coarseMaterial = coarse.material as LineBasicMaterial;
    smoothLineMaterial(coarseMaterial, "coarse");
    // A fresh line material with the same look (the coarse one may draw instanced curves).
    const material = smoothLineMaterial(new LineBasicMaterial({ color: coarseMaterial.color, vertexColors: coarseMaterial.vertexColors, transparent: coarseMaterial.transparent, opacity: coarseMaterial.opacity, depthWrite: coarseMaterial.depthWrite, depthTest: coarseMaterial.depthTest, blending: coarseMaterial.blending }), "detail");
    this.line = new LineSegments(new BufferGeometry(), material);
    this.line.frustumCulled = false;
    this.line.renderOrder = coarse.renderOrder;
    this.line.name = `${coarse.name || "line"} detail`;
    coarse.add(this.line);
  }

  /** Rebuilds the detail near the camera. cameraWorld: the camera's world position; k: pixels per radian. */
  update(cameraWorld: ThreeVector3, k: number, source: CurveSource | null, sagScale = 1, colorsOf?: ((run: CurveRun, vertex: number) => [number, number, number]) | null): void {
    const coarseMaterial = this.coarse.material as LineBasicMaterial;
    const material = this.line.material;
    // Follow the coarse look (opacity and colour change at run time).
    material.opacity = coarseMaterial.opacity;
    material.color.copy(coarseMaterial.color);
    material.transparent = coarseMaterial.transparent;
    material.depthTest = coarseMaterial.depthTest;
    material.depthWrite = coarseMaterial.depthWrite;
    material.blending = coarseMaterial.blending;
    material.visible = coarseMaterial.visible;
    if (material.vertexColors !== coarseMaterial.vertexColors) { material.vertexColors = coarseMaterial.vertexColors; material.needsUpdate = true; }
    if (!source || !this.coarse.visible) { this.line.geometry.setDrawRange(0, 0); return; }
    this.coarse.updateWorldMatrix(true, false);
    this.coarse.worldToLocal(this.cameraLocal.copy(cameraWorld));
    // Distances are measured in the coarse line's units; K is per radian, so scale does not matter.
    const camera: Vector3 = [this.cameraLocal.x, this.cameraLocal.y, this.cameraLocal.z];
    const colorAttribute = coarseMaterial.vertexColors && colorsOf === undefined ? this.coarse.geometry.getAttribute("color") as BufferAttribute | undefined : undefined;
    const colors = colorsOf !== undefined ? (coarseMaterial.vertexColors ? colorsOf : null)
      : colorAttribute ? (_run: CurveRun, vertex: number): [number, number, number] => [colorAttribute.getX(vertex), colorAttribute.getY(vertex), colorAttribute.getZ(vertex)] : null;
    this.buffers = refineRuns(source, camera, k, smoothUniforms.smoothTolerance.value, colors, this.buffers, sagScale);
    this.upload(this.buffers, camera);
  }

  private upload(buffers: DetailBuffers, camera: Vector3): void {
    const vertices = buffers.segments * 2;
    let geometry = this.line.geometry;
    const position = geometry.getAttribute("position") as BufferAttribute | undefined;
    const colored = buffers.colors !== null;
    if (!position || position.count < vertices || (geometry.getAttribute("color") !== undefined) !== colored) {
      const capacity = 2 ** Math.ceil(Math.log2(Math.max(256, vertices)));
      geometry.dispose();
      geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage));
      geometry.setAttribute("smoothSag", new BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage));
      if (colored) geometry.setAttribute("color", new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage));
      this.line.geometry = geometry;
    }
    if (vertices === 0) { geometry.setDrawRange(0, 0); return; }
    // Relative to a point by the camera, so float32 keeps the detail where it is looked at.
    const [ox, oy, oz] = camera;
    const positions = (geometry.getAttribute("position") as BufferAttribute);
    const array = positions.array as Float32Array;
    for (let i = 0; i < vertices; i += 1) {
      array[3 * i] = buffers.positions[3 * i]! - ox;
      array[3 * i + 1] = buffers.positions[3 * i + 1]! - oy;
      array[3 * i + 2] = buffers.positions[3 * i + 2]! - oz;
    }
    this.line.position.set(ox, oy, oz);
    const sags = geometry.getAttribute("smoothSag") as BufferAttribute;
    (sags.array as Float32Array).set(buffers.sags.subarray(0, vertices));
    positions.clearUpdateRanges(); positions.addUpdateRange(0, vertices * 3); positions.needsUpdate = true;
    sags.clearUpdateRanges(); sags.addUpdateRange(0, vertices); sags.needsUpdate = true;
    if (colored) {
      const colors = geometry.getAttribute("color") as BufferAttribute;
      (colors.array as Float32Array).set(buffers.colors!.subarray(0, vertices * 3));
      colors.clearUpdateRanges(); colors.addUpdateRange(0, vertices * 3); colors.needsUpdate = true;
    }
    geometry.setDrawRange(0, vertices);
  }

  dispose(): void {
    this.line.geometry.dispose();
    this.line.material.dispose();
    this.line.removeFromParent();
  }
}

/** Writes a run's per-segment sag into a coarse geometry's smoothSag attribute (creating it). */
export function sagAttribute(geometry: BufferGeometry): BufferAttribute {
  const count = (geometry.getAttribute("position") as BufferAttribute).count;
  let attribute = geometry.getAttribute("smoothSag") as BufferAttribute | undefined;
  if (!attribute || attribute.count !== count) {
    attribute = new BufferAttribute(new Float32Array(count), 1);
    if ((geometry.getAttribute("position") as BufferAttribute).usage === DynamicDrawUsage) attribute.setUsage(DynamicDrawUsage);
    geometry.setAttribute("smoothSag", attribute);
  }
  return attribute;
}
