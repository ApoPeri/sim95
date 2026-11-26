// The battery state-of-charge / thermal integrator for the selected satellite only.
// SoC is a path integral from the mission epoch, so it is computed on demand for the
// satellite in the Properties panel and dropped when the selection moves on, instead of
// being kept (and re-integrated) for every satellite that was ever selected. The Bus and
// Maneuvers panels share this one instance.
import { BusPropagator } from "../../core/spacecraft/bus.ts";
import type { Mission, SatelliteAsset, SatelliteBus } from "../../core/types.ts";

export const BUS_STEP_S = 30;
// Chart samples: one per integration step so eclipse entry/exit (minutes long) are
// resolved, capped so very long spans stay cheap to draw.
const MAX_CHART_SAMPLES = 2000;

let entry: { readonly id: string; readonly key: string; readonly propagator: BusPropagator } | null = null;

export function selectedBusPropagator(mission: Mission, satellite: SatelliteAsset & { bus: SatelliteBus }): BusPropagator {
  const key = JSON.stringify([mission.epochUnixS, satellite.orbit, satellite.propagator, satellite.forceModel, satellite.tle, satellite.bus, satellite.propulsion, satellite.maneuvers]);
  if (entry?.id === satellite.id && entry.key === key) return entry.propagator;
  entry = { id: satellite.id, key, propagator: new BusPropagator(satellite, mission.epochUnixS, BUS_STEP_S) };
  return entry.propagator;
}

// Release the integrator when no satellite with a bus is selected.
export function releaseBusPropagator(selectedId: string | null): void {
  if (entry && entry.id !== selectedId) entry = null;
}

export function busChartSampleCount(spanS: number): number {
  return Math.min(MAX_CHART_SAMPLES, Math.max(120, Math.ceil(spanS / BUS_STEP_S) + 1));
}
