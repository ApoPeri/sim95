import type { AnalysisProgress } from "./coverage.ts";
import { missionTargetResolver, validateMission } from "../scenario/mission.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { hasExtendedConstraints, mountedSensors, sensorBasis, sensorCoversTarget, type SensorTargetResolver } from "../sensors/sensors.ts";
import { scale, subtract } from "../vector.ts";
import type { CartesianState, Mission, SatelliteAsset, Sensor, Vector3 } from "../types.ts";
import { finite, positive } from "../validation.ts";

export type ContactTargetKind = "satellite" | "station" | "mover";

export interface ContactTargetRef {
  readonly kind: ContactTargetKind;
  readonly id: string;
}

export interface SensorContactOptions {
  readonly startUnixS: number;
  readonly durationS: number;
  readonly stepS: number;
}

export interface SensorContactWindow {
  readonly observerId: string;
  readonly sensorId: string;
  readonly targetId: string;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly durationS: number;
  readonly clippedStart: boolean;
  readonly clippedEnd: boolean;
}

export interface SensorContactsResult {
  readonly options: SensorContactOptions;
  readonly observerIds: readonly string[];
  readonly targets: readonly ContactTargetRef[];
  readonly windows: readonly SensorContactWindow[];
}

const maximumSamples = 20000;
const transitionToleranceS = 0.1;
const velocityStepS = 0.5;

export function* findSensorContacts(mission: Mission, observerIds: readonly string[], targets: readonly ContactTargetRef[], options: SensorContactOptions): Generator<AnalysisProgress, SensorContactsResult, void> {
  const { startUnixS, durationS, stepS } = options;
  finite(startUnixS, "startUnixS");
  positive(durationS, "durationS");
  positive(stepS, "stepS");
  if (durationS / stepS > maximumSamples) throw new RangeError(`contact sample count exceeds the ${maximumSamples}-sample limit`);
  validateMission(mission);
  if (observerIds.length === 0) throw new RangeError("Select at least one sensor-bearing observer");
  if (targets.length === 0) throw new RangeError("Select at least one target");
  const observers = observerIds.map(id => {
    const satellite = mission.satellites.find(asset => asset.id === id);
    if (!satellite) throw new RangeError(`Unknown observer satellite ${id}`);
    return satellite;
  });
  const resolve = missionTargetResolver(mission);
  // Every pair is tested at the same instants, so positions and sensor axes are kept per instant.
  let instantS = Number.NaN;
  const targetAt = new Map<string, Vector3 | null>();
  const stateAt = new Map<SatelliteAsset, CartesianState<"ECI">>();
  const basisAt = new Map<Sensor, ReturnType<typeof sensorBasis>>();
  const setInstant = (timeUnixS: number): void => {
    if (timeUnixS === instantS) return;
    instantS = timeUnixS;
    targetAt.clear(); stateAt.clear(); basisAt.clear();
  };
  const resolveTarget: SensorTargetResolver = (id, timeUnixS) => {
    if (timeUnixS !== instantS) return resolve(id, timeUnixS);
    let position = targetAt.get(id);
    if (position === undefined) { position = resolve(id, timeUnixS); targetAt.set(id, position); }
    return position;
  };
  for (const target of targets) {
    const known = target.kind === "satellite" ? mission.satellites : target.kind === "station" ? mission.stations : mission.movers ?? [];
    if (!known.some(asset => asset.id === target.id)) throw new RangeError(`Unknown ${target.kind} target ${target.id}`);
  }

  const endUnixS = startUnixS + durationS;
  const sampleCount = Math.ceil(durationS / stepS);
  const pairs = targets.flatMap(target => observers.filter(observer => observer.id !== target.id)
    .flatMap(observer => mountedSensors(observer).map(sensor => ({ target, observer, sensor }))));
  const covered = (pair: (typeof pairs)[number], timeUnixS: number): boolean => {
    setInstant(timeUnixS);
    const targetEci = resolveTarget(pair.target.id, timeUnixS);
    if (targetEci === null) return false;
    // The angular-rate limit and expression gate need the target's velocity; take it
    // from a central difference of the resolver (satellites, stations and movers alike).
    let targetVelocity;
    if (hasExtendedConstraints(pair.sensor)) {
      const before = resolveTarget(pair.target.id, timeUnixS - velocityStepS);
      const after = resolveTarget(pair.target.id, timeUnixS + velocityStepS);
      if (before && after) targetVelocity = scale(subtract(after, before), 1 / (2 * velocityStepS));
    }
    let state = stateAt.get(pair.observer);
    if (!state) { state = propagateSatellite(pair.observer, timeUnixS); stateAt.set(pair.observer, state); }
    let basis = basisAt.get(pair.sensor);
    if (!basis) { basis = sensorBasis(pair.sensor, state, resolveTarget); basisAt.set(pair.sensor, basis); }
    return sensorCoversTarget(pair.sensor, state, targetEci, resolveTarget, targetVelocity, basis);
  };
  const refine = (pair: (typeof pairs)[number], beforeS: number, afterS: number, beforeValue: boolean): number => {
    let low = beforeS;
    let high = afterS;
    while (high - low > transitionToleranceS) {
      const middle = (low + high) / 2;
      if (covered(pair, middle) === beforeValue) low = middle; else high = middle;
    }
    return (low + high) / 2;
  };

  const windows: SensorContactWindow[] = [];
  const openStart = new Map<number, { startUnixS: number; clippedStart: boolean }>();
  const previous = new Array<boolean>(pairs.length).fill(false);
  for (let sample = 0; sample <= sampleCount; sample += 1) {
    const timeUnixS = Math.min(startUnixS + sample * stepS, endUnixS);
    const previousTimeUnixS = Math.max(startUnixS, timeUnixS - stepS);
    for (let index = 0; index < pairs.length; index += 1) {
      const pair = pairs[index]!;
      const now = covered(pair, timeUnixS);
      if (sample === 0) {
        if (now) openStart.set(index, { startUnixS, clippedStart: true });
      } else if (now && !previous[index]) {
        openStart.set(index, { startUnixS: refine(pair, previousTimeUnixS, timeUnixS, false), clippedStart: false });
      } else if (!now && previous[index]) {
        const open = openStart.get(index)!;
        const end = refine(pair, previousTimeUnixS, timeUnixS, true);
        windows.push({ observerId: pair.observer.id, sensorId: pair.sensor.id, targetId: pair.target.id, startUnixS: open.startUnixS, endUnixS: end, durationS: end - open.startUnixS, clippedStart: open.clippedStart, clippedEnd: false });
        openStart.delete(index);
      }
      previous[index] = now;
    }
    yield { completed: sample + 1, total: sampleCount + 1 };
  }
  for (const [index, open] of openStart) {
    const pair = pairs[index]!;
    windows.push({ observerId: pair.observer.id, sensorId: pair.sensor.id, targetId: pair.target.id, startUnixS: open.startUnixS, endUnixS, durationS: endUnixS - open.startUnixS, clippedStart: open.clippedStart, clippedEnd: true });
  }
  windows.sort((first, second) => first.startUnixS - second.startUnixS || (first.targetId < second.targetId ? -1 : first.targetId > second.targetId ? 1 : 0));
  return { options, observerIds, targets, windows };
}
