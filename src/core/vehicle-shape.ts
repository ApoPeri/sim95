// A satellite's physical outline, drawn at true scale so a close-up shows the vehicle itself
// rather than a marker. It is presentation only: no analysis reads it.
//
//   "shape": { "kind": "rocket", "lengthM": 7.6, "diameterM": 0.36 }

export const VEHICLE_SHAPE_KINDS = ["rocket", "cylinder", "box"] as const;
export type VehicleShapeKind = typeof VEHICLE_SHAPE_KINDS[number];
export const VEHICLE_SHAPE_AXES = ["velocity", "radial"] as const;

export interface VehicleShape {
  /** "rocket" (a body with a nose cone and four fins), "cylinder", or "box" (length × width × width). */
  readonly kind: VehicleShapeKind;
  /** Length along the long axis, m. */
  readonly lengthM: number;
  /** Diameter (rocket, cylinder) or width (box), m. */
  readonly diameterM: number;
  /**
   * Where the long axis points: "velocity" (nose first along the velocity relative to the
   * ground; the default) or "radial" (straight up). With no motion it points straight up.
   */
  readonly axis?: typeof VEHICLE_SHAPE_AXES[number];
  /** Colour as #rrggbb; defaults to the satellite's colour. */
  readonly color?: string;
}

const MIN_SIZE_M = 0.01;
const MAX_SIZE_M = 10_000;

export function validateVehicleShape(shape: VehicleShape, where = "shape"): void {
  if (typeof shape !== "object" || shape === null || Array.isArray(shape)) throw new TypeError(`${where} must be an object`);
  if (!(VEHICLE_SHAPE_KINDS as readonly string[]).includes(shape.kind)) throw new RangeError(`${where} kind must be one of ${VEHICLE_SHAPE_KINDS.join(", ")}`);
  for (const field of ["lengthM", "diameterM"] as const) {
    const value = shape[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_SIZE_M || value > MAX_SIZE_M) throw new RangeError(`${where} ${field} must be between ${MIN_SIZE_M} and ${MAX_SIZE_M} m`);
  }
  if (shape.axis !== undefined && !(VEHICLE_SHAPE_AXES as readonly string[]).includes(shape.axis)) throw new RangeError(`${where} axis must be velocity or radial`);
  if (shape.color !== undefined && (typeof shape.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(shape.color))) throw new RangeError(`${where} color must be #rrggbb`);
}

/** Largest dimension, m: what a camera must stay outside of. */
export function vehicleShapeSpanM(shape: VehicleShape): number {
  return Math.max(shape.lengthM, shape.diameterM);
}
