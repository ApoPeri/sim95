// The trails on screen: one TrailCache per satellite shown (src/core/view/trail-cache.ts), brought
// up to date every frame. Each trail kind (ECI, ECEF, ground track) has its own length in
// orbits of that satellite, and all three draw from the same cache, so they share samples.
//
// What leaves here is cheap to diff: per kind, each satellite's run of ready cells (first ...
// last-1 of its cache). Cells never change once made, so the viewer uploads a cell once when it
// enters the window and blanks it when it leaves (see trail-arena.ts); nothing is reassembled
// per frame. The short end pieces that join each run to the vehicle's exact positions at the
// window's edges change every frame and are drawn on their own.
import { TrailCache, trailBend, trailGridS, trailPeriodS, trailPoint, type TrailCell, type TrailPoint } from "../../core/view/trail-cache.ts";
import { satelliteBody } from "../../core/scenario/central-body.ts";
import { moonPositionEciM } from "../../core/environment/moon.ts";
import type { CentralBody, Mission, SatelliteAsset } from "../../core/types.ts";

/** "moon": the inertial path as seen from the Moon, drawn round the Moon where it is now. */
export type TrailKind = "eci" | "ecef" | "ground" | "moon";
export const TRAIL_KINDS: readonly TrailKind[] = ["eci", "ecef", "ground", "moon"];

/** How far the Moon's pull rules a path (its sphere of influence), m: the Moon-centred trail stops there. */
export const MOON_INFLUENCE_M = 66_183_000;

export interface TrailLengths {
  /** Trail length behind the vehicle, in orbits of each satellite; null hides that kind. */
  readonly eci: number | null;
  readonly ecef: number | null;
  readonly ground: number | null;
  readonly moon?: number | null;
  /** Length ahead of the vehicle, in orbits, shared by all kinds. */
  readonly lead: number;
  /** Longest gap between grid points (s), unless the point budget needs coarser. */
  readonly stepS: number;
}

/** One satellite's ready cells for one kind: cache cells first ... last-1. */
export interface TrailSpan {
  readonly satelliteId: string;
  readonly color: string;
  readonly cache: TrailCache;
  /** The body the satellite orbits: a lunar satellite's ground track lies Moon-fixed on the Moon. */
  readonly body: CentralBody;
  readonly first: number;
  readonly last: number;
}

export interface TrailEnds {
  readonly satelliteId: string;
  readonly color: string;
  readonly body: CentralBody;
  /** Pieces from an exact window edge to the cells (or edge to edge when there are none). */
  readonly pairs: readonly (readonly [TrailPoint, TrailPoint])[];
}

export type TrailSpans = { readonly [K in TrailKind]: readonly TrailSpan[] };
export type TrailEndSet = { readonly [K in TrailKind]: readonly TrailEnds[] };

/** Points the whole set aims for; split between the satellites and orbits shown. */
const POINT_BUDGET = 240_000;
/** Points per orbit: the most a trail gets, and the fewest before trails are shortened instead. */
const MAX_POINTS_PER_REV = 512;
const MIN_POINTS_PER_REV = 96;
/** Longest trail, either side of the vehicle. */
export const TRAIL_MAX_S = 30 * 86400;
export const MAX_TRAILED_SATELLITES = 2000;

interface Entry {
  /** The latest object describing this satellite; `path` says whether it still flies the same way. */
  satellite: SatelliteAsset;
  readonly path: string;
  readonly cache: TrailCache;
  periodS: number;
  periodAtS: number;
  /** Exact start point of each kind's window, kept while its time is unchanged. */
  readonly starts: Map<TrailKind, TrailPoint>;
}

/** Longest an edited satellite's old trail stands in for the new one, ms. */
const PENDING_MS = 400;

const signatures = new WeakMap<SatelliteAsset, string>();
/**
 * Everything that decides where a satellite flies. The mission store copies the whole mission on
 * every commit, so an untouched satellite arrives as a new object: identity says nothing.
 */
function pathSignature(satellite: SatelliteAsset): string {
  let signature = signatures.get(satellite);
  if (signature === undefined) {
    const { id: _id, name: _name, color: _color, groupId: _groupId, sensors: _sensors, ...path } = satellite;
    signatures.set(satellite, signature = JSON.stringify(path));
  }
  return signature;
}

const newEntry = (satellite: SatelliteAsset): Entry =>
  ({ satellite, path: pathSignature(satellite), cache: new TrailCache(time => trailPoint(satellite, time)), periodS: 0, periodAtS: Number.NaN, starts: new Map() });

const EMPTY: TrailSpans = { eci: [], ecef: [], ground: [], moon: [] };
const EMPTY_ENDS: TrailEndSet = { eci: [], ecef: [], ground: [], moon: [] };

function nearMoon(point: TrailPoint): boolean {
  const moon = moonPositionEciM(point.t);
  return Math.hypot(point.eci[0] - moon[0], point.eci[1] - moon[1], point.eci[2] - moon[2]) < MOON_INFLUENCE_M;
}
const cellsNearMoon = new WeakMap<TrailCell, boolean>();
/** The latest run of cells first ... last-1 that lies wholly within the Moon's influence. */
function lunarRun(cache: TrailCache, first: number, last: number): [number, number] {
  const near = (index: number): boolean => {
    const cell = cache.cell(index)!;
    let value = cellsNearMoon.get(cell);
    if (value === undefined) cellsNearMoon.set(cell, value = cell.points.every(nearMoon));
    return value;
  };
  let end = last;
  while (end > first && !near(end - 1)) end -= 1;
  let start = end;
  while (start > first && near(start - 1)) start -= 1;
  return [start, end];
}

export class TrailSet {
  private readonly entries = new Map<string, Entry>();
  /** An edited satellite's new trail, filled out of sight while its last whole one stays on screen. */
  private readonly pending = new Map<string, { entry: Entry; sinceMs: number }>();
  private mission: Mission | undefined;
  spans: TrailSpans = EMPTY;
  ends: TrailEndSet = EMPTY_ENDS;
  /** False while cells are still being filled in; the caller keeps drawing until it is true. */
  complete = true;
  /** Set when the point budget shortened the trails: how many orbits each was cut to. */
  shortenedToRevs: number | null = null;

  /** Forgets every cached cell (frames model changed, or a new scenario). */
  clear(): void {
    this.entries.clear();
    this.pending.clear();
    this.spans = EMPTY;
    this.ends = EMPTY_ENDS;
    this.complete = true;
    this.shortenedToRevs = null;
  }

  /**
   * `satellites` in priority order (the selected one first): cells are filled in that order
   * until `budgetMs` of this frame is used.
   */
  update(mission: Mission, satellites: readonly SatelliteAsset[], timeUnixS: number, lengths: TrailLengths, budgetMs = 6): void {
    if (mission !== this.mission) {
      // A satellite whose path is unchanged keeps its cells; an edited one is swapped below.
      this.mission = mission;
      const ids = new Set(mission.satellites.map(satellite => satellite.id));
      for (const id of this.entries.keys()) if (!ids.has(id)) { this.entries.delete(id); this.pending.delete(id); }
    }
    const shown = satellites.slice(0, MAX_TRAILED_SATELLITES);
    const behind = Math.max(0, ...TRAIL_KINDS.map(kind => lengths[kind] ?? 0));
    const lead = Math.max(0, lengths.lead);
    // Points per orbit from the budget; below the floor, shorten the trails instead.
    const revs = Math.max(1e-6, (behind + lead) * shown.length);
    const perRev = POINT_BUDGET / revs;
    const pointsPerRev = 2 ** Math.floor(Math.log2(Math.min(MAX_POINTS_PER_REV, Math.max(MIN_POINTS_PER_REV, perRev))));
    const scale = Math.min(1, perRev / MIN_POINTS_PER_REV);
    this.shortenedToRevs = scale < 1 ? Math.round(behind * scale * 100) / 100 : null;
    const bend = trailBend(pointsPerRev);
    const deadline = performance.now() + budgetMs;
    let complete = true;
    const visible = new Set<string>();
    const rows: { entry: Entry; starts: Record<TrailKind, number>; endUnixS: number }[] = [];
    for (const satellite of shown) {
      visible.add(satellite.id);
      let entry = this.entries.get(satellite.id);
      // The same path in a new object (renamed, recoloured, or another satellite edited): same cells.
      if (entry && entry.satellite !== satellite && entry.path === pathSignature(satellite)) entry.satellite = satellite;
      // Only an edit made about now has an old trail worth keeping up: another scenario may reuse the id.
      const stale = entry && entry.satellite !== satellite && (satellite.ephemeris || entry.satellite.ephemeris || !entry.cache.end || Math.abs(entry.cache.end.t - timeUnixS - lead * entry.periodS) > entry.periodS / 4);
      if (!entry || stale) { this.entries.set(satellite.id, entry = newEntry(satellite)); this.pending.delete(satellite.id); }
      if (entry.satellite !== satellite) {
        // Dragging an orbit handle edits the satellite every frame. Dropping its trail each time
        // would blink whenever the new one takes longer than a frame to fill, so the last whole
        // trail is drawn until its replacement is whole too (or PENDING_MS has gone by). A fill
        // under way is finished even if a newer edit has come: the next one starts after it.
        let next = this.pending.get(satellite.id);
        if (!next) this.pending.set(satellite.id, next = { entry: newEntry(satellite), sinceMs: performance.now() });
        if (this.fill(next.entry, timeUnixS, behind, lead, scale, pointsPerRev, lengths.stepS, bend, deadline).complete || performance.now() - next.sinceMs > PENDING_MS) {
          this.entries.set(satellite.id, entry = next.entry);
          this.pending.delete(satellite.id);
        }
        if (entry.satellite !== satellite) complete = false;
      } else this.pending.delete(satellite.id);
      const window = this.fill(entry, timeUnixS, behind, lead, scale, pointsPerRev, lengths.stepS, bend, deadline);
      complete &&= window.complete;
      const span = (orbits: number | null): number => Math.min(TRAIL_MAX_S, (orbits ?? 0) * scale * window.periodS);
      const starts = { eci: timeUnixS - span(lengths.eci), ecef: timeUnixS - span(lengths.ecef), ground: timeUnixS - span(lengths.ground), moon: timeUnixS - span(lengths.moon ?? null) };
      const endUnixS = window.endUnixS;
      rows.push({ entry, starts, endUnixS });
    }
    for (const id of this.entries.keys()) if (!visible.has(id) && this.entries.size > shown.length + 64) { this.entries.delete(id); this.pending.delete(id); }

    const spans: Record<TrailKind, TrailSpan[]> = { eci: [], ecef: [], ground: [], moon: [] };
    const ends: Record<TrailKind, TrailEnds[]> = { eci: [], ecef: [], ground: [], moon: [] };
    for (const { entry, starts, endUnixS } of rows) {
      const { satellite, cache } = entry;
      const grid = cache.grid, last = cache.lastCell, end = cache.end!;
      for (const kind of TRAIL_KINDS) {
        if (lengths[kind] === null || lengths[kind] === undefined) continue;
        const startUnixS = Math.min(starts[kind], endUnixS);
        const wanted = Math.ceil(startUnixS / grid);
        const first = Math.min(last, Math.max(wanted, cache.reached));
        const filled = cache.reached <= wanted;
        const body = satelliteBody(satellite);
        const lunar = kind === "moon", [from, to] = lunar ? lunarRun(cache, first, last) : [first, last];
        spans[kind].push({ satelliteId: satellite.id, color: satellite.color, cache, body, first: from, last: to });
        const pairs: (readonly [TrailPoint, TrailPoint])[] = [];
        let start = entry.starts.get(kind);
        if (filled && start?.t !== startUnixS) {
          start = startUnixS === cache.start?.t ? cache.start : cache.pointAt(startUnixS);
          entry.starts.set(kind, start);
        }
        if (first >= last) {
          if (filled && end.t > startUnixS) pairs.push([start!, end]);
        } else {
          const firstPoint = cache.boundaryPoint(first)!, lastPoint = cache.boundaryPoint(last)!;
          if (filled && startUnixS < firstPoint.t) pairs.push([start!, firstPoint]);
          if (end.t > lastPoint.t) pairs.push([lastPoint, end]);
        }
        ends[kind].push({ satelliteId: satellite.id, color: satellite.color, body, pairs: lunar ? pairs.filter(pair => pair.every(nearMoon)) : pairs });
      }
    }
    // Unchanged when every kind's spans cover the same cells, in the same colours, as last frame.
    const changed = TRAIL_KINDS.some(kind => spans[kind].length !== this.spans[kind].length
        || spans[kind].some((span, index) => { const old = this.spans[kind][index]!; return old.cache !== span.cache || old.satelliteId !== span.satelliteId || old.color !== span.color || old.first !== span.first || old.last !== span.last; }));
    if (changed) this.spans = spans;
    this.ends = ends;
    this.complete = complete;
  }

  /** Brings one trail's cells up to date for the window about `timeUnixS`, until the deadline. */
  private fill(entry: Entry, timeUnixS: number, behind: number, lead: number, scale: number, pointsPerRev: number, stepS: number, bend: number, deadline: number): { complete: boolean; periodS: number; endUnixS: number } {
    const { satellite, cache } = entry;
    // The period from the latest head point; re-read once the clock has moved a tenth of an orbit.
    if (!(Math.abs(timeUnixS - entry.periodAtS) < entry.periodS / 10)) {
      const head = cache.end && Math.abs(cache.end.t - timeUnixS) < 1 ? cache.end : trailPoint(satellite, timeUnixS);
      entry.periodS = trailPeriodS(satellite, head);
      entry.periodAtS = timeUnixS;
    }
    const periodS = entry.periodS;
    const startUnixS = timeUnixS - Math.min(TRAIL_MAX_S, behind * scale * periodS);
    const endUnixS = timeUnixS + Math.min(TRAIL_MAX_S, lead * periodS);
    const gridS = trailGridS(Math.max(endUnixS - startUnixS, 1e-3), stepS, periodS, pointsPerRev);
    cache.update(startUnixS, endUnixS, gridS, deadline, () => performance.now(), bend);
    return { complete: cache.isComplete(startUnixS), periodS, endUnixS };
  }
}
