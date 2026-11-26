// Shared geometry kernels for link/topology building. These are exact accelerations of the
// per-pair checks in network.ts, live-network.ts and store-forward.ts: every pruning step is
// conservative, and every surviving candidate still goes through the same exact range,
// Earth-occultation and elevation tests, so the selected links do not change.

import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { scaledEarthLineOfSight } from "../environment/observation.ts";
import type { GroundStation, Vector3 } from "../types.ts";

/** Node positions packed for pair loops: raw ECEF metres plus ellipsoid-scaled copies for LOS tests. */
export interface PackedPositions {
  readonly count: number;
  readonly positionM: Float64Array;
  readonly scaled: Float64Array;
}

export function packPositions(positions: readonly Vector3[]): PackedPositions {
  const count = positions.length;
  const positionM = new Float64Array(count * 3);
  const scaled = new Float64Array(count * 3);
  for (let index = 0; index < count; index += 1) {
    const position = positions[index]!;
    const offset = index * 3;
    positionM[offset] = position[0];
    positionM[offset + 1] = position[1];
    positionM[offset + 2] = position[2];
    scaled[offset] = position[0] / WGS84_SEMI_MAJOR_AXIS_M;
    scaled[offset + 1] = position[1] / WGS84_SEMI_MAJOR_AXIS_M;
    scaled[offset + 2] = position[2] / WGS84_SEMI_MINOR_AXIS_M;
  }
  return { count, positionM, scaled };
}

/** Exact separation, matching magnitude(subtract(b, a)). */
export function packedRange(packed: PackedPositions, first: number, second: number): number {
  const p = packed.positionM;
  const a = first * 3;
  const b = second * 3;
  return Math.hypot(p[b]! - p[a]!, p[b + 1]! - p[a + 1]!, p[b + 2]! - p[a + 2]!);
}

/** Exact Earth line of sight, matching hasEarthLineOfSight on the same two positions. */
export function packedLineOfSight(packed: PackedPositions, first: number, second: number): boolean {
  const s = packed.scaled;
  const a = first * 3;
  const b = second * 3;
  return scaledEarthLineOfSight(s[a]!, s[a + 1]!, s[a + 2]!, s[b]!, s[b + 1]!, s[b + 2]!);
}

/** Exact Earth line of sight between two packed sets. */
export function crossLineOfSight(first: PackedPositions, firstIndex: number, second: PackedPositions, secondIndex: number): boolean {
  const a = firstIndex * 3;
  const b = secondIndex * 3;
  const s = first.scaled;
  const t = second.scaled;
  return scaledEarthLineOfSight(s[a]!, s[a + 1]!, s[a + 2]!, t[b]!, t[b + 1]!, t[b + 2]!);
}

/** For each node, the other nodes within range, sorted by (range, index), or by index alone when byIndex is set. */
export interface RangeNeighbors {
  readonly index: readonly Int32Array[];
  readonly rangeM: readonly Float64Array[];
}

// Squared-distance prefilter slack: keeps candidates whose exact Math.hypot range could still
// round to <= maxRangeM. The exact comparison is always applied afterwards.
const prefilterSlack = 1 + 1e-9;
const maxCellsPerAxis = 1024;

/**
 * All pairs within maxRangeM via a uniform spatial hash (cell edge >= maxRangeM, so only the
 * 27 surrounding cells can hold a neighbour). Exact: ranges are computed and compared exactly
 * like magnitude(subtract(b, a)) <= maxRangeM. Degrades to all-pairs when the range spans the scene.
 */
export function rangeNeighbors(packed: PackedPositions, maxRangeM: number, minimumRangeM = 0, byIndex = false): RangeNeighbors {
  const { count, positionM: p } = packed;
  // Pass 1: every unordered pair within range, as flat parallel arrays.
  const pairFirst: number[] = [];
  const pairSecond: number[] = [];
  const pairRange: number[] = [];
  const degree = new Int32Array(count);
  const record = (i: number, j: number, dx: number, dy: number, dz: number): void => {
    const rangeM = Math.hypot(dx, dy, dz);
    if (rangeM > maxRangeM || rangeM < minimumRangeM) return;
    pairFirst.push(i); pairSecond.push(j); pairRange.push(rangeM);
    degree[i]! += 1; degree[j]! += 1;
  };
  const limitSq = maxRangeM * maxRangeM * prefilterSlack;
  let extent = 0;
  for (let k = 0; k < p.length; k += 1) extent = Math.max(extent, Math.abs(p[k]!));
  const cellM = Math.max(maxRangeM, (2 * extent) / maxCellsPerAxis);
  const cellsPerAxis = Math.ceil((2 * extent) / cellM) + 1;
  if (!Number.isFinite(cellM) || cellM <= 0 || cellsPerAxis <= 4) {
    for (let i = 0; i < count; i += 1) {
      const xi = p[i * 3]!, yi = p[i * 3 + 1]!, zi = p[i * 3 + 2]!;
      for (let j = i + 1; j < count; j += 1) {
        const dx = p[j * 3]! - xi, dy = p[j * 3 + 1]! - yi, dz = p[j * 3 + 2]! - zi;
        if (dx * dx + dy * dy + dz * dz <= limitSq) record(i, j, dx, dy, dz);
      }
    }
  } else {
    const side = cellsPerAxis + 2;
    const cellOf = (value: number): number => Math.floor((value + extent) / cellM) + 1;
    const cells = new Map<number, number[]>();
    const cellKey = new Int32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      const cx = cellOf(p[i * 3]!), cy = cellOf(p[i * 3 + 1]!), cz = cellOf(p[i * 3 + 2]!);
      cellKey[i * 3] = cx; cellKey[i * 3 + 1] = cy; cellKey[i * 3 + 2] = cz;
      const key = (cz * side + cy) * side + cx;
      const bucket = cells.get(key);
      if (bucket) bucket.push(i); else cells.set(key, [i]);
    }
    for (let i = 0; i < count; i += 1) {
      const cx = cellKey[i * 3]!, cy = cellKey[i * 3 + 1]!, cz = cellKey[i * 3 + 2]!;
      const xi = p[i * 3]!, yi = p[i * 3 + 1]!, zi = p[i * 3 + 2]!;
      for (let oz = -1; oz <= 1; oz += 1) for (let oy = -1; oy <= 1; oy += 1) for (let ox = -1; ox <= 1; ox += 1) {
        const bucket = cells.get(((cz + oz) * side + cy + oy) * side + cx + ox);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const j = bucket[k]!;
          if (j <= i) continue;
          const dx = p[j * 3]! - xi, dy = p[j * 3 + 1]! - yi, dz = p[j * 3 + 2]! - zi;
          if (dx * dx + dy * dy + dz * dz <= limitSq) record(i, j, dx, dy, dz);
        }
      }
    }
  }
  // Pass 2: compressed rows (one shared buffer, a view per node), each sorted in place.
  const offsets = new Int32Array(count + 1);
  for (let i = 0; i < count; i += 1) offsets[i + 1] = offsets[i]! + degree[i]!;
  const allIndex = new Int32Array(offsets[count]!);
  const allRange = new Float64Array(offsets[count]!);
  const cursor = offsets.slice(0, count);
  for (let k = 0; k < pairFirst.length; k += 1) {
    const i = pairFirst[k]!, j = pairSecond[k]!, r = pairRange[k]!;
    let at = cursor[i]!++;
    allIndex[at] = j; allRange[at] = r;
    at = cursor[j]!++;
    allIndex[at] = i; allRange[at] = r;
  }
  const index: Int32Array[] = [];
  const rangeM: Float64Array[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = offsets[i]!, end = offsets[i + 1]!;
    const rowIndex = allIndex.subarray(start, end);
    const rowRange = allRange.subarray(start, end);
    if (byIndex) rowIndex.sort();
    else sortByRangeThenIndex(rowRange, rowIndex, 0, end - start - 1);
    index.push(rowIndex);
    rangeM.push(rowRange);
  }
  return { index, rangeM };
}

// In-place sort of parallel (range, index) rows by range, then index: a callback-free
// quicksort with insertion sort for short runs. Order is total, so the result is unique.
export function sortByRangeThenIndex(range: Float64Array, index: Int32Array | Float64Array, low = 0, high = range.length - 1): void {
  while (high - low > 16) {
    const middle = (low + high) >> 1;
    const pivotRange = range[middle]!, pivotIndex = index[middle]!;
    let i = low, j = high;
    while (i <= j) {
      while (range[i]! < pivotRange || (range[i] === pivotRange && index[i]! < pivotIndex)) i += 1;
      while (range[j]! > pivotRange || (range[j] === pivotRange && index[j]! > pivotIndex)) j -= 1;
      if (i <= j) {
        const r = range[i]!; range[i] = range[j]!; range[j] = r;
        const x = index[i]!; index[i] = index[j]!; index[j] = x;
        i += 1; j -= 1;
      }
    }
    // Recurse into the smaller side, loop on the larger, to bound stack depth.
    if (j - low < high - i) { sortByRangeThenIndex(range, index, low, j); low = i; }
    else { sortByRangeThenIndex(range, index, i, high); high = j; }
  }
  for (let k = low + 1; k <= high; k += 1) {
    const r = range[k]!, x = index[k]!;
    let m = k - 1;
    while (m >= low && (range[m]! > r || (range[m] === r && index[m]! > x))) {
      range[m + 1] = range[m]!; index[m + 1] = index[m]!;
      m -= 1;
    }
    range[m + 1] = r; index[m + 1] = x;
  }
}

/** A ground site with its local vertical precomputed, for a conservative above-mask prefilter. */
export interface GroundSite {
  readonly station: GroundStation;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly upX: number;
  readonly upY: number;
  readonly upZ: number;
  readonly sinMinimumElevation: number;
}

export function groundSite(station: GroundStation, positionM: Vector3 = geodeticToEcef(station)): GroundSite {
  const longitudeRad = station.longitudeRad;
  const cosineLatitude = Math.abs(station.latitudeRad) === Math.PI / 2 ? 0 : Math.cos(station.latitudeRad);
  return {
    station, x: positionM[0], y: positionM[1], z: positionM[2],
    upX: cosineLatitude * Math.cos(longitudeRad), upY: cosineLatitude * Math.sin(longitudeRad), upZ: Math.sin(station.latitudeRad),
    sinMinimumElevation: Math.sin(Math.max(0, station.minimumElevationRad)),
  };
}

// Elevation from observeGroundStation is atan2(up, horizontal) of the unit line of sight, so
// elevation >= mask exactly when the up component >= sin(mask). The slack only lets marginal
// cases through to the exact test; it never rejects a visible target.
const elevationSlack = 1e-9;

/**
 * False only when the target is certainly below the site's elevation mask or beyond maxRangeM.
 * Survivors must still be checked with observeGroundStation.
 */
export function maybeVisibleFromSite(site: GroundSite, targetM: Vector3, maxRangeM = Infinity): boolean {
  const dx = targetM[0] - site.x;
  const dy = targetM[1] - site.y;
  const dz = targetM[2] - site.z;
  const rangeSq = dx * dx + dy * dy + dz * dz;
  if (rangeSq > maxRangeM * maxRangeM * prefilterSlack) return false;
  const up = dx * site.upX + dy * site.upY + dz * site.upZ;
  const range = Math.sqrt(rangeSq);
  return up >= (site.sinMinimumElevation - elevationSlack) * range;
}
