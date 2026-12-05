// A scalar field sampled on a latitude/longitude grid over a sensor footprint, meshed so that
// its outline follows the footprint's true edge instead of the grid's staircase.
//
// Grid nodes are tested with `inside` and, when inside, given a value. Every grid cell that the
// edge crosses is clipped marching-squares style: along each of its sides with one node in and
// one out, the crossing is found by bisection (to 1/1024 of a cell) and becomes a vertex with
// its own value. Each cell's polygon (inside corners and crossings, in order round the cell)
// is fanned into triangles, so the mesh fills the footprint right up to its boundary.

export interface GridFieldVertex<T> {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly value: T;
}

export interface GridFieldMesh<T> {
  /** Interior grid nodes first, then edge crossings. */
  readonly vertices: readonly GridFieldVertex<T>[];
  /** Three vertex indices per triangle. */
  readonly triangles: readonly number[];
}

export interface GridFieldOptions<T> {
  readonly latMinDeg: number;
  readonly latMaxDeg: number;
  readonly lonMinDeg: number;
  readonly lonMaxDeg: number;
  readonly stepDeg: number;
  /** Whether a point is inside the footprint (geometry only: cheap, called during bisection). */
  readonly inside: (latitudeRad: number, longitudeRad: number) => boolean;
  /** The field at an inside point; null leaves the point out. */
  readonly value: (latitudeRad: number, longitudeRad: number) => T | null;
}

export interface GridField<T> {
  /** Inside grid nodes with a value, in grid order. */
  readonly nodes: readonly GridFieldVertex<T>[];
  readonly mesh: GridFieldMesh<T>;
}

const DEG = Math.PI / 180;
const BISECTIONS = 10;

export function sampleGridField<T>(options: GridFieldOptions<T>): GridField<T> {
  const { inside, value } = options;
  const step = options.stepDeg > 0 ? options.stepDeg : 0.4;
  // One spare cell on every side, so a footprint that reaches the requested box is still closed
  // by edge crossings rather than cut off flat. Latitude stays within the poles.
  const latMinDeg = Math.max(-90, options.latMinDeg - step);
  const latMaxDeg = Math.min(90, options.latMaxDeg + step);
  const lonMinDeg = options.lonMinDeg - step;
  const lonMaxDeg = options.lonMaxDeg + step;
  const rows = Math.max(0, Math.ceil((latMaxDeg - latMinDeg) / step - 1e-9)) + 1;
  const columns = Math.max(0, Math.ceil((lonMaxDeg - lonMinDeg) / step - 1e-9)) + 1;
  const latitudeOf = (row: number): number => Math.min(latMaxDeg, latMinDeg + row * step) * DEG;
  const longitudeOf = (column: number): number => (lonMinDeg + column * step) * DEG;

  // Vertex index of each inside node (−1 outside).
  const nodeIndex = new Int32Array(rows * columns).fill(-1);
  const vertices: GridFieldVertex<T>[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const latitudeRad = latitudeOf(row), longitudeRad = longitudeOf(column);
      if (!inside(latitudeRad, longitudeRad)) continue;
      const v = value(latitudeRad, longitudeRad);
      if (v === null) continue;
      nodeIndex[row * columns + column] = vertices.length;
      vertices.push({ latitudeRad, longitudeRad, value: v });
    }
  }
  const nodes = vertices.slice();

  // The edge crossing between an inside node and an outside one, shared by both cells on that side.
  const crossings = new Map<string, number>();
  const crossing = (key: string, inLat: number, inLon: number, outLat: number, outLon: number): number => {
    const known = crossings.get(key);
    if (known !== undefined) return known;
    let aLat = inLat, aLon = inLon, bLat = outLat, bLon = outLon;
    for (let iteration = 0; iteration < BISECTIONS; iteration += 1) {
      const mLat = (aLat + bLat) / 2, mLon = (aLon + bLon) / 2;
      if (inside(mLat, mLon)) { aLat = mLat; aLon = mLon; } else { bLat = mLat; bLon = mLon; }
    }
    const v = value(aLat, aLon);
    let index = -1;
    if (v !== null) { index = vertices.length; vertices.push({ latitudeRad: aLat, longitudeRad: aLon, value: v }); }
    crossings.set(key, index);
    return index;
  };

  const triangles: number[] = [];
  const polygon: number[] = [];
  for (let row = 0; row + 1 < rows; row += 1) {
    for (let column = 0; column + 1 < columns; column += 1) {
      // Corners round the cell: (r,c) → (r,c+1) → (r+1,c+1) → (r+1,c). Cells wholly outside or
      // inside (nearly all of them) are settled without building anything.
      const i0 = nodeIndex[row * columns + column]!, i1 = nodeIndex[row * columns + column + 1]!;
      const i2 = nodeIndex[(row + 1) * columns + column + 1]!, i3 = nodeIndex[(row + 1) * columns + column]!;
      if (i0 < 0 && i1 < 0 && i2 < 0 && i3 < 0) continue;
      if (i0 >= 0 && i1 >= 0 && i2 >= 0 && i3 >= 0) { triangles.push(i0, i1, i2, i0, i2, i3); continue; }
      const corners: [number, number][] = [[row, column], [row, column + 1], [row + 1, column + 1], [row + 1, column]];
      const index = [i0, i1, i2, i3];
      polygon.length = 0;
      for (let k = 0; k < 4; k += 1) {
        const [r1, c1] = corners[k]!, [r2, c2] = corners[(k + 1) % 4]!;
        const i1 = index[k]!, i2 = index[(k + 1) % 4]!;
        if (i1 >= 0) polygon.push(i1);
        if ((i1 >= 0) === (i2 >= 0)) continue;
        // Key the side by its lower-left node and direction, so neighbouring cells share it.
        const key = r1 === r2 ? `h${r1},${Math.min(c1, c2)}` : `v${Math.min(r1, r2)},${c1}`;
        const [inR, inC, outR, outC] = i1 >= 0 ? [r1, c1, r2, c2] : [r2, c2, r1, c1];
        const at = crossing(key, latitudeOf(inR), longitudeOf(inC), latitudeOf(outR), longitudeOf(outC));
        if (at >= 0) polygon.push(at);
      }
      for (let k = 1; k + 1 < polygon.length; k += 1) triangles.push(polygon[0]!, polygon[k]!, polygon[k + 1]!);
    }
  }
  return { nodes, mesh: { vertices, triangles } };
}
