// True-scale outlines of satellites that carry a `shape` (src/core/spacecraft/vehicle-shape.ts). Far away
// they are far below a pixel and the marker stands in for them; in a close-up the marker gives
// way and the vehicle itself is drawn, nose along its motion, lit from behind the camera.
import {
  AmbientLight,
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  Mesh,
  MeshLambertMaterial,
  Quaternion,
  Shape,
  Vector2,
  Vector3 as ThreeVector3,
  type Camera,
  type Object3D,
} from "three";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { ecefToGeodetic } from "../../core/frames/geodesy.ts";
import type { Frame, SatelliteAsset, SatelliteSnapshot } from "../../core/types.ts";
import { vehicleShapeSpanM, type VehicleShape } from "../../core/spacecraft/vehicle-shape.ts";
import { toRenderCoordinates } from "./render-frame.ts";

const EARTH_ROTATION_RAD_S = 7.2921159e-5;
const UP = new ThreeVector3(0, 1, 0);
/** Below this speed (m/s) a velocity-pointing vehicle points straight up instead. */
const STILL_MPS = 1;

interface Drawn {
  readonly key: string;
  readonly object: Group;
  readonly materials: readonly MeshLambertMaterial[];
}

/** Geometry for a shape one unit long along +Y, centred on the origin. */
function shapeMeshes(shape: VehicleShape, color: Color): { group: Group; materials: MeshLambertMaterial[] } {
  const group = new Group();
  const materials: MeshLambertMaterial[] = [];
  const add = (geometry: BufferGeometry, tint = 1): void => {
    const material = new MeshLambertMaterial({ color: color.clone().multiplyScalar(tint) });
    materials.push(material);
    group.add(new Mesh(geometry, material));
  };
  const radius = shape.diameterM / shape.lengthM / 2;
  if (shape.kind === "box") add(new BoxGeometry(radius * 2, 1, radius * 2));
  else if (shape.kind === "cylinder") add(new CylinderGeometry(radius, radius, 1, 32));
  else {
    // Body and an ogive-ish nose cone about three diameters long, then four fins at the tail.
    const nose = Math.min(0.35, radius * 6);
    const profile = [new Vector2(0, -0.5), new Vector2(radius, -0.5), new Vector2(radius, 0.5 - nose)];
    for (let step = 1; step <= 8; step += 1) {
      const f = step / 8;
      profile.push(new Vector2(radius * Math.cos(f * Math.PI / 2), 0.5 - nose + nose * Math.sin(f * Math.PI / 2)));
    }
    add(new LatheGeometry(profile, 32));
    // Swept fins: a trapezoid with its trailing edge flush with the base.
    const finSpan = radius * 1.8;
    const rootChord = Math.min(0.1, radius * 7);
    const thickness = Math.max(radius * 0.1, 1e-4);
    const outline = new Shape([
      new Vector2(radius * 0.9, -0.5), new Vector2(radius + finSpan, -0.5),
      new Vector2(radius + finSpan, -0.5 + rootChord * 0.35), new Vector2(radius * 0.9, -0.5 + rootChord),
    ]);
    for (let fin = 0; fin < 4; fin += 1) {
      const geometry = new ExtrudeGeometry(outline, { depth: thickness, bevelEnabled: false });
      geometry.translate(0, 0, -thickness / 2);
      geometry.rotateY(fin * Math.PI / 2 + Math.PI / 4);
      add(geometry, 0.75);
    }
  }
  return { group, materials };
}

export class VehicleShapes {
  readonly group = new Group();
  private readonly drawn = new Map<string, Drawn>();
  private readonly light = new DirectionalLight(0xffffff, 2.2);
  private readonly ambient = new AmbientLight(0xffffff, 0.9);
  private readonly direction = new ThreeVector3();
  private readonly position = new ThreeVector3();
  private readonly rotation = new Quaternion();
  private readonly up = new ThreeVector3();

  /** Lights belong to the scene, not the rotating world group; only these meshes use them. */
  attachLights(scene: Object3D): void {
    scene.add(this.light, this.ambient);
  }

  /**
   * Places every shaped satellite. `pixelSize(position)` gives the world size of one pixel at a
   * render position. Returns the ids drawn large enough to replace their markers.
   */
  update(satellites: readonly SatelliteSnapshot[], assets: ReadonlyMap<string, SatelliteAsset>, frame: Frame, camera: Camera, target: ThreeVector3, pixelSize: (position: ThreeVector3) => number, visible: boolean): Set<string> {
    const shown = new Set<string>();
    const seen = new Set<string>();
    for (const satellite of visible ? satellites : []) {
      const shape = assets.get(satellite.id)?.shape;
      if (!shape) continue;
      seen.add(satellite.id);
      const color = new Color(shape.color ?? assets.get(satellite.id)!.color);
      const key = `${shape.kind}:${shape.lengthM}:${shape.diameterM}:${color.getHexString()}`;
      let drawn = this.drawn.get(satellite.id);
      if (drawn?.key !== key) {
        if (drawn) this.remove(drawn);
        const { group, materials } = shapeMeshes(shape, color);
        drawn = { key, object: group, materials };
        this.drawn.set(satellite.id, drawn);
        this.group.add(group);
      }
      const state = frame === "ECI" ? satellite.eci : satellite.ecef;
      this.position.set(...toRenderCoordinates(state.positionM));
      // Velocity relative to the ground, in the displayed frame.
      let [vx, vy, vz] = state.velocityMps;
      if (frame === "ECI") {
        const [x, y] = state.positionM;
        vx += EARTH_ROTATION_RAD_S * y;
        vy -= EARTH_ROTATION_RAD_S * x;
      }
      const speed = Math.hypot(vx, vy, vz);
      if ((shape.axis ?? "velocity") === "velocity" && speed > STILL_MPS) this.direction.set(...toRenderCoordinates([vx, vy, vz])).normalize();
      else this.direction.copy(this.position).normalize();
      drawn.object.quaternion.copy(this.rotation.setFromUnitVectors(UP, this.direction));
      drawn.object.position.copy(this.position);
      // Resting on the ground (a rocket on its pad), the trajectory point is at the surface: stand
      // the vehicle on it rather than half buried.
      const heightM = ecefToGeodetic(satellite.ecef.positionM).heightM;
      const halfM = vehicleShapeSpanM(shape) / 2;
      if (heightM < halfM) drawn.object.position.addScaledVector(this.up.copy(this.position).normalize(), (halfM - Math.max(0, heightM)) / WGS84_SEMI_MAJOR_AXIS_M);
      drawn.object.scale.setScalar(shape.lengthM / WGS84_SEMI_MAJOR_AXIS_M);
      drawn.object.visible = true;
      if (vehicleShapeSpanM(shape) / WGS84_SEMI_MAJOR_AXIS_M > 8 * pixelSize(this.position)) shown.add(satellite.id);
    }
    for (const [id, drawn] of this.drawn) if (!seen.has(id)) { this.remove(drawn); this.drawn.delete(id); }
    // A headlight from just above and behind the camera.
    this.light.position.copy(camera.position).sub(target).addScaledVector(camera.up, camera.position.distanceTo(target) * 0.6);
    this.light.target.position.set(0, 0, 0);
    return shown;
  }

  private remove(drawn: Drawn): void {
    this.group.remove(drawn.object);
    drawn.object.traverse(child => { if (child instanceof Mesh) child.geometry.dispose(); });
    for (const material of drawn.materials) material.dispose();
  }

  dispose(): void {
    for (const drawn of this.drawn.values()) this.remove(drawn);
    this.drawn.clear();
    this.light.removeFromParent();
    this.ambient.removeFromParent();
  }
}
