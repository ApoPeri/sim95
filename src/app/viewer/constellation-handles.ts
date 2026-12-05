// Constellation layout handles, shown with a constellation's orbit handles: two knobs that
// change how its planes sit relative to each other.
//  - Spread (green), on the ascending node of the next plane east: drag it around the equator
//    to set the RAAN spacing between neighbouring planes. Snaps to an even delta (360°/P) or
//    star (180°/P) spread; Shift drags freely.
//  - Phase (violet), on the lead satellite of that plane: drag it along its orbit to set the
//    phase step from one plane to the next. Snaps to Walker F units (360°/T); Shift is free.
// Plane k (counted east from the reference satellite's plane) moves by k steps, so the
// reference plane stays put and the dragged plane follows the pointer.
//
// The group lives in the viewer's inertial group: local coordinates are render coordinates of
// ECI positions.
import { Group, type Mesh, type Raycaster, Vector3 as ThreeVector3 } from "three";
import { TAU } from "../../core/constants.ts";
import { constellationPlanes, type ConstellationPlanes, snapPhasing, snapSpacing } from "../../core/propagation/constellation-layout.ts";
import { dragPlanePoint, orbitAxes, orbitShapeFromState, type OrbitShape } from "../../core/propagation/orbit-edit.ts";
import type { CartesianState, OrbitalElements, Vector3 } from "../../core/types.ts";
import { add, dot, magnitude, scale, subtract } from "../../core/vector.ts";
import { createKnob, degText, disposeKnob, DynamicLine, HandleLabel, type HandleTool, type HandleView, KNOB_HOVER_PIXELS, KNOB_PIXELS, localRay, pickKnob, rayMetres, sizeKnob } from "./handle-kit.ts";
import { toRenderCoordinates } from "./render-frame.ts";
import type { ViewEdit } from "./view-edit.ts";

type Role = "spread" | "phase";
interface LayoutKnob extends Mesh { userData: { role: Role } }

export interface ConstellationMember {
  readonly id: string;
  /** Epoch elements, which the planes are found from. */
  readonly orbit: OrbitalElements;
  /** Where it is now (ECI), or null when it is not flown at this time. */
  readonly eci: CartesianState<"ECI"> | null;
}

export interface ConstellationBody { readonly centre: Vector3; readonly velocity: Vector3; readonly mu: number }

const SPREAD_COLOR = "#9be15d";
const PHASE_COLOR = "#c792ff";
const ARC_SAMPLES = 64;
const wrap = (angle: number): number => ((angle % TAU) + TAU) % TAU;

/** Where the planes are now: the reference plane's node and the reference satellite's argument of latitude, and the same for plane 1. */
interface Geometry {
  readonly ref: OrbitShape;
  readonly next: OrbitShape;
  readonly radiusM: number;
  /** RAAN spacing, plane 1 east of plane 0. */
  readonly spacing: number;
  /** Phase step, plane 1's lead ahead of the reference, folded into one slot. */
  readonly phase: number;
}

interface Drag {
  readonly role: Role;
  readonly gesture: string;
  readonly start: Geometry;
  /** A point the drag plane passes through (metres from the body centre). */
  anchor: Vector3;
  /** The value being set (spacing or phase step), radians. */
  value: number;
  phasing: number | null;
  pattern: "delta" | "star" | null;
}

export class ConstellationHandles implements HandleTool {
  readonly group = new Group();
  private readonly spreadKnob = createKnob(SPREAD_COLOR) as LayoutKnob;
  private readonly phaseKnob = createKnob(PHASE_COLOR) as LayoutKnob;
  private readonly equatorArc = new DynamicLine(SPREAD_COLOR, { onTop: true, opacity: 0.8 });
  private readonly phaseArc = new DynamicLine(PHASE_COLOR, { onTop: true, opacity: 0.8 });
  private readonly label = new HandleLabel();
  private groupId: string | null = null;
  private groupName = "";
  private layout: ConstellationPlanes | null = null;
  private layoutFrom: readonly OrbitalElements[] = [];
  private geometry: Geometry | null = null;
  private body: ConstellationBody | null = null;
  private hovered: Role | null = null;
  private drag: Drag | null = null;
  private gestures = 0;
  private readonly view: HandleView;
  private readonly emit: (edit: ViewEdit) => void;

  constructor(view: HandleView, emit: (edit: ViewEdit) => void) {
    this.view = view;
    this.emit = emit;
    this.spreadKnob.userData = { role: "spread" };
    this.phaseKnob.userData = { role: "phase" };
    this.group.add(this.spreadKnob, this.phaseKnob, this.equatorArc.line, this.phaseArc.line);
    this.group.visible = false;
  }

  get dragging(): boolean { return this.drag !== null; }

  hide(): void {
    if (this.drag) this.end(true);
    this.group.visible = false;
    this.groupId = null;
    this.geometry = null;
    this.hovered = null;
    this.label.hide();
  }

  /**
   * Shows the handles for a constellation. `referenceId` is the member whose plane is plane 0
   * (the satellite the orbit handles are on).
   */
  update(groupId: string, groupName: string, members: readonly ConstellationMember[], referenceId: string, body: ConstellationBody): void {
    if (groupId !== this.groupId && this.drag) this.end(true);
    this.groupId = groupId;
    this.groupName = groupName;
    this.body = body;
    // The planes only change when the members' elements do.
    if (members.length !== this.layoutFrom.length || members.some((member, index) => member.orbit !== this.layoutFrom[index]) || (this.layout && this.layout.planeOf[referenceId] !== 0)) {
      this.layoutFrom = members.map(member => member.orbit);
      this.layout = constellationPlanes(members, referenceId, body.mu);
    }
    const layout = this.layout;
    const ref = members.find(member => member.id === referenceId)?.eci;
    const lead = layout ? members.find(member => member.id === layout.leadId)?.eci : null;
    const geometry = layout && ref && lead ? this.measure(ref, lead, layout) : null;
    if (!geometry || !layout) { this.group.visible = false; this.geometry = null; this.label.hide(); return; }
    this.geometry = geometry;
    this.draw(this.drag ? this.preview(this.drag) : geometry);
    this.group.visible = true;
  }

  hover(raycaster: Raycaster): boolean {
    this.hovered = this.group.visible ? pickKnob(raycaster, [this.spreadKnob, this.phaseKnob])?.userData.role ?? null : null;
    if (this.geometry) this.draw(this.geometry);
    return this.hovered !== null;
  }

  begin(raycaster: Raycaster): boolean {
    const knob = this.group.visible && this.geometry ? pickKnob(raycaster, [this.spreadKnob, this.phaseKnob]) : null;
    if (!knob || !this.geometry || !this.groupId) return false;
    const start = this.geometry;
    const role = knob.userData.role;
    const anchor = role === "spread" ? this.nodePoint(start.next.raanRad, start.radiusM) : this.planePoint(start.next, start.ref.argumentOfPeriapsisRad + start.ref.trueAnomalyRad + start.phase, start.radiusM);
    this.drag = { role, gesture: `layout:${this.groupId}:${++this.gestures}`, start, anchor, value: role === "spread" ? start.spacing : start.phase, phasing: null, pattern: null };
    return true;
  }

  move(raycaster: Raycaster, event: PointerEvent): void {
    const drag = this.drag;
    const layout = this.layout;
    if (!drag || !layout || !this.body || !this.groupId) return;
    const ray = rayMetres(localRay(raycaster.ray, this.group));
    const origin = subtract(ray.origin, this.body.centre);
    const free = event.shiftKey;
    const P = layout.planes.length;
    if (drag.role === "spread") {
      const hit = dragPlanePoint(origin, ray.direction, [0, 0, 1], drag.anchor);
      if (!hit || magnitude(hit) === 0) return;
      const snapped = snapSpacing(Math.atan2(hit[1], hit[0]) - drag.start.ref.raanRad, P, free);
      drag.value = snapped.spacingRad;
      drag.pattern = snapped.pattern;
    } else {
      const { W } = orbitAxes(drag.start.next);
      const hit = dragPlanePoint(origin, ray.direction, W, drag.anchor);
      if (!hit || magnitude(hit) === 0) return;
      const { P: node, Q } = orbitAxes({ ...drag.start.next, argumentOfPeriapsisRad: 0 });
      const u = Math.atan2(dot(hit, Q), dot(hit, node));
      const snapped = snapPhasing(u - argumentOfLatitude(drag.start.ref), layout.total, P, layout.perPlane, free);
      drag.value = snapped.phaseRad;
      drag.phasing = snapped.phasing;
    }
    this.emitEdit(drag, false);
  }

  end(commit: boolean): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    if (!commit) drag.value = drag.role === "spread" ? drag.start.spacing : drag.start.phase;
    this.emitEdit(drag, true);
  }

  dispose(): void {
    disposeKnob(this.spreadKnob);
    disposeKnob(this.phaseKnob);
    this.equatorArc.dispose();
    this.phaseArc.dispose();
    this.label.dispose();
  }

  private emitEdit(drag: Drag, done: boolean): void {
    const layout = this.layout;
    if (!layout || !this.groupId) return;
    const spread = drag.role === "spread";
    const step = spread ? signedStep(drag.value - drag.start.spacing) : signedStep(drag.value - drag.start.phase);
    const summary = spread
      ? `${this.groupName}: planes ${degText(drag.value, 2)} apart${drag.pattern ? ` (even ${drag.pattern} spread)` : ""}`
      : `${this.groupName}: phase step ${degText(drag.value, 2)} per plane${drag.phasing !== null ? ` (Walker F = ${drag.phasing})` : ""}`;
    this.emit({
      kind: "constellation-layout", groupId: this.groupId, planeOf: layout.planeOf,
      raanStepRad: spread ? step : 0, phaseStepRad: spread ? 0 : step,
      phasing: spread ? null : drag.phasing, pattern: spread ? drag.pattern : null, gesture: drag.gesture, done, summary,
    });
  }

  private measure(ref: CartesianState<"ECI">, lead: CartesianState<"ECI">, layout: ConstellationPlanes): Geometry | null {
    const body = this.body!;
    const relative = (state: CartesianState<"ECI">): CartesianState<"ECI"> => ({ ...state, positionM: subtract(state.positionM, body.centre), velocityMps: subtract(state.velocityMps, body.velocity) });
    let refShape: OrbitShape, nextShape: OrbitShape;
    try {
      refShape = orbitShapeFromState(relative(ref), body.mu);
      nextShape = orbitShapeFromState(relative(lead), body.mu);
    } catch { return null; }
    const slot = TAU / layout.perPlane;
    const phase = ((argumentOfLatitude(nextShape) - argumentOfLatitude(refShape)) % slot + slot) % slot;
    return { ref: refShape, next: nextShape, radiusM: magnitude(subtract(lead.positionM, body.centre)), spacing: wrap(nextShape.raanRad - refShape.raanRad), phase };
  }

  /** The geometry as the drag would leave it. */
  private preview(drag: Drag): Geometry {
    const start = drag.start;
    if (drag.role === "spread") {
      const shift = drag.value - start.spacing;
      return { ...start, spacing: drag.value, next: { ...start.next, raanRad: wrap(start.next.raanRad + shift) } };
    }
    const shift = drag.value - start.phase;
    return { ...start, phase: drag.value, next: { ...start.next, trueAnomalyRad: wrap(start.next.trueAnomalyRad + shift) } };
  }

  private draw(geometry: Geometry): void {
    const { ref, next, radiusM } = geometry;
    const centre = this.body!.centre;
    const render = (pointM: Vector3, out: ThreeVector3): ThreeVector3 => out.set(...toRenderCoordinates(add(centre, pointM)));
    // The spread: an equator arc from the reference plane's node to the next plane's.
    const equator: ThreeVector3[] = [];
    for (let k = 0; k <= ARC_SAMPLES; k += 1) equator.push(render(this.nodePoint(ref.raanRad + geometry.spacing * k / ARC_SAMPLES, radiusM), new ThreeVector3()));
    this.equatorArc.set(equator);
    render(this.nodePoint(next.raanRad, radiusM), this.spreadKnob.position);
    // The phase: an arc along the next plane from where the reference's slot falls to its lead.
    const uRef = argumentOfLatitude(ref);
    const along: ThreeVector3[] = [];
    for (let k = 0; k <= ARC_SAMPLES; k += 1) along.push(render(this.planePoint(next, uRef + geometry.phase * k / ARC_SAMPLES, radiusM), new ThreeVector3()));
    this.phaseArc.set(along);
    render(this.planePoint(next, uRef + geometry.phase, radiusM), this.phaseKnob.position);
    const active = this.drag?.role ?? this.hovered;
    sizeKnob(this.view, this.spreadKnob, active === "spread" ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    sizeKnob(this.view, this.phaseKnob, active === "phase" ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    this.placeLabel(active, geometry);
  }

  private placeLabel(role: Role | null, geometry: Geometry): void {
    const layout = this.layout;
    if (!role || !layout) { this.label.hide(); return; }
    const P = layout.planes.length, T = layout.total;
    const knob = role === "spread" ? this.spreadKnob : this.phaseKnob;
    const text = role === "spread"
      ? `${this.groupName}: ${P} planes\nPlane spacing ΔΩ ${degText(geometry.spacing, 2)} (even: ${degText(TAU / P, 1)} delta, ${degText(Math.PI / P, 1)} star)`
      : `${this.groupName}: ${T} satellites, ${layout.perPlane} per plane\nPhase step ${degText(geometry.phase, 2)} per plane (F ≈ ${(geometry.phase / (TAU / T)).toFixed(2)})`;
    this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), text);
  }

  /** A point on the equator at a right ascension (metres from the body centre). */
  private nodePoint(rightAscension: number, radiusM: number): Vector3 {
    return [radiusM * Math.cos(rightAscension), radiusM * Math.sin(rightAscension), 0];
  }

  /** A point on a circle in an orbit's plane at an argument of latitude. */
  private planePoint(shape: OrbitShape, argumentOfLatitudeRad: number, radiusM: number): Vector3 {
    const { P: node, Q } = orbitAxes({ ...shape, argumentOfPeriapsisRad: 0 });
    return add(scale(node, radiusM * Math.cos(argumentOfLatitudeRad)), scale(Q, radiusM * Math.sin(argumentOfLatitudeRad)));
  }
}

const argumentOfLatitude = (shape: OrbitShape): number => wrap(shape.argumentOfPeriapsisRad + shape.trueAnomalyRad);
/** A change of angle folded into (−π, π]. */
const signedStep = (angle: number): number => { const a = wrap(angle); return a > Math.PI ? a - TAU : a; };
