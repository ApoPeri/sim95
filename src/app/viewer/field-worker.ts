// Samples a sensor's coloured footprint field (custom expression, ground sample distance or
// required EIRP) off the main thread. At a fine grid under a high satellite a field holds tens of
// thousands of points and takes tens of milliseconds, which on the main thread stalls the frame.
//
// The pointing basis comes from the caller, worked out against the mission where the main
// thread has it, so the worker needs nothing but the sensor and the satellite's state.
import { drawnField, type DrawnField, type FieldSource } from "./field-mesh.ts";

export interface FieldJob extends FieldSource { readonly id: number }

export interface FieldReply {
  readonly id: number;
  readonly field: DrawnField | null;
}

self.onmessage = (event: MessageEvent<FieldJob>) => {
  const { id, ...source } = event.data;
  let field: DrawnField | null = null;
  try { field = drawnField(source); } catch { field = null; }
  // The arrays change hands: copied as lists, a fine field took the main thread longer to unpack than to draw.
  const mesh = field?.mesh;
  (self as unknown as Worker).postMessage({ id, field } satisfies FieldReply, mesh ? [mesh.positions.buffer, mesh.units.buffer, mesh.indices.buffer] : []);
};
