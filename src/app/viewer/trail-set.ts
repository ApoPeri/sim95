// The trails on screen: one TrailCache per satellite shown (src/core/view/trail-cache.ts), brought
// up to date every frame. Bodies change only when the window crosses a grid cell, so the viewer
// re-uploads them rarely; the short end pieces that join each body to the vehicle's exact
// position at the window's edges change every frame and are drawn on their own.
import { TrailCache, trailGridS, trailPoint, type TrailPoint } from "../../core/view/trail-cache.ts";
import type { Mission, SatelliteAsset } from "../../core/types.ts";
import type { SatelliteTrail, TrailWindow } from "../../core/view/view-trails.ts";

export interface TrailEnds {
  readonly satelliteId: string;
  readonly color: string;
  /** Pieces from an exact window edge to the body (or edge to edge when there is no body). */
  readonly pairs: readonly (readonly [TrailPoint, TrailPoint])[];
}

/** Points the whole set aims for before refinement; split between the satellites shown. */
const POINT_BUDGET = 240_000;
const MAX_CELLS_PER_TRAIL = 1500;
const MIN_CELLS_PER_TRAIL = 120;
export const MAX_TRAILED_SATELLITES = 2000;

export class TrailSet {
  private readonly caches = new Map<string, { satellite: SatelliteAsset; cache: TrailCache }>();
  private mission: Mission | undefined;
  trails: readonly SatelliteTrail[] = [];
  ends: readonly TrailEnds[] = [];
  /** False while cells are still being filled in; the caller keeps drawing until it is true. */
  complete = true;

  /** Forgets every cached cell (frames model changed, or a new scenario). */
  clear(): void {
    this.caches.clear();
    this.trails = [];
    this.ends = [];
    this.complete = true;
  }

  /**
   * `satellites` in priority order (the selected one first): cells are filled in that order
   * until `budgetMs` of this frame is used.
   */
  update(mission: Mission, satellites: readonly SatelliteAsset[], timeUnixS: number, window: TrailWindow, budgetMs = 6): void {
    if (mission !== this.mission) {
      // A satellite whose definition is unchanged keeps its cells; an edited one starts again.
      this.mission = mission;
      for (const [id, entry] of this.caches) if (!mission.satellites.includes(entry.satellite)) this.caches.delete(id);
    }
    const startUnixS = timeUnixS + Math.min(window.startOffsetS, window.endOffsetS);
    const endUnixS = timeUnixS + Math.max(window.startOffsetS, window.endOffsetS);
    const windowS = endUnixS - startUnixS;
    const shown = satellites.slice(0, MAX_TRAILED_SATELLITES);
    const cells = Math.max(MIN_CELLS_PER_TRAIL, Math.min(MAX_CELLS_PER_TRAIL, Math.floor(POINT_BUDGET / Math.max(1, shown.length) / 2)));
    const gridS = trailGridS(Math.max(windowS, 1e-3), window.stepS, cells);
    const deadline = performance.now() + budgetMs;
    let changed = shown.length !== this.trails.length || shown.some((satellite, index) => this.trails[index]?.satelliteId !== satellite.id);
    let complete = true;
    const ends: TrailEnds[] = [];
    const visible = new Set<string>();
    for (const satellite of shown) {
      visible.add(satellite.id);
      let entry = this.caches.get(satellite.id);
      if (!entry || entry.satellite !== satellite) {
        entry = { satellite, cache: new TrailCache(time => trailPoint(satellite, time)) };
        this.caches.set(satellite.id, entry);
        changed = true;
      }
      const cache = entry.cache;
      if (cache.update(startUnixS, endUnixS, gridS, deadline, () => performance.now())) changed = true;
      const filled = cache.isComplete(startUnixS);
      complete &&= filled;
      const body = cache.body;
      const pairs: (readonly [TrailPoint, TrailPoint])[] = [];
      const start = cache.start!, end = cache.end!;
      if (body.timesUnixS.length === 0) {
        if (filled && end.t > start.t) pairs.push([start, end]);
      } else {
        const last = body.timesUnixS.length - 1;
        if (filled && start.t < body.timesUnixS[0]!) pairs.push([start, { t: body.timesUnixS[0]!, eci: body.eciM[0]!, ecef: body.ecefM[0]!, ground: body.groundEcefM[0]! }]);
        if (end.t > body.timesUnixS[last]!) pairs.push([{ t: body.timesUnixS[last]!, eci: body.eciM[last]!, ecef: body.ecefM[last]!, ground: body.groundEcefM[last]! }, end]);
      }
      ends.push({ satelliteId: satellite.id, color: satellite.color, pairs });
    }
    for (const id of this.caches.keys()) if (!visible.has(id) && this.caches.size > shown.length + 64) this.caches.delete(id);
    if (changed) this.trails = shown.map(satellite => ({ satelliteId: satellite.id, color: satellite.color, ...this.caches.get(satellite.id)!.cache.body }));
    this.ends = ends;
    this.complete = complete;
  }
}
