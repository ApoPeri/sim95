// Samples a sensor's coloured footprint and makes the arrays it is drawn from: no Three.js, so a
// worker can do it all and hand them over without a copy.
import { MOON_RADIUS_M } from "../../core/environment/moon.ts";
import { selenographicToMoonFixed } from "../../core/environment/moon-orientation.ts";
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { computeRequiredEirpFootprint, type RequiredEirpFootprintPoint } from "../../core/network/rf.ts";
import { computeCustomFootprint, computeGsdFootprint, type FootprintField } from "../../core/sensors/footprint-fields.ts";
import type { CartesianState, Sensor, Vector3 } from "../../core/types.ts";
import { toRenderCoordinates } from "./render-frame.ts";

// Contour fields sit this far above the ellipsoid. Their triangles are flat chords between
// surface points (a 2° cell's chord sags about 1 km), so on the ground they would dip under the
// Earth's own mesh and vanish at grazing angles near the footprint's rim.
const FIELD_LIFT_M = 2000;
/** Where a field sample sits: just above the Earth's ellipsoid (ECEF) or the Moon's sphere (Moon-fixed). */
type FieldPoint = (latitudeRad: number, longitudeRad: number) => Vector3;
const earthFieldPoint: FieldPoint = (latitudeRad, longitudeRad) => geodeticToEcef({ latitudeRad, longitudeRad, heightM: FIELD_LIFT_M });
const moonFieldPoint: FieldPoint = (latitudeRad, longitudeRad) => selenographicToMoonFixed(latitudeRad, longitudeRad, FIELD_LIFT_M, MOON_RADIUS_M);

/** How a sampled field's values map onto colours (the arguments of scalarToColor). */
export interface FieldScale {
  readonly minValue: number;
  readonly maxValue: number;
  readonly colorScale: string;
  readonly steps: number;
  readonly logarithmic: boolean;
}

/**
 * Where a value sits on its colour scale, 0 to 1, or −1 where it has no colour. The same
 * mapping as scalarToColor before quantisation: the colour is applied per pixel, not per vertex.
 */
export function fieldUnit(value: number, scale: FieldScale): number {
  if (!Number.isFinite(value) || (scale.logarithmic && value <= 0)) return -1;
  const map = (v: number): number => scale.logarithmic ? Math.log10(Math.max(v, 1e-12)) : v;
  const low = map(scale.minValue);
  const span = Math.max(map(scale.maxValue) - low, 1e-6);
  return Math.min(Math.max((map(value) - low) / span, 0), 1);
}

interface FieldSample { readonly latitudeRad: number; readonly longitudeRad: number; readonly unit: number }

export interface FieldMesh {
  /** Three render coordinates a vertex. */
  readonly positions: Float32Array<ArrayBuffer>;
  readonly units: Float32Array<ArrayBuffer>;
  readonly indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
}

/** A field already meshed up to its footprint's edge (see core/sensors/footprint-grid.ts), or null if there is nothing to draw. */
export function fieldMesh(vertices: readonly FieldSample[], triangles: readonly number[], point: FieldPoint = earthFieldPoint): FieldMesh | null {
  if (vertices.length < 3 || triangles.length < 3) return null;
  const positions = new Float32Array(vertices.length * 3), units = new Float32Array(vertices.length);
  vertices.forEach((vertex, index) => {
    positions.set(toRenderCoordinates(point(vertex.latitudeRad, vertex.longitudeRad)), index * 3);
    units[index] = vertex.unit;
  });
  return { positions, units, indices: vertices.length < 65_536 ? Uint16Array.from(triangles) : Uint32Array.from(triangles) };
}

/** What the viewer needs of a field. */
export interface DrawnField { readonly minValue: number; readonly maxValue: number; readonly samples: number; readonly body: "earth" | "moon"; readonly mesh: FieldMesh | null }

/** What to sample: a sensor's ground sample distance, the power a ground transmitter needs to reach it, or the user's own expression. */
export type FieldKind = "custom" | "gsd" | "rf";
export interface FieldSource {
  readonly kind: FieldKind;
  readonly sensor: Sensor;
  readonly state: CartesianState<"ECI">;
  readonly ecefPositionM: Vector3;
  /** Where the sensor points, worked out against the mission by the caller. */
  readonly basis: { readonly x: Vector3; readonly y: Vector3; readonly z: Vector3 };
  /** A scale that is no range at all takes the field's own. */
  readonly scale: FieldScale;
}

/** Samples a field and makes its drawing; null for one with no points. */
export function drawnField({ kind, sensor, state, ecefPositionM, basis, scale: asked }: FieldSource): DrawnField | null {
  const advanced = sensor.advanced!;
  let field: FootprintField;
  if (kind === "rf") {
    const { points, mesh, minEirpDbm, maxEirpDbm, body } = computeRequiredEirpFootprint(sensor, state, ecefPositionM, advanced.rf, undefined, basis);
    const valued = ({ latitudeRad, longitudeRad, requiredEirpDbm }: RequiredEirpFootprintPoint) => ({ latitudeRad, longitudeRad, value: requiredEirpDbm });
    field = { points: points.map(valued), minValue: minEirpDbm, maxValue: maxEirpDbm, ...(mesh ? { mesh: { vertices: mesh.vertices.map(valued), triangles: mesh.triangles } } : {}), ...(body ? { body } : {}) };
  } else field = kind === "gsd" ? computeGsdFootprint(sensor, state, advanced.gsd, undefined, basis) : computeCustomFootprint(sensor, state, advanced.custom, undefined, basis);
  const { minValue, maxValue, points, mesh, body = "earth" } = field;
  if (points.length === 0) return null;
  const scale = asked.minValue < asked.maxValue || kind !== "rf" ? asked : { ...asked, minValue, maxValue };
  return {
    minValue, maxValue, samples: points.length, body,
    mesh: mesh ? fieldMesh(mesh.vertices.map(({ latitudeRad, longitudeRad, value }) => ({ latitudeRad, longitudeRad, unit: fieldUnit(value, scale) })), mesh.triangles, body === "moon" ? moonFieldPoint : earthFieldPoint) : null,
  };
}
