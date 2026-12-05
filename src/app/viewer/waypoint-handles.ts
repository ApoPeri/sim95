// Mover waypoints edited on the globe: a knob on each waypoint of the selected mover and its
// path between them. Drag a knob over the ground to move that waypoint (Shift-drag up or down
// to change its height); double-click the ground to add a waypoint at the end; right-click a
// knob to delete it or insert one after it. Times stay put when a point moves, so the readout
// shows each leg's speed and warns when it is beyond what the vehicle can do.
//
// The group sits in the body's fixed frame (the viewer's Earth group, or the Moon's surface
// frame): local coordinates are render coordinates of body-fixed positions.
import { Group, type Mesh, type Object3D, type Raycaster, Vector3 as ThreeVector3 } from "three";
import { MOON_RADIUS_M } from "../../core/environment/moon.ts";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { wrapLongitudeRad } from "../../core/propagation/movers.ts";
import type { CentralBody, MoverAsset, MoverType, MoverWaypoint } from "../../core/types.ts";
import { bodyLatLon, bodyRenderPoint, createKnob, disposeKnob, DynamicLine, HandleLabel, type HandleTool, type HandleView, KNOB_HOVER_PIXELS, KNOB_PIXELS, localRay, pickKnob, rayHitBody, sizeKnob } from "./handle-kit.ts";
import type { ViewEdit } from "./view-edit.ts";

const KNOB_COLOR = "#ffb347";
const PATH_SAMPLES_PER_LEG = 32;
/** Lifts the path and knobs just off the ground so they are not lost in it. */
const LIFT = 1.0006;
/** Fastest believable speed for each kind of mover (m/s); a lunar vehicle is a rover. */
const MAX_SPEED_MPS: Record<MoverType, number> = { aircraft: 340, uav: 120, ship: 25, vehicle: 45 };
const LUNAR_ROVER_MAX_MPS = 5;
/** Speed used to time a newly added leg (m/s). */
const CRUISE_SPEED_MPS: Record<MoverType, number> = { aircraft: 230, uav: 45, ship: 10, vehicle: 15 };
const LUNAR_ROVER_CRUISE_MPS = 2;

interface WaypointKnob extends Mesh { userData: { index: number } }

export class WaypointHandles implements HandleTool {
  readonly group = new Group();
  private readonly knobs: WaypointKnob[] = [];
  private readonly path = new DynamicLine(KNOB_COLOR, { opacity: 0.8 });
  private readonly label = new HandleLabel();
  private mover: MoverAsset | null = null;
  private hovered: number | null = null;
  private drag: { index: number; start: readonly MoverWaypoint[]; point: MoverWaypoint; lastY: number; gesture: string; waypoints: readonly MoverWaypoint[] | null } | null = null;
  private gestures = 0;
  private readonly view: HandleView;
  private readonly emit: (edit: ViewEdit) => void;

  constructor(view: HandleView, emit: (edit: ViewEdit) => void) {
    this.view = view;
    this.emit = emit;
    this.group.add(this.path.line);
    this.group.scale.setScalar(LIFT);
    this.group.visible = false;
  }

  get dragging(): boolean { return this.drag !== null; }
  get moverId(): string | null { return this.group.visible ? this.mover?.id ?? null : null; }

  hide(): void {
    if (this.drag) this.end(true);
    this.group.visible = false;
    this.mover = null;
    this.hovered = null;
    this.label.hide();
  }

  /** Draws the selected mover's waypoints; `parent` is its body's fixed frame. */
  update(mover: MoverAsset, parent: Object3D): void {
    if (this.drag && mover.id !== this.mover?.id) this.end(true);
    if (this.group.parent !== parent) parent.add(this.group);
    this.mover = mover;
    const waypoints = this.drag?.waypoints ?? mover.waypoints;
    const body = moverBody(mover);
    const points: ThreeVector3[] = [];
    waypoints.forEach((waypoint, index) => {
      const next = waypoints[index + 1];
      if (!next) { points.push(bodyRenderPoint(body, waypoint.latitudeRad, waypoint.longitudeRad, waypoint.heightM)); return; }
      // The mover runs straight in latitude and longitude (movers.ts), the short way round.
      const dLon = wrapLongitudeRad(next.longitudeRad - waypoint.longitudeRad);
      for (let k = 0; k < PATH_SAMPLES_PER_LEG; k += 1) {
        const f = k / PATH_SAMPLES_PER_LEG;
        points.push(bodyRenderPoint(body, waypoint.latitudeRad + (next.latitudeRad - waypoint.latitudeRad) * f, waypoint.longitudeRad + dLon * f, waypoint.heightM + (next.heightM - waypoint.heightM) * f));
      }
    });
    this.path.setColor(mover.color);
    this.path.set(points);
    waypoints.forEach((waypoint, index) => {
      let knob = this.knobs[index];
      if (!knob) {
        knob = createKnob(KNOB_COLOR, false) as WaypointKnob;
        this.knobs.push(knob);
        this.group.add(knob);
      }
      knob.userData = { index };
      bodyRenderPoint(body, waypoint.latitudeRad, waypoint.longitudeRad, waypoint.heightM, knob.position);
      knob.visible = true;
    });
    for (let index = waypoints.length; index < this.knobs.length; index += 1) this.knobs[index]!.visible = false;
    this.group.visible = true;
    const active = this.drag?.index ?? this.hovered;
    for (const knob of this.knobs) if (knob.visible) sizeKnob(this.view, knob, knob.userData.index === active ? KNOB_HOVER_PIXELS : KNOB_PIXELS);
    this.placeLabel();
  }

  hover(raycaster: Raycaster): boolean {
    this.hovered = this.pickIndex(raycaster);
    this.placeLabel();
    return this.hovered !== null;
  }

  /** The waypoint whose knob a ray hits. */
  pickIndex(raycaster: Raycaster): number | null {
    if (!this.group.visible) return null;
    return pickKnob(raycaster, this.knobs)?.userData.index ?? null;
  }

  begin(raycaster: Raycaster, event: PointerEvent): boolean {
    const index = this.pickIndex(raycaster);
    if (index === null || !this.mover) return false;
    this.drag = { index, start: this.mover.waypoints, point: this.mover.waypoints[index]!, lastY: event.clientY, gesture: `waypoint:${this.mover.id}:${++this.gestures}`, waypoints: null };
    return true;
  }

  move(raycaster: Raycaster, event: PointerEvent): void {
    const drag = this.drag;
    const mover = this.mover;
    if (!drag || !mover) return;
    if (event.shiftKey) {
      // Up raises, down lowers: steps of a hundredth of the height (at least a metre, or 20 m
      // for an aircraft) per pixel.
      const perPixel = Math.max(mover.type === "aircraft" ? 20 : 1, drag.point.heightM / 100);
      drag.point = { ...drag.point, heightM: Math.max(0, drag.point.heightM + (drag.lastY - event.clientY) * perPixel) };
    } else {
      const body = moverBody(mover);
      const fixed = rayHitBody(localRay(raycaster.ray, this.group.parent ?? this.group), body);
      if (!fixed) return;
      const { latitudeRad, longitudeRad } = bodyLatLon(fixed, body);
      drag.point = { ...drag.point, latitudeRad, longitudeRad: wrapLongitudeRad(longitudeRad) };
    }
    drag.lastY = event.clientY;
    const point = drag.point;
    const waypoints = drag.start.map((waypoint, index) => index === drag.index ? point : waypoint);
    drag.waypoints = waypoints;
    this.emit({ kind: "mover", moverId: mover.id, waypoints, gesture: drag.gesture, done: false });
  }

  end(commit: boolean): void {
    const drag = this.drag;
    this.drag = null;
    if (drag?.waypoints && commit && this.mover) {
      const point = drag.waypoints[drag.index]!;
      this.emit({ kind: "mover", moverId: this.mover.id, waypoints: drag.waypoints, gesture: drag.gesture, done: true,
        message: `${this.mover.name}: waypoint ${drag.index + 1} at ${(point.latitudeRad * 180 / Math.PI).toFixed(3)}°, ${(point.longitudeRad * 180 / Math.PI).toFixed(3)}°, ${(point.heightM / 1000).toFixed(2)} km` });
    }
    this.placeLabel();
  }

  /** Adds a waypoint where a ray meets the ground, timed at the mover's cruising speed. */
  append(raycaster: Raycaster): boolean {
    const mover = this.mover;
    if (!mover || !this.group.visible) return false;
    const body = moverBody(mover);
    const fixed = rayHitBody(localRay(raycaster.ray, this.group.parent ?? this.group), body);
    if (!fixed) return false;
    const { latitudeRad, longitudeRad } = bodyLatLon(fixed, body);
    const last = mover.waypoints[mover.waypoints.length - 1]!;
    const point: MoverWaypoint = { latitudeRad, longitudeRad: wrapLongitudeRad(longitudeRad), heightM: last.heightM, timeS: 0 };
    const legS = Math.max(1, Math.round(legDistanceM(last, point, body) / cruiseSpeed(mover)));
    const waypoints = [...mover.waypoints, { ...point, timeS: last.timeS + legS }];
    this.emit({ kind: "mover", moverId: mover.id, waypoints, gesture: `waypoint-add:${mover.id}:${++this.gestures}`, done: true,
      message: `${mover.name}: waypoint ${waypoints.length} added, ${formatDuration(legS)} after the last at ${Math.round(cruiseSpeed(mover) * 3.6)} km/h` });
    return true;
  }

  /** Deletes a waypoint; the times after it stay as they were. */
  deleteAt(index: number): void {
    const mover = this.mover;
    if (!mover || !mover.waypoints[index]) return;
    if (mover.waypoints.length <= 1) throw new RangeError("A mover needs at least one waypoint");
    const waypoints = mover.waypoints.filter((_, k) => k !== index);
    this.emit({ kind: "mover", moverId: mover.id, waypoints, gesture: `waypoint-delete:${mover.id}:${++this.gestures}`, done: true, message: `${mover.name}: waypoint ${index + 1} deleted` });
  }

  /** Inserts a waypoint halfway along the leg after `index` (or, after the last, one leg on). */
  insertAfter(index: number): void {
    const mover = this.mover;
    const first = mover?.waypoints[index];
    if (!mover || !first) return;
    const next = mover.waypoints[index + 1];
    let point: MoverWaypoint;
    if (next) {
      point = {
        timeS: (first.timeS + next.timeS) / 2, latitudeRad: (first.latitudeRad + next.latitudeRad) / 2,
        longitudeRad: wrapLongitudeRad(first.longitudeRad + wrapLongitudeRad(next.longitudeRad - first.longitudeRad) / 2), heightM: (first.heightM + next.heightM) / 2,
      };
    } else {
      // A tenth of a degree onward (north), timed at cruising speed.
      const step = 0.1 * Math.PI / 180;
      const latitudeRad = Math.min(Math.PI / 2, first.latitudeRad + step);
      point = { ...first, latitudeRad, timeS: first.timeS + Math.max(1, Math.round(legDistanceM(first, { ...first, latitudeRad }, moverBody(mover)) / cruiseSpeed(mover))) };
    }
    if (next && !(point.timeS > first.timeS && point.timeS < next.timeS)) throw new RangeError("No time between those waypoints to fit another");
    const waypoints = [...mover.waypoints.slice(0, index + 1), point, ...mover.waypoints.slice(index + 1)];
    this.emit({ kind: "mover", moverId: mover.id, waypoints, gesture: `waypoint-insert:${mover.id}:${++this.gestures}`, done: true, message: `${mover.name}: waypoint ${index + 2} inserted` });
  }

  dispose(): void {
    for (const knob of this.knobs) disposeKnob(knob);
    this.path.dispose();
    this.label.dispose();
  }

  private placeLabel(): void {
    const index = this.drag?.index ?? this.hovered;
    const mover = this.mover;
    const knob = index === null ? undefined : this.knobs[index];
    if (!mover || index === null || !knob?.visible || !this.group.visible) { this.label.hide(); return; }
    const waypoints = this.drag?.waypoints ?? mover.waypoints;
    const point = waypoints[index]!;
    const body = moverBody(mover);
    const limit = moverBody(mover) === "moon" ? LUNAR_ROVER_MAX_MPS : MAX_SPEED_MPS[mover.type];
    const leg = (a: MoverWaypoint | undefined, b: MoverWaypoint | undefined, name: string): string | null => {
      if (!a || !b) return null;
      const speed = legDistanceM(a, b, body) / Math.max(1e-9, b.timeS - a.timeS);
      return `${name} ${Math.round(speed * 3.6).toLocaleString("en-US")} km/h${speed > limit ? ` ⚠ beyond a ${body === "moon" ? "rover" : mover.type}'s ~${Math.round(limit * 3.6)}` : ""}`;
    };
    const legs = [leg(waypoints[index - 1], point, "in"), leg(point, waypoints[index + 1], "out")].filter(Boolean).join(" · ");
    const lines = [
      `${mover.name} waypoint ${index + 1} of ${waypoints.length} · t+${formatDuration(point.timeS)}`,
      `${(point.latitudeRad * 180 / Math.PI).toFixed(3)}°, ${(point.longitudeRad * 180 / Math.PI).toFixed(3)}° · ${point.heightM >= 1000 ? `${(point.heightM / 1000).toFixed(2)} km` : `${Math.round(point.heightM)} m`}`,
      ...(legs ? [legs] : []),
    ];
    this.label.show(this.view, knob.getWorldPosition(new ThreeVector3()), lines.join("\n"));
  }
}

export function moverBody(mover: MoverAsset): CentralBody {
  return mover.body === "moon" ? "moon" : "earth";
}

function cruiseSpeed(mover: MoverAsset): number {
  return moverBody(mover) === "moon" ? LUNAR_ROVER_CRUISE_MPS : CRUISE_SPEED_MPS[mover.type];
}

/** Great-circle distance between two waypoints on the body's mean sphere, with the climb. */
export function legDistanceM(a: MoverWaypoint, b: MoverWaypoint, body: CentralBody): number {
  const radius = body === "moon" ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M;
  const dLat = b.latitudeRad - a.latitudeRad;
  const dLon = wrapLongitudeRad(b.longitudeRad - a.longitudeRad);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitudeRad) * Math.cos(b.latitudeRad) * Math.sin(dLon / 2) ** 2;
  const ground = 2 * radius * Math.asin(Math.min(1, Math.sqrt(h)));
  return Math.hypot(ground, b.heightM - a.heightM);
}

function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}
