// The custom coverage region on the globe, a rectangle or a polygon.
//
// A rectangle is drawn as parallels and meridians, with knobs on the corners and the middles of
// the edges to drag it larger or smaller. A polygon is drawn through its vertices (edges straight
// in latitude and longitude, as coverage reads them), with a knob on each vertex to drag it.
//
// "Draw rectangle" arms a draw: the next drag on the Earth or the Moon pulls out a new region from
// corner to corner. "Draw polygon" arms a sketch: each click on the body adds a vertex (drag while
// pressing to place it); clicking the first vertex, double-clicking or pressing Enter closes it,
// and Esc cancels.
//
// Both may cross the ±180° meridian: a polygon's edges run the shorter way round in longitude,
// and a rectangle over the meridian has its west bound greater than its east, as coverage reads them.
//
// The group sits in the body's fixed frame (the viewer's Earth group, or the Moon's surface
// frame): local coordinates are render coordinates of body-fixed positions.
import { Group, type Mesh, type Object3D, type Raycaster, Vector3 as ThreeVector3 } from "three";
import type { CentralBody } from "../../core/types.ts";
import { bodyLatLon, bodyRenderPoint, createKnob, disposeKnob, DynamicLine, HandleLabel, type HandleTool, type HandleView, KNOB_HOVER_PIXELS, KNOB_PIXELS, localRay, pickKnob, rayHitBody, sizeKnob } from "./handle-kit.ts";
import type { ViewEdit } from "./view-edit.ts";
import { polygonBounds, unwrapPolygonDeg, wrapLongitudeDeg } from "../coverage-polygon.ts";

/** A vertex as [latitude, longitude] in degrees. */
export type RegionVertex = readonly [number, number];

export interface CoverageRegion {
  readonly body: CentralBody;
  /** The bounds; for a polygon, its bounding box. West is greater than east over the ±180° meridian. */
  readonly latMinDeg: number;
  readonly latMaxDeg: number;
  readonly lonMinDeg: number;
  readonly lonMaxDeg: number;
  /** Set for a polygonal region: its vertices in order. */
  readonly polygon?: readonly RegionVertex[];
}

export type RegionShape = "rectangle" | "polygon";

type Side = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
interface RegionKnob extends Mesh { userData: { side: Side } }
interface VertexKnob extends Mesh { userData: { index: number } }

const COLOR = "#ff5ad1";
const SIDES: readonly Side[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const EDGE_SAMPLES = 48;
const LIFT = 1.0008;
/** The smallest region a drag leaves, degrees. */
const MIN_SPAN_DEG = 0.5;
/** A click this close (degrees) to the last vertex closes the sketch: the second click of a double-click. */
const SAME_POINT_DEG = 0.05;
const DEG = Math.PI / 180;

type Drag =
  | { readonly kind: "side"; readonly side: Side | "draw"; readonly start: CoverageRegion; readonly anchor: { lat: number; lon: number } | null; current: CoverageRegion | null }
  | { readonly kind: "vertex"; readonly index: number; readonly start: CoverageRegion; current: CoverageRegion | null }
  | { readonly kind: "sketch" }
  | { readonly kind: "close" };

interface Sketch { readonly body: CentralBody; readonly vertices: RegionVertex[]; cursor: RegionVertex | null }

export class RegionHandles implements HandleTool {
  readonly group = new Group();
  private readonly knobs: RegionKnob[] = [];
  private readonly vertexKnobs: VertexKnob[] = [];
  private readonly outline = new DynamicLine(COLOR, { opacity: 0.95 });
  private readonly label = new HandleLabel();
  private region: CoverageRegion | null = null;
  private hovered: Side | number | null = null;
  private drag: Drag | null = null;
  private drawBody: CentralBody | null = null;
  private sketch: Sketch | null = null;
  private readonly view: HandleView;
  private readonly emit: (edit: ViewEdit) => void;

  constructor(view: HandleView, emit: (edit: ViewEdit) => void) {
    this.view = view;
    this.emit = emit;
    this.group.add(this.outline.line);
    this.group.scale.setScalar(LIFT);
    for (const side of SIDES) {
      const knob = createKnob(COLOR, false) as RegionKnob;
      knob.userData = { side };
      this.knobs.push(knob);
      this.group.add(knob);
    }
    this.group.visible = false;
  }

  get dragging(): boolean { return this.drag !== null; }
  /** The body a draw is armed on (the next drag or clicks make a region), or null. */
  get armedBody(): CentralBody | null { return this.drawBody; }

  /** Arms a draw on `body`: a rectangle (the next drag) or a polygon (clicks). */
  armDraw(body: CentralBody, shape: RegionShape = "rectangle"): void {
    this.drawBody = body;
    this.sketch = shape === "polygon" ? { body, vertices: [], cursor: null } : null;
  }

  cancelDraw(): void {
    this.drawBody = null;
    this.sketch = null;
    if (this.drag && (this.drag.kind === "sketch" || this.drag.kind === "close" || (this.drag.kind === "side" && this.drag.side === "draw"))) this.drag = null;
  }

  /** Closes a polygon sketch (Enter): sets the region when it has three vertices or more. */
  finishSketch(): boolean {
    const sketch = this.sketch;
    if (!sketch) return false;
    this.drawBody = null;
    this.sketch = null;
    const vertices = dropRepeats(sketch.vertices);
    if (vertices.length < 3) return true;
    this.emit({ kind: "coverage-polygon", body: sketch.body, vertices: vertices.map(tidyVertex), done: true });
    return true;
  }

  hide(): void {
    if (this.drag && this.drag.kind !== "sketch" && this.drag.kind !== "close" && !(this.drag.kind === "side" && this.drag.side === "draw")) this.end(true);
    this.group.visible = false;
    this.region = null;
    this.hovered = null;
    this.label.hide();
  }

  /** Draws the region (or what is being drawn); `parent` is its body's fixed frame. */
  update(region: CoverageRegion | null, parent: Object3D): void {
    this.region = region;
    // Parented even with nothing to show, so an armed draw can find the ground.
    if (this.group.parent !== parent) parent.add(this.group);
    const dragged = this.drag && (this.drag.kind === "side" || this.drag.kind === "vertex") ? this.drag.current : null;
    if (this.sketch) { this.showSketch(this.sketch); return; }
    const shown = dragged ?? region;
    if (!shown) { this.group.visible = false; this.label.hide(); return; }
    if (shown.polygon) this.showPolygon(shown.body, shown.polygon, true);
    else this.showRectangle(shown);
    this.group.visible = true;
    this.placeLabel(shown);
  }

  hover(raycaster: Raycaster): boolean {
    if (this.drawBody) {
      if (this.sketch) {
        const hit = this.latLonUnder(raycaster, this.sketch.body);
        this.sketch.cursor = hit ? [hit.lat, hit.lon] : null;
        this.hovered = this.sketch.vertices.length >= 3 && pickKnob(raycaster, this.vertexKnobs.slice(0, 1)) ? 0 : null;
      }
      return true;
    }
    if (!this.group.visible || !this.region) { this.hovered = null; return false; }
    this.hovered = this.region.polygon
      ? pickKnob(raycaster, this.vertexKnobs)?.userData.index ?? null
      : pickKnob(raycaster, this.knobs)?.userData.side ?? null;
    this.placeLabel(this.region);
    return this.hovered !== null;
  }

  begin(raycaster: Raycaster): boolean {
    if (this.drawBody && this.sketch) {
      const sketch = this.sketch;
      // Clicking the first vertex closes the polygon.
      if (sketch.vertices.length >= 3 && pickKnob(raycaster, this.vertexKnobs.slice(0, 1))) { this.drag = { kind: "close" }; return true; }
      const hit = this.latLonUnder(raycaster, sketch.body);
      if (!hit) return false;
      const last = sketch.vertices.at(-1);
      // The second click of a double-click lands on the last vertex: it closes the polygon.
      if (last && sketch.vertices.length >= 3 && apart(last, [hit.lat, hit.lon]) < SAME_POINT_DEG) { this.drag = { kind: "close" }; return true; }
      sketch.vertices.push([hit.lat, hit.lon]);
      this.drag = { kind: "sketch" };
      return true;
    }
    if (this.drawBody) {
      const body = this.drawBody;
      const hit = this.latLonUnder(raycaster, body);
      if (!hit) return false;
      const start: CoverageRegion = { body, latMinDeg: hit.lat, latMaxDeg: hit.lat, lonMinDeg: hit.lon, lonMaxDeg: hit.lon };
      this.drag = { kind: "side", side: "draw", start, anchor: hit, current: null };
      return true;
    }
    if (!this.group.visible || !this.region) return false;
    if (this.region.polygon) {
      const knob = pickKnob(raycaster, this.vertexKnobs);
      if (!knob) return false;
      this.drag = { kind: "vertex", index: knob.userData.index, start: this.region, current: null };
      return true;
    }
    const knob = pickKnob(raycaster, this.knobs);
    if (!knob) return false;
    this.drag = { kind: "side", side: knob.userData.side, start: this.region, anchor: null, current: null };
    return true;
  }

  move(raycaster: Raycaster): void {
    const drag = this.drag;
    if (!drag) return;
    if (drag.kind === "close") return;
    if (drag.kind === "sketch") {
      // Dragging while pressing places the vertex just added.
      const sketch = this.sketch;
      const hit = sketch ? this.latLonUnder(raycaster, sketch.body) : null;
      if (sketch && hit) { sketch.vertices[sketch.vertices.length - 1] = [hit.lat, hit.lon]; sketch.cursor = [hit.lat, hit.lon]; }
      return;
    }
    const hit = this.latLonUnder(raycaster, drag.start.body);
    if (!hit) return;
    if (drag.kind === "vertex") {
      const vertices = drag.start.polygon!.map((vertex, index) => index === drag.index ? [hit.lat, hit.lon] as const : vertex).map(tidyVertex);
      drag.current = polygonRegion(drag.start.body, vertices);
      this.emit({ kind: "coverage-polygon", body: drag.start.body, vertices, done: false });
      return;
    }
    let region: CoverageRegion;
    if (drag.side === "draw") {
      // From the anchor the shorter way round: over the ±180° meridian west ends up east of east.
      const a = drag.anchor!;
      const east = a.lon + shorter(hit.lon - a.lon);
      region = { body: drag.start.body, latMinDeg: Math.min(a.lat, hit.lat), latMaxDeg: Math.max(a.lat, hit.lat), lonMinDeg: Math.min(a.lon, east), lonMaxDeg: Math.max(a.lon, east) };
    } else {
      // Longitudes unwrapped, east past west, while the edges move.
      let { latMinDeg, latMaxDeg, lonMinDeg } = drag.start;
      let lonMaxDeg = lonMinDeg + lonSpan(drag.start);
      if (drag.side.includes("n")) latMaxDeg = Math.max(latMinDeg + MIN_SPAN_DEG, hit.lat);
      if (drag.side.includes("s")) latMinDeg = Math.min(latMaxDeg - MIN_SPAN_DEG, hit.lat);
      if (drag.side.includes("e")) lonMaxDeg = Math.min(lonMinDeg + 360, Math.max(lonMinDeg + MIN_SPAN_DEG, near(hit.lon, lonMaxDeg)));
      if (drag.side.includes("w")) lonMinDeg = Math.max(lonMaxDeg - 360, Math.min(lonMaxDeg - MIN_SPAN_DEG, near(hit.lon, lonMinDeg)));
      region = lonMaxDeg - lonMinDeg >= 360 ? { body: drag.start.body, latMinDeg, latMaxDeg, lonMinDeg: -180, lonMaxDeg: 180 }
        : { body: drag.start.body, latMinDeg, latMaxDeg, lonMinDeg, lonMaxDeg };
    }
    drag.current = tidy(region);
    this.emit({ kind: "coverage-region", ...drag.current, done: false });
  }

  end(commit: boolean): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    if (drag.kind === "close") { if (commit) this.finishSketch(); return; }
    if (drag.kind === "sketch") return;
    if (drag.kind === "vertex") {
      const region = commit && drag.current ? drag.current : drag.start;
      this.emit({ kind: "coverage-polygon", body: region.body, vertices: region.polygon!.map(tidyVertex), done: true });
      return;
    }
    if (drag.side === "draw") this.drawBody = null;
    const region = drag.current;
    if (!region) return;
    if (commit && region.latMaxDeg - region.latMinDeg >= MIN_SPAN_DEG && lonSpan(region) >= MIN_SPAN_DEG) this.emit({ kind: "coverage-region", ...region, done: true });
    else if (drag.side !== "draw") this.emit({ kind: "coverage-region", ...drag.start, done: true });
  }

  dispose(): void {
    for (const knob of [...this.knobs, ...this.vertexKnobs]) disposeKnob(knob);
    this.outline.dispose();
    this.label.dispose();
  }

  private showRectangle(region: CoverageRegion): void {
    const { body, latMinDeg: s, latMaxDeg: n, lonMinDeg: w } = region;
    const e = w + lonSpan(region);
    const points: ThreeVector3[] = [];
    this.pushEdge(points, body, [s, w], [s, e]); this.pushEdge(points, body, [s, e], [n, e]);
    this.pushEdge(points, body, [n, e], [n, w]); this.pushEdge(points, body, [n, w], [s, w]);
    points.push(points[0]!.clone());
    this.outline.set(points);
    const midLat = (s + n) / 2, midLon = (w + e) / 2;
    const at: Record<Side, [number, number]> = { n: [n, midLon], s: [s, midLon], e: [midLat, e], w: [midLat, w], ne: [n, e], nw: [n, w], se: [s, e], sw: [s, w] };
    const active = this.drag?.kind === "side" && this.drag.side !== "draw" ? this.drag.side : this.hovered;
    for (const knob of this.knobs) {
      const [lat, lon] = at[knob.userData.side];
      bodyRenderPoint(body, lat * DEG, lon * DEG, 0, knob.position);
      knob.visible = true;
      sizeKnob(this.view, knob, knob.userData.side === active ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    }
    this.showVertexKnobs(body, []);
  }

  private showPolygon(body: CentralBody, vertices: readonly RegionVertex[], closed: boolean, cursor: RegionVertex | null = null): void {
    // Each edge the shorter way round in longitude, as coverage reads it.
    const ring = unwrapPolygonDeg(vertices);
    const points: ThreeVector3[] = [];
    for (let index = 1; index < ring.length; index += 1) this.pushEdge(points, body, ring[index - 1]!, ring[index]!);
    const last = ring.at(-1);
    const towards = (vertex: RegionVertex): RegionVertex => [vertex[0], last![1] + shorter(vertex[1] - last![1])];
    if (closed && ring.length >= 3) this.pushEdge(points, body, last!, towards(ring[0]!));
    else if (cursor && last) this.pushEdge(points, body, last, towards(cursor));
    const end = closed && vertices.length >= 3 ? vertices[0]! : cursor ?? vertices.at(-1);
    if (end) points.push(bodyRenderPoint(body, end[0] * DEG, end[1] * DEG, 0));
    this.outline.set(points.length >= 2 ? points : []);
    for (const knob of this.knobs) knob.visible = false;
    this.showVertexKnobs(body, vertices);
  }

  private showSketch(sketch: Sketch): void {
    this.showPolygon(sketch.body, sketch.vertices, false, sketch.cursor);
    this.group.visible = true;
    const first = this.vertexKnobs[0];
    if (!first || sketch.vertices.length === 0) { this.label.hide(); return; }
    const count = sketch.vertices.length;
    const text = `Coverage polygon${sketch.body === "moon" ? " (Moon)" : ""}: ${count} point${count === 1 ? "" : "s"}`;
    this.label.show(this.view, first.getWorldPosition(new ThreeVector3()), text);
  }

  private showVertexKnobs(body: CentralBody, vertices: readonly RegionVertex[]): void {
    while (this.vertexKnobs.length < vertices.length) {
      const knob = createKnob(COLOR, false) as VertexKnob;
      knob.userData = { index: this.vertexKnobs.length };
      this.vertexKnobs.push(knob);
      this.group.add(knob);
    }
    const active = this.drag?.kind === "vertex" ? this.drag.index : typeof this.hovered === "number" ? this.hovered : null;
    this.vertexKnobs.forEach((knob, index) => {
      const vertex = vertices[index];
      knob.visible = vertex !== undefined;
      if (!vertex) return;
      bodyRenderPoint(body, vertex[0] * DEG, vertex[1] * DEG, 0, knob.position);
      sizeKnob(this.view, knob, index === active ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    });
  }

  private pushEdge(points: ThreeVector3[], body: CentralBody, from: RegionVertex, to: RegionVertex): void {
    for (let k = 0; k < EDGE_SAMPLES; k += 1) {
      const f = k / EDGE_SAMPLES;
      points.push(bodyRenderPoint(body, (from[0] + (to[0] - from[0]) * f) * DEG, (from[1] + (to[1] - from[1]) * f) * DEG, 0));
    }
  }

  private latLonUnder(raycaster: Raycaster, body: CentralBody): { lat: number; lon: number } | null {
    const parent = this.group.parent;
    if (!parent) return null;
    const fixed = rayHitBody(localRay(raycaster.ray, parent), body);
    if (!fixed) return null;
    const { latitudeRad, longitudeRad } = bodyLatLon(fixed, body);
    return { lat: latitudeRad / DEG, lon: longitudeRad / DEG };
  }

  private placeLabel(region: CoverageRegion): void {
    const lat = (value: number): string => `${Math.abs(value).toFixed(1)}°${value < 0 ? "S" : "N"}`;
    const lon = (value: number): string => `${Math.abs(value).toFixed(1)}°${value < 0 ? "W" : "E"}`;
    const where = region.body === "moon" ? " (Moon)" : "";
    if (region.polygon) {
      const index = this.drag?.kind === "vertex" ? this.drag.index : typeof this.hovered === "number" ? this.hovered : null;
      const knob = index === null ? undefined : this.vertexKnobs[index];
      const vertex = index === null ? undefined : region.polygon[index];
      if (!knob || !vertex || !this.group.visible) { this.label.hide(); return; }
      this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), `Coverage polygon${where}, point ${index! + 1} of ${region.polygon.length}\n${lat(vertex[0])}, ${lon(vertex[1])}`);
      return;
    }
    const side = this.drag?.kind === "side" ? (this.drag.side === "draw" ? "ne" : this.drag.side) : typeof this.hovered === "string" ? this.hovered : null;
    const knob = side ? this.knobs.find(item => item.userData.side === side) : undefined;
    if (!knob || !this.group.visible) { this.label.hide(); return; }
    const text = `Coverage region${where}\n${lat(region.latMinDeg)} to ${lat(region.latMaxDeg)}, ${lon(region.lonMinDeg)} to ${lon(region.lonMaxDeg)}`;
    this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), text);
  }
}

/** A polygonal region with its bounding box. */
export function polygonRegion(body: CentralBody, vertices: readonly RegionVertex[]): CoverageRegion {
  const [latMinDeg, latMaxDeg, lonMinDeg, lonMaxDeg] = polygonBounds(vertices);
  return { body, latMinDeg, latMaxDeg, lonMinDeg, lonMaxDeg, polygon: vertices };
}

/** Consecutive vertices closer than SAME_POINT_DEG merged (a double-click adds one twice). */
function dropRepeats(vertices: readonly RegionVertex[]): RegionVertex[] {
  const kept: RegionVertex[] = [];
  for (const vertex of vertices) {
    const last = kept.at(-1);
    if (!last || apart(vertex, last) >= SAME_POINT_DEG) kept.push(vertex);
  }
  if (kept.length > 1 && apart(kept[0]!, kept.at(-1)!) < SAME_POINT_DEG) kept.pop();
  return kept;
}

const round = (value: number): number => Math.round(value * 100) / 100;
const clamp = (value: number, limit: number): number => Math.max(-limit, Math.min(limit, value));
/** A longitude difference, degrees, the shorter way round: within ±180°. */
const shorter = (deltaDeg: number): number => deltaDeg - 360 * Math.round(deltaDeg / 360);
/** `longitudeDeg` a whole number of turns either way, to lie nearest `referenceDeg`. */
const near = (longitudeDeg: number, referenceDeg: number): number => referenceDeg + shorter(longitudeDeg - referenceDeg);
/** Two vertices' separation on the flat map, degrees, longitude the shorter way round. */
const apart = (a: RegionVertex, b: RegionVertex): number => Math.hypot(a[0] - b[0], shorter(a[1] - b[1]));
/** A rectangle's width in longitude, degrees: east past west, over the ±180° meridian when west > east. */
const lonSpan = (region: CoverageRegion): number => region.lonMaxDeg - region.lonMinDeg + (region.lonMaxDeg < region.lonMinDeg ? 360 : 0);

function tidyVertex(vertex: RegionVertex): RegionVertex {
  return [round(clamp(vertex[0], 90)), round(wrapLongitudeDeg(vertex[1]))];
}

/**
 * Rounded to a hundredth of a degree and kept within the globe's latitude and longitude; a
 * longitude past ±180° wraps round, leaving west greater than east over the meridian.
 */
function tidy(region: CoverageRegion): CoverageRegion {
  // Within rounding of a full turn: the whole way round, not a sliver.
  const whole = region.lonMaxDeg - region.lonMinDeg >= 360 - 0.01;
  return {
    body: region.body,
    latMinDeg: round(clamp(region.latMinDeg, 90)), latMaxDeg: round(clamp(region.latMaxDeg, 90)),
    lonMinDeg: whole ? -180 : round(wrapLongitudeDeg(region.lonMinDeg)), lonMaxDeg: whole ? 180 : round(wrapLongitudeDeg(region.lonMaxDeg)),
  };
}
