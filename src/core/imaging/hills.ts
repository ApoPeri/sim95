// Which height tiles a sensor's slanted view of real ground takes. A line of sight can meet a hill
// anywhere between where it passes the height of the tallest one and where it meets the sea.
import { WGS84_SEMI_MAJOR_AXIS_M as A, WGS84_SEMI_MINOR_AXIS_M as B } from "../constants.ts";
import type { Vector3 } from "../types.ts";
import { type TileId, tilePosition } from "./ground-map.ts";
import { TILE_CELLS, tileSideM } from "./ground-tile.ts";
import type { SensorSight } from "./sensor-view.ts";

/** Taller than any mountain, m. */
export const TALLEST_M = 9000;
/** Tiles a side of the window of heights a picture can draw on. */
export const HILL_WINDOW = 8;
/** The tiles hold heights to this zoom and finer; closer than the other nothing is asked for. */
export const HILL_LEAST_ZOOM = 2, HILL_MOST_ZOOM = 12;
/** Lines of sight each way that the tiles are chosen by. */
const RAYS = 16;

/** Where a line of sight goes into and out of the Earth, were it this much larger, m along it; null if it passes by. */
export function throughShell(fromEcefM: Vector3, way: Vector3, heightM: number): readonly [number, number] | null {
  const across = A + heightM, tall = B + heightM, o = [fromEcefM[0] / across, fromEcefM[1] / across, fromEcefM[2] / tall] as const, d = [way[0] / across, way[1] / across, way[2] / tall] as const;
  const a = d[0] ** 2 + d[1] ** 2 + d[2] ** 2, b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2], disc = b * b - a * (o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - 1);
  if (disc < 0 || b > 0) return null;
  return [(-b - Math.sqrt(disc)) / a, (-b + Math.sqrt(disc)) / a];
}

/** A stretch of ground some line of sight may touch, in map units (the whole map being 1) from the middle; nearM is its range. */
export interface Stretch { readonly from: readonly [number, number]; readonly to: readonly [number, number]; readonly nearM: number }

/** The ground a view may touch if nothing on it is taller than this. */
export function stretchesOf(sight: SensorSight, middle: { readonly x: number; readonly y: number }, highM: number): Stretch[] {
  const out: Stretch[] = [], { positionEcefM: from } = sight;
  const place = (way: Vector3, rangeM: number, heightM: number): readonly [number, number] => {
    const [x, y, z] = [0, 1, 2].map(axis => from[axis]! + way[axis]! * rangeM) as [number, number, number], across = (A + heightM) ** 2, tall = (B + heightM) ** 2;
    const latitude = Math.max(-1.484, Math.min(1.484, Math.atan2(z / tall, Math.hypot(x, y) / across))), at = tilePosition(latitude, Math.atan2(y, x), 0), east = at.x - middle.x;
    return [east - Math.round(east), at.y - middle.y];
  };
  for (let column = 0; column <= RAYS; column += 1) {
    const s = (2 * column / RAYS - 1) * sight.halfWide;
    const wayAt = (row: number): Vector3 => {
      const t = (2 * row / RAYS - 1) * sight.halfTall, way = [0, 1, 2].map(axis => sight.ahead[axis]! + s * sight.right[axis]! + t * sight.up[axis]!), size = Math.hypot(...way);
      return [way[0]! / size, way[1]! / size, way[2]! / size];
    };
    let below: { readonly row: number; readonly far: readonly [number, number] } | null = null, missed: number | null = null;
    const add = (row: number): void => {
      const way = wayAt(row), top = throughShell(from, way, highM);
      if (!top) { missed = row; return; }
      const sea = throughShell(from, way, 0), near = place(way, top[0], highM), far = sea ? place(way, sea[0], 0) : place(way, top[1], highM);
      out.push({ from: near, to: far, nearM: top[0] });
      if (below) out.push({ from: below.far, to: far, nearM: top[0] });
      below = { row, far };
    };
    /** The ground stretches out just under the horizon: rows halfway to it, again and again. */
    const horizon = (seen: number, past: number): void => {
      for (let k = 0; k < 8; k += 1) {
        const row = (seen + past) / 2;
        if (throughShell(from, wayAt(row), highM)) { add(row); seen = row; } else past = row;
      }
    };
    for (let row = 0; row <= RAYS; row += 1) {
      const last = below as { readonly row: number } | null, wasMissed = missed as number | null;
      add(row);
      if (last && last.row === row - 1 && missed === row) horizon(row - 1, row);
      else if (wasMissed === row - 1 && missed !== row) horizon(row, row - 1);
    }
  }
  return out;
}

export interface HillTiles { readonly z: number; /** The window's corner: least column (which may lie past the map's edge) and row. */ readonly x0: number; readonly y0: number; readonly ids: readonly TileId[] }

/** The sharpest tiles, up to a zoom, that take in those stretches and are no more than so many. */
export function hillTiles(stretches: readonly Stretch[], middle: { readonly x: number; readonly y: number }, mostZoom: number, mostTiles: number): HillTiles | null {
  if (stretches.length === 0) return null;
  for (let z = Math.min(HILL_MOST_ZOOM, mostZoom); z >= HILL_LEAST_ZOOM; z -= 1) {
    const n = 2 ** z, found = new Map<string, readonly [number, number]>();
    for (const { from, to } of stretches) {
      const steps = Math.min(64, Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) * n * 3) + 1);
      for (let k = 0; k <= steps; k += 1) {
        const x = Math.floor((middle.x + from[0] + (to[0] - from[0]) * k / steps) * n), y = Math.floor((middle.y + from[1] + (to[1] - from[1]) * k / steps) * n);
        if (y >= 0 && y < n) found.set(`${x}/${y}`, [x, y]);
      }
      if (found.size > mostTiles) break;
    }
    if (found.size === 0 || found.size > mostTiles) continue;
    const cells = [...found.values()], x0 = Math.min(...cells.map(cell => cell[0])), y0 = Math.min(...cells.map(cell => cell[1]));
    if (Math.max(...cells.map(cell => cell[0])) - x0 >= HILL_WINDOW || Math.max(...cells.map(cell => cell[1])) - y0 >= HILL_WINDOW) continue;
    return { z, x0, y0, ids: cells.map(([x, y]) => ({ z, x: ((x % n) + n) % n, y })) };
  }
  return null;
}

/** Zoom whose cells are about as large as this on the ground, rounded down: smooth hills cost a quarter of sharp ones. */
export const hillZoom = (latitudeRad: number, cellM: number): number => Math.max(HILL_LEAST_ZOOM, Math.min(HILL_MOST_ZOOM, Math.floor(Math.log2(tileSideM(latitudeRad, 0) / TILE_CELLS / cellM))));

export interface Heights { readonly heightM: Float32Array; readonly mostM: number }

/** Heights of a Terrarium tile, rows from the north. The sea's bed counts as its surface, and so does land below it; what cannot be a height takes its neighbour's. */
export function decodeHeights(rgba: Uint8ClampedArray): Heights {
  const heightM = new Float32Array(rgba.length / 4);
  let mostM = 0, last = 0;
  for (let k = 0; k < heightM.length; k += 1) {
    const h = rgba[4 * k]! * 256 + rgba[4 * k + 1]! + rgba[4 * k + 2]! / 256 - 32768;
    if (h > -12_000 && h < TALLEST_M) last = Math.max(0, h);
    heightM[k] = last;
    if (last > mostM) mostM = last;
  }
  return { heightM, mostM };
}
