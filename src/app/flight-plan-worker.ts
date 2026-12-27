// Plans low-thrust flights one at a time, as flight-plans.ts hands them out.
import { createIau76Fk5Model, type EopTable } from "../core/frames/earth-orientation.ts";
import { setEarthOrientationModel } from "../core/frames/frames.ts";
import { ManeuverTimeline } from "../core/maneuvers/propulsion.ts";
import type { SatelliteAsset } from "../core/types.ts";

export interface FlightJob {
  readonly satellite: Pick<SatelliteAsset, "orbit" | "propagator" | "propulsion" | "maneuvers">;
  readonly eop: EopTable | null;
}
/** The timeline's data, or null for a flight that cannot be planned. */
export type FlightPlan = object | null;

globalThis.addEventListener("message", ({ data: { satellite, eop } }: MessageEvent<FlightJob>) => {
  setEarthOrientationModel(eop ? createIau76Fk5Model(eop) : null);
  let plan: FlightPlan = null;
  try { plan = { ...new ManeuverTimeline(satellite) }; } catch { /* the page plans it again, and says what is wrong */ }
  globalThis.postMessage(plan);
});
