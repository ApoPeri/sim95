// 3D maneuver overlay for one satellite's plan, in the inertial frame, drawn in the same
// instrument style as the sensor cones and name labels: a hollow diamond at each burn point
// with a thin Δv vector, the transfer arc (or low-thrust spiral) as a 1 px line whose flown
// part dims, a dashed ring for the orbit each maneuver produces, a translucent thrust cone
// while a burn fires, and monospace readouts with a T-minus countdown for the next burns.
// Built once per plan; per-frame work only restyles materials and moves labels.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  DoubleSide,
  Group,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  Points,
  PointsMaterial,
  Quaternion,
  Vector3 as ThreeVector3,
  type Camera,
  type Material,
  type Texture,
} from "three";
import type { Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";

export interface ManeuverSceneBurn {
  readonly key: string;
  readonly name: string;
  readonly timeUnixS: number;
  readonly positionM: Vector3;
  /** Unit Δv direction in ECI. */
  readonly directionEci: Vector3;
  readonly magnitudeMps: number;
  readonly color: string;
}

export interface ManeuverSceneArc {
  readonly pointsM: readonly Vector3[];
  readonly timesUnixS: readonly number[];
  readonly color: string;
  /** Per segment (points − 1): whether the thruster fires there. Coasts are drawn greyed. */
  readonly thrusting?: readonly boolean[];
}

/** A low-thrust spiral's coasting segments, in neutral grey so the thrust arcs stand out. */
const COAST_GREY = new Color("#6c6f78");

export interface ManeuverSceneOrbit {
  readonly pointsM: readonly Vector3[];
  readonly color: string;
  /** The orbit holds from this time (the end of the maneuver that produced it). */
  readonly fromUnixS: number;
  readonly untilUnixS: number;
}

export interface ManeuverScenePlan {
  readonly satelliteId: string;
  readonly burns: readonly ManeuverSceneBurn[];
  readonly arcs: readonly ManeuverSceneArc[];
  readonly orbits: readonly ManeuverSceneOrbit[];
}

const FIRE_BEFORE_S = 30;
const FIRE_AFTER_S = 90;
const UP = new ThreeVector3(0, 1, 0);
// Thrust cone: half-angle and length in Earth radii, drawn like a sensor volume.
const CONE_HALF_ANGLE_RAD = 12 * Math.PI / 180;
const CONE_LENGTH = 0.16;

// A hollow diamond with a dark keyline; the material colour tints the white stroke.
function diamondTexture(): Texture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const g = canvas.getContext("2d");
  if (!g) return null;
  const path = (): void => { g.beginPath(); g.moveTo(16, 5); g.lineTo(27, 16); g.lineTo(16, 27); g.lineTo(5, 16); g.closePath(); };
  g.lineJoin = "miter";
  g.strokeStyle = "rgba(0,0,0,0.75)"; g.lineWidth = 4; path(); g.stroke();
  g.strokeStyle = "#fff"; g.lineWidth = 2; path(); g.stroke();
  g.fillStyle = "#fff"; g.fillRect(15, 15, 2, 2);
  const texture = new CanvasTexture(canvas);
  texture.magFilter = texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function render(point: Vector3): ThreeVector3 {
  return new ThreeVector3(...toRenderCoordinates(point));
}

function countdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  const hms = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return d ? `${d}d ${hms}` : hms;
}

interface BurnVisual {
  readonly burn: ManeuverSceneBurn;
  readonly vector: LineSegments<BufferGeometry, LineBasicMaterial>;
  readonly marker: Points<BufferGeometry, PointsMaterial>;
  readonly cone: Group;
  readonly coneFill: MeshBasicMaterial;
  readonly coneEdge: LineBasicMaterial;
  readonly label: HTMLSpanElement;
  readonly anchor: ThreeVector3;
}

interface ArcVisual {
  readonly arc: ManeuverSceneArc;
  readonly bright: LineSegments<BufferGeometry, LineBasicMaterial>;
  split: number;
}

export class ManeuverOverlay {
  readonly group = new Group();
  private readonly texture = diamondTexture();
  private burns: BurnVisual[] = [];
  private arcs: ArcVisual[] = [];
  private orbits: { orbit: ManeuverSceneOrbit; line: Line<BufferGeometry, LineDashedMaterial> }[] = [];
  private readonly world = new ThreeVector3();
  private readonly projected = new ThreeVector3();
  private readonly toCamera = new ThreeVector3();
  private readonly container: HTMLElement;

  constructor(container: HTMLElement) {
    this.container = container;
    this.group.renderOrder = 3;
  }

  setPlan(plan: ManeuverScenePlan | null): void {
    this.clear();
    if (!plan) return;
    // Resulting orbits: dashed rings.
    for (const orbit of plan.orbits) {
      if (orbit.pointsM.length < 3) continue;
      const positions = new Float32Array(orbit.pointsM.length * 3);
      orbit.pointsM.forEach((p, k) => positions.set(toRenderCoordinates(p), k * 3));
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(positions, 3));
      const line = new Line(geometry, new LineDashedMaterial({ color: orbit.color, dashSize: 0.04, gapSize: 0.04, transparent: true, opacity: 0.5, depthWrite: false }));
      line.computeLineDistances();
      line.frustumCulled = false;
      this.group.add(line);
      this.orbits.push({ orbit, line });
    }
    // Transfer arcs / low-thrust spirals: the full path dim, the not-yet-flown part drawn
    // over it at full strength by moving the second line's draw range.
    for (const arc of plan.arcs) {
      if (arc.pointsM.length < 2) continue;
      const positions = new Float32Array((arc.pointsM.length - 1) * 6);
      for (let k = 1; k < arc.pointsM.length; k += 1) {
        positions.set(toRenderCoordinates(arc.pointsM[k - 1]!), (k - 1) * 6);
        positions.set(toRenderCoordinates(arc.pointsM[k]!), (k - 1) * 6 + 3);
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(positions, 3));
      const thrusting = arc.thrusting?.length === arc.pointsM.length - 1 ? arc.thrusting : null;
      if (thrusting) {
        const thrust = new Color(arc.color);
        const coast = COAST_GREY;
        const colors = new Float32Array(positions.length);
        thrusting.forEach((on, k) => {
          const c = on ? thrust : coast;
          colors.set([c.r, c.g, c.b, c.r, c.g, c.b], k * 6);
        });
        geometry.setAttribute("color", new BufferAttribute(colors, 3));
      }
      const tint = thrusting ? "#ffffff" : arc.color;
      const dim = new LineSegments(geometry, new LineBasicMaterial({ color: tint, vertexColors: !!thrusting, transparent: true, opacity: 0.28, depthWrite: false }));
      const bright = new LineSegments(geometry, new LineBasicMaterial({ color: tint, vertexColors: !!thrusting, transparent: true, opacity: 0.95, depthWrite: false }));
      dim.frustumCulled = bright.frustumCulled = false;
      this.group.add(dim, bright);
      this.arcs.push({ arc, bright, split: -1 });
    }
    // Burns: marker, Δv vector with an open arrowhead, thrust cone, readout.
    for (const burn of plan.burns) {
      const anchor = render(burn.positionM);
      const direction = new ThreeVector3(...toRenderCoordinates(burn.directionEci)).normalize();
      const length = Math.min(0.45, 0.1 + 0.04 * Math.sqrt(burn.magnitudeMps));
      // Arrowhead barbs lie in the plane of Δv and the radial direction (the orbit plane
      // for an in-plane burn), falling back to any perpendicular when they are parallel.
      let side = new ThreeVector3().crossVectors(direction, anchor).cross(direction);
      if (side.lengthSq() < 1e-8) side = new ThreeVector3().crossVectors(direction, Math.abs(direction.y) < 0.9 ? UP : new ThreeVector3(1, 0, 0));
      side.normalize();
      const tip = anchor.clone().addScaledVector(direction, length);
      const barb = length * 0.16;
      const barbA = tip.clone().addScaledVector(direction, -barb).addScaledVector(side, barb * 0.55);
      const barbB = tip.clone().addScaledVector(direction, -barb).addScaledVector(side, -barb * 0.55);
      const vectorGeometry = new BufferGeometry();
      vectorGeometry.setAttribute("position", new BufferAttribute(new Float32Array([...anchor.toArray(), ...tip.toArray(), ...tip.toArray(), ...barbA.toArray(), ...tip.toArray(), ...barbB.toArray()]), 3));
      const vector = new LineSegments(vectorGeometry, new LineBasicMaterial({ color: burn.color, transparent: true, opacity: 0.9, depthWrite: false }));

      const markerGeometry = new BufferGeometry();
      markerGeometry.setAttribute("position", new BufferAttribute(new Float32Array(anchor.toArray()), 3));
      const marker = new Points(markerGeometry, new PointsMaterial({ color: burn.color, size: 13, sizeAttenuation: false, transparent: true, depthWrite: false, ...(this.texture ? { map: this.texture, alphaTest: 0.1 } : {}) }));

      // Thrust cone: apex at the spacecraft, opening along the exhaust (against Δv), with
      // the same faint additive fill and solid rim as a sensor cone.
      const radius = Math.tan(CONE_HALF_ANGLE_RAD) * CONE_LENGTH;
      const fillGeometry = new ConeGeometry(radius, CONE_LENGTH, 32, 1, true);
      fillGeometry.translate(0, -CONE_LENGTH / 2, 0);
      const coneFill = new MeshBasicMaterial({ color: burn.color, transparent: true, opacity: 0.14, side: DoubleSide, depthWrite: false, blending: AdditiveBlending });
      const coneEdge = new LineBasicMaterial({ color: burn.color, transparent: true, opacity: 0.9, depthWrite: false });
      const rimPoints: number[] = [];
      for (let k = 0; k < 48; k += 1) { const a = k / 48 * Math.PI * 2; rimPoints.push(Math.cos(a) * radius, -CONE_LENGTH, Math.sin(a) * radius); }
      const rimGeometry = new BufferGeometry();
      rimGeometry.setAttribute("position", new BufferAttribute(new Float32Array(rimPoints), 3));
      const sides: number[] = [];
      for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) sides.push(0, 0, 0, Math.cos(a) * radius, -CONE_LENGTH, Math.sin(a) * radius);
      const sideGeometry = new BufferGeometry();
      sideGeometry.setAttribute("position", new BufferAttribute(new Float32Array(sides), 3));
      const cone = new Group();
      cone.add(new Mesh(fillGeometry, coneFill), new LineLoop(rimGeometry, coneEdge), new LineSegments(sideGeometry, coneEdge));
      cone.position.copy(anchor);
      cone.quaternion.copy(new Quaternion().setFromUnitVectors(UP, direction));
      cone.visible = false;

      for (const object of [vector, marker, cone]) { object.frustumCulled = false; this.group.add(object); }
      cone.traverse(child => { child.frustumCulled = false; });
      const label = document.createElement("span");
      label.className = "burn-label";
      label.style.color = burn.color;
      label.setAttribute("aria-hidden", "true");
      label.hidden = true;
      this.container.append(label);
      this.burns.push({ burn, vector, marker, cone, coneFill, coneEdge, label, anchor });
    }
  }

  /** Restyle for the current sim time and place labels. Call after the frame rotation is set. */
  update(timeUnixS: number, _wallMs: number, camera: Camera, width: number, height: number, visible: boolean): void {
    this.group.visible = visible;
    if (!visible) { for (const b of this.burns) b.label.hidden = true; return; }
    this.group.updateMatrixWorld(true);
    camera.updateMatrixWorld();

    for (const { orbit, line } of this.orbits) {
      const current = timeUnixS >= orbit.fromUnixS && timeUnixS < orbit.untilUnixS;
      const future = timeUnixS < orbit.fromUnixS;
      line.visible = current || future;
      line.material.opacity = current ? 0.75 : 0.35;
    }

    for (const visual of this.arcs) {
      const times = visual.arc.timesUnixS;
      let split = 0;
      while (split < times.length - 1 && times[split + 1]! <= timeUnixS) split += 1;
      if (timeUnixS < times[0]!) split = 0;
      if (split !== visual.split) {
        visual.split = split;
        const segments = times.length - 1;
        visual.bright.visible = split < segments && timeUnixS < times[segments]!;
        visual.bright.geometry.setDrawRange(split * 2, (segments - split) * 2);
      }
    }

    // Upcoming burns get readouts: the next three, plus any firing now.
    const upcoming = this.burns.filter(b => b.burn.timeUnixS > timeUnixS).sort((a, b) => a.burn.timeUnixS - b.burn.timeUnixS);
    const next = upcoming[0];
    const labelled = new Set(upcoming.slice(0, 3));
    // Readouts are placed soonest-first and stepped down a line pair when they would overlap.
    const placed: { x: number; y: number }[] = [];
    const ordered = [...this.burns].sort((a, b) => Math.abs(a.burn.timeUnixS - timeUnixS) - Math.abs(b.burn.timeUnixS - timeUnixS));
    for (const visual of ordered) {
      const dt = timeUnixS - visual.burn.timeUnixS;
      const firing = dt >= -FIRE_BEFORE_S && dt <= FIRE_AFTER_S;
      const past = dt > FIRE_AFTER_S;
      const isNext = visual === next;
      visual.vector.material.opacity = past ? 0.25 : firing || isNext ? 1 : 0.7;
      visual.marker.material.opacity = past ? 0.35 : 1;
      visual.marker.material.size = firing || isNext ? 15 : 12;
      const burning = dt >= 0 && dt <= FIRE_AFTER_S;
      visual.cone.visible = burning;
      if (burning) {
        const fade = 1 - dt / FIRE_AFTER_S;
        visual.coneFill.opacity = 0.05 + 0.12 * fade;
        visual.coneEdge.opacity = 0.35 + 0.6 * fade;
      }
      const show = labelled.has(visual) || firing;
      if (!show) { visual.label.hidden = true; continue; }
      this.world.copy(visual.anchor).applyMatrix4(this.group.matrixWorld);
      this.projected.copy(this.world).project(camera);
      const onScreen = this.projected.z >= -1 && this.projected.z <= 1 && Math.abs(this.projected.x) < 0.97 && Math.abs(this.projected.y) < 0.95;
      if (!onScreen || this.behindEarth(camera)) { visual.label.hidden = true; continue; }
      visual.label.hidden = false;
      visual.label.classList.toggle("firing", firing && dt >= 0);
      visual.label.classList.toggle("next", isNext);
      const when = dt < 0 ? `T−${countdown(-dt)}` : `T+${countdown(dt)}`;
      const text = `${visual.burn.name}\nΔv ${visual.burn.magnitudeMps.toFixed(1)} m/s  ${firing && dt >= 0 ? "BURN " : ""}${when}`;
      if (visual.label.textContent !== text) visual.label.textContent = text;
      const x = (this.projected.x + 1) * width / 2;
      let y = (1 - this.projected.y) * height / 2;
      for (let tries = 0; tries < 6 && placed.some(p => Math.abs(p.x - x) < 160 && Math.abs(p.y - y) < 28); tries += 1) y += 28;
      placed.push({ x, y });
      visual.label.style.left = `${x}px`;
      visual.label.style.top = `${y}px`;
    }
  }

  // Earth is the unit sphere in render units: hide labels whose point is behind it.
  private behindEarth(camera: Camera): boolean {
    const origin = camera.position;
    this.toCamera.copy(this.world).sub(origin);
    const distance = this.toCamera.length();
    this.toCamera.divideScalar(distance);
    const b = origin.dot(this.toCamera);
    const c = origin.lengthSq() - 1;
    const disc = b * b - c;
    if (disc < 0) return false;
    const hit = -b - Math.sqrt(disc);
    return hit > 0 && hit < distance - 1e-3;
  }

  private clear(): void {
    for (const child of [...this.group.children]) {
      child.traverse(object => {
        const mesh = object as Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const material = mesh.material as Material | Material[] | undefined;
        if (Array.isArray(material)) material.forEach(m => m.dispose()); else material?.dispose();
      });
      child.removeFromParent();
    }
    for (const visual of this.burns) visual.label.remove();
    this.burns = [];
    this.arcs = [];
    this.orbits = [];
  }

  dispose(): void {
    this.clear();
    this.texture?.dispose();
  }
}
