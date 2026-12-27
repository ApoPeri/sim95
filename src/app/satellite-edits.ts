// Applies edits to satellites in the order they were made. One that changes a low-thrust flight
// waits for a worker to plan it, as planning takes a tenth of a second to several seconds and
// would hold up the page; all others apply at once.
import type { Mission, SatelliteAsset } from "../core/types.ts";
import { errorText } from "./dom.ts";
import { planFlights, unplannedFlights } from "./flight-plans.ts";

type Update = (asset: SatelliteAsset) => SatelliteAsset;

export interface SatelliteEdits {
  /**
   * Commits `update` of a satellite. It may run again once the flight is planned, on the satellite as earlier edits left it.
   * With `fields`, all that it sets, it takes the place of a waiting edit that sets no others, and waits only for one that sets some of them.
   */
  edit(id: string, update: Update, message: string, fields?: readonly string[]): void;
  /**
   * Plans flights and then runs `act`, which may commit. `flights` gives the satellites `act` will need planned, each
   * drawn when the one before it is planned; it may run more than once.
   */
  solve(id: string, flights: (asset: SatelliteAsset) => Iterable<SatelliteAsset>, act: () => void): void;
  /** Hears of an edit that failed after it had waited, and was reported. One that fails at once throws. */
  onFailure(listener: () => void): void;
}

interface Host {
  readonly signal: AbortSignal;
  getMission(): Mission;
  commitMission(mission: Mission, message: string): void;
  report(message: string): void;
}

/** What turns `before` into `after`, for a satellite whose other fields may have changed since, and the fields it sets. */
export function changeTo(before: SatelliteAsset, after: SatelliteAsset): { readonly update: Update; readonly fields: readonly string[] } {
  const was = before as unknown as Readonly<Record<string, unknown>>, now = after as unknown as Readonly<Record<string, unknown>>;
  const changed = Object.keys(now).filter(key => now[key] !== was[key]), gone = Object.keys(was).filter(key => !(key in now));
  const update: Update = asset => {
    const next: Record<string, unknown> = { ...asset };
    for (const key of gone) delete next[key];
    for (const key of changed) next[key] = now[key];
    return next as unknown as SatelliteAsset;
  };
  return { update, fields: [...changed, ...gone] };
}

export function satelliteEdits(host: Host, plan: typeof planFlights = planFlights): SatelliteEdits {
  interface Job { readonly id: string; asset: SatelliteAsset | undefined; readonly flights: (asset: SatelliteAsset) => Iterable<SatelliteAsset>; readonly act: () => void; readonly fields: readonly string[] | undefined }
  const waiting: Job[] = [], failures: (() => void)[] = [];
  /** The job whose flight is being planned; null once it is done or a later one has taken its place. */
  let running: Job | null = null, busy = false;
  const find = (id: string): SatelliteAsset | undefined => host.getMission().satellites.find(asset => asset.id === id);

  /** Does the job, and gives the later ones the satellite as it left it. */
  const act = (job: Job): void => {
    job.act();
    const asset = find(job.id);
    for (const later of running ? [running, ...waiting] : waiting) if (later.id === job.id) later.asset = asset;
  };
  /** The job's satellite, or nothing if it is gone: deleted, or another scenario opened. */
  const current = (job: Job): SatelliteAsset | null => {
    const asset = find(job.id);
    if (!asset || !job.asset) return null;
    if (asset !== job.asset) throw new RangeError(`${asset.name} changed while its flight was planned; edit it again`);
    return asset;
  };
  const work = async (): Promise<void> => {
    busy = true;
    try {
      for (let job = waiting.shift(); job; job = waiting.shift()) {
        running = job;
        try {
          const asset = current(job);
          for (const candidate of asset ? job.flights(asset) : []) {
            const flights = unplannedFlights({ satellites: [candidate] });
            if (flights.size === 0) continue;
            host.report("Planning the flight…");
            await plan(flights);
            if (host.signal.aborted) return;
            if (running !== job) break;
          }
          if (running !== job) continue;
          running = null;
          if (current(job)) act(job);
        } catch (error) {
          host.report(errorText(error));
          for (const listener of failures) listener();
        }
      }
    } finally { running = null; busy = false; }
  };
  const add = (id: string, flights: Job["flights"], run: () => void, fields?: readonly string[]): void => {
    const asset = find(id);
    if (!asset) throw new RangeError("That satellite is gone");
    const job: Job = { id, asset, flights, act: run, fields }, replaced = (item: Job) => item.id === id && item.fields?.every(field => fields?.includes(field));
    let ready = true;
    for (const candidate of flights(asset)) if (unplannedFlights({ satellites: [candidate] }).size > 0) { ready = false; break; }
    for (let k = waiting.length - 1; k >= 0; k -= 1) if (replaced(waiting[k]!)) waiting.splice(k, 1);
    if (running && replaced(running)) running = null;
    const before = running ? [running, ...waiting] : waiting;
    if (ready && !before.some(item => item.id === id && !(fields && item.fields && !item.fields.some(field => fields.includes(field))))) { act(job); return; }
    waiting.push(job);
    if (!busy) void work();
  };
  return {
    solve(id, flights, run) { add(id, flights, run); },
    edit(id, update, message, fields) {
      add(id, asset => [update(asset)], () => {
        const mission = host.getMission();
        host.commitMission({ ...mission, satellites: mission.satellites.map(asset => asset.id === id ? update(asset) : asset) }, message);
      }, fields);
    },
    onFailure(listener) { failures.push(listener); },
  };
}
