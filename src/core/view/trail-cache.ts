// Trails that stay smooth and cheap while the clock runs.
//
// The window [now + start, now + end] slides every frame. Resampling it from scratch each time
// costs a full window of propagation, and because the sample times slide with the clock, every
// vertex moves on every rebuild: the trail shimmers, and between rebuilds its head lags the
// vehicle and then jumps.
//
// Here time is cut into fixed cells on a grid anchored at the Unix epoch. Each cell is sampled
// once and cached: its start, plus extra points wherever the path bends (midpoints are added
// until each piece is straight to about a degree). As the window slides, only the cells newly
// inside it are computed. The two partial cells at the window's edges are not drawn from the
// grid; the caller joins the body to the exact positions at the window's start and end, which
// are taken fresh each frame. So the head always sits on the vehicle and nothing else moves.
//
// The cost of a cell follows the path's curvature, not the window's length: a lunar transfer gets
// dense points round perigee and few along its slow outer arc, and a rocket's arc stays smooth at
// any zoom. Cells are filled from the head backwards within a time budget, so a long trail
// appears progressively instead of stalling a frame.
import { eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { SatelliteAsset, Vector3 } from "../types.ts";

export interface TrailPoint {
  readonly t: number;
  readonly eci: Vector3;
  readonly ecef: Vector3;
  readonly ground: Vector3;
}

/** The cached body of a trail: whole grid cells, in time order. */
export interface TrailBody {
  readonly timesUnixS: readonly number[];
  readonly eciM: readonly Vector3[];
  readonly ecefM: readonly Vector3[];
  readonly groundEcefM: readonly Vector3[];
}

/** Piece bends allowed before a midpoint is added: sideways offset over length (~1°). */
const BEND = 0.002;
/** Offsets below this (m) never need a point. */
const FLAT_M = 0.01;
/** Each cell is split at most 2^MAX_DEPTH ways. */
const MAX_DEPTH = 6;
const MIN_PIECE_S = 0.02;

export function trailPoint(satellite: SatelliteAsset, timeUnixS: number): TrailPoint {
  const eci = propagateSatellite(satellite, timeUnixS);
  const ecef = eciToEcef(eci).positionM;
  return { t: timeUnixS, eci: eci.positionM, ecef, ground: geodeticToEcef({ ...ecefToGeodetic(ecef), heightM: 0 }) };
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

function bends(a: Vector3, m: Vector3, b: Vector3): boolean {
  const { off, length } = offset(a, m, b);
  return off > FLAT_M && off > BEND * length;
}

/**
 * Grid step for a window: the requested step, but no coarser than an eighth of the window (so
 * a short trail still curves) and no finer than `cells` pieces across it (so a long one stays
 * cheap; refinement adds detail where it is needed). Rounded to a power of two times a second,
 * so it does not change as the window slides.
 */
export function trailGridS(windowS: number, stepS: number, cells = 1500): number {
  const raw = Math.max(Math.min(stepS, windowS / 8), windowS / cells, MIN_PIECE_S);
  return 2 ** Math.round(Math.log2(raw));
}

export class TrailCache {
  private readonly boundaries = new Map<number, TrailPoint>();
  /** Per cell: the points strictly inside it, from refinement. */
  private readonly interiors = new Map<number, readonly TrailPoint[]>();
  private gridS = 0;
  private range = "";
  private current: TrailBody = { timesUnixS: [], eciM: [], ecefM: [], groundEcefM: [] };
  private startPoint: TrailPoint | null = null;
  private endPoint: TrailPoint | null = null;

  private readonly sample: (timeUnixS: number) => TrailPoint;

  constructor(sample: (timeUnixS: number) => TrailPoint) { this.sample = sample; }

  get body(): TrailBody { return this.current; }
  get start(): TrailPoint | null { return this.startPoint; }
  get end(): TrailPoint | null { return this.endPoint; }
  get cachedCells(): number { return this.interiors.size; }

  /**
   * Brings the trail up to date for [startUnixS, endUnixS]. Computes missing cells from the
   * end backwards until `now() > deadline`. Returns true when the body changed (the caller must
   * redraw it); the end points change on every call with new times.
   */
  update(startUnixS: number, endUnixS: number, gridS: number, deadline = Infinity, now: () => number = Date.now): boolean {
    if (gridS !== this.gridS) { this.clear(); this.gridS = gridS; }
    if (this.startPoint?.t !== startUnixS) this.startPoint = this.sample(startUnixS);
    if (this.endPoint?.t !== endUnixS) this.endPoint = this.sample(endUnixS);
    // Whole cells inside the window: first ... last-1, with boundary points first ... last.
    const first = Math.ceil(startUnixS / gridS);
    const last = Math.floor(endUnixS / gridS);
    let reached = last;
    if (last > first) {
      this.boundary(last);
      for (let cell = last - 1; cell >= first; cell -= 1) {
        if (!this.interiors.has(cell)) {
          if (now() > deadline) break;
          this.fill(cell);
        }
        reached = cell;
      }
    }
    this.evict(first, last);
    const range = `${reached}:${last}`;
    if (range === this.range) return false;
    this.range = range;
    this.current = this.assemble(reached, last);
    return true;
  }

  /** True when every cell of the last window is in the body. */
  isComplete(startUnixS: number): boolean {
    const [reached] = this.range.split(":").map(Number);
    return reached === undefined || reached <= Math.ceil(startUnixS / this.gridS);
  }

  clear(): void {
    this.boundaries.clear();
    this.interiors.clear();
    this.range = "";
    this.current = { timesUnixS: [], eciM: [], ecefM: [], groundEcefM: [] };
    this.startPoint = this.endPoint = null;
  }

  private boundary(cell: number): TrailPoint {
    let point = this.boundaries.get(cell);
    if (!point) { point = this.sample(cell * this.gridS); this.boundaries.set(cell, point); }
    return point;
  }

  private fill(cell: number): void {
    const interior: TrailPoint[] = [];
    const refine = (a: TrailPoint, b: TrailPoint, depth: number): void => {
      if (depth >= MAX_DEPTH || b.t - a.t < 2 * MIN_PIECE_S) return;
      const m = this.sample((a.t + b.t) / 2);
      if (!bends(a.eci, m.eci, b.eci) && !bends(a.ecef, m.ecef, b.ecef)) return;
      refine(a, m, depth + 1);
      interior.push(m);
      refine(m, b, depth + 1);
    };
    refine(this.boundary(cell), this.boundary(cell + 1), 0);
    this.interiors.set(cell, interior);
  }

  private evict(first: number, last: number): void {
    const span = last - first;
    if (this.interiors.size <= span + 16 && this.boundaries.size <= span + 18) return;
    for (const cell of this.interiors.keys()) if (cell < first - 2 || cell >= last + 2) this.interiors.delete(cell);
    for (const cell of this.boundaries.keys()) if (cell < first - 2 || cell > last + 2) this.boundaries.delete(cell);
  }

  private assemble(from: number, to: number): TrailBody {
    const timesUnixS: number[] = [], eciM: Vector3[] = [], ecefM: Vector3[] = [], groundEcefM: Vector3[] = [];
    const push = (point: TrailPoint): void => { timesUnixS.push(point.t); eciM.push(point.eci); ecefM.push(point.ecef); groundEcefM.push(point.ground); };
    if (to <= from) return { timesUnixS, eciM, ecefM, groundEcefM };
    for (let cell = from; cell < to; cell += 1) {
      push(this.boundaries.get(cell)!);
      for (const point of this.interiors.get(cell)!) push(point);
    }
    push(this.boundaries.get(to)!);
    return { timesUnixS, eciM, ecefM, groundEcefM };
  }
}
