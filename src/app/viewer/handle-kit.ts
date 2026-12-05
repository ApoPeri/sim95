// Shared pieces for the draggable handles drawn in the 3D view (sensor pointing, mover
// waypoints, the coverage region, constellation layout): knobs that keep a steady size on
// screen, lines, a floating readout, and rays turned into points on the Earth or the Moon.
//
// Render coordinates are toRenderCoordinates of metres: (x, z, −y) over the Earth's radius.
// Earth-fixed handles live in the viewer's Earth group (ECEF), lunar ones in the Moon's fixed
// frame (moon-overlay.ts `surface`), inertial ones in the inertial group (ECI).
import {
  BufferGeometry,
  Float32BufferAttribute,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  type PerspectiveCamera,
  Ray,
  type Raycaster,
  SphereGeometry,
  Vector3 as ThreeVector3,
} from "three";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../core/constants.ts";
import { MOON_RADIUS_M } from "../../core/environment/moon.ts";
import { selenographicToMoonFixed } from "../../core/environment/moon-orientation.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../core/frames/geodesy.ts";
import type { CentralBody, Vector3 } from "../../core/types.ts";
import { fromRenderCoordinates, toRenderCoordinates } from "./render-frame.ts";

/** What a handle tool needs of the view to size knobs and place readouts. */
export interface HandleView {
  readonly camera: PerspectiveCamera;
  readonly container: HTMLElement;
  readonly width: number;
  readonly height: number;
}

/** A tool the viewer routes pointer input to (see viewer.ts handlePointerDown/Move/Up). */
export interface HandleTool {
  /** Whether a drag is under way. */
  readonly dragging: boolean;
  /** Highlights what is under the pointer; true when something there could be dragged. */
  hover(raycaster: Raycaster): boolean;
  /** Starts a drag on what is under the pointer; false when there is nothing to drag. */
  begin(raycaster: Raycaster, event: PointerEvent): boolean;
  move(raycaster: Raycaster, event: PointerEvent): void;
  /** Ends the drag, keeping the change (commit) or putting things back. */
  end(commit: boolean): void;
}

const KNOB_GEOMETRY = new SphereGeometry(1, 16, 12);
export const KNOB_PIXELS = 6;
export const KNOB_HOVER_PIXELS = 8;

export function createKnob(color: string, onTop = true): Mesh {
  const mesh = new Mesh(KNOB_GEOMETRY, new MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: !onTop }));
  mesh.renderOrder = 6;
  mesh.frustumCulled = false;
  return mesh;
}

export function disposeKnob(mesh: Mesh): void {
  (mesh.material as MeshBasicMaterial).dispose();
}

/** World size of one screen pixel at a world point. */
export function pixelSizeAt(view: HandleView, world: ThreeVector3): number {
  const forward = view.camera.getWorldDirection(scratchForward);
  const depth = Math.max(view.camera.near, scratchDepth.copy(world).sub(view.camera.position).dot(forward));
  return 2 * depth * Math.tan(view.camera.fov * Math.PI / 360) / Math.max(1, view.height);
}
const scratchForward = new ThreeVector3();
const scratchDepth = new ThreeVector3();
const scratchWorld = new ThreeVector3();

/** Sizes a knob to a number of pixels (its parent's scale is taken into account). */
export function sizeKnob(view: HandleView, mesh: Mesh, pixels: number): void {
  mesh.updateMatrixWorld(true);
  const world = mesh.getWorldPosition(scratchWorld);
  const parentScale = mesh.parent ? mesh.parent.getWorldScale(new ThreeVector3()).x : 1;
  mesh.scale.setScalar(pixels * pixelSizeAt(view, world) / (parentScale || 1));
}

/** The knob a ray hits, with a little grace around each. */
export function pickKnob<T extends Mesh>(raycaster: Raycaster, knobs: readonly T[]): T | null {
  const shown = knobs.filter(knob => knob.visible && knob.parent?.visible !== false);
  if (shown.length === 0) return null;
  for (const knob of shown) { knob.scale.multiplyScalar(1.6); knob.updateMatrixWorld(true); }
  const hit = raycaster.intersectObjects(shown, false)[0];
  for (const knob of shown) { knob.scale.multiplyScalar(1 / 1.6); knob.updateMatrixWorld(true); }
  return (hit?.object as T | undefined) ?? null;
}

/** A world ray in an object's local coordinates. */
export function localRay(ray: Ray, object: Object3D): Ray {
  object.updateMatrixWorld(true);
  return ray.clone().applyMatrix4(new Matrix4().copy(object.matrixWorld).invert());
}

/** A ray in render coordinates as metres (origin and unit direction). */
export function rayMetres(ray: Ray): { origin: Vector3; direction: Vector3 } {
  const origin = fromRenderCoordinates([ray.origin.x, ray.origin.y, ray.origin.z]);
  const d = fromRenderCoordinates([ray.direction.x, ray.direction.y, ray.direction.z]);
  const length = Math.hypot(...d);
  return { origin, direction: [d[0] / length, d[1] / length, d[2] / length] };
}

/**
 * Where a ray in a body's fixed render coordinates first meets the body (WGS84 ellipsoid or
 * the Moon's sphere): metres in the body-fixed frame, or null when it misses.
 */
export function rayHitBody(ray: Ray, body: CentralBody): Vector3 | null {
  const { origin, direction } = rayMetres(ray);
  const [a, c] = body === "moon" ? [MOON_RADIUS_M, MOON_RADIUS_M] : [WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M];
  return rayHitSpheroid(origin, direction, a, c);
}

/** Where a ray (metres) first meets a spheroid about the origin with radii a (equator) and c (pole, z). */
export function rayHitSpheroid(origin: Vector3, direction: Vector3, a: number, c: number): Vector3 | null {
  const o: Vector3 = [origin[0] / a, origin[1] / a, origin[2] / c];
  const d: Vector3 = [direction[0] / a, direction[1] / a, direction[2] / c];
  const A = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const B = 2 * (o[0] * d[0] + o[1] * d[1] + o[2] * d[2]);
  const C = o[0] * o[0] + o[1] * o[1] + o[2] * o[2] - 1;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return null;
  const root = Math.sqrt(disc);
  const t = (-B - root) / (2 * A) > 0 ? (-B - root) / (2 * A) : (-B + root) / (2 * A);
  if (!(t > 0)) return null;
  return [origin[0] + direction[0] * t, origin[1] + direction[1] * t, origin[2] + direction[2] * t];
}

/** Latitude and longitude of a body-fixed point: geodetic on Earth, selenographic on the Moon. */
export function bodyLatLon(fixedM: Vector3, body: CentralBody): { latitudeRad: number; longitudeRad: number } {
  if (body === "moon") {
    const r = Math.hypot(...fixedM);
    return { latitudeRad: Math.asin(Math.max(-1, Math.min(1, fixedM[2] / r))), longitudeRad: Math.atan2(fixedM[1], fixedM[0]) };
  }
  const geodetic = ecefToGeodetic(fixedM);
  return { latitudeRad: geodetic.latitudeRad, longitudeRad: geodetic.longitudeRad };
}

/** A point at a latitude, longitude and height on a body, in its fixed render coordinates. */
export function bodyRenderPoint(body: CentralBody, latitudeRad: number, longitudeRad: number, heightM: number, out = new ThreeVector3()): ThreeVector3 {
  const fixed = body === "moon"
    ? selenographicToMoonFixed(latitudeRad, longitudeRad, heightM, MOON_RADIUS_M)
    : geodeticToEcef({ latitudeRad, longitudeRad, heightM });
  return out.set(...toRenderCoordinates(fixed));
}

/** A line whose points are replaced as it changes. */
export class DynamicLine {
  readonly line: Line;
  private capacity = 0;

  constructor(color: string, options: { dashed?: boolean; onTop?: boolean; opacity?: number } = {}) {
    const material = options.dashed
      ? new LineDashedMaterial({ color, dashSize: 0.01, gapSize: 0.008, transparent: true, opacity: options.opacity ?? 0.85, depthTest: !options.onTop })
      : new LineBasicMaterial({ color, transparent: true, opacity: options.opacity ?? 0.9, depthTest: !options.onTop });
    this.line = new Line(new BufferGeometry(), material);
    this.line.frustumCulled = false;
    this.line.renderOrder = 5;
  }

  set(points: readonly ThreeVector3[], dashPixel?: number): void {
    if (points.length > this.capacity) {
      this.capacity = Math.max(points.length, this.capacity * 2, 16);
      this.line.geometry.dispose();
      this.line.geometry = new BufferGeometry();
      this.line.geometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(this.capacity * 3), 3));
    }
    const positions = this.line.geometry.getAttribute("position") as Float32BufferAttribute | undefined;
    if (!positions) { this.line.visible = false; return; }
    points.forEach((point, index) => positions.setXYZ(index, point.x, point.y, point.z));
    positions.needsUpdate = true;
    this.line.geometry.setDrawRange(0, points.length);
    this.line.geometry.computeBoundingSphere();
    if (this.line.material instanceof LineDashedMaterial) {
      this.line.computeLineDistances();
      if (dashPixel) { this.line.material.dashSize = 8 * dashPixel; this.line.material.gapSize = 6 * dashPixel; }
    }
    this.line.visible = points.length > 1;
  }

  setColor(color: string): void { (this.line.material as LineBasicMaterial).color.set(color); }

  dispose(): void {
    this.line.geometry.dispose();
    (this.line.material as LineBasicMaterial).dispose();
  }
}

/** A floating readout beside a point on screen. */
export class HandleLabel {
  private element: HTMLDivElement | null = null;

  show(view: HandleView, world: ThreeVector3, text: string): void {
    const ndc = world.clone().project(view.camera);
    if (ndc.z > 1 || Math.abs(ndc.x) > 1.2 || Math.abs(ndc.y) > 1.2) { this.hide(); return; }
    if (!this.element) {
      this.element = document.createElement("div");
      this.element.className = "chain-tooltip orbit-handle-label";
      this.element.setAttribute("role", "status");
      view.container.append(this.element);
    }
    const label = this.element;
    if (label.textContent !== text) label.textContent = text;
    label.hidden = false;
    label.style.left = `${Math.min((ndc.x + 1) / 2 * view.width + 14, view.width - label.offsetWidth - 4)}px`;
    label.style.top = `${Math.min((1 - ndc.y) / 2 * view.height + 14, view.height - label.offsetHeight - 4)}px`;
  }

  hide(): void { if (this.element) this.element.hidden = true; }

  dispose(): void { this.element?.remove(); this.element = null; }
}

export const degText = (rad: number, digits = 1): string => `${(rad * 180 / Math.PI).toFixed(digits)}°`;
