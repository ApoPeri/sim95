// Sky grid for ground-to-space shots: the observer's horizon, elevation rings at 30 and 60
// degrees, azimuth spokes every 30 degrees and the compass points, drawn on a sphere around
// the observer's eye so a view of an otherwise black sky keeps its bearings.
import { BufferGeometry, Float32BufferAttribute, LineBasicMaterial, LineSegments, Matrix4, Vector3 as ThreeVector3, type PerspectiveCamera } from "three";
import type { Vector3 } from "../../core/types.ts";

/** The observer's eye and local east-north-up axes, in render coordinates. */
export interface SkyGridFrame {
  readonly origin: Vector3;
  readonly east: Vector3;
  readonly north: Vector3;
  readonly up: Vector3;
}

/** Radius of the grid sphere, render units (Earth radii): about 130 km, well inside any satellite. */
const RADIUS = 0.02;
const DEG = Math.PI / 180;

/** A point on the unit sky sphere in local (east, north, up) coordinates. */
function sky(azimuthDeg: number, elevationDeg: number): [number, number, number] {
  const a = azimuthDeg * DEG, e = elevationDeg * DEG;
  return [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)];
}

function gridGeometry(): BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const segment = (a: [number, number, number], b: [number, number, number], brightness: number): void => {
    positions.push(...a, ...b);
    colors.push(brightness * 0.55, brightness * 0.85, brightness, brightness * 0.55, brightness * 0.85, brightness);
  };
  for (const [elevation, brightness] of [[0, 1], [30, 0.5], [60, 0.5]] as const) {
    for (let azimuth = 0; azimuth < 360; azimuth += 2) segment(sky(azimuth, elevation), sky(azimuth + 2, elevation), brightness);
  }
  for (let azimuth = 0; azimuth < 360; azimuth += 30) {
    for (let elevation = 0; elevation < 84; elevation += 4) segment(sky(azimuth, elevation), sky(azimuth, elevation + 4), azimuth % 90 === 0 ? 0.55 : 0.35);
  }
  // Ticks on the horizon every 10 degrees.
  for (let azimuth = 0; azimuth < 360; azimuth += 10) segment(sky(azimuth, 0), sky(azimuth, azimuth % 30 === 0 ? 2.5 : 1.2), 1);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  return geometry;
}

interface SkyLabel {
  readonly element: HTMLSpanElement;
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  /** Elevation labels follow the view's azimuth so they stay on screen. */
  readonly followsView: boolean;
}

export class SkyGrid {
  readonly object = new LineSegments(gridGeometry(), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.7, depthWrite: false }));
  private readonly labels: SkyLabel[];
  private frame: SkyGridFrame | null = null;
  private readonly matrix = new Matrix4();
  private readonly point = new ThreeVector3();
  private readonly forward = new ThreeVector3();

  constructor(container: HTMLElement) {
    this.object.visible = false;
    this.object.matrixAutoUpdate = false;
    this.object.frustumCulled = false;
    this.object.renderOrder = 3;
    const label = (text: string, azimuthDeg: number, elevationDeg: number, followsView: boolean, strong: boolean): SkyLabel => {
      const element = document.createElement("span");
      element.className = "sky-grid-label";
      element.textContent = text;
      element.setAttribute("aria-hidden", "true");
      element.style.cssText = `position:absolute;pointer-events:none;transform:translate(-50%,-100%);font:${strong ? "bold 12px" : "10px"} monospace;color:${strong ? "#b8e4ff" : "#8fb8d0"};text-shadow:0 1px 2px black;white-space:nowrap;`;
      element.hidden = true;
      container.append(element);
      return { element, azimuthDeg, elevationDeg, followsView };
    };
    this.labels = [
      ...(["N", "E", "S", "W"] as const).map((text, index) => label(text, index * 90, 0, false, true)),
      ...([30, 60] as const).map(elevation => label(`${elevation}°`, 0, elevation, true, false)),
    ];
  }

  /** Shows the grid around a ground observer, or hides it with null. */
  set(frame: SkyGridFrame | null): void {
    this.frame = frame;
    this.object.visible = frame !== null;
    if (!frame) { for (const item of this.labels) item.element.hidden = true; return; }
    const [ex, ey, ez] = frame.east, [nx, ny, nz] = frame.north, [ux, uy, uz] = frame.up;
    this.matrix.set(
      ex * RADIUS, nx * RADIUS, ux * RADIUS, frame.origin[0],
      ey * RADIUS, ny * RADIUS, uy * RADIUS, frame.origin[1],
      ez * RADIUS, nz * RADIUS, uz * RADIUS, frame.origin[2],
      0, 0, 0, 1,
    );
    this.object.matrix.copy(this.matrix);
    this.object.matrixWorldNeedsUpdate = true;
  }

  /** Moves the compass and elevation labels to where their points project. Call after the camera moves. */
  placeLabels(camera: PerspectiveCamera, width: number, height: number): void {
    const frame = this.frame;
    if (!frame) return;
    camera.getWorldDirection(this.forward);
    const dot = (axis: Vector3): number => this.forward.x * axis[0] + this.forward.y * axis[1] + this.forward.z * axis[2];
    const viewAzimuthDeg = Math.atan2(dot(frame.east), dot(frame.north)) / DEG;
    for (const item of this.labels) {
      const [e, n, u] = sky(item.followsView ? viewAzimuthDeg + 4 : item.azimuthDeg, item.elevationDeg + (item.followsView ? 0.4 : 1));
      this.point.set(
        frame.origin[0] + RADIUS * (e * frame.east[0] + n * frame.north[0] + u * frame.up[0]),
        frame.origin[1] + RADIUS * (e * frame.east[1] + n * frame.north[1] + u * frame.up[1]),
        frame.origin[2] + RADIUS * (e * frame.east[2] + n * frame.north[2] + u * frame.up[2]),
      ).project(camera);
      const onScreen = this.point.z >= -1 && this.point.z <= 1 && Math.abs(this.point.x) < 0.96 && Math.abs(this.point.y) < 0.94;
      item.element.hidden = !onScreen;
      if (!onScreen) continue;
      item.element.style.left = `${(this.point.x + 1) * width / 2}px`;
      item.element.style.top = `${(1 - this.point.y) * height / 2}px`;
    }
  }

  dispose(): void {
    for (const item of this.labels) item.element.remove();
    this.object.geometry.dispose();
    this.object.material.dispose();
  }
}
