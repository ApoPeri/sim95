// The mesh of all sensors' volumes: for each a side from the apex to the edge of its cap, and the
// cap in rings about its centre. A cap is drawn in one flat colour, so its rings only have to
// follow the ground: a low satellite's needs one or two, one that sees the limb needs them all.
import { BufferAttribute, BufferGeometry, DynamicDrawUsage } from "three";

/** Most rings a cap is cut into. */
export const MOST_CAP_RINGS = 12;
/** The widest a cell may be at the centre of its body, rad. Its middle lies 1 part in 5000 of the radius below its corners: caps float twenty times higher. */
const WIDEST_CELL_RAD = 0.04;
/** Among this many cones and more, cells may be twice as wide: 1 part in 1250, and no cap is looked at closely. */
const MANY_CONES = 100;
/** The widest cell for a picture with so many cones, rad. */
export const widestCellRad = (cones: number): number => cones >= MANY_CONES ? 2 * WIDEST_CELL_RAD : WIDEST_CELL_RAD;

/** Rings for a cap whose widest cell measured `widestRad` when it was cut into `rings`. Fewer only when well within the limit, so that it does not flicker between two numbers. */
export function ringsFor(rings: number, widestRad: number, limitRad = WIDEST_CELL_RAD): number {
  const needed = Math.ceil(rings * widestRad / limitRad);
  if (needed > rings) return Math.min(MOST_CAP_RINGS, needed);
  return Math.min(rings, Math.max(1, Math.ceil(1.3 * rings * widestRad / limitRad)));
}

const verticesOf = (rings: number, samples: number): number => 2 + rings * samples;

/** Room for `capacity` sensors, however finely each is cut. */
export function createCapGeometry(capacity: number, samples: number): BufferGeometry {
  const vertices = Math.max(1, capacity) * verticesOf(MOST_CAP_RINGS, samples), geometry = new BufferGeometry();
  for (const name of ["position", "color"]) geometry.setAttribute(name, new BufferAttribute(new Float32Array(vertices * 3), 3).setUsage(DynamicDrawUsage));
  geometry.setIndex(new BufferAttribute(new Uint32Array(Math.max(1, capacity) * samples * 6 * MOST_CAP_RINGS), 1).setUsage(DynamicDrawUsage));
  geometry.setDrawRange(0, 0);
  return geometry;
}

/** Which vertices are whose. The triangles are written again only when that changes. */
export class CapLayout {
  private readonly samples: number;
  /** For each sensor its rings, negative for a cap open in the middle. */
  private cuts = new Int8Array(64);
  private known = 0;
  private count = 0;
  private changedFrom = Infinity;
  private indices = 0;
  /** The next sensor's first vertex. */
  vertices = 0;

  constructor(samples: number) { this.samples = samples; }

  /** Starts over with the first sensor. `fresh`: for a new geometry. */
  begin(fresh: boolean): void {
    if (fresh) this.known = 0;
    this.count = 0;
    this.vertices = 0;
    this.changedFrom = Infinity;
  }

  /** How the next sensor was cut last time. */
  get last(): number { return this.count < this.known ? Math.abs(this.cuts[this.count]!) : MOST_CAP_RINGS; }

  /** Adds the next sensor: the apex, the cap's centre, then its rings outwards. True if its vertices are not where they were. */
  add(rings: number, filled: boolean): boolean {
    const cut = filled ? rings : -rings, at = this.count;
    if (at >= this.cuts.length) { const more = new Int8Array(this.cuts.length * 2); more.set(this.cuts); this.cuts = more; }
    if (at >= this.known || this.cuts[at] !== cut) { this.cuts[at] = cut; this.changedFrom = Math.min(this.changedFrom, at); }
    this.count += 1;
    this.vertices += verticesOf(rings, this.samples);
    return at >= this.changedFrom;
  }

  /** Writes the triangles if they are not the same as before, and says how many indices to draw. */
  finish(geometry: BufferGeometry): number {
    const { samples, count } = this;
    if (this.changedFrom === Infinity && count === this.known) return this.indices;
    const attribute = geometry.getIndex()!, index = attribute.array as Uint32Array;
    let to = 0, base = 0;
    for (let sensor = 0; sensor < count; sensor += 1) {
      const rings = Math.abs(this.cuts[sensor]!), filled = this.cuts[sensor]! > 0, ring = (r: number): number => base + 2 + (r - 1) * samples, edge = ring(rings), first = ring(1);
      for (let k = 0; k < samples; k += 1) {
        const next = (k + 1) % samples;
        index[to] = base; index[to + 1] = edge + k; index[to + 2] = edge + next; to += 3;
        // Not over a hole: seen down the boresight it would read as filled.
        if (filled) { index[to] = base + 1; index[to + 1] = first + next; index[to + 2] = first + k; to += 3; }
        for (let r = 1; r < rings; r += 1) {
          const a = ring(r), c = a + samples;
          index[to] = a + k; index[to + 1] = c + k; index[to + 2] = c + next;
          index[to + 3] = a + k; index[to + 4] = c + next; index[to + 5] = a + next;
          to += 6;
        }
      }
      base += verticesOf(rings, samples);
    }
    attribute.clearUpdateRanges();
    if (to > 0) attribute.addUpdateRange(0, to);
    attribute.needsUpdate = true;
    this.known = count;
    this.indices = to;
    return to;
  }
}

/** A cap's edge as one closed smooth curve: `samples` + 1 points, the last being the first again, and their tangents. */
export interface CapEdge {
  readonly points: Float64Array;
  readonly tangents: Float64Array;
  /** How far each segment's curve strays from its chord. */
  readonly sags: Float64Array;
  /** A sphere about the curve, and the largest sag on it. */
  cx: number; cy: number; cz: number; radius: number; sag: number;
}
export function newCapEdge(samples: number): CapEdge {
  return { points: new Float64Array((samples + 1) * 3), tangents: new Float64Array((samples + 1) * 3), sags: new Float64Array(samples), cx: 0, cy: 0, cz: 0, radius: 0, sag: 0 };
}

/**
 * Fills in the edge from the `samples` ray ends at `points`, from ray `edge` on, raised by `lift` about the
 * centre of the body they are on (the Moon's is at `moon`). False if it is no closed smooth curve: part of it is
 * in space or not drawn, or it turns a corner sharper than `cornerCos`.
 */
export function closedCapEdge(out: CapEdge, points: Float64Array, bodies: Uint8Array, empty: Uint8Array, edge: number, samples: number, lift: number, moon: readonly [number, number, number], unitM: number, spaceBody: number, moonBody: number, cornerCos: number): boolean {
  const body = bodies[edge]!, ox = body === moonBody ? moon[0] : 0, oy = body === moonBody ? moon[1] : 0, oz = body === moonBody ? moon[2] : 0, to = out.points, last = samples * 3;
  if (body === spaceBody) return false;
  let sx = 0, sy = 0, sz = 0;
  for (let k = 0; k < samples; k += 1) {
    const from = (edge + k) * 3, at = k * 3;
    if (bodies[edge + k] !== body || empty[k] === 1) return false;
    const x = (ox + (points[from]! - ox) * lift) / unitM, y = (oz + (points[from + 2]! - oz) * lift) / unitM, z = -(oy + (points[from + 1]! - oy) * lift) / unitM;
    to[at] = x; to[at + 1] = y; to[at + 2] = z;
    sx += x; sy += y; sz += z;
  }
  to[last] = to[0]!; to[last + 1] = to[1]!; to[last + 2] = to[2]!;
  // The slope of the curve through a point and its neighbours, a step of one apart.
  const slope = out.tangents;
  let bx = to[0]! - to[last - 3]!, by = to[1]! - to[last - 2]!, bz = to[2]! - to[last - 1]!, before = Math.sqrt(bx * bx + by * by + bz * bz);
  for (let at = 0; at < last; at += 3) {
    const ax = to[at + 3]! - to[at]!, ay = to[at + 4]! - to[at + 1]!, az = to[at + 5]! - to[at + 2]!, after = Math.sqrt(ax * ax + ay * ay + az * az);
    if (!(after > 0) || (bx * ax + by * ay + bz * az) < cornerCos * before * after) return false;
    slope[at] = 0.5 * (ax + bx); slope[at + 1] = 0.5 * (ay + by); slope[at + 2] = 0.5 * (az + bz);
    bx = ax; by = ay; bz = az; before = after;
  }
  slope[last] = slope[0]!; slope[last + 1] = slope[1]!; slope[last + 2] = slope[2]!;
  const cx = sx / samples, cy = sy / samples, cz = sz / samples;
  let far = 0, most = 0;
  for (let k = 0, at = 0; k < samples; k += 1, at += 3) {
    const mx = slope[at]! - slope[at + 3]!, my = slope[at + 1]! - slope[at + 4]!, mz = slope[at + 2]! - slope[at + 5]!, sag = Math.sqrt(mx * mx + my * my + mz * mz) / 8;
    const dx = to[at]! - cx, dy = to[at + 1]! - cy, dz = to[at + 2]! - cz;
    out.sags[k] = sag;
    most = Math.max(most, sag);
    far = Math.max(far, dx * dx + dy * dy + dz * dz);
  }
  out.cx = cx; out.cy = cy; out.cz = cz; out.radius = Math.sqrt(far) + most; out.sag = most;
  return true;
}
