// 3D overlay for the active routed chain, drawn in the same instrument style as sensor
// outlines and name labels: a thin hop-by-hop polyline coloured from source to target,
// hollow geometric markers at each hop (square = satellite, triangle = ground), soft pulses of
// light running along it in the direction of travel, and a monospace range
// readout at the middle of each hop. Nodes can be picked in screen space for hover text.
// Buffers are allocated once per capacity and rewritten in place every frame.

import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DynamicDrawUsage,
  Group,
  LinearFilter,
  InterleavedBufferAttribute,
  NearestFilter,
  Object3D,
  Points,
  PointsMaterial,
  Vector3,
  type Camera,
  type Texture,
} from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";

import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { CHAIN_SOURCE_COLOR, CHAIN_TARGET_COLOR } from "../panels/route-diagram.ts";
import { inkColor, type LinkStyle } from "./map-theme.ts";
export { CHAIN_SOURCE_COLOR, CHAIN_TARGET_COLOR };

// Packets advance at a fixed apparent speed (Earth radii per wall-clock second) with fixed
// spacing, so a long chain carries more packets rather than faster ones.
const packetSpeed = 0.3;
const packetSpacing = 0.3;
const maxPackets = 256;
/** Each packet is a pulse: a bright head and a tail of fainter points this far apart (Earth radii). */
const pulsePoints = 7;
const pulseStep = 0.011;
// Hop range readouts are shown only when the hop is at least this long on screen.
const minimumLabelSpanPx = 90;

function spriteTexture(draw: (context: CanvasRenderingContext2D, size: number) => void): Texture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) return null;
  draw(context, 32);
  const texture = new CanvasTexture(canvas);
  texture.magFilter = texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

// Markers are hollow white outlines with a thin dark keyline; vertex colours tint the white.
// A dark centre pixel keeps the exact node position readable.
const outlined = (context: CanvasRenderingContext2D, path: () => void): void => {
  context.lineJoin = "miter";
  context.strokeStyle = "rgba(0,0,0,0.75)";
  context.lineWidth = 4;
  path(); context.stroke();
  context.strokeStyle = "#fff";
  context.lineWidth = 2;
  path(); context.stroke();
  context.fillStyle = "#fff";
  context.fillRect(15, 15, 2, 2);
};

const squareMarker = (context: CanvasRenderingContext2D): void => {
  outlined(context, () => { context.beginPath(); context.rect(8, 8, 16, 16); });
};

const triangleMarker = (context: CanvasRenderingContext2D): void => {
  outlined(context, () => { context.beginPath(); context.moveTo(16, 6); context.lineTo(26, 24); context.lineTo(6, 24); context.closePath(); });
};

/** A round spot of light, brightest at its centre. */
const softSpot = (context: CanvasRenderingContext2D): void => {
  const light = context.createRadialGradient(16, 16, 0, 16, 16, 16);
  for (const [at, alpha] of [[0, 1], [0.22, 0.85], [0.5, 0.28], [1, 0]] as const) light.addColorStop(at, `rgba(255,255,255,${alpha})`);
  context.fillStyle = light;
  context.fillRect(0, 0, 32, 32);
};

/** Readouts closer than this in both directions would run into each other, px. */
const LABEL_WIDTH_PX = 70, LABEL_HEIGHT_PX = 14;
/** Furthest a readout gives way before it is left out instead, px. */
const LABEL_MOST_SHIFT_PX = 42;

/**
 * Moves readouts that would touch apart, up and down, a little at a time so that none jumps as the
 * links turn. Returns each one's new height, or null for one that would have to go too far.
 */
export function spreadLabels(labels: readonly { readonly x: number; readonly y: number }[]): (number | null)[] {
  const heights = labels.map(label => label.y);
  const order = labels.map((_, index) => index).sort((a, b) => labels[a]!.y - labels[b]!.y || a - b);
  for (let pass = 0; pass < 12; pass += 1) {
    let moved = 0;
    for (let i = 0; i < order.length; i += 1) for (let j = i + 1; j < order.length; j += 1) {
      const a = order[i]!, b = order[j]!;
      // Eased in over the last few pixels sideways, so a readout passing another is pushed gradually.
      const over = Math.min(1, Math.max(0, (LABEL_WIDTH_PX - Math.abs(labels[a]!.x - labels[b]!.x)) / 16));
      const push = Math.max(0, LABEL_HEIGHT_PX - (heights[b]! - heights[a]!)) * over / 2;
      heights[a]! -= push;
      heights[b]! += push;
      moved = Math.max(moved, push);
    }
    if (moved < 0.1) break;
  }
  return heights.map((height, index) => Math.abs(height - labels[index]!.y) > LABEL_MOST_SHIFT_PX ? null : height);
}

export interface ChainNode {
  readonly position: readonly [number, number, number];
  readonly kind: "satellite" | "ground";
  readonly label: string;
  readonly detail: string;
}

function pointCloud(capacity: number, material: PointsMaterial, colorSize: 3 | 4 = 3): Points<BufferGeometry, PointsMaterial> {
  const geometry = new BufferGeometry();
  for (const [name, size] of [["position", 3], ["color", colorSize]] as const) {
    const attribute = new BufferAttribute(new Float32Array(capacity * size), size);
    attribute.setUsage(DynamicDrawUsage);
    geometry.setAttribute(name, attribute);
  }
  geometry.setDrawRange(0, 0);
  const points = new Points(geometry, material);
  points.frustumCulled = false;
  return points;
}

/**
 * Where a hop's readout is centred from the middle of its link, px, so that the line never runs
 * through the figures: square to the link, clear of the text's box, above it. A link that swings
 * past upright keeps its readout on the side it was (`side`, 1 or -1; 0 for none yet) until that
 * is plainly underneath, so the text does not flicker from side to side.
 */
export function hopLabelOffset(across: number, down: number, characters: number, side: number): [dx: number, dy: number, side: number] {
  let kept = side;
  if (kept === 0 || -across * kept > 0.3) kept = across >= 0 ? 1 : -1;
  const nx = down * kept, ny = -across * kept;
  const clear = Math.abs(nx) * characters * 3 + Math.abs(ny) * 5 + 4;
  return [nx * clear, ny * clear, kept];
}

export class NetworkChainOverlay {
  readonly group = new Group();
  /** What of the route glows when glow is on: its line and packets, not its icons. */
  readonly glowing: readonly Object3D[];
  private readonly core: LineSegments2;
  private readonly coreMaterial: LineMaterial;
  private satelliteNodes: Points<BufferGeometry, PointsMaterial>;
  private groundNodes: Points<BufferGeometry, PointsMaterial>;
  private packets: Points<BufferGeometry, PointsMaterial>;
  private readonly textures: Texture[] = [];
  private segmentCapacity = 0;
  private readonly source = new Color(CHAIN_SOURCE_COLOR);
  private readonly target = new Color(CHAIN_TARGET_COLOR);
  private readonly mix = new Color();
  /** What relays, packets and hop labels are mixed toward: white on a dark map, black on a light one. */
  private readonly highlight = new Color(1, 1, 1);
  private highlightScale = 1;
  private cumulative = new Float64Array(0);
  private shownNodes: readonly ChainNode[] = [];
  private readonly projected = new Vector3();
  private readonly projectedB = new Vector3();
  private readonly toPoint = new Vector3();
  private labelHost: HTMLElement | null = null;
  private readonly hopLabels: HTMLSpanElement[] = [];
  /** Which side of its link each readout is on. */
  private readonly hopSides: number[] = [];
  private nodeColors: Color[] = [];
  /** Per shown node: hidden behind the Earth from the current camera. */
  private occluded: boolean[] = [];

  constructor() {
    this.coreMaterial = new LineMaterial({ vertexColors: true, linewidth: 1.5, transparent: true, opacity: 0.9, depthWrite: false });
    this.core = new LineSegments2(new LineSegmentsGeometry(), this.coreMaterial);
    const satellite = spriteTexture(squareMarker);
    const ground = spriteTexture(triangleMarker);
    for (const texture of [satellite, ground]) if (texture) this.textures.push(texture);
    const iconMaterial = (map: Texture | null): PointsMaterial => new PointsMaterial({ size: 16, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, depthTest: false, ...(map ? { map, alphaTest: 0.1 } : {}) });
    this.satelliteNodes = pointCloud(64, iconMaterial(satellite));
    this.groundNodes = pointCloud(64, iconMaterial(ground));
    const spot = spriteTexture(softSpot);
    if (spot) { spot.magFilter = spot.minFilter = LinearFilter; this.textures.push(spot); }
    // Four-part colours: the last fades a pulse's tail, on a light map as on a dark one.
    this.packets = pointCloud(maxPackets * pulsePoints, new PointsMaterial({ size: 9, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, ...(spot ? { map: spot } : {}) }), 4);
    this.core.frustumCulled = false;
    this.core.renderOrder = 2;
    this.packets.renderOrder = 3;
    this.satelliteNodes.renderOrder = this.groundNodes.renderOrder = 4;
    this.group.add(this.core, this.packets, this.satelliteNodes, this.groundNodes);
    this.group.visible = false;
    this.glowing = [this.core, this.packets];
  }

  /**
   * Upload the node icons, leaving out any the Earth hides. The icons skip the depth test so
   * they stay legible over links and the atmosphere; the Earth's occlusion is applied here.
   */
  private uploadNodes(occluded: readonly boolean[]): void {
    const nodes = this.shownNodes;
    let satellites = 0;
    let grounds = 0;
    const satellitePositions = this.satelliteNodes.geometry.getAttribute("position") as BufferAttribute;
    const satelliteColors = this.satelliteNodes.geometry.getAttribute("color") as BufferAttribute;
    const groundPositions = this.groundNodes.geometry.getAttribute("position") as BufferAttribute;
    const groundColors = this.groundNodes.geometry.getAttribute("color") as BufferAttribute;
    for (let index = 0; index < nodes.length; index += 1) {
      if (occluded[index]) continue;
      const p = nodes[index]!.position;
      const color = this.nodeColors[index]!;
      if (nodes[index]!.kind === "satellite") {
        satellitePositions.setXYZ(satellites, p[0], p[1], p[2]);
        satelliteColors.setXYZ(satellites, color.r, color.g, color.b);
        satellites += 1;
      } else {
        groundPositions.setXYZ(grounds, p[0], p[1], p[2]);
        groundColors.setXYZ(grounds, color.r, color.g, color.b);
        grounds += 1;
      }
    }
    this.upload(this.satelliteNodes.geometry, satellites);
    this.upload(this.groundNodes.geometry, grounds);
  }

  /** Match the map: inked source/target colours and a dark highlight on a light map. */
  setStyle(style: LinkStyle): void {
    inkColor(new Color(CHAIN_SOURCE_COLOR), style, this.source);
    inkColor(new Color(CHAIN_TARGET_COLOR), style, this.target);
    this.highlight.set(style.highlight);
    this.highlightScale = style.highlightScale;
  }

  /** Element that hop range readouts are added to (the viewer's container). */
  attachLabels(host: HTMLElement): void { this.labelHost = host; }

  /** Draw the chain through the given nodes (source first), or hide it. */
  update(nodes: readonly ChainNode[], wallMs: number): void {
    const points = nodes.map(node => node.position);
    const segments = points.length - 1;
    if (segments < 1) { this.hide(); return; }
    this.shownNodes = nodes;
    this.group.visible = true;
    this.ensureCapacity(segments, points.length);
    if (this.cumulative.length < points.length) this.cumulative = new Float64Array(points.length * 2);
    const cumulative = this.cumulative;
    cumulative[0] = 0;
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!, b = points[index]!;
      cumulative[index] = cumulative[index - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const total = cumulative[segments]! || 1;
    const colorAt = (distance: number): Color => this.mix.copy(this.source).lerp(this.target, Math.min(1, Math.max(0, distance / total)));

    const geometry = this.core.geometry;
    const start = geometry.attributes.instanceStart as InterleavedBufferAttribute;
    const colorStart = geometry.attributes.instanceColorStart as InterleavedBufferAttribute;
    const positions = start.data.array as Float32Array;
    const colors = colorStart.data.array as Float32Array;
    for (let index = 0; index < segments; index += 1) {
      const a = points[index]!, b = points[index + 1]!;
      positions.set(a, index * 6);
      positions.set(b, index * 6 + 3);
      const from = colorAt(cumulative[index]!);
      colors[index * 6] = from.r; colors[index * 6 + 1] = from.g; colors[index * 6 + 2] = from.b;
      const to = colorAt(cumulative[index + 1]!);
      colors[index * 6 + 3] = to.r; colors[index * 6 + 4] = to.g; colors[index * 6 + 5] = to.b;
    }
    start.data.needsUpdate = true;
    colorStart.data.needsUpdate = true;
    geometry.instanceCount = segments;

    this.nodeColors = nodes.map((_, index) => {
      // Endpoints keep their full source/target colour; relays are mixed toward the highlight.
      const color = colorAt(cumulative[index]!).clone();
      return index > 0 && index < nodes.length - 1 ? color.lerp(this.highlight, 0.5 * this.highlightScale) : color;
    });
    if (this.occluded.length !== nodes.length) this.occluded = nodes.map(() => false);
    this.uploadNodes(this.occluded);

    // Packets: evenly spaced along arc length, phase advancing with wall time, hidden
    // within half a spacing of either end so they never sit on top of a marker.
    const count = Math.min(maxPackets, Math.max(3, Math.ceil(total / packetSpacing)));
    const spacing = total / count;
    const phase = ((wallMs / 1000) * packetSpeed) % spacing;
    const packetPositions = this.packets.geometry.getAttribute("position") as BufferAttribute;
    const packetColors = this.packets.geometry.getAttribute("color") as BufferAttribute;
    let segment = 0;
    let shown = 0;
    for (let index = 0; index < count; index += 1) {
      const head = phase + index * spacing;
      for (let step = pulsePoints - 1; step >= 0; step -= 1) {
        const distance = head - step * pulseStep;
        // Eased out towards either end, so a pulse never sits on top of a marker.
        const clear = Math.min(1, Math.max(0, Math.min(distance, total - distance) / (spacing * 0.5) - 0.5) * 2);
        if (clear <= 0) continue;
        while (segment > 0 && cumulative[segment]! > distance) segment -= 1;
        while (segment < segments - 1 && cumulative[segment + 1]! < distance) segment += 1;
        const length = cumulative[segment + 1]! - cumulative[segment]!;
        const t = length > 0 ? (distance - cumulative[segment]!) / length : 0;
        const a = points[segment]!, b = points[segment + 1]!;
        packetPositions.setXYZ(shown, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
        const fade = 1 - step / pulsePoints;
        const color = colorAt(distance).lerp(this.highlight, 0.75 * fade * this.highlightScale);
        packetColors.setXYZW(shown, color.r, color.g, color.b, clear * fade * fade);
        shown += 1;
      }
    }
    this.upload(this.packets.geometry, shown);
  }

  /**
   * Place the per-hop range readouts for this frame. `width`/`height` are the canvas size
   * in CSS pixels. Hops that are short on screen or hidden behind the Earth get no label;
   * with `showLengths` off there are none (node icons are still occluded by the Earth).
   */
  placeLabels(camera: Camera, width: number, height: number, showLengths = true): void {
    const nodes = this.shownNodes;
    const host = this.labelHost;
    const hops = this.group.visible ? Math.max(0, nodes.length - 1) : 0;
    if (host) while (this.hopLabels.length < hops) {
      const label = document.createElement("span");
      label.className = "chain-hop-label";
      label.setAttribute("aria-hidden", "true");
      host.append(label);
      this.hopLabels.push(label);
    }
    if (hops === 0) { for (const label of this.hopLabels) label.hidden = true; return; }
    this.group.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    // Node icons the Earth stands in front of are not drawn.
    const occluded = nodes.map(node => this.behindEarth(node.position, camera));
    if (occluded.some((value, index) => value !== this.occluded[index])) {
      this.occluded = occluded;
      this.uploadNodes(occluded);
    }
    if (!showLengths) { for (const label of this.hopLabels) label.hidden = true; return; }
    const total = this.cumulative[hops] || 1;
    const screen = (p: readonly [number, number, number], out: Vector3): Vector3 => out.set(p[0], p[1], p[2]).applyMatrix4(this.group.matrixWorld).project(camera);
    const placed: { label: HTMLSpanElement; x: number; y: number }[] = [];
    this.hopLabels.forEach((label, index) => {
      if (index >= hops) { label.hidden = true; return; }
      const a = nodes[index]!.position, b = nodes[index + 1]!.position;
      screen(a, this.projected);
      screen(b, this.projectedB);
      const acrossPx = (this.projectedB.x - this.projected.x) * width / 2, downPx = (this.projected.y - this.projectedB.y) * height / 2;
      const spanPx = Math.hypot(acrossPx, downPx);
      const mid: [number, number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
      screen(mid, this.projected);
      const inView = this.projected.z <= 1 && Math.abs(this.projected.x) < 0.97 && Math.abs(this.projected.y) < 0.95;
      if (spanPx < minimumLabelSpanPx || !inView || this.behindEarth(mid, camera)) { label.hidden = true; return; }
      const km = Math.round(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) * WGS84_SEMI_MAJOR_AXIS_M / 1000);
      const text = `${km.toLocaleString("en-US")} km`;
      const [dx, dy, side] = hopLabelOffset(acrossPx / spanPx, downPx / spanPx, text.length, this.hopSides[index] ?? 0);
      this.hopSides[index] = side;
      const x = (this.projected.x + 1) * width / 2 + dx;
      const y = (1 - this.projected.y) * height / 2 + dy;
      placed.push({ label, x, y });
      if (label.textContent !== text) label.textContent = text;
      label.style.color = `#${this.mix.copy(this.source).lerp(this.target, ((this.cumulative[index]! + this.cumulative[index + 1]!) / 2) / total).lerp(this.highlight, 0.25 * this.highlightScale).getHexString()}`;
    });
    // Readouts that would land on each other (near-parallel hops) give way.
    spreadLabels(placed).forEach((y, index) => {
      const { label, x } = placed[index]!;
      label.hidden = y === null;
      if (y === null) return;
      label.style.left = `${x}px`;
      label.style.top = `${y}px`;
    });
  }

  // Earth is the unit sphere in render units.
  private behindEarth(point: readonly [number, number, number], camera: Camera): boolean {
    const origin = camera.position;
    this.toPoint.set(point[0], point[1], point[2]).applyMatrix4(this.group.matrixWorld).sub(origin);
    const distance = this.toPoint.length();
    this.toPoint.divideScalar(distance);
    const b = origin.dot(this.toPoint);
    const disc = b * b - (origin.lengthSq() - 1);
    if (disc < 0) return false;
    const hit = -b - Math.sqrt(disc);
    return hit > 0 && hit < distance - 1e-3;
  }

  hide(): void {
    this.group.visible = false;
    this.shownNodes = [];
    this.occluded = [];
    for (const label of this.hopLabels) label.hidden = true;
  }

  /**
   * The chain node nearest a canvas pixel, within radiusPx, with its index (0 = source).
   * `matrixWorld` maps the chain's render coordinates to world space.
   */
  pick(xPx: number, yPx: number, widthPx: number, heightPx: number, camera: Camera, radiusPx = 14): { readonly node: ChainNode; readonly index: number; readonly count: number } | null {
    if (!this.group.visible) return null;
    let best: { node: ChainNode; index: number; distance: number } | null = null;
    this.group.updateWorldMatrix(true, false);
    this.shownNodes.forEach((node, index) => {
      this.projected.set(node.position[0], node.position[1], node.position[2]).applyMatrix4(this.group.matrixWorld).project(camera);
      if (this.projected.z > 1) return;
      const distance = Math.hypot((this.projected.x + 1) / 2 * widthPx - xPx, (1 - this.projected.y) / 2 * heightPx - yPx);
      if (distance <= radiusPx && (!best || distance < best.distance)) best = { node, index, distance };
    });
    const hit = best as { node: ChainNode; index: number; distance: number } | null;
    return hit ? { node: hit.node, index: hit.index, count: this.shownNodes.length } : null;
  }

  private ensureCapacity(segments: number, vertices: number): void {
    if (segments > this.segmentCapacity) {
      const capacity = 2 ** Math.ceil(Math.log2(Math.max(4, segments)));
      const previous = this.core.geometry;
      const geometry = new LineSegmentsGeometry();
      geometry.setPositions(new Float32Array(capacity * 6));
      geometry.setColors(new Float32Array(capacity * 6));
      for (const attribute of [geometry.attributes.instanceStart, geometry.attributes.instanceColorStart] as InterleavedBufferAttribute[]) attribute.data.setUsage(DynamicDrawUsage);
      this.core.geometry = geometry;
      previous.dispose();
      this.segmentCapacity = capacity;
    }
    for (const key of ["satelliteNodes", "groundNodes"] as const) {
      const cloud = this[key];
      if (vertices <= (cloud.geometry.getAttribute("position") as BufferAttribute).count) continue;
      this.group.remove(cloud);
      cloud.geometry.dispose();
      const next = pointCloud(2 ** Math.ceil(Math.log2(vertices)), cloud.material);
      next.renderOrder = 4;
      this[key] = next;
      this.group.add(next);
    }
  }

  private upload(geometry: BufferGeometry, count: number): void {
    geometry.setDrawRange(0, count);
    for (const name of ["position", "color"]) {
      const attribute = geometry.getAttribute(name) as BufferAttribute;
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, count * attribute.itemSize);
      attribute.needsUpdate = true;
    }
  }

  dispose(): void {
    this.core.geometry.dispose();
    this.coreMaterial.dispose();
    for (const label of this.hopLabels) label.remove();
    this.hopLabels.length = 0;
    for (const points of [this.satelliteNodes, this.groundNodes, this.packets]) { points.geometry.dispose(); points.material.dispose(); }
    for (const texture of this.textures) texture.dispose();
    this.group.clear();
  }
}
