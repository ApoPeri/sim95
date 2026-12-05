// Trails that stay smooth and cheap while the clock runs.
//
// The window [now + start, now + end] slides every frame. Resampling it from scratch each time
// costs a full window of propagation, and because the sample times slide with the clock, every
// vertex moves on every rebuild: the trail shimmers, and between rebuilds its head lags the
// vehicle and then jumps.
//
// Here time is cut into fixed cells on a grid anchored at the Unix epoch. Each cell is sampled
// once and cached: its two ends, plus extra points wherever the path bends (midpoints are added
// until each piece is straight to within the bend tolerance). As the window slides, only the
// cells newly inside it are computed, and a cell never changes once made, so a renderer can
// upload each cell once and drop it when it leaves the window. The two partial cells at the
// window's edges are not drawn from the grid; the caller joins the cells to the exact positions
// at the window's start and end, which are taken fresh each frame. So the head always sits on
// the vehicle and nothing else moves.
//
// The grid is sized from the orbital period, never from the window alone: a cell longer than a
// fraction of an orbit hides whole bends from the midpoint test (a 30-day window on a 1,500-cell
// budget gave 4.5-hour cells on a 95-minute orbit, drawn as long chords through the Earth). Long
// windows instead cost more cells; the caller trades length and smoothness against its point
// budget (see trailResolution). Cells are filled from the head backwards within a time budget,
// so a long trail appears progressively instead of stalling a frame.
import { EARTH_MU_M3_S2, TAU } from "../constants.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import { moonSurface } from "../frames/body-surface.ts";
import { eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { satelliteBody } from "../scenario/central-body.ts";
import type { SatelliteAsset, Vector3 } from "../types.ts";

export interface TrailPoint {
  readonly t: number;
  readonly eci: Vector3;
  /** Body-fixed position: ECEF, or Moon-fixed (Moon-centred) for a lunar satellite. */
  readonly ecef: Vector3;
  /**
   * The sub-satellite point on the body the satellite orbits: on the WGS84 ellipsoid in ECEF, or,
   * for a lunar satellite, Moon-fixed on the Moon's mean sphere (lifted MOON_TRACK_LIFT_M).
   */
  readonly ground: Vector3;
  /** Inertial velocity (m/s), for the osculating period. */
  readonly velocity: Vector3;
}

/** One grid cell of a trail: its two boundary points and any refinement points between, in time order. */
export interface TrailCell {
  readonly index: number;
  readonly points: readonly TrailPoint[];
}

/** A flattened run of cells (tests and simple consumers). */
export interface TrailBody {
  readonly timesUnixS: readonly number[];
  readonly eciM: readonly Vector3[];
  readonly ecefM: readonly Vector3[];
  readonly groundEcefM: readonly Vector3[];
}

/** Default bend allowed before a midpoint is added: sideways offset over length (~1°). */
export const TRAIL_BEND = 0.002;
/** Offsets below this (m) never need a point. */
const FLAT_M = 0.01;
/** Each cell is split at most 2^MAX_DEPTH ways. */
const MAX_DEPTH = 6;
const MIN_PIECE_S = 0.02;
/** Cells per orbit at least, so the midpoint test sees every bend. */
const MIN_CELLS_PER_REV = 16;
/** Shortest and longest period a trail is sized by. */
const MIN_PERIOD_S = 60;
const MAX_PERIOD_S = 60 * 86400;

/** Height of a lunar ground track above the Moon's mean sphere, so it clears the surface mesh. */
export const MOON_TRACK_LIFT_M = 2000;

export function trailPoint(satellite: SatelliteAsset, timeUnixS: number): TrailPoint {
  const eci = propagateSatellite(satellite, timeUnixS);
  if (satelliteBody(satellite) === "moon") {
    const fixed = moonSurface(timeUnixS).toFixed(eci.positionM);
    const k = (MOON_RADIUS_M + MOON_TRACK_LIFT_M) / Math.hypot(fixed[0], fixed[1], fixed[2]);
    return { t: timeUnixS, eci: eci.positionM, ecef: fixed, ground: [fixed[0] * k, fixed[1] * k, fixed[2] * k], velocity: eci.velocityMps };
  }
  const ecef = eciToEcef(eci).positionM;
  return { t: timeUnixS, eci: eci.positionM, ecef, ground: geodeticToEcef({ ...ecefToGeodetic(ecef), heightM: 0 }), velocity: eci.velocityMps };
}

/**
 * The osculating period (s) about the body the satellite orbits. Escape and impact paths have no
 * closed orbit; they get the circular period at their current radius, the same time scale.
 */
export function trailPeriodS(satellite: SatelliteAsset, point: TrailPoint): number {
  let r = point.eci, v = point.velocity, mu = EARTH_MU_M3_S2;
  if (satelliteBody(satellite) === "moon") {
    const moon = moonStateEci(point.t);
    r = [r[0] - moon.positionM[0], r[1] - moon.positionM[1], r[2] - moon.positionM[2]];
    v = [v[0] - moon.velocityMps[0], v[1] - moon.velocityMps[1], v[2] - moon.velocityMps[2]];
    mu = MOON_GM_M3_S2;
  }
  const radius = Math.hypot(r[0], r[1], r[2]);
  const inverseA = 2 / radius - (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) / mu;
  const a = inverseA > 0 ? 1 / inverseA : radius;
  const period = TAU * Math.sqrt(a ** 3 / mu);
  return Number.isFinite(period) ? Math.min(MAX_PERIOD_S, Math.max(MIN_PERIOD_S, period)) : 5400;
}

/** Distance from m to the line through a and b, and the length a–b. */
function offset(a: Vector3, m: Vector3, b: Vector3): { off: number; length: number } {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const am = [m[0] - a[0], m[1] - a[1], m[2] - a[2]];
  const lengthSq = ab[0]! ** 2 + ab[1]! ** 2 + ab[2]! ** 2;
  const amSq = am[0]! ** 2 + am[1]! ** 2 + am[2]! ** 2;
  if (lengthSq === 0) return { off: Math.sqrt(amSq), length: 0 };
  const along = (am[0]! * ab[0]! + am[1]! * ab[1]! + am[2]! * ab[2]!) / lengthSq;
  return { off: Math.sqrt(Math.max(0, amSq - along * along * lengthSq)), length: Math.sqrt(lengthSq) };
}

function bends(a: Vector3, m: Vector3, b: Vector3, bend: number): boolean {
  const { off, length } = offset(a, m, b);
  return off > FLAT_M && off > bend * length;
}

/**
 * Grid step for a window on an orbit of `periodS`: the requested step, coarsened to about
 * `periodS / pointsPerRev` when the point budget asks for it, but never coarser than a sixteenth
 * of an orbit (finer than that the midpoint test can miss a bend) nor an eighth of the window
 * (so a short trail still curves). Rounded to a power of two times a second, so it does not
 * change as the window slides or the period drifts a little.
 */
export function trailGridS(windowS: number, stepS: number, periodS = Infinity, pointsPerRev = Infinity): number {
  const budgetS = Number.isFinite(periodS) && pointsPerRev > 0 ? periodS / pointsPerRev : 0;
  const raw = Math.max(Math.min(Math.max(stepS, budgetS), periodS / MIN_CELLS_PER_REV, windowS / 8), MIN_PIECE_S);
  return 2 ** Math.round(Math.log2(raw));
}

/** Bend tolerance matching a budget of `pointsPerRev`: a circle sampled that finely needs no refinement. */
export function trailBend(pointsPerRev: number): number {
  return Math.max(TRAIL_BEND, Math.PI / (4 * pointsPerRev) * 1.25);
}

export class TrailCache {
  private readonly boundaries = new Map<number, TrailPoint>();
  private readonly cells = new Map<number, TrailCell>();
  private gridS = 0;
  private bend = TRAIL_BEND;
  private first = 0;
  private last = 0;
  private reachedCell = 0;
  private startPoint: TrailPoint | null = null;
  private endPoint: TrailPoint | null = null;
  private memo: { range: string; body: TrailBody } | null = null;

  private readonly sample: (timeUnixS: number) => TrailPoint;

  constructor(sample: (timeUnixS: number) => TrailPoint) { this.sample = sample; }

  get grid(): number { return this.gridS; }
  /** Exact points at the window's edges, fresh each update. */
  get start(): TrailPoint | null { return this.startPoint; }
  get end(): TrailPoint | null { return this.endPoint; }
  /** The earliest cell filled so far; cells reached ... lastCell-1 are ready. */
  get reached(): number { return this.reachedCell; }
  /** Index of the last whole cell's far boundary: cells end there. */
  get lastCell(): number { return this.last; }
  get cachedCells(): number { return this.cells.size; }

  cell(index: number): TrailCell | undefined { return this.cells.get(index); }
  boundaryPoint(index: number): TrailPoint | undefined { return this.boundaries.get(index); }

  /** A point at any time (not cached). */
  pointAt(timeUnixS: number): TrailPoint { return this.sample(timeUnixS); }

  /**
   * Brings the trail up to date for [startUnixS, endUnixS]. Computes missing cells from the
   * end backwards until `now() > deadline`. Returns true when the set of ready cells changed;
   * the end points change on every call with new times.
   */
  update(startUnixS: number, endUnixS: number, gridS: number, deadline = Infinity, now: () => number = Date.now, bend = TRAIL_BEND): boolean {
    if (gridS !== this.gridS || bend !== this.bend) { this.clear(); this.gridS = gridS; this.bend = bend; }
    if (this.startPoint?.t !== startUnixS) this.startPoint = this.sample(startUnixS);
    if (this.endPoint?.t !== endUnixS) this.endPoint = this.sample(endUnixS);
    // Whole cells inside the window: first ... last-1, with boundary points first ... last.
    const first = Math.ceil(startUnixS / gridS);
    const last = Math.max(first, Math.floor(endUnixS / gridS));
    let reached = last;
    if (last > first) {
      this.boundary(last);
      for (let cell = last - 1; cell >= first; cell -= 1) {
        if (!this.cells.has(cell)) {
          if (now() > deadline) break;
          this.fill(cell);
        }
        reached = cell;
      }
    }
    this.evict(first, last);
    const changed = reached !== this.reachedCell || last !== this.last || first !== this.first;
    this.first = first;
    this.last = last;
    this.reachedCell = reached;
    return changed;
  }

  /** True when every cell of the last window is ready. */
  isComplete(startUnixS: number): boolean {
    return this.gridS === 0 || this.reachedCell <= Math.ceil(startUnixS / this.gridS);
  }

  /** The ready cells from `fromUnixS` on, flattened (O(points): for tests and one-off use). */
  get body(): TrailBody { return this.bodyFrom(-Infinity); }

  bodyFrom(fromUnixS: number): TrailBody {
    const from = Math.max(this.reachedCell, this.gridS ? Math.ceil(fromUnixS / this.gridS) : this.reachedCell);
    const range = `${from}:${this.last}:${this.gridS}`;
    if (this.memo?.range === range) return this.memo.body;
    const timesUnixS: number[] = [], eciM: Vector3[] = [], ecefM: Vector3[] = [], groundEcefM: Vector3[] = [];
    for (let index = from; index < this.last; index += 1) {
      const points = this.cells.get(index)!.points;
      for (let k = index === from ? 0 : 1; k < points.length; k += 1) {
        const point = points[k]!;
        timesUnixS.push(point.t); eciM.push(point.eci); ecefM.push(point.ecef); groundEcefM.push(point.ground);
      }
    }
    const body = { timesUnixS, eciM, ecefM, groundEcefM };
    this.memo = { range, body };
    return body;
  }

  clear(): void {
    this.boundaries.clear();
    this.cells.clear();
    this.first = this.last = this.reachedCell = 0;
    this.memo = null;
    this.startPoint = this.endPoint = null;
  }

  private boundary(cell: number): TrailPoint {
    let point = this.boundaries.get(cell);
    if (!point) { point = this.sample(cell * this.gridS); this.boundaries.set(cell, point); }
    return point;
  }

  private fill(cell: number): void {
    const a = this.boundary(cell), b = this.boundary(cell + 1);
    const points: TrailPoint[] = [a];
    const bend = this.bend;
    const refine = (p: TrailPoint, q: TrailPoint, depth: number): void => {
      if (depth >= MAX_DEPTH || q.t - p.t < 2 * MIN_PIECE_S) return;
      const m = this.sample((p.t + q.t) / 2);
      if (!bends(p.eci, m.eci, q.eci, bend) && !bends(p.ecef, m.ecef, q.ecef, bend) && !bends(p.ground, m.ground, q.ground, bend)) return;
      refine(p, m, depth + 1);
      points.push(m);
      refine(m, q, depth + 1);
    };
    refine(a, b, 0);
    points.push(b);
    this.cells.set(cell, { index: cell, points });
  }

  private evict(first: number, last: number): void {
    const span = last - first;
    if (this.cells.size <= span + 16 && this.boundaries.size <= span + 18) return;
    for (const cell of this.cells.keys()) if (cell < first - 2 || cell >= last + 2) this.cells.delete(cell);
    for (const cell of this.boundaries.keys()) if (cell < first - 2 || cell > last + 2) this.boundaries.delete(cell);
  }
}
