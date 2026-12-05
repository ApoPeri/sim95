// Selected-satellite spacecraft model (bus, solar array wings, radiators, body
// triad) and the azimuth/elevation ring gizmo that sets the attitude offset.
//
// Rings follow a two-axis gimbal: the azimuth ring lies in the profile frame's XY
// plane (rotation about profile +Z), the elevation ring in the azimuth-rotated XZ
// plane (rotation about the rotated +Y). Positive elevation tips +X toward −Z.
import {
  BackSide,
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  FrontSide,
  Group,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Plane,
  Ray,
  SphereGeometry,
  TorusGeometry,
  Vector3 as ThreeVector3,
  DoubleSide,
} from "three";
import { bodyAxesEci, type AttitudeCentre, type BodyAxes } from "../../core/spacecraft/attitude.ts";
import { busEnvironment } from "../../core/spacecraft/bus.ts";
import { eciVectorToEcef } from "../../core/frames/frames.ts";
import type { AttitudeOffset, CartesianState, Frame, SatelliteBus, Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";

export type RingKind = "azimuth" | "elevation";

const WING_LENGTH = 2.5;
const WING_WIDTH = 1.0;
const WING_GAP = 0.25;
const AZ_RING_RADIUS = 4.1;
const EL_RING_RADIUS = 3.7;
const SPAN_UNITS = 2 * AZ_RING_RADIUS;
const MAX_SPAN_PIXELS = 220;
const MAX_SPAN_WORLD = 0.3;

function direction(vector: Vector3): ThreeVector3 {
  const [x, y, z] = toRenderCoordinates(vector);
  return new ThreeVector3(x, y, z).normalize();
}

function perpendicular(n: Vector3): Vector3 {
  const axis: Vector3 = Math.abs(n[1]) < 0.9 * Math.hypot(...n) ? [0, 1, 0] : [1, 0, 0];
  const d = (axis[0] * n[0] + axis[1] * n[1] + axis[2] * n[2]) / (n[0] ** 2 + n[1] ** 2 + n[2] ** 2);
  return [axis[0] - d * n[0], axis[1] - d * n[1], axis[2] - d * n[2]];
}

function unit(v: Vector3): Vector3 { const l = Math.hypot(...v); return [v[0] / l, v[1] / l, v[2] / l]; }
function crossV(a: Vector3, b: Vector3): Vector3 { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

// A matrix whose columns are body-frame vectors a, b, c (as Three vectors), at `at`.
function bodyBasis(a: Vector3, b: Vector3, c: Vector3, at: Vector3 = [0, 0, 0]): Matrix4 {
  return new Matrix4().set(
    a[0], b[0], c[0], at[0],
    a[1], b[1], c[1], at[1],
    a[2], b[2], c[2], at[2],
    0, 0, 0, 1,
  );
}

export class SpacecraftModel {
  readonly group = new Group();
  /** Body-frame content: bus, wings, radiators and triad, oriented by the full attitude. */
  private readonly body = new Group();
  /** Rings, oriented by the profile frame (before the offset). */
  private readonly gimbal = new Group();
  private readonly azimuthPivot = new Group();
  private readonly azimuthRing: Mesh;
  private readonly elevationRing: Mesh;
  private readonly azimuthPick: Mesh;
  private readonly elevationPick: Mesh;
  private readonly azimuthKnob: Mesh;
  private readonly elevationKnob: Mesh;
  private readonly wings = new Group();
  private readonly radiators = new Group();
  private readonly cellMaterial = new MeshBasicMaterial({ color: "#1d3f8f", side: FrontSide });
  private readonly backMaterial = new MeshBasicMaterial({ color: "#9a9a9a", side: BackSide });
  private readonly radiatorMaterial = new MeshBasicMaterial({ color: "#f2f2f2", side: DoubleSide });
  private readonly azimuthMaterial = new MeshBasicMaterial({ color: "#ffb000", transparent: true, opacity: 0.85, depthTest: false });
  private readonly elevationMaterial = new MeshBasicMaterial({ color: "#00c8ff", transparent: true, opacity: 0.85, depthTest: false });
  private wingKey = "";
  private radiatorKey = "";
  /** World-space radius of the whole model, for the camera near plane. */
  worldRadius = 0;
  satelliteId: string | null = null;

  constructor() {
    const bus = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: "#c9a227" }));
    const edges = new LineSegments(new BufferGeometry().setFromPoints(boxEdges()), new LineBasicMaterial({ color: "#5a4500" }));
    const triad = new BufferGeometry();
    triad.setAttribute("position", new Float32BufferAttribute([0, 0, 0, 1.8, 0, 0, 0, 0, 0, 0, 1.8, 0, 0, 0, 0, 0, 0, 1.8], 3));
    triad.setAttribute("color", new Float32BufferAttribute([1, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 1, 0.2, 0.2, 1, 0.2, 0.3, 0.5, 1, 0.3, 0.5, 1], 3));
    const axes = new LineSegments(triad, new LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    axes.renderOrder = 2;
    this.body.add(bus, edges, axes, this.wings, this.radiators);

    const ring = (radius: number, material: MeshBasicMaterial): Mesh => {
      const mesh = new Mesh(new TorusGeometry(radius, 0.05, 6, 96), material);
      mesh.renderOrder = 3;
      return mesh;
    };
    const pick = (radius: number): Mesh => new Mesh(new TorusGeometry(radius, 0.45, 6, 48), new MeshBasicMaterial({ visible: false }));
    // Torus geometry lies in its XY plane: right for the azimuth ring (about Z).
    this.azimuthRing = ring(AZ_RING_RADIUS, this.azimuthMaterial);
    this.azimuthPick = pick(AZ_RING_RADIUS);
    this.azimuthKnob = new Mesh(new SphereGeometry(0.28, 12, 8), this.azimuthMaterial);
    this.azimuthKnob.renderOrder = 3;
    // Elevation ring in the XZ plane (about Y).
    this.elevationRing = ring(EL_RING_RADIUS, this.elevationMaterial);
    this.elevationPick = pick(EL_RING_RADIUS);
    for (const mesh of [this.elevationRing, this.elevationPick]) mesh.rotation.x = Math.PI / 2;
    this.elevationKnob = new Mesh(new SphereGeometry(0.28, 12, 8), this.elevationMaterial);
    this.elevationKnob.renderOrder = 3;
    this.azimuthPivot.add(this.elevationRing, this.elevationPick, this.elevationKnob);
    this.gimbal.add(this.azimuthRing, this.azimuthPick, this.azimuthKnob, this.azimuthPivot);
    this.group.add(this.body, this.gimbal);
    this.group.visible = false;
    for (const object of [this.azimuthPick, this.elevationPick]) object.userData.ring = object === this.azimuthPick ? "azimuth" : "elevation";
  }

  hide(): void { this.group.visible = false; this.satelliteId = null; }

  private rebuildWings(bus: SatelliteBus): void {
    const key = JSON.stringify(bus.solarArrays.map(array => [array.axisBody, array.normalBody, array.tracking]));
    if (key === this.wingKey) return;
    this.wingKey = key;
    this.wings.clear();
    const plane = new PlaneGeometry(WING_LENGTH, WING_WIDTH);
    for (let index = 0; index < bus.solarArrays.length; index += 1) {
      const wing = new Group();
      wing.add(new Mesh(plane, this.cellMaterial), new Mesh(plane, this.backMaterial));
      const boom = new LineSegments(new BufferGeometry().setFromPoints([new ThreeVector3(-WING_LENGTH / 2 - WING_GAP, 0, 0), new ThreeVector3(-WING_LENGTH / 2, 0, 0)]), new LineBasicMaterial({ color: "#808080" }));
      wing.add(boom);
      wing.matrixAutoUpdate = false;
      this.wings.add(wing);
    }
  }

  private rebuildRadiators(bus: SatelliteBus): void {
    const key = JSON.stringify(bus.radiators.map(radiator => radiator.normalBody));
    if (key === this.radiatorKey) return;
    this.radiatorKey = key;
    this.radiators.clear();
    const plate = new PlaneGeometry(0.8, 0.8);
    for (const radiator of bus.radiators) {
      const n = unit(radiator.normalBody);
      const d = unit(perpendicular(n));
      const mesh = new Mesh(plate, this.radiatorMaterial);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(bodyBasis(d, crossV(n, d), n, [n[0] * 0.505, n[1] * 0.505, n[2] * 0.505]));
      this.radiators.add(mesh);
    }
  }

  update(
    satelliteId: string, bus: SatelliteBus, state: CartesianState<"ECI">, offset: AttitudeOffset | undefined,
    frame: Frame, center: ThreeVector3, pixelWorld: number, highlight: RingKind | null, showRings = true, attitudeCentre?: AttitudeCentre,
  ): void {
    this.gimbal.visible = showRings;
    const effective: SatelliteBus = offset ? { ...bus, attitudeOffset: offset } : (({ attitudeOffset: _o, ...rest }) => rest)(bus);
    // Attitude about the body the satellite orbits (the Moon for a lunar satellite).
    const environment = busEnvironment(effective, state, attitudeCentre);
    const profile = bodyAxesEci(bus.attitude, state, attitudeCentre);
    const toFrame = (v: Vector3): ThreeVector3 => direction(frame === "ECEF" ? eciVectorToEcef(v, state.timeUnixS) : v);
    const orient = (axes: BodyAxes, target: Group): void => {
      const x = toFrame(axes.x), y = toFrame(axes.y), z = toFrame(axes.z);
      target.matrix.makeBasis(x, y, z);
      target.matrixAutoUpdate = false;
    };
    orient(environment.axes, this.body);
    orient(profile, this.gimbal);
    const azimuth = offset?.azimuthRad ?? 0;
    const elevation = offset?.elevationRad ?? 0;
    this.azimuthPivot.rotation.set(0, 0, azimuth);
    this.azimuthKnob.position.set(AZ_RING_RADIUS * Math.cos(azimuth), AZ_RING_RADIUS * Math.sin(azimuth), 0);
    this.elevationKnob.position.set(EL_RING_RADIUS * Math.cos(elevation), 0, -EL_RING_RADIUS * Math.sin(elevation));

    this.rebuildWings(bus);
    this.rebuildRadiators(bus);
    bus.solarArrays.forEach((array, index) => {
      const wing = this.wings.children[index];
      if (!wing) return;
      const n = unit(environment.arrays[index]!.normalBody);
      const along = unit(array.axisBody ?? perpendicular(n));
      const reach = 0.5 + WING_GAP + WING_LENGTH / 2;
      wing.matrix.copy(bodyBasis(along, crossV(n, along), n, [along[0] * reach, along[1] * reach, along[2] * reach]));
    });

    const scale = Math.min(MAX_SPAN_PIXELS * pixelWorld, MAX_SPAN_WORLD) / SPAN_UNITS;
    this.group.position.copy(center);
    this.group.scale.setScalar(scale);
    this.worldRadius = (showRings ? AZ_RING_RADIUS + 0.5 : 1) * scale;
    this.azimuthMaterial.opacity = highlight === "azimuth" ? 1 : 0.75;
    this.elevationMaterial.opacity = highlight === "elevation" ? 1 : 0.75;
    this.satelliteId = satelliteId;
    this.group.visible = true;
  }

  get ringsVisible(): boolean { return this.gimbal.visible; }

  /** The ring a world-space ray hits first, if any. */
  pickRing(raycaster: { intersectObjects(objects: Mesh[], recursive: boolean): { object: { userData: { ring?: RingKind } } }[] }): RingKind | null {
    if (!this.group.visible || !this.gimbal.visible) return null;
    this.group.updateMatrixWorld(true);
    const hit = raycaster.intersectObjects([this.azimuthPick, this.elevationPick], false)[0];
    return hit?.object.userData.ring ?? null;
  }

  /**
   * The gimbal angle a ray points at on a ring's plane, in radians, or null when the
   * ray is too close to edge-on for a stable answer.
   */
  ringAngle(ring: RingKind, ray: Ray, azimuthRad: number): number | null {
    this.group.updateMatrixWorld(true);
    const basis = new Matrix4().extractRotation(this.gimbal.matrixWorld);
    const x = new ThreeVector3(1, 0, 0).applyMatrix4(basis).normalize();
    const y = new ThreeVector3(0, 1, 0).applyMatrix4(basis).normalize();
    const z = new ThreeVector3(0, 0, 1).applyMatrix4(basis).normalize();
    let u: ThreeVector3, v: ThreeVector3, normal: ThreeVector3;
    if (ring === "azimuth") { u = x; v = y; normal = z; }
    else {
      // Azimuth-rotated frame: X' = cos·X + sin·Y, Y' = −sin·X + cos·Y, Z' = Z.
      const xr = x.clone().multiplyScalar(Math.cos(azimuthRad)).addScaledVector(y, Math.sin(azimuthRad));
      const yr = y.clone().multiplyScalar(Math.cos(azimuthRad)).addScaledVector(x, -Math.sin(azimuthRad));
      u = xr; v = z.clone().negate(); normal = yr;
    }
    if (Math.abs(ray.direction.dot(normal)) < 0.04) return null;
    const point = ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normal, this.group.position), new ThreeVector3());
    if (!point) return null;
    point.sub(this.group.position);
    return Math.atan2(point.dot(v), point.dot(u));
  }
}

function boxEdges(): ThreeVector3[] {
  const points: ThreeVector3[] = [];
  const h = 0.5;
  const corners = [-h, h];
  for (const a of corners) for (const b of corners) {
    points.push(new ThreeVector3(-h, a, b), new ThreeVector3(h, a, b));
    points.push(new ThreeVector3(a, -h, b), new ThreeVector3(a, h, b));
    points.push(new ThreeVector3(a, b, -h), new ThreeVector3(a, b, h));
  }
  return points;
}
