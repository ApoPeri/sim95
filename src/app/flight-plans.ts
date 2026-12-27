// Plans a scenario's low-thrust flights in workers before it opens: a spiral takes a tenth of a
// second or more, and planned while opening they held up the page, for seconds on a slow computer.
import { getEarthOrientationModel } from "../core/frames/frames.ts";
import { keepPlannedTimeline, unplannedSpiral } from "../core/maneuvers/propulsion.ts";
import type { Mission, SatelliteAsset } from "../core/types.ts";
import type { FlightJob, FlightPlan } from "./flight-plan-worker.ts";

/** The low-thrust flights of a mission that are still to be planned, each once. */
export function unplannedFlights(mission: Pick<Mission, "satellites">): Map<string, SatelliteAsset> {
  const flights = new Map<string, SatelliteAsset>();
  for (const satellite of mission.satellites) {
    const key = satellite.tle || satellite.ephemeris || satellite.propagator === "numerical" ? null : unplannedSpiral(satellite);
    if (key !== null) flights.set(key, satellite);
  }
  return flights;
}

/**
 * Plans them with up to `most` workers, and resolves once they are kept for the page to use. Never rejects: a flight no
 * worker could plan is planned by the page as it opens the scenario, as is one changed since.
 */
export async function planFlights(flights: ReadonlyMap<string, SatelliteAsset>, most = 4): Promise<void> {
  const waiting = [...flights], { eop } = getEarthOrientationModel();
  // One processor is left for the page.
  const size = Math.min(waiting.length, most, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  await Promise.all(Array.from({ length: size }, () => new Promise<void>(resolve => {
    let worker: Worker;
    try { worker = new Worker(new URL("./flight-plan-worker.ts", import.meta.url), { type: "module" }); } catch { resolve(); return; }
    let key = "";
    const next = (): void => {
      const flight = waiting.shift();
      if (!flight) { worker.terminate(); resolve(); return; }
      key = flight[0];
      const { orbit, propagator, propulsion, maneuvers } = flight[1];
      worker.postMessage({ satellite: { orbit, ...(propagator ? { propagator } : {}), ...(propulsion ? { propulsion } : {}), ...(maneuvers ? { maneuvers } : {}) }, eop: eop ?? null } satisfies FlightJob);
    };
    worker.addEventListener("message", ({ data }: MessageEvent<FlightPlan>) => { if (data) keepPlannedTimeline(key, data); next(); });
    worker.addEventListener("error", event => { event.preventDefault(); worker.terminate(); resolve(); });
    next();
  })));
}
