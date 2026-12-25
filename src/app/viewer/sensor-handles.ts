// Sensor pointing handles on the selected satellite: a knob where each sensor's boresight
// meets the ground (or, aimed at the sky, out along it) and knobs on the edge of its field of
// view. Drag the aim knob over the Earth or the Moon to point the sensor there (it becomes a
// custom off-nadir/azimuth pointing); drag an edge knob to widen or narrow the field (a cone's
// half-angle, a rectangle's along- or cross-track half-angle, an axe blade's outer edge).
//
// The group lives in the viewer's inertial group: local coordinates are render coordinates of
// ECI positions.
import { Group, type Mesh, type MeshBasicMaterial, type Raycaster, Vector3 as ThreeVector3 } from "three";
import { MOON_RADIUS_M, moonStateEci } from "../../core/environment/moon.ts";
import { dragPlanePoint } from "../../core/propagation/orbit-edit.ts";
import { customPointingToward, intersectEarthRay, sensorBasis, type SensorTargetResolver } from "../../core/sensors/sensors.ts";
import type { CartesianState, Sensor, SensorGeometry, Vector3 } from "../../core/types.ts";
import { add, dot, magnitude, scale, subtract } from "../../core/vector.ts";
import { createKnob, degText, disposeKnob, DynamicLine, HandleLabel, type HandleTool, type HandleView, KNOB_HOVER_PIXELS, KNOB_PIXELS, localRay, pickKnob, rayHitSpheroid, rayMetres, sizeKnob } from "./handle-kit.ts";
import { fromRenderCoordinates, toRenderCoordinates } from "./render-frame.ts";
import type { ViewEdit } from "./view-edit.ts";

type KnobRole = "aim" | "edge" | "along" | "cross";
interface SensorKnob extends Mesh { userData: { sensorId: string; role: KnobRole } }

const AIM_COLOR = "#ffd23f";
const EDGE_COLOR = "#7cf0ff";
/** A field of view is flat: it can come as near 90 degrees as you like, but not reach it. */
const MIN_HALF_ANGLE_RAD = 1e-7, MAX_HALF_ANGLE_RAD = 89.99 * Math.PI / 180;

interface Drag {
  readonly sensorId: string;
  readonly role: KnobRole;
  readonly gesture: string;
  /** A point the drag plane passes through (metres, ECI). */
  readonly anchorM: Vector3;
  last: Partial<Pick<ViewEdit & { kind: "sensor" }, "pointing" | "geometry">> | null;
}

export class SensorHandles implements HandleTool {
  readonly group = new Group();
  private readonly knobs: SensorKnob[] = [];
  private readonly lines: DynamicLine[] = [];
  private readonly label = new HandleLabel();
  private satelliteId: string | null = null;
  private state: CartesianState<"ECI"> | null = null;
  private sensors: readonly Sensor[] = [];
  private resolveTarget: SensorTargetResolver | undefined;
  private hovered: SensorKnob | null = null;
  private drag: Drag | null = null;
  private gestures = 0;

  private readonly view: HandleView;
  private readonly emit: (edit: ViewEdit) => void;

  constructor(view: HandleView, emit: (edit: ViewEdit) => void) {
    this.view = view;
    this.emit = emit;
    this.group.visible = false;
  }

  get dragging(): boolean { return this.drag !== null; }

  hide(): void {
    if (this.drag) this.end(true);
    this.group.visible = false;
    this.satelliteId = null;
    this.hovered = null;
    this.label.hide();
  }

  /** Places the knobs for the selected satellite's sensors (mounted, as drawn) at its state. */
  update(satelliteId: string, state: CartesianState<"ECI">, sensors: readonly Sensor[], resolveTarget: SensorTargetResolver | undefined): void {
    if (this.drag && satelliteId !== this.satelliteId) this.end(true);
    this.satelliteId = satelliteId;
    this.state = state;
    this.sensors = sensors;
    this.resolveTarget = resolveTarget;
    let knobIndex = 0;
    let lineIndex = 0;
    const satellite = new ThreeVector3(...toRenderCoordinates(state.positionM));
    for (const sensor of sensors) {
      let basis: ReturnType<typeof sensorBasis>;
      try { basis = sensorBasis(sensor, state, resolveTarget); } catch { continue; }
      const reach = this.groundDistance(sensor, state, basis.z);
      const aimM = add(state.positionM, scale(basis.z, reach));
      const aim = this.knob(knobIndex++, AIM_COLOR, sensor.id, "aim", aimM);
      this.line(lineIndex++).set([satellite, aim.position.clone()]);
      for (const [role, direction] of edgeDirections(sensor.geometry, basis)) {
        // Edge knobs sit as far out as the aim knob, along the edge of the field.
        const along = reach / Math.max(1e-6, dot(direction, basis.z));
        this.knob(knobIndex++, EDGE_COLOR, sensor.id, role, add(state.positionM, scale(direction, Math.min(along, reach * 3))));
      }
    }
    for (let index = knobIndex; index < this.knobs.length; index += 1) this.knobs[index]!.visible = false;
    for (let index = lineIndex; index < this.lines.length; index += 1) this.lines[index]!.line.visible = false;
    this.group.visible = knobIndex > 0;
    this.group.updateMatrixWorld(true);
    for (const knob of this.knobs) if (knob.visible) sizeKnob(this.view, knob, knob === this.hovered || (this.drag && knob.userData.sensorId === this.drag.sensorId && knob.userData.role === this.drag.role) ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    this.placeLabel();
  }

  hover(raycaster: Raycaster): boolean {
    if (!this.group.visible) { this.hovered = null; return false; }
    this.hovered = pickKnob(raycaster, this.knobs);
    this.placeLabel();
    return this.hovered !== null;
  }

  begin(raycaster: Raycaster): boolean {
    const knob = this.group.visible ? pickKnob(raycaster, this.knobs) : null;
    if (!knob || !this.state || !this.satelliteId) return false;
    const { sensorId, role } = knob.userData;
    const sensor = this.sensors.find(item => item.id === sensorId);
    if (!sensor) return false;
    if (role === "aim" && sensor.slew?.length) {
      this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), `${sensor.name} follows a slew schedule`);
      return false;
    }
    this.hovered = knob;
    this.drag = { sensorId, role, gesture: `sensor:${this.satelliteId}:${sensorId}:${++this.gestures}`, anchorM: knobMetres(knob), last: null };
    return true;
  }

  move(raycaster: Raycaster): void {
    const drag = this.drag;
    const state = this.state;
    const sensor = this.sensors.find(item => item.id === drag?.sensorId);
    if (!drag || !state || !sensor || !this.satelliteId) return;
    const ray = rayMetres(localRay(raycaster.ray, this.group));
    let change: Drag["last"] = null;
    if (drag.role === "aim") {
      const target = this.aimTarget(sensor, state, ray, drag.anchorM);
      if (!target) return;
      const direction = subtract(target, state.positionM);
      if (!(magnitude(direction) > 0)) return;
      change = { pointing: customPointingToward(sensor, state, direction) };
    } else {
      let basis: ReturnType<typeof sensorBasis>;
      try { basis = sensorBasis(sensor, state, this.resolveTarget); } catch { return; }
      // The plane through the knob square to the boresight (edge-on, one facing the viewer),
      // worked about the knob, since dragPlanePoint's plane passes through its origin.
      const hit = dragPlanePoint(subtract(ray.origin, drag.anchorM), ray.direction, basis.z, [0, 0, 0]);
      if (!hit) return;
      const point = add(subtract(drag.anchorM, state.positionM), hit);
      const forward = Math.max(1e-9, dot(point, basis.z));
      const clamp = (angle: number): number => Math.min(MAX_HALF_ANGLE_RAD, Math.max(MIN_HALF_ANGLE_RAD, angle));
      const geometry = sensor.geometry;
      if (drag.role === "edge" && geometry.shape === "cone") change = { geometry: { ...geometry, halfAngleRad: clamp(Math.atan2(Math.hypot(dot(point, basis.x), dot(point, basis.y)), forward)) } };
      else if (drag.role === "edge" && geometry.shape === "axeBlade") change = { geometry: { ...geometry, halfAngleRad: Math.max(geometry.cutoutHalfAngleRad + MIN_HALF_ANGLE_RAD, clamp(Math.atan2(Math.hypot(dot(point, basis.x), dot(point, basis.y)), forward))) } };
      else if (drag.role === "along" && geometry.shape === "rectangular") change = { geometry: { ...geometry, alongTrackHalfAngleRad: clamp(Math.atan2(Math.abs(dot(point, basis.x)), forward)) } };
      else if (drag.role === "cross" && geometry.shape === "rectangular") change = { geometry: { ...geometry, crossTrackHalfAngleRad: clamp(Math.atan2(Math.abs(dot(point, basis.y)), forward)) } };
    }
    if (!change) return;
    drag.last = change;
    this.emit({ kind: "sensor", satelliteId: this.satelliteId, sensorId: sensor.id, ...change, gesture: drag.gesture, done: false });
    this.placeLabel();
  }

  end(commit: boolean): void {
    const drag = this.drag;
    this.drag = null;
    if (drag?.last && commit && this.satelliteId) this.emit({ kind: "sensor", satelliteId: this.satelliteId, sensorId: drag.sensorId, ...drag.last, gesture: drag.gesture, done: true });
    this.placeLabel();
  }

  dispose(): void {
    for (const knob of this.knobs) disposeKnob(knob);
    for (const line of this.lines) line.dispose();
    this.label.dispose();
  }

  /** How far along the boresight the ground is (or, missing it, the distance to the body's centre). */
  private groundDistance(sensor: Sensor, state: CartesianState<"ECI">, boresight: Vector3): number {
    if (sensor.referenceBody === "moon") {
      const moon = moonStateEci(state.timeUnixS).positionM;
      const relative = subtract(state.positionM, moon);
      const hit = rayHitSpheroid(relative, boresight, MOON_RADIUS_M, MOON_RADIUS_M);
      return hit ? magnitude(subtract(hit, relative)) : magnitude(relative);
    }
    const hit = intersectEarthRay(state.positionM, boresight);
    return hit ? magnitude(subtract(hit, state.positionM)) : magnitude(state.positionM);
  }

  /** Where the pointer aims the sensor: the ground under it, or off the limb a point level with the knob. */
  private aimTarget(sensor: Sensor, state: CartesianState<"ECI">, ray: { origin: Vector3; direction: Vector3 }, anchorM: Vector3): Vector3 | null {
    if (sensor.referenceBody === "moon") {
      const moon = moonStateEci(state.timeUnixS).positionM;
      const hit = rayHitSpheroid(subtract(ray.origin, moon), ray.direction, MOON_RADIUS_M, MOON_RADIUS_M);
      if (hit) return add(hit, moon);
    } else {
      const hit = intersectEarthRay(ray.origin, ray.direction);
      if (hit && dot(subtract(hit, ray.origin), ray.direction) > 0) return hit;
    }
    // Off the body: the plane through the knob facing the viewer.
    const t = dot(subtract(anchorM, ray.origin), ray.direction);
    return t > 0 ? add(ray.origin, scale(ray.direction, t)) : null;
  }

  private knob(index: number, color: string, sensorId: string, role: KnobRole, positionM: Vector3): SensorKnob {
    let knob = this.knobs[index];
    if (!knob) {
      knob = createKnob(color) as SensorKnob;
      this.knobs.push(knob);
      this.group.add(knob);
    }
    (knob.material as MeshBasicMaterial).color.set(color);
    knob.userData = { sensorId, role };
    knob.position.set(...toRenderCoordinates(positionM));
    knob.visible = true;
    return knob;
  }

  private line(index: number): DynamicLine {
    let line = this.lines[index];
    if (!line) {
      line = new DynamicLine(AIM_COLOR, { opacity: 0.55 });
      this.lines.push(line);
      this.group.add(line.line);
    }
    return line;
  }

  private placeLabel(): void {
    const knob = this.drag ? this.knobs.find(item => item.visible && item.userData.sensorId === this.drag!.sensorId && item.userData.role === this.drag!.role) : this.hovered;
    const sensor = knob ? this.sensors.find(item => item.id === knob.userData.sensorId) : undefined;
    if (!knob || !sensor || !this.group.visible) { this.label.hide(); return; }
    const pointing = sensor.pointing;
    const geometry = sensor.geometry;
    const text = knob.userData.role === "aim"
      ? `${sensor.name} aim\n${pointing.mode === "custom" ? `off-nadir ${degText(pointing.offNadirRad)}, azimuth ${degText(pointing.azimuthRad)}` : `pointing: ${pointing.mode}`}`
      : `${sensor.name} field\n${geometry.shape === "rectangular" ? `along ${fieldText(geometry.alongTrackHalfAngleRad)}, cross ${fieldText(geometry.crossTrackHalfAngleRad)}` : `half-angle ${fieldText(geometry.halfAngleRad)}`}`;
    this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), text);
  }
}

/** A narrow field needs more decimals. */
const fieldText = (rad: number): string => degText(rad, rad < 0.001 ? 5 : 2);

/** The edge knobs a field of view has, as directions from the satellite. */
function edgeDirections(geometry: SensorGeometry, basis: { x: Vector3; y: Vector3; z: Vector3 }): [KnobRole, Vector3][] {
  const tilt = (axis: Vector3, angle: number): Vector3 => {
    const t = Math.tan(Math.min(angle, MAX_HALF_ANGLE_RAD));
    const v = add(basis.z, scale(axis, t));
    return scale(v, 1 / magnitude(v));
  };
  if (geometry.shape === "rectangular") return [["along", tilt(basis.x, geometry.alongTrackHalfAngleRad)], ["cross", tilt(basis.y, geometry.crossTrackHalfAngleRad)]];
  // An axe blade's lobes sit across track (±y); a cone's knob goes on the cross-track side too.
  return [["edge", tilt(basis.y, geometry.halfAngleRad)]];
}

/** A knob's position in metres (ECI), from its render coordinates. */
function knobMetres(knob: Mesh): Vector3 {
  return fromRenderCoordinates([knob.position.x, knob.position.y, knob.position.z]);
}
