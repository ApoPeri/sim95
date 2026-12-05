// Samples a sensor's coloured footprint field (custom expression or ground sample distance) off
// the main thread. At a fine grid under a high satellite a field holds tens of thousands of
// points and takes tens of milliseconds, which on the main thread stalls the frame.
//
// The pointing basis comes from the caller, worked out against the mission where the main
// thread has it, so the worker needs nothing but the sensor and the satellite's state.
import { computeCustomFootprint, computeGsdFootprint, type FootprintField } from "../../core/sensors/footprint-fields.ts";
import type { CartesianState, Sensor, Vector3 } from "../../core/types.ts";

export interface FieldJob {
  readonly id: number;
  readonly kind: "custom" | "gsd";
  readonly sensor: Sensor;
  readonly state: CartesianState<"ECI">;
  readonly basis: { readonly x: Vector3; readonly y: Vector3; readonly z: Vector3 };
}

export interface FieldReply {
  readonly id: number;
  readonly field: FootprintField | null;
}

self.onmessage = (event: MessageEvent<FieldJob>) => {
  const { id, kind, sensor, state, basis } = event.data;
  let field: FootprintField | null = null;
  try {
    const advanced = sensor.advanced!;
    field = kind === "custom" ? computeCustomFootprint(sensor, state, advanced.custom, undefined, basis) : computeGsdFootprint(sensor, state, advanced.gsd, undefined, basis);
  } catch { field = null; }
  (self as unknown as Worker).postMessage({ id, field } satisfies FieldReply);
};
