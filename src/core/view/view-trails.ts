import { eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { Mission, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";

export interface TrailWindow {
  readonly startOffsetS: number;
  readonly endOffsetS: number;
  readonly stepS: number;
}

export interface SatelliteTrail {
  readonly satelliteId: string;
  readonly color: string;
  readonly timesUnixS: readonly number[];
  readonly eciM: readonly Vector3[];
  readonly ecefM: readonly Vector3[];
  readonly groundEcefM: readonly Vector3[];
}

export function trailSampleTimes(timeUnixS: number, window: TrailWindow, maximumSamples = 10000): number[] {
  finite(timeUnixS, "timeUnixS");
  finite(window.startOffsetS, "startOffsetS");
  finite(window.endOffsetS, "endOffsetS");
  finite(window.stepS, "stepS");
  if (window.stepS <= 0) throw new RangeError("Trail timestep must be positive.");
  const start = timeUnixS + Math.min(window.startOffsetS, window.endOffsetS);
  const end = timeUnixS + Math.max(window.startOffsetS, window.endOffsetS);
  finite(start, "trail start");
  finite(end, "trail end");
  const intervals = Math.ceil((end - start) / window.stepS);
  if (!Number.isSafeInteger(maximumSamples) || maximumSamples < 1 || intervals + 1 > maximumSamples) {
    throw new RangeError(`Trail sampling exceeds ${maximumSamples} points; increase the timestep or shorten the offsets.`);
  }
  return Array.from({ length: intervals + 1 }, (_, index) => index === intervals ? end : start + index * window.stepS);
}

export function sampleMissionTrails(mission: Mission, timeUnixS: number, window: TrailWindow): SatelliteTrail[] {
  const timesUnixS = trailSampleTimes(timeUnixS, window);
  if (timesUnixS.length * mission.satellites.length > 100000) {
    throw new RangeError("Trails exceed 100000 satellite samples; increase the timestep or shorten the offsets.");
  }
  return mission.satellites.map((satellite) => {
    const eciM: Vector3[] = [];
    const ecefM: Vector3[] = [];
    const groundEcefM: Vector3[] = [];
    for (const time of timesUnixS) {
      const eci = propagateSatellite(satellite, time);
      const ecef = eciToEcef(eci);
      eciM.push(eci.positionM);
      ecefM.push(ecef.positionM);
      groundEcefM.push(geodeticToEcef({ ...ecefToGeodetic(ecef.positionM), heightM: 0 }));
    }
    return { satelliteId: satellite.id, color: satellite.color, timesUnixS, eciM, ecefM, groundEcefM };
  });
}
