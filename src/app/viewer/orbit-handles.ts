// Orbit handles on the selected satellite's orbit, the orbit counterpart of the attitude
// rings: drag periapsis or apoapsis around the orbit plane (argument of periapsis and that
// apse's height), the ascending node around the equator (RAAN), the knob at the orbit's
// northernmost point about the line of nodes (inclination), or the satellite along its
// orbit (mean anomaly). The math is in core/propagation/orbit-edit.ts.
//
// The group lives in the viewer's inertial group, so its local coordinates are render
// coordinates of ECI positions.
import {
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Ray,
  SphereGeometry,
  Vector3 as ThreeVector3,
} from "three";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { conicPoint, conicRadius, dragPlaneNormal, dragPlanePoint, handlePosition, meanFromTrue, type OrbitHandle, type OrbitShape } from "../../core/propagation/orbit-edit.ts";
import type { Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";

export const ORBIT_HANDLES: readonly OrbitHandle[] = ["periapsis", "apoapsis", "node", "inclination", "satellite"];
export const ORBIT_HANDLE_COLOR: Record<OrbitHandle, string> = {
  periapsis: "#ff8a3d", apoapsis: "#4aa8ff", node: "#3ee08a", inclination: "#e070ff", satellite: "#ffffff",
};
/** The element each handle sets: periapsis radius and argument, apoapsis radius, RAAN, inclination, true anomaly. */
export const ORBIT_HANDLE_SYMBOL: Record<OrbitHandle, string> = {
  periapsis: "ω rₚ", apoapsis: "rₐ", node: "Ω", inclination: "i", satellite: "ν",
};
const HANDLE_NAME: Record<OrbitHandle, string> = {
  periapsis: "Periapsis", apoapsis: "Apoapsis", node: "Ascending node", inclination: "Inclination", satellite: "Satellite",
};
const CONIC_SAMPLES = 256;
const WHITE = new Color("#ffffff");
const HANDLE_PIXELS = 6;
const HOVER_PIXELS = 8;
const DEG = 180 / Math.PI;

const km = (m: number): string => `${Math.round(m / 1000).toLocaleString("en-US")} km`;

export class OrbitHandles {
  readonly group = new Group();
  satelliteId: string | null = null;
  private shape: OrbitShape | null = null;
  private centreEci: Vector3 = [0, 0, 0];
  private bodyRadiusM = WGS84_SEMI_MAJOR_AXIS_M;
  private readonly conic: Line;
  private readonly guides: LineSegments;
  private readonly handles = new Map<OrbitHandle, Mesh>();
  private readonly conicMaterial = new LineBasicMaterial({ color: "#ffffff", transparent: true, opacity: 1 });
  private readonly guideMaterial = new LineDashedMaterial({ color: "#c0c0c0", transparent: true, opacity: 0.6, dashSize: 0.02, gapSize: 0.015, depthTest: false });

  constructor() {
    const conicGeometry = new BufferGeometry();
    conicGeometry.setAttribute("position", new Float32BufferAttribute(new Float32Array((CONIC_SAMPLES + 1) * 3), 3));
    this.conic = new Line(conicGeometry, this.conicMaterial);
    this.conic.frustumCulled = false;
    this.conic.renderOrder = 3;
    const guideGeometry = new BufferGeometry();
    guideGeometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(4 * 3), 3));
    this.guides = new LineSegments(guideGeometry, this.guideMaterial);
    this.guides.frustumCulled = false;
    this.guides.renderOrder = 3;
    const sphere = new SphereGeometry(1, 16, 12);
    for (const handle of ORBIT_HANDLES) {
      const mesh = new Mesh(sphere, new MeshBasicMaterial({ color: ORBIT_HANDLE_COLOR[handle], transparent: true, opacity: 0.9, depthTest: false }));
      mesh.userData.handle = handle;
      mesh.renderOrder = 5;
      mesh.frustumCulled = false;
      this.handles.set(handle, mesh);
      this.group.add(mesh);
    }
    this.group.add(this.conic, this.guides);
    this.group.visible = false;
  }

  get visible(): boolean { return this.group.visible; }
  get currentShape(): OrbitShape | null { return this.group.visible ? this.shape : null; }

  hide(): void {
    this.group.visible = false;
    this.satelliteId = null;
    this.shape = null;
  }

  /**
   * Draws the orbit and its handles. `pixelSize` gives the world size of one screen pixel at
   * a point in this group's local (render) coordinates.
   */
  update(satelliteId: string, shape: OrbitShape, centreEci: Vector3, bodyRadiusM: number, color: string, highlight: OrbitHandle | null, pixelSize: (local: ThreeVector3) => number): void {
    this.satelliteId = satelliteId;
    this.shape = shape;
    this.centreEci = centreEci;
    this.bodyRadiusM = bodyRadiusM;
    const local = (relative: Vector3): ThreeVector3 => new ThreeVector3(...toRenderCoordinates([relative[0] + centreEci[0], relative[1] + centreEci[1], relative[2] + centreEci[2]]));
    const positions = this.conic.geometry.getAttribute("position") as Float32BufferAttribute;
    for (let k = 0; k <= CONIC_SAMPLES; k++) {
      const p = local(conicPoint(shape, (k / CONIC_SAMPLES) * 2 * Math.PI));
      positions.setXYZ(k, p.x, p.y, p.z);
    }
    positions.needsUpdate = true;
    this.conic.geometry.computeBoundingSphere();
    // Lifted toward white so the orbit reads against the globe.
    this.conicMaterial.color.set(color).lerp(WHITE, 0.45);
    // Line of apsides and line of nodes, dashed through the body centre.
    const guide = this.guides.geometry.getAttribute("position") as Float32BufferAttribute;
    const ends = [handlePosition(shape, "periapsis"), handlePosition(shape, "apoapsis"), handlePosition(shape, "node"), conicPoint(shape, Math.PI - shape.argumentOfPeriapsisRad)];
    ends.forEach((end, k) => { const p = local(end); guide.setXYZ(k, p.x, p.y, p.z); });
    guide.needsUpdate = true;
    this.guides.computeLineDistances();
    const pixel = pixelSize(local([0, 0, 0]));
    this.guideMaterial.dashSize = 8 * pixel;
    this.guideMaterial.gapSize = 6 * pixel;
    for (const [handle, mesh] of this.handles) {
      const p = local(handlePosition(shape, handle));
      mesh.position.copy(p);
      mesh.scale.setScalar((handle === highlight ? HOVER_PIXELS : HANDLE_PIXELS) * pixelSize(p));
      (mesh.material as MeshBasicMaterial).opacity = handle === highlight ? 1 : 0.85;
    }
    this.group.visible = true;
  }

  /** The handle a world-space ray hits, if any. */
  pick(raycaster: { intersectObjects(objects: Mesh[], recursive: boolean): { object: { userData: { handle?: OrbitHandle } } }[] }): OrbitHandle | null {
    if (!this.group.visible) return null;
    this.group.updateMatrixWorld(true);
    // A little grace around each knob makes them easier to catch.
    const meshes = [...this.handles.values()];
    for (const mesh of meshes) mesh.scale.multiplyScalar(1.6);
    this.group.updateMatrixWorld(true);
    const hit = raycaster.intersectObjects(meshes, false)[0];
    for (const mesh of meshes) mesh.scale.multiplyScalar(1 / 1.6);
    this.group.updateMatrixWorld(true);
    return hit?.object.userData.handle ?? null;
  }

  /** Where a world-space ray meets a handle's drag plane: ECI metres relative to the body centre. */
  dragPoint(handle: OrbitHandle, ray: Ray, shape: OrbitShape): Vector3 | null {
    this.group.updateMatrixWorld(true);
    const toLocal = new Matrix4().copy(this.group.matrixWorld).invert();
    const localRay = ray.clone().applyMatrix4(toLocal);
    // Render (x, y, z) are ECI (x, z, −y) over the Earth radius.
    const eci = (v: ThreeVector3): Vector3 => [v.x * WGS84_SEMI_MAJOR_AXIS_M, -v.z * WGS84_SEMI_MAJOR_AXIS_M, v.y * WGS84_SEMI_MAJOR_AXIS_M];
    const o = eci(localRay.origin);
    const origin: Vector3 = [o[0] - this.centreEci[0], o[1] - this.centreEci[1], o[2] - this.centreEci[2]];
    // Edge-on drag planes fall back to a viewer-facing plane through the handle (see dragPlanePoint).
    return dragPlanePoint(origin, eci(localRay.direction), dragPlaneNormal(shape, handle), handlePosition(shape, handle));
  }

  /** A short readout for a handle: what it sets and its value now. */
  describe(handle: OrbitHandle, shape: OrbitShape): string {
    const altitude = (nu: number): string => km(conicRadius(shape, nu) - this.bodyRadiusM);
    switch (handle) {
      case "periapsis": return `${HANDLE_NAME[handle]} ${altitude(0)}\nω ${(shape.argumentOfPeriapsisRad * DEG).toFixed(1)}°  e ${shape.eccentricity.toFixed(4)}`;
      case "apoapsis": return `${HANDLE_NAME[handle]} ${altitude(Math.PI)}\na ${km(shape.semiMajorAxisM)}  e ${shape.eccentricity.toFixed(4)}`;
      case "node": return `${HANDLE_NAME[handle]}\nΩ ${(shape.raanRad * DEG).toFixed(2)}°`;
      case "inclination": return `${HANDLE_NAME[handle]}\ni ${(shape.inclinationRad * DEG).toFixed(2)}°`;
      case "satellite": return `${HANDLE_NAME[handle]}\nν ${(shape.trueAnomalyRad * DEG).toFixed(1)}°  M ${(((meanFromTrue(shape.trueAnomalyRad, shape.eccentricity) * DEG) % 360 + 360) % 360).toFixed(1)}°`;
    }
  }

  /** A handle's position in world space (for its label). */
  worldPosition(handle: OrbitHandle): ThreeVector3 | null {
    const mesh = this.handles.get(handle);
    if (!mesh || !this.group.visible) return null;
    this.group.updateMatrixWorld(true);
    return mesh.getWorldPosition(new ThreeVector3());
  }

  dispose(): void {
    this.conic.geometry.dispose();
    this.guides.geometry.dispose();
    this.conicMaterial.dispose();
    this.guideMaterial.dispose();
    const first = this.handles.values().next().value;
    first?.geometry.dispose();
    for (const mesh of this.handles.values()) (mesh.material as MeshBasicMaterial).dispose();
  }
}
