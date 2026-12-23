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
  InstancedMesh,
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
import { conicPoint, conicRadius, orbitAxes, dragPlaneNormal, dragPlanePoint, handlePosition, meanFromTrue, type OrbitHandle, type OrbitShape } from "../../core/propagation/orbit-edit.ts";
import type { Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";
import { type CurveRun, type CurveSource, SmoothDetail, finiteTangents, hermiteSag } from "./smooth-lines.ts";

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
/** The marks a constellation's handle puts on the orbits it moves along with this one. */
const KIN_PIXELS = 3;
/** Most other orbits drawn, and most members marked. */
export const MAX_KIN_ORBITS = 72, MAX_KIN_MEMBERS = 400;
/** Below this eccentricity a member's periapsis is not a place worth marking: it follows the handles' own. */
const ROUND_ECCENTRICITY = 0.005;
const DEG = 180 / Math.PI;

/**
 * The pixel size the dashes are cut to. Following the camera exactly would rescale every dash on
 * every frame, and they would crawl along the line; it steps by doubling instead, and only once
 * the view has zoomed well past the last step.
 */
export function steadyDashPixel(previous: number, pixel: number): number {
  if (!(pixel > 0)) return previous;
  return previous > 0 && pixel < previous * 1.6 && pixel > previous / 1.6 ? previous : 2 ** Math.round(Math.log2(pixel));
}

/** The different orbits among a constellation's members, less the one that carries the handles. */
export function distinctOrbits(own: OrbitShape, members: readonly OrbitShape[]): OrbitShape[] {
  const kept: { shape: OrbitShape; W: Vector3; P: Vector3 }[] = [];
  const entry = (shape: OrbitShape) => { const { W, P } = orbitAxes(shape), e = shape.eccentricity; return { shape, W, P: [P[0] * e, P[1] * e, P[2] * e] as Vector3 }; };
  const apart = (a: Vector3, b: Vector3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const first = entry(own);
  for (const member of members) {
    // A round orbit's periapsis is where the display puts it, so it is marked where the handles have theirs.
    const next = entry(member.eccentricity < ROUND_ECCENTRICITY ? { ...member, argumentOfPeriapsisRad: own.argumentOfPeriapsisRad } : member);
    const same = (other: typeof first): boolean => apart(other.W, next.W) < 0.01 && apart(other.P, next.P) < 0.01 && Math.abs(other.shape.semiMajorAxisM - next.shape.semiMajorAxisM) < 0.005 * next.shape.semiMajorAxisM;
    if (same(first) || kept.some(same)) continue;
    kept.push(next);
    if (kept.length === MAX_KIN_ORBITS) break;
  }
  return kept.map(item => item.shape);
}

const km = (m: number): string => `${Math.round(m / 1000).toLocaleString("en-US")} km`;

export class OrbitHandles {
  readonly group = new Group();
  satelliteId: string | null = null;
  private shape: OrbitShape | null = null;
  private centreEci: Vector3 = [0, 0, 0];
  private bodyRadiusM = WGS84_SEMI_MAJOR_AXIS_M;
  /** The orbit as segments, each a smooth curve: a detail line redraws those near the camera. */
  private readonly conic: LineSegments;
  readonly conicDetail: SmoothDetail;
  private conicRun: CurveRun | null = null;
  readonly conicSource: CurveSource = (_camera, _kOverTolerance, emit) => { if (this.conicRun) emit(this.conicRun, 0, CONIC_SAMPLES); };
  private readonly guides: LineSegments;
  private readonly handles = new Map<OrbitHandle, Mesh>();
  private readonly conicMaterial = new LineBasicMaterial({ color: "#ffffff", transparent: true, opacity: 1, depthWrite: false });
  private readonly guideMaterial = new LineDashedMaterial({ color: "#c0c0c0", transparent: true, opacity: 0.6, dashSize: 0.02, gapSize: 0.015, depthTest: false, depthWrite: false });
  private guidePixel = 0;
  /** A constellation's other orbits, and a mark on each at the place the pointed-at handle sets. */
  private readonly kin: LineSegments;
  readonly kinDetail: SmoothDetail;
  private kinRuns: CurveRun[] = [];
  readonly kinSource: CurveSource = (_camera, _kOverTolerance, emit) => { for (const run of this.kinRuns) emit(run, 0, CONIC_SAMPLES); };
  private readonly kinMaterial = new LineBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.3, depthWrite: false });
  private readonly marks: InstancedMesh;

  constructor() {
    const conicGeometry = new BufferGeometry();
    conicGeometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(CONIC_SAMPLES * 2 * 3), 3));
    conicGeometry.setAttribute("smoothSag", new Float32BufferAttribute(new Float32Array(CONIC_SAMPLES * 2), 1));
    this.conic = new LineSegments(conicGeometry, this.conicMaterial);
    this.conic.frustumCulled = false;
    this.conic.renderOrder = 3;
    this.kin = new LineSegments(new BufferGeometry(), this.kinMaterial);
    this.kin.frustumCulled = false;
    this.kin.renderOrder = 3;
    this.kin.visible = false;
    const guideGeometry = new BufferGeometry();
    guideGeometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(8 * 3), 3));
    guideGeometry.setAttribute("lineDistance", new Float32BufferAttribute(new Float32Array(8), 1));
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
    this.marks = new InstancedMesh(sphere, new MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false }), MAX_KIN_MEMBERS);
    this.marks.frustumCulled = false;
    this.marks.renderOrder = 4;
    this.marks.count = 0;
    this.group.add(this.conic, this.guides, this.kin, this.marks);
    this.conicDetail = new SmoothDetail(this.conic);
    this.kinDetail = new SmoothDetail(this.kin);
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
    const sags = this.conic.geometry.getAttribute("smoothSag") as Float32BufferAttribute;
    this.conicRun = this.fillConic(shape, local, positions, sags, 0);
    positions.needsUpdate = true;
    sags.needsUpdate = true;
    this.conic.geometry.computeBoundingSphere();
    // Lifted toward white so the orbit reads against the globe.
    this.conicMaterial.color.set(color).lerp(WHITE, 0.45);
    // Line of apsides and line of nodes, dashed through the body centre.
    const guide = this.guides.geometry.getAttribute("position") as Float32BufferAttribute;
    const ends = [handlePosition(shape, "periapsis"), handlePosition(shape, "apoapsis"), handlePosition(shape, "node"), conicPoint(shape, Math.PI - shape.argumentOfPeriapsisRad)];
    // Each half starts at the centre and measures its dashes from there, so they stay put while
    // the ends move with the orbit.
    const distances = this.guides.geometry.getAttribute("lineDistance") as Float32BufferAttribute;
    const middle = local([0, 0, 0]);
    ends.forEach((end, k) => {
      const p = local(end);
      guide.setXYZ(2 * k, middle.x, middle.y, middle.z);
      guide.setXYZ(2 * k + 1, p.x, p.y, p.z);
      distances.setX(2 * k + 1, p.distanceTo(middle));
    });
    guide.needsUpdate = true;
    distances.needsUpdate = true;
    const pixel = this.guidePixel = steadyDashPixel(this.guidePixel, pixelSize(middle));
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

  /** Writes one orbit into a segment buffer from vertex `first`, and gives its smooth curve. */
  private fillConic(shape: OrbitShape, local: (relative: Vector3) => ThreeVector3, positions: Float32BufferAttribute, sags: Float32BufferAttribute, first: number): CurveRun {
    const points = new Float64Array((CONIC_SAMPLES + 1) * 3), params = new Float64Array(CONIC_SAMPLES + 1);
    for (let k = 0; k <= CONIC_SAMPLES; k++) {
      params[k] = (k / CONIC_SAMPLES) * 2 * Math.PI;
      const p = local(conicPoint(shape, params[k]!));
      points[3 * k] = p.x; points[3 * k + 1] = p.y; points[3 * k + 2] = p.z;
    }
    // Tangents through the neighbours, round the closed orbit.
    const tangents = finiteTangents(points, params, true);
    for (let k = 0; k < CONIC_SAMPLES; k++) {
      const a = 3 * k, b = a + 3, at = first + 2 * k;
      positions.setXYZ(at, points[a]!, points[a + 1]!, points[a + 2]!);
      positions.setXYZ(at + 1, points[b]!, points[b + 1]!, points[b + 2]!);
      const sag = hermiteSag([tangents[a]!, tangents[a + 1]!, tangents[a + 2]!], [tangents[b]!, tangents[b + 1]!, tangents[b + 2]!], params[k + 1]! - params[k]!);
      sags.setX(at, sag); sags.setX(at + 1, sag);
    }
    return { points, params, tangents, colorVertex: -1 };
  }

  /**
   * Shows what a constellation's handle moves: the members' other orbits as faint rings and,
   * while a handle is pointed at or dragged, a mark on each ring where that handle would be.
   * Call after `update`; an empty list shows nothing.
   */
  updateKin(members: readonly OrbitShape[], color: string, highlight: OrbitHandle | null, pixelSize: (local: ThreeVector3) => number): void {
    const shape = this.shape;
    if (!shape || members.length === 0) { this.kin.visible = false; this.kinRuns = []; this.marks.count = 0; return; }
    const centre = this.centreEci, local = (relative: Vector3): ThreeVector3 => new ThreeVector3(...toRenderCoordinates([relative[0] + centre[0], relative[1] + centre[1], relative[2] + centre[2]]));
    const orbits = distinctOrbits(shape, members), vertices = orbits.length * CONIC_SAMPLES * 2, geometry = this.kin.geometry;
    if ((geometry.getAttribute("position")?.count ?? 0) < vertices) {
      geometry.dispose();
      geometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(vertices * 3), 3));
      geometry.setAttribute("smoothSag", new Float32BufferAttribute(new Float32Array(vertices), 1));
    }
    if (vertices > 0) {
      const positions = geometry.getAttribute("position") as Float32BufferAttribute, sags = geometry.getAttribute("smoothSag") as Float32BufferAttribute;
      this.kinRuns = orbits.map((orbit, k) => this.fillConic(orbit, local, positions, sags, k * CONIC_SAMPLES * 2));
      positions.needsUpdate = true;
      sags.needsUpdate = true;
    } else this.kinRuns = [];
    geometry.setDrawRange(0, vertices);
    this.kin.visible = vertices > 0;
    this.kinMaterial.color.set(highlight ? ORBIT_HANDLE_COLOR[highlight] : color);
    this.kinMaterial.opacity = highlight ? 0.5 : 0.28;
    // The satellite handle moves each member along its orbit, so it marks them all.
    const marked = !highlight ? [] : (highlight === "satellite" ? members.slice(0, MAX_KIN_MEMBERS) : orbits);
    const matrix = new Matrix4();
    marked.forEach((orbit, k) => {
      const p = local(handlePosition(orbit, highlight!)), size = KIN_PIXELS * pixelSize(p);
      this.marks.setMatrixAt(k, matrix.makeScale(size, size, size).setPosition(p));
    });
    this.marks.count = marked.length;
    this.marks.instanceMatrix.needsUpdate = true;
    if (highlight) (this.marks.material as MeshBasicMaterial).color.set(ORBIT_HANDLE_COLOR[highlight]);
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
      case "periapsis": return `${HANDLE_NAME[handle]} ${altitude(0)}  ω ${(shape.argumentOfPeriapsisRad * DEG).toFixed(1)}°  e ${shape.eccentricity.toFixed(3)}`;
      case "apoapsis": return `${HANDLE_NAME[handle]} ${altitude(Math.PI)}  e ${shape.eccentricity.toFixed(3)}`;
      case "node": return `${HANDLE_NAME[handle]} ${(shape.raanRad * DEG).toFixed(1)}°`;
      case "inclination": return `${HANDLE_NAME[handle]} ${(shape.inclinationRad * DEG).toFixed(1)}°`;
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
    this.kin.geometry.dispose();
    this.kinDetail.dispose();
    this.kinMaterial.dispose();
    (this.marks.material as MeshBasicMaterial).dispose();
    this.marks.dispose();
    this.conic.geometry.dispose();
    this.conicDetail.dispose();
    this.guides.geometry.dispose();
    this.conicMaterial.dispose();
    this.guideMaterial.dispose();
    const first = this.handles.values().next().value;
    first?.geometry.dispose();
    for (const mesh of this.handles.values()) (mesh.material as MeshBasicMaterial).dispose();
  }
}
