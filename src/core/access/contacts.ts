import { observeSite, siteBody } from "../scenario/ground-sites.ts";
import { validateMission } from "../scenario/mission.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { Mission } from "../types.ts";
import { finite, positive } from "../validation.ts";

export interface ContactOptions {
  readonly startUnixS: number;
  readonly durationS: number;
  readonly stepS: number;
}

export interface ContactWindow {
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly durationS: number;
  readonly maxElevationRad: number;
  readonly timeOfMaxElevationUnixS: number;
  readonly clippedStart: boolean;
  readonly clippedEnd: boolean;
}

type ContactSample = { timeUnixS: number; elevationRad: number; visible: boolean };

const maximumDurationS = 7 * 86400;
const maximumSamples = 10000;
const maximumEvaluations = 5000000;
const transitionToleranceS = 0.1;
const peakToleranceS = 0.01;
const goldenRatio = (Math.sqrt(5) - 1) / 2;

export function predictContacts(mission: Mission, satelliteId: string, stationId: string, options: ContactOptions): readonly ContactWindow[] {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new RangeError("contact options must be an object");
  const { startUnixS, durationS, stepS } = options;
  finite(startUnixS, "startUnixS");
  positive(durationS, "durationS");
  positive(stepS, "stepS");
  if (durationS > maximumDurationS) throw new RangeError("contact durationS exceeds the 7-day limit");
  const intervalRatio = durationS / stepS;
  if (!Number.isFinite(intervalRatio) || intervalRatio > maximumSamples - 1) throw new RangeError("contact sample count exceeds the 10000-sample limit");
  const intervalCount = Math.max(1, Math.ceil(intervalRatio - 32 * Number.EPSILON * Math.max(1, intervalRatio)));
  const endUnixS = startUnixS + durationS;
  finite(endUnixS, "endUnixS");
  if (endUnixS <= startUnixS || startUnixS + Math.min(stepS, durationS) <= startUnixS
    || Math.max(Math.abs(startUnixS), Math.abs(endUnixS)) * Number.EPSILON > transitionToleranceS / 2) {
    throw new RangeError("contact timestamps have insufficient precision to resolve the requested time steps and 0.1-second transitions");
  }
  validateMission(mission);
  if (typeof satelliteId !== "string" || satelliteId.trim() === "") throw new RangeError("satelliteId must be a nonempty string");
  if (typeof stationId !== "string" || stationId.trim() === "") throw new RangeError("stationId must be a nonempty string");
  const satellite = mission.satellites.find(asset => asset.id === satelliteId);
  const station = mission.stations.find(asset => asset.id === stationId);
  if (!satellite) throw new RangeError(`Unknown satelliteId: ${satelliteId}`);
  if (!station) throw new RangeError(`Unknown stationId: ${stationId}`);
  let evaluations = 0;
  const sample = (timeUnixS: number): ContactSample => {
    evaluations += 1;
    if (evaluations > maximumEvaluations) throw new RangeError("contact evaluation count exceeds the 5000000-evaluation limit");
    const observation = observeSite(station.position, siteBody(station), propagateSatellite(satellite, timeUnixS));
    return { timeUnixS, elevationRad: observation.elevationRad, visible: observation.visible };
  };
  const refineTransition = (first: ContactSample, second: ContactSample): ContactSample => {
    let lower = first;
    let upper = second;
    while (upper.timeUnixS - lower.timeUnixS > transitionToleranceS) {
      const middleUnixS = lower.timeUnixS + (upper.timeUnixS - lower.timeUnixS) / 2;
      if (middleUnixS <= lower.timeUnixS || middleUnixS >= upper.timeUnixS) {
        throw new RangeError("contact transition time cannot be resolved at the timestamp precision");
      }
      const middle = sample(middleUnixS);
      if (middle.visible === lower.visible) lower = middle;
      else upper = middle;
    }
    return lower.visible ? lower : upper;
  };
  // Golden-section search for the highest elevation between the samples either side of the best one.
  // Near the zenith the elevation changes by up to a degree a second, so a sampled peak can be far too low.
  const refineMaximum = (lower: ContactSample, best: ContactSample, upper: ContactSample): ContactSample => {
    let from = lower.timeUnixS, to = upper.timeUnixS, highest = best;
    const probe = (timeUnixS: number): ContactSample => {
      const candidate = sample(timeUnixS);
      if (candidate.visible && candidate.elevationRad > highest.elevationRad) highest = candidate;
      return candidate;
    };
    if (to - from <= peakToleranceS) return best;
    let first = probe(to - goldenRatio * (to - from));
    let second = probe(from + goldenRatio * (to - from));
    while (to - from > peakToleranceS && first.timeUnixS > from && second.timeUnixS < to && first.timeUnixS < second.timeUnixS) {
      if (first.elevationRad >= second.elevationRad) {
        to = second.timeUnixS;
        second = first;
        first = probe(to - goldenRatio * (to - from));
      } else {
        from = first.timeUnixS;
        first = second;
        second = probe(from + goldenRatio * (to - from));
      }
    }
    return highest;
  };
  const windows: ContactWindow[] = [];
  let previous = sample(startUnixS);
  let windowStart: ContactSample | null = previous.visible ? previous : null;
  // The best sample of the open window, with its neighbours inside the window.
  let peak: { before: ContactSample; best: ContactSample; after: ContactSample } | null = windowStart && { before: windowStart, best: windowStart, after: windowStart };
  let latest: ContactSample | null = windowStart;
  let clippedStart = previous.visible;
  const recordMaximum = (candidate: ContactSample): void => {
    if (!candidate.visible) return;
    if (peak === null || latest === null) peak = { before: candidate, best: candidate, after: candidate };
    else if (candidate.elevationRad > peak.best.elevationRad) peak = { before: latest, best: candidate, after: candidate };
    else if (peak.best === latest) peak = { ...peak, after: candidate };
    latest = candidate;
  };
  const finishWindow = (end: ContactSample, clippedEnd: boolean): void => {
    if (windowStart !== null && peak !== null && end.timeUnixS > windowStart.timeUnixS) {
      const maximum = refineMaximum(peak.before, peak.best, peak.after);
      windows.push({
        startUnixS: windowStart.timeUnixS,
        endUnixS: end.timeUnixS,
        durationS: end.timeUnixS - windowStart.timeUnixS,
        maxElevationRad: maximum.elevationRad,
        timeOfMaxElevationUnixS: maximum.timeUnixS,
        clippedStart,
        clippedEnd,
      });
    }
    windowStart = null;
    peak = null;
    latest = null;
  };
  for (let index = 1; index <= intervalCount; index += 1) {
    const timeUnixS = index === intervalCount ? endUnixS : startUnixS + index * stepS;
    if (timeUnixS <= previous.timeUnixS) throw new RangeError("contact sample times are unresolved at the timestamp precision");
    const current = sample(timeUnixS);
    if (current.visible !== previous.visible) {
      const boundary = refineTransition(previous, current);
      if (current.visible) {
        windowStart = boundary;
        recordMaximum(boundary);
        clippedStart = false;
      } else {
        recordMaximum(boundary);
        finishWindow(boundary, false);
      }
    }
    recordMaximum(current);
    previous = current;
  }
  if (windowStart !== null) finishWindow(previous, true);
  return windows;
}
