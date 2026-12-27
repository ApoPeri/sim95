import type { Vector3 } from "../types.ts";
import type { VehicleShape } from "../spacecraft/vehicle-shape.ts";

/**
 * Triangle meshes for non-Earth imaging (NEI): the shape of the spacecraft being imaged.
 *
 * A mesh is in the target's body frame, metres: +x forward (the nose), +y to port (left),
 * +z up (away from Earth in the default attitude), origin near the middle of the vehicle.
 * Every triangle names a front material and, optionally, a different back material, so a
 * single sheet can be a solar array with cells on one face, or a bay door with a radiator
 * inside. The front is the side the counter-clockwise winding (right-hand rule) faces.
 *
 * Meshes come from three places, all producing the same TriangleMesh:
 *   - spaceplaneMesh(): a procedural, generic winged orbital vehicle;
 *   - vehicleShapeMesh(): the scenario's "shape" (rocket, cylinder, box);
 *   - parseObj(): any Wavefront OBJ (+ optional MTL), e.g. exported from Blender or an
 *     agentic modelling tool. Material names are matched to NEI_MATERIALS by keyword.
 */

export interface NeiMaterial {
  readonly name: string;
  /** Diffuse (Lambertian) reflectance per band: red, green, blue (linear). */
  readonly albedo: readonly [number, number, number];
  /** Normal-incidence Fresnel reflectance F0 of the specular lobe (dielectrics 0.02–0.08). */
  readonly specular: number;
  /** Microfacet roughness 0–1 (GGX α = roughness²). Small values give sharp glints. */
  readonly roughness: number;
  /** Metals tint their specular reflection by the albedo and have no diffuse term. */
  readonly metallic?: boolean;
  /** Random facet tilt, rad RMS: crinkled multilayer insulation glitters. */
  readonly crinkle?: number;
  /** Tile-to-tile albedo variation (fraction, ±) over a grid of `tileM` cells: thermal tiles and blankets are not uniform. */
  readonly mottle?: number;
  readonly tileM?: number;
}

const material = (name: string, albedo: [number, number, number], specular: number, roughness: number, extra: Partial<NeiMaterial> = {}): NeiMaterial =>
  ({ name, albedo, specular, roughness, ...extra });

/** Spacecraft surface finishes. Reflectances are typical; the spaceplane's were tuned against a real 12 cm satellite photo of one. */
export const NEI_MATERIALS = {
  whiteTile: material("whiteTile", [0.74, 0.66, 0.57], 0.04, 0.55, { mottle: 0.12, tileM: 0.2 }),
  blackTile: material("blackTile", [0.019, 0.034, 0.045], 0.02, 0.5, { mottle: 0.25, tileM: 0.15 }),
  wingTop: material("wingTop", [0.013, 0.018, 0.022], 0.03, 0.45, { mottle: 0.1, tileM: 0.15 }),
  carbon: material("carbon", [0.045, 0.047, 0.055], 0.03, 0.45),
  radiator: material("radiator", [0.79, 0.72, 0.61], 0.2, 0.25, { mottle: 0.08, tileM: 0.3 }),
  bayLiner: material("bayLiner", [0.20, 0.15, 0.065], 0.03, 0.7),
  goldFoil: material("goldFoil", [0.80, 0.56, 0.20], 0.9, 0.22, { metallic: true, crinkle: 0.18 }),
  silverFoil: material("silverFoil", [0.88, 0.88, 0.90], 0.9, 0.22, { metallic: true, crinkle: 0.18 }),
  solarCell: material("solarCell", [0.003, 0.0035, 0.004], 0.008, 0.6),
  arrayFrame: material("arrayFrame", [0.025, 0.025, 0.027], 0.05, 0.4),
  arrayBack: material("arrayBack", [0.55, 0.53, 0.48], 0.03, 0.6),
  metal: material("metal", [0.55, 0.55, 0.56], 0.6, 0.3, { metallic: true }),
  darkMetal: material("darkMetal", [0.12, 0.12, 0.12], 0.3, 0.35, { metallic: true }),
} as const satisfies Record<string, NeiMaterial>;
export type NeiMaterialName = keyof typeof NEI_MATERIALS;
/** Diffuse reflectance of named materials, 0–1 in red, green and blue. */
export type Finishes = Partial<Record<NeiMaterialName, readonly [number, number, number]>>;

export interface TriangleMesh {
  /** Vertex positions, x, y, z interleaved, body frame, m. */
  readonly positions: Float32Array;
  /** Three vertex indices per triangle. */
  readonly indices: Uint32Array;
  /** Per triangle: index into `materials` for the front face and for the back face. */
  readonly front: Uint8Array;
  readonly back: Uint8Array;
  readonly materials: readonly NeiMaterial[];
}

/** Incremental mesh construction with named materials. */
export class MeshBuilder {
  private readonly positions: number[] = [];
  private readonly indices: number[] = [];
  private readonly front: number[] = [];
  private readonly back: number[] = [];
  private readonly materials: NeiMaterial[] = [];
  private readonly named: Readonly<Record<NeiMaterialName, NeiMaterial>>;

  /** `finishes`: other colours for named materials. */
  constructor(finishes: Finishes = {}) {
    this.named = { ...NEI_MATERIALS, ...Object.fromEntries(Object.entries(finishes).map(([name, albedo]) => [name, { ...NEI_MATERIALS[name as NeiMaterialName], albedo }])) };
  }

  material(value: NeiMaterial | NeiMaterialName): number {
    const resolved = typeof value === "string" ? this.named[value] : value;
    let index = this.materials.indexOf(resolved);
    if (index < 0) {
      if (this.materials.length >= 255) throw new RangeError("A mesh may use at most 255 materials");
      index = this.materials.push(resolved) - 1;
    }
    return index;
  }

  /** How many vertices there are so far: where the next part begins. */
  get count(): number { return this.positions.length / 3; }

  /** Turns every vertex from `start` on about the vertical through (x, y). */
  turn(start: number, x: number, y: number, angleRad: number): void {
    const c = Math.cos(angleRad), s = Math.sin(angleRad);
    for (let i = start * 3; i < this.positions.length; i += 3) {
      const dx = this.positions[i]! - x, dy = this.positions[i + 1]! - y;
      this.positions[i] = x + c * dx - s * dy;
      this.positions[i + 1] = y + s * dx + c * dy;
    }
  }

  vertex(p: Vector3): number {
    this.positions.push(p[0], p[1], p[2]);
    return this.positions.length / 3 - 1;
  }

  triangle(a: Vector3, b: Vector3, c: Vector3, front: NeiMaterial | NeiMaterialName, back: NeiMaterial | NeiMaterialName = front): void {
    this.indexedTriangle(this.vertex(a), this.vertex(b), this.vertex(c), this.material(front), this.material(back));
  }

  indexedTriangle(a: number, b: number, c: number, front: number, back = front): void {
    this.indices.push(a, b, c);
    this.front.push(front);
    this.back.push(back);
  }

  /** A planar quad a-b-c-d (counter-clockwise seen from the front). */
  quad(a: Vector3, b: Vector3, c: Vector3, d: Vector3, front: NeiMaterial | NeiMaterialName, back: NeiMaterial | NeiMaterialName = front): void {
    this.triangle(a, b, c, front, back);
    this.triangle(a, c, d, front, back);
  }

  /** A closed slab: a polygon (counter-clockwise seen from +normal) extruded by thickness along its normal, centred. */
  slab(outline: readonly Vector3[], thicknessM: number, top: NeiMaterialName, bottom: NeiMaterialName, edges: NeiMaterialName | ((from: Vector3, to: Vector3) => NeiMaterialName)): void {
    const normal = polygonNormal(outline);
    const half = thicknessM / 2;
    const up = outline.map(p => [p[0] + normal[0] * half, p[1] + normal[1] * half, p[2] + normal[2] * half] as Vector3);
    const down = outline.map(p => [p[0] - normal[0] * half, p[1] - normal[1] * half, p[2] - normal[2] * half] as Vector3);
    for (let i = 1; i + 1 < outline.length; i += 1) {
      this.triangle(up[0]!, up[i]!, up[i + 1]!, top);
      this.triangle(down[0]!, down[i + 1]!, down[i]!, bottom);
    }
    for (let i = 0; i < outline.length; i += 1) {
      const j = (i + 1) % outline.length;
      this.quad(down[i]!, down[j]!, up[j]!, up[i]!, typeof edges === "function" ? edges(outline[i]!, outline[j]!) : edges);
    }
  }

  build(): TriangleMesh {
    return {
      positions: new Float32Array(this.positions), indices: new Uint32Array(this.indices),
      front: new Uint8Array(this.front), back: new Uint8Array(this.back), materials: [...this.materials],
    };
  }
}

function polygonNormal(points: readonly Vector3[]): Vector3 {
  // Newell's method.
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!, b = points[(i + 1) % points.length]!;
    x += (a[1] - b[1]) * (a[2] + b[2]);
    y += (a[2] - b[2]) * (a[0] + b[0]);
    z += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

export function meshTriangleCount(mesh: TriangleMesh): number { return mesh.indices.length / 3; }

/** Axis-aligned bounds of a mesh, m. */
export function meshBounds(mesh: TriangleMesh): { min: Vector3; max: Vector3 } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k]!, mesh.positions[i + k]!);
      max[k] = Math.max(max[k]!, mesh.positions[i + k]!);
    }
  }
  return { min, max };
}

export function validateMesh(mesh: TriangleMesh, where = "mesh"): void {
  const vertices = mesh.positions.length / 3;
  if (!Number.isInteger(vertices) || vertices < 3) throw new RangeError(`${where} needs at least three vertices`);
  if (mesh.indices.length === 0 || mesh.indices.length % 3 !== 0) throw new RangeError(`${where} needs a whole number of triangles`);
  if (mesh.front.length !== mesh.indices.length / 3 || mesh.back.length !== mesh.indices.length / 3) throw new RangeError(`${where} needs one front and back material per triangle`);
  for (const value of mesh.positions) if (!Number.isFinite(value)) throw new RangeError(`${where} has a non-finite vertex`);
  for (const index of mesh.indices) if (index >= vertices) throw new RangeError(`${where} refers to a missing vertex`);
  for (const index of [...mesh.front, ...mesh.back]) if (index >= mesh.materials.length) throw new RangeError(`${where} refers to a missing material`);
}

// --- Procedural spaceplane -------------------------------------------------------------------

export interface SpaceplaneOptions {
  readonly finishes?: Finishes;
  /** Payload-bay door opening, rad from closed (π: folded flat outward). */
  readonly doorOpenRad?: number;
  /** Rotation of the solar array about its boom (the body y axis), rad: 0 faces +z. */
  readonly arrayRotationRad?: number;
  /** Side of the solar array: +1 port (+y), -1 starboard. */
  readonly arraySide?: 1 | -1;
  /** Solar array side length, m (square). */
  readonly arraySizeM?: number;
  /** Where the array hangs from its boom: by its middle (default), or by its aft edge. */
  readonly arrayBoom?: "edge" | "middle";
  /** Swing of the boom and its array forward (+) or aft about the mast, rad. */
  readonly arraySweepRad?: number;
  /** What wraps the payload in the bay: matte brown blankets (default), or gold foil. */
  readonly payloadFinish?: "foil" | "matte";
  /** Length of the dark cap on the nose, m. */
  readonly noseCapM?: number;
}

const SPACEPLANE_LENGTH_M = 8.9;
const UPPER = 52, LOWER = 28, RING = UPPER + LOWER; // cross-section vertices above and below the tile line
const BAY_START_X = 3.4, BAY_END_X = 6.0; // a 2.6 m bay, mid-body
const NOSE_START_X = 6.15; // the nose tapers from just ahead of the bay
const SILL_K = 13, SILL_K2 = UPPER - SILL_K, CROWN_K = UPPER / 2; // ring indices of the bay sills (45° up) and the centreline
/** White meets black at the waist along the body, and climbs to this angle at the nose, so from above it is edged in black. */
const NOSE_TILE_LINE_RAD = 16 * Math.PI / 180;

const signedPower = (value: number, exponent: number) => Math.sign(value) * Math.abs(value) ** exponent;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Fuselage half-width, crown, keel and widest-point heights at a station (x from the tail, m). */
function fuselageSection(x: number): { w: number; top: number; bottom: number; waist: number } {
  // A slight boat-tail aft, then a constant section.
  const aft = Math.max(0, 1 - x / 1.2) ** 2;
  const body = { w: 0.78 - 0.06 * aft, top: 0.64 - 0.07 * aft, bottom: -0.64 + 0.12 * aft, waist: -0.3 };
  if (x <= NOSE_START_X) return body;
  // The nose rounds off to a drooped tip: the crown slopes down early, the flat underside runs on and turns up late.
  const t = Math.min(1, (x - NOSE_START_X) / (SPACEPLANE_LENGTH_M - NOSE_START_X));
  const tipZ = -0.24;
  return {
    w: body.w * (1 - t ** 1.9) ** 0.54,
    top: mix(tipZ, body.top, (1 - t ** 1.6) ** 0.58),
    bottom: mix(tipZ, body.bottom, (1 - t ** 3) ** 0.5),
    waist: mix(body.waist, tipZ, t),
  };
}

/** Vertex k of the cross-section at x: 0 to UPPER over the top from port to starboard, then back underneath. */
function ringPoint(x: number, k: number): Vector3 {
  const { w, top, bottom, waist } = fuselageSection(x);
  const t = Math.max(0, Math.min(1, (x - NOSE_START_X) / (SPACEPLANE_LENGTH_M - NOSE_START_X)));
  const line = NOSE_TILE_LINE_RAD * t * t * (3 - 2 * t);
  const phi = k <= UPPER ? mix(line, Math.PI - line, k / UPPER) : mix(Math.PI - line, 2 * Math.PI + line, (k - UPPER) / LOWER);
  // Rounded above the waist, flat-bottomed with tight corners below it.
  const c = Math.cos(phi), s = Math.sin(phi), power = 2 / (s >= 0 ? 2.5 : 3.4);
  return [x, w * signedPower(c, power), waist + (s >= 0 ? top - waist : waist - bottom) * signedPower(s, power)];
}

interface AirfoilStation {
  /** Leading edge. */
  readonly edge: Vector3;
  readonly chordM: number;
  /** Greatest thickness, m. */
  readonly thicknessM: number;
}

/**
 * A wing or fin panel: symmetric airfoil sections (NACA four-digit thickness form, chord along -x)
 * lofted through the stations. The control surface at the trailing edge, from `hinge` of the
 * chord back and between two fractions of the span, is a separate piece with a visible gap.
 */
function airfoilSurface(b: MeshBuilder, stations: readonly AirfoilStation[], up: Vector3, upper: NeiMaterialName, lower: NeiMaterialName, hinge: number, control: readonly [number, number]): void {
  const at = (span: number): AirfoilStation => {
    const f = Math.min(span * (stations.length - 1), stations.length - 1 - 1e-9), i = Math.floor(f), t = f - i;
    const p = stations[i]!, q = stations[i + 1]!;
    return { edge: [mix(p.edge[0], q.edge[0], t), mix(p.edge[1], q.edge[1], t), mix(p.edge[2], q.edge[2], t)], chordM: mix(p.chordM, q.chordM, t), thicknessM: mix(p.thicknessM, q.thicknessM, t) };
  };
  const half = (f: number) => 5 * (0.2969 * Math.sqrt(f) - 0.126 * f - 0.3516 * f ** 2 + 0.2843 * f ** 3 - 0.1015 * f ** 4);
  const piece = (c0: number, c1: number, s0: number, s1: number, steps: number): void => {
    const fractions = Array.from({ length: steps + 1 }, (_, i) => mix(c0, c1, (1 - Math.cos(Math.PI * i / steps)) / 2));
    // Around the section: forward along the top, back along the bottom (sharing the leading edge).
    const around = [...[...fractions].reverse().map(f => [f, 1] as const), ...fractions.slice(c0 === 0 ? 1 : 0).map(f => [f, -1] as const)];
    const inner = Array.from({ length: stations.length }, (_, i) => i / (stations.length - 1)).filter(s => s > s0 + 1e-6 && s < s1 - 1e-6);
    const rings = [s0, ...inner, s1].map(s => {
      const { edge, chordM, thicknessM } = at(s);
      return around.map(([f, face]): Vector3 => {
        const lift = face * half(f) * thicknessM;
        return [edge[0] - f * chordM + lift * up[0], edge[1] + lift * up[1], edge[2] + lift * up[2]];
      });
    });
    loft(b, rings, k => {
      const [f, face] = around[k]!, [g, next] = around[(k + 1) % around.length]!;
      return (f + g) / 2 < 0.07 || face !== next && f > 0 && g > 0 ? "carbon" : Math.min(face, next) < 0 ? lower : upper;
    }, "carbon");
  };
  const gap = 0.012;
  piece(0, hinge, 0, 1, 12);
  piece(hinge, 1, 0, control[0] - gap, 4);
  piece(hinge + gap, 1, control[0], control[1], 4);
  piece(hinge, 1, control[1] + gap, 1, 4);
}

/**
 * A generic winged reusable orbital vehicle, about 8.9 m long with a 4.5 m span: a white
 * lofted fuselage with a flat black underside and a rounded, drooped nose edged in black, a 2.6 m
 * payload bay mid-body (ribbed and lined, doors folded flat outward with their radiators up, a
 * foil-wrapped payload inside), slim swept wings of airfoil section with elevons, whose
 * near-black tips show beyond the open doors, twin ruddervators canted 55° outward and swept back past the
 * tail, a body flap, an engine bell, thruster ports, and one square solar array of near-black
 * cells hung beside the nose on a boom whose bright strip runs along its aft edge. Its
 * proportions and finishes follow published overhead imagery of the class, so it reads the same
 * way at 10–15 cm sampling. It is an illustration, not a model of a particular vehicle, and
 * carries no markings.
 */
export function spaceplaneMesh(options: SpaceplaneOptions = {}): TriangleMesh {
  const doorOpen = options.doorOpenRad ?? 2.9;
  const arrayRotation = options.arrayRotationRad ?? 0;
  const side = options.arraySide ?? 1;
  const arraySize = options.arraySizeM ?? 2.8;
  const middle = options.arrayBoom !== "edge", noseCapM = options.noseCapM ?? 0.9;
  const b = new MeshBuilder(options.finishes);
  const range = (from: number, to: number, steps: number) => Array.from({ length: steps + 1 }, (_, i) => mix(from, to, i / steps));

  // Fuselage skin, with stations bunched toward the round of the nose.
  const bayXs = range(BAY_START_X, BAY_END_X, 8);
  const noseXs = range(0, 1, 28).map(f => mix(NOSE_START_X, SPACEPLANE_LENGTH_M, Math.sin(f * Math.PI / 2)));
  const xs = [...range(0, 1.2, 6), ...range(1.2, BAY_START_X, 6).slice(1), ...bayXs.slice(1), ...noseXs.slice(0, -1)];
  for (let s = 0; s + 1 < xs.length; s += 1) {
    const x0 = xs[s]!, x1 = xs[s + 1]!;
    const bay = x0 >= BAY_START_X - 1e-9 && x1 <= BAY_END_X + 1e-9;
    for (let k = 0; k < RING; k += 1) {
      if (bay && k >= SILL_K && k < SILL_K2) continue;
      const finish: NeiMaterialName = x0 > SPACEPLANE_LENGTH_M - noseCapM ? "carbon" : k < UPPER ? "whiteTile" : "blackTile";
      b.quad(ringPoint(x0, k), ringPoint(x0, k + 1), ringPoint(x1, k + 1), ringPoint(x1, k), finish);
    }
  }
  const last = xs[xs.length - 1]!, tip: Vector3 = [SPACEPLANE_LENGTH_M, 0, fuselageSection(SPACEPLANE_LENGTH_M).waist];
  for (let k = 0; k < RING; k += 1) b.triangle(ringPoint(last, k), ringPoint(last, k + 1), tip, "carbon");

  // Base: a rim, then a heat shield set a little way in, with the main engine and two small ones.
  const engineZ = 0.02;
  const rim = (k: number, x: number, scale: number): Vector3 => { const p = ringPoint(0, k); return [x, p[1] * scale, engineZ + (p[2] - engineZ) * scale]; };
  for (let k = 0; k < RING; k += 1) {
    b.quad(rim(k + 1, 0, 1), rim(k, 0, 1), rim(k, 0, 0.92), rim(k + 1, 0, 0.92), "blackTile");
    b.quad(rim(k + 1, 0, 0.92), rim(k, 0, 0.92), rim(k, 0.12, 0.88), rim(k + 1, 0.12, 0.88), "blackTile");
    b.triangle(rim(k + 1, 0.12, 0.88), rim(k, 0.12, 0.88), [0.12, 0, engineZ], "darkMetal");
  }
  const bell = (y: number, z: number, throatM: number, exitM: number, lengthM: number): void => {
    // Out along the outside, over the lip, and back up the inside to the throat.
    const contour = range(0, 1, 8).map(f => [f * lengthM, mix(throatM, exitM, Math.sin(f * Math.PI / 2) ** 0.8)] as const);
    lathe(b, [0.14, y, z], [-1, 0, 0], [[0, 0], ...contour, ...[...contour].reverse().map(([along, r]) => [along, r - 0.012] as const), [0, 0]], "darkMetal", 32);
  };
  bell(0, engineZ, 0.09, 0.25, 0.52);
  for (const y of [-0.45, 0.45]) bell(y, -0.12, 0.03, 0.07, 0.17);

  // Payload bay: a lined trough between flat sills, ringed by frames, closed by a bulkhead at each end.
  const sill = ringPoint(BAY_START_X, SILL_K), sillZ = sill[2], troughY = sill[1] - 0.05, depth = 0.74;
  const trough = (x: number, f: number, inset = 0): Vector3 =>
    [x, (troughY - inset) * signedPower(Math.cos(f * Math.PI), 0.55), sillZ - (depth - inset) * signedPower(Math.sin(f * Math.PI), 0.55)];
  const TROUGH = 24;
  for (let i = 0; i < TROUGH; i += 1) {
    const f0 = i / TROUGH, f1 = (i + 1) / TROUGH;
    b.quad(trough(BAY_START_X, f0), trough(BAY_START_X, f1), trough(BAY_END_X, f1), trough(BAY_END_X, f0), "bayLiner");
    for (let frame = 0; frame < 6; frame += 1) {
      const x0 = BAY_START_X + 0.2 + frame * 0.43, x1 = x0 + 0.045, inset = 0.035;
      b.quad(trough(x0, f0, inset), trough(x0, f1, inset), trough(x1, f1, inset), trough(x1, f0, inset), "metal");
      b.quad(trough(x0, f0), trough(x0, f1), trough(x0, f1, inset), trough(x0, f0, inset), "metal");
      b.quad(trough(x1, f0, inset), trough(x1, f1, inset), trough(x1, f1), trough(x1, f0), "metal");
    }
  }
  for (const y of [1, -1] as const) {
    const y0 = Math.min(y * troughY, y * sill[1]), y1 = Math.max(y * troughY, y * sill[1]);
    b.quad([BAY_START_X, y0, sillZ], [BAY_END_X, y0, sillZ], [BAY_END_X, y1, sillZ], [BAY_START_X, y1, sillZ], "arrayFrame");
    // Cable and coolant runs along the bay walls.
    lathe(b, [BAY_START_X, y * (troughY - 0.06), sillZ - 0.14], [1, 0, 0], tube(0.022, BAY_END_X - BAY_START_X), "silverFoil", 10);
  }
  for (const x of [BAY_START_X, BAY_END_X]) {
    const outline = [...range(0, 1, TROUGH).map(f => trough(x, f)), ...Array.from({ length: SILL_K2 - SILL_K + 1 }, (_, i) => ringPoint(x, SILL_K2 - i))];
    const centre: Vector3 = [x, 0, 0.1];
    for (let i = 0; i < outline.length; i += 1) {
      const p = outline[i]!, q = outline[(i + 1) % outline.length]!;
      if (Math.hypot(p[1] - q[1], p[2] - q[2]) < 1e-9) continue;
      // Each bulkhead faces into the bay.
      if (x === BAY_START_X) b.triangle(centre, q, p, "bayLiner"); else b.triangle(centre, p, q, "bayLiner");
    }
  }

  // Doors: the missing top shell, split at the centreline and swung outward about each sill. Each
  // is a thin curved panel, white outside, with two radiators inside.
  for (const [from, to, sign] of [[SILL_K, CROWN_K, -1], [CROWN_K, SILL_K2, 1]] as const) {
    const hinge = ringPoint(BAY_START_X, sign < 0 ? SILL_K : SILL_K2);
    // Rotate about the x axis through the hinge; the +y (port) door opens with a negative angle.
    const c = Math.cos(sign * doorOpen), s = Math.sin(sign * doorOpen);
    const point = (x: number, k: number, depthM = 0): Vector3 => {
      const p = ringPoint(x, k), inward = Math.hypot(p[1], p[2]);
      const dy = p[1] * (1 - depthM / inward) - hinge[1], dz = p[2] * (1 - depthM / inward) - hinge[2];
      return [x, hinge[1] + c * dy - s * dz, hinge[2] + s * dy + c * dz];
    };
    const thick = 0.03, x0 = BAY_START_X + 0.01, x1 = BAY_END_X - 0.01, middle = (x0 + x1) / 2;
    const arc = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const section = (x: number) => [...arc.map(k => point(x, k)), ...[...arc].reverse().map(k => point(x, k, thick))];
    loft(b, [section(x0), section(x1)], k => k < arc.length - 1 ? "whiteTile" : "arrayFrame", null);
    for (let k = from; k < to; k += 1) {
      b.quad(point(x0, k + 1), point(x0, k), point(x0, k, thick), point(x0, k + 1, thick), "arrayFrame");
      b.quad(point(x1, k), point(x1, k + 1), point(x1, k + 1, thick), point(x1, k, thick), "arrayFrame");
    }
    for (const [r0, r1] of [[x0 + 0.05, middle - 0.025], [middle + 0.025, x1 - 0.05]] as const) {
      for (let k = from + 1; k < to - 1; k += 1) b.quad(point(r0, k + 1, thick + 0.012), point(r0, k, thick + 0.012), point(r1, k, thick + 0.012), point(r1, k + 1, thick + 0.012), "radiator");
    }
    for (const x of range(BAY_START_X + 0.25, BAY_END_X - 0.25, 4)) lathe(b, [x - 0.05, hinge[1], hinge[2]], [1, 0, 0], tube(0.025, 0.1), "metal", 10);
  }

  // Payload: a foil-wrapped bus on a cradle aft in the bay, with an antenna dish, a pressurant tank and an instrument ahead of it.
  const floorZ = sillZ - depth + 0.035;
  chamferedBox(b, [3.72, -0.36, floorZ + 0.12], [4.78, 0.36, 0.42], 0.05, options.payloadFinish === "foil" ? "goldFoil" : "bayLiner");
  for (const x of [3.9, 4.55]) box(b, [x, -0.46, floorZ], [x + 0.06, 0.46, floorZ + 0.13], "metal");
  lathe(b, [4.25, 0, 0.42], [0, 0, 1], [[0, 0], [0, 0.03], ...range(0, 1, 6).map(f => [0.07 + 0.09 * f * f, 0.03 + 0.23 * f] as const), ...range(1, 0, 6).map(f => [0.082 + 0.09 * f * f, 0.23 * f] as const)], "whiteTile", 28);
  lathe(b, [5.06, -0.18, floorZ + 0.03], [0, 0, 1], range(0, Math.PI, 12).map(a => [0.17 * (1 - Math.cos(a)), 0.17 * Math.sin(a)] as const), "silverFoil", 20);
  lathe(b, [5.36, 0.1, floorZ], [0, 0, 1], [[0, 0], [0, 0.19], [0.44, 0.19], [0.48, 0.15], [0.48, 0]], "whiteTile", 28);
  lathe(b, [5.36, 0.1, floorZ + 0.48], [0, 0, 1], tube(0.11, 0.1), "darkMetal", 24);

  // Wings: a swept leading edge that kinks at a short root strake, slight dihedral, rounded tips.
  for (const y of [1, -1] as const) {
    const stations: AirfoilStation[] = ([
      // Leading-edge x, y, z, trailing-edge x, thickness.
      [5.55, 0.6, -0.42, 2.35, 0.24], [4.95, 0.86, -0.4, 2.42, 0.2], [4.52, 1.2, -0.37, 2.57, 0.16],
      [4.05, 1.62, -0.33, 2.75, 0.115], [3.58, 2.04, -0.295, 2.94, 0.075], [3.42, 2.18, -0.283, 3.01, 0.05], [3.27, 2.25, -0.277, 3.08, 0.012],
    ] as const).map(([x, span, z, aft, thicknessM]) => ({ edge: [x, span * y, z], chordM: x - aft, thicknessM }));
    airfoilSurface(b, stations, [0, 0, 1], "wingTop", "blackTile", 0.8, [0.2, 0.8]);
  }

  // Twin dark ruddervators, canted well outward (55° from vertical) and swept back past the tail,
  // so from above they read as dark wedges at the aft corners.
  const cant = 55 * Math.PI / 180;
  for (const y of [1, -1] as const) {
    const stations: AirfoilStation[] = ([
      // Distance out along the fin, leading- and trailing-edge x, thickness.
      [-0.15, 2.2, 0.16, 0.17], [0.1, 1.86, 0.0, 0.155], [0.5, 1.33, -0.12, 0.12], [0.9, 0.82, -0.23, 0.085], [1.27, 0.37, -0.33, 0.055], [1.35, 0.2, -0.35, 0.012],
    ] as const).map(([out, x, aft, thicknessM]) => ({ edge: [x, y * (0.42 + out * Math.sin(cant)), 0.44 + out * Math.cos(cant)], chordM: x - aft, thicknessM }));
    airfoilSurface(b, stations, [0, -y * Math.cos(cant), Math.sin(cant)], "blackTile", "blackTile", 0.7, [0.25, 0.85]);
  }

  // Body flap: a wedge hinged under the engines.
  const flap = (x: number, halfWidth: number, z0: number, z1: number): Vector3[] => [[x, -halfWidth, z0], [x, halfWidth, z0], [x, halfWidth, z1], [x, -halfWidth, z1]];
  loft(b, [flap(-0.45, 0.4, -0.5, -0.475), flap(-0.02, 0.48, -0.515, -0.44)], () => "blackTile", "blackTile");

  // Thruster ports: short dark nozzles standing just proud of the skin, fore and aft on both sides.
  for (const [x, index] of [[7.1, 9], [7.26, 9], [7.1, 15], [7.26, 15], [0.35, 7], [0.52, 7], [0.35, 11]] as const) {
    for (const k of [index, UPPER - index]) {
      const p = ringPoint(x, k), ahead = ringPoint(x + 0.02, k), beside = ringPoint(x, k + 1);
      const u = [ahead[0] - p[0], ahead[1] - p[1], ahead[2] - p[2]] as const, v = [beside[0] - p[0], beside[1] - p[1], beside[2] - p[2]] as const;
      const n: Vector3 = [u[2] * v[1] - u[1] * v[2], u[0] * v[2] - u[2] * v[0], u[1] * v[0] - u[0] * v[1]];
      const length = Math.hypot(...n), out: Vector3 = [n[0] / length, n[1] / length, n[2] / length];
      lathe(b, [p[0] - 0.02 * out[0], p[1] - 0.02 * out[1], p[2] - 0.02 * out[2]], out, [[0, 0], [0, 0.045], [0.028, 0.045], [0.028, 0.034], [0.022, 0]], "darkMetal", 16);
    }
  }

  // Solar array: mast up out of the forward end of the bay, boom to one side, one square array of
  // two panels hung beside the forward fuselage (centred 1.05 m ahead of the mast, beside the nose).
  const mastX = 5.75, boomZ = 0.95, mastY = 0.3 * side, arrayAheadM = middle ? 0 : 1.05;
  const arrayStart = b.count, boomEnd = side * (middle ? 1.05 : 1.55), outward: Vector3 = [0, side, 0];
  lathe(b, [mastX, mastY, floorZ], [0, 0, 1], [[0, 0], [0, 0.11], [0.05, 0.11], [0.08, 0.045], [boomZ - floorZ, 0.045], [boomZ - floorZ, 0]], "metal", 16);
  lathe(b, [mastX, mastY - side * 0.08, boomZ], outward, tube(0.075, 0.16), "darkMetal", 18); // shoulder joint
  lathe(b, [mastX, mastY, boomZ], outward, tube(0.035, Math.abs(boomEnd - mastY)), "metal", 14);
  lathe(b, [mastX, boomEnd - side * 0.2, boomZ], outward, tube(0.065, 0.17), "whiteTile", 18); // array drive
  const cosA = Math.cos(arrayRotation), sinA = Math.sin(arrayRotation);
  // Rotate about the boom (a line along y through x = mastX, z = boomZ): the front normal is (sin, 0, cos).
  // depth: offset along the array's normal (negative: behind the cells).
  const rot = (dx: number, y: number, depth = 0): Vector3 => [mastX + cosA * (dx + arrayAheadM) + sinA * depth, y, boomZ - sinA * (dx + arrayAheadM) + cosA * depth];
  const halfX = arraySize / 2, gap = 0.08, frameWidth = 0.012, core = 0.028;
  const panelWidth = (arraySize - gap) / 2;
  /** A flat bar in array coordinates, `y` measured outboard from the boom's end. */
  const bar = (x0: number, x1: number, out0: number, out1: number, d0: number, d1: number, top: NeiMaterialName, rest: NeiMaterialName): void => {
    const y0 = boomEnd + side * out0, y1 = boomEnd + side * out1;
    const face = (depth: number) => [rot(x0, y0, depth), rot(x1, y0, depth), rot(x1, y1, depth), rot(x0, y1, depth)];
    loft(b, [face(d0), face(d1)], () => rest, rest, top);
  };
  // Two panels of 4 × 2 cell modules each: a honeycomb core whose dark face shows between the
  // modules as thin lines, stiffened behind.
  const modulesX = 4, modulesY = 2;
  for (const start of [0, panelWidth + gap]) {
    bar(-halfX, halfX, start, start + panelWidth, -core, 0, "arrayFrame", "arrayBack");
    for (let i = 0; i < modulesX; i += 1) {
      for (let k = 0; k < modulesY; k += 1) {
        const x0 = -halfX + i * arraySize / modulesX + frameWidth, x1 = x0 + arraySize / modulesX - 2 * frameWidth;
        const y0 = start + k * panelWidth / modulesY + frameWidth, y1 = y0 + panelWidth / modulesY - 2 * frameWidth;
        const corners = [rot(x0, boomEnd + side * y0, 0.003), rot(x1, boomEnd + side * y0, 0.003), rot(x1, boomEnd + side * y1, 0.003), rot(x0, boomEnd + side * y1, 0.003)] as const;
        if (side > 0) b.quad(...corners, "solarCell"); else b.quad(corners[3], corners[2], corners[1], corners[0], "solarCell");
      }
    }
    for (const f of [0.2, 0.8]) bar(-halfX + 0.05, halfX - 0.05, start + f * panelWidth - 0.02, start + f * panelWidth + 0.02, -core - 0.04, -core, "arrayBack", "arrayBack");
  }
  // A dark web closes the gap between the panels, under a bright yoke.
  bar(-halfX, halfX, panelWidth, panelWidth + gap, -core, -0.01, "solarCell", "arrayBack");
  bar(-halfX, halfX, panelWidth + gap / 2 - 0.015, panelWidth + gap / 2 + 0.015, -0.01, 0.006, "metal", "metal");
  // The boom carries on along the array's aft edge: a bright white strip.
  if (middle) bar(-0.065, 0.065, -0.05, arraySize, 0.006, 0.05, "radiator", "radiator");
  else bar(-halfX - 0.13, -halfX, 0, arraySize, -core, 0.01, "radiator", "radiator");
  // An arm from the drive to the strip, so the array hangs from its boom at every angle.
  if (!middle) bar(-arrayAheadM - 0.03, -halfX - 0.05, 0, 0.06, -core, 0, "metal", "metal");
  if (!middle) bar(-halfX - 0.05, -arrayAheadM + 0.03, -0.05, 0, -core, 0, "metal", "metal");

  if (options.arraySweepRad) b.turn(arrayStart, mastX, mastY, -side * options.arraySweepRad);

  return recentre(b.build(), [SPACEPLANE_LENGTH_M / 2, 0, 0]);
}

/**
 * A closed solid through a run of outlines with matching vertices, wound to face outward whichever
 * way round they were given. `finish` picks the material of the strip after vertex k; the caps are fans
 * from the middle (null leaves an end open, for outlines that shape does not suit).
 */
function loft(b: MeshBuilder, outlines: readonly (readonly Vector3[])[], finish: (k: number) => NeiMaterialName, startCap: NeiMaterialName | null, endCap: NeiMaterialName | null = startCap): void {
  const first = outlines[0]!, final = outlines[outlines.length - 1]!, count = first.length;
  const centre = (outline: readonly Vector3[]): Vector3 => [0, 1, 2].map(axis => outline.reduce((sum, p) => sum + p[axis]!, 0) / count) as unknown as Vector3;
  const from = centre(first), to = centre(final), normal = polygonNormal(first);
  const forward = normal[0] * (to[0] - from[0]) + normal[1] * (to[1] - from[1]) + normal[2] * (to[2] - from[2]) > 0;
  const face = (p: Vector3, q: Vector3, r: Vector3, material: NeiMaterialName) => { if (forward) b.triangle(p, q, r, material); else b.triangle(p, r, q, material); };
  for (let k = 0; k < count; k += 1) {
    const next = (k + 1) % count, material = finish(k);
    for (let s = 0; s + 1 < outlines.length; s += 1) {
      const p = outlines[s]!, q = outlines[s + 1]!;
      face(p[k]!, p[next]!, q[next]!, material);
      face(p[k]!, q[next]!, q[k]!, material);
    }
    if (startCap) face(from, first[next]!, first[k]!, startCap);
    if (endCap) face(to, final[k]!, final[next]!, endCap);
  }
}

/** The profile of a plain closed cylinder, for lathe(). */
function tube(radiusM: number, lengthM: number): readonly (readonly [number, number])[] {
  return [[0, 0], [0, radiusM], [lengthM, radiusM], [lengthM, 0]];
}

/** A solid of revolution: a profile of [distance along the axis, radius], from the start round to the end. */
function lathe(b: MeshBuilder, start: Vector3, axis: Vector3, profile: readonly (readonly [number, number])[], finish: NeiMaterialName, segments: number): void {
  // Two directions across the axis, right-handed with it.
  const [x, y, z] = axis, helper: Vector3 = Math.abs(z) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const ux = helper[1] * z - helper[2] * y, uy = helper[2] * x - helper[0] * z, uz = helper[0] * y - helper[1] * x, length = Math.hypot(ux, uy, uz);
  const u: Vector3 = [ux / length, uy / length, uz / length], v: Vector3 = [y * u[2] - z * u[1], z * u[0] - x * u[2], x * u[1] - y * u[0]];
  const point = ([along, radius]: readonly [number, number], i: number): Vector3 => {
    const angle = 2 * Math.PI * (i % segments) / segments, c = radius * Math.cos(angle), s = radius * Math.sin(angle);
    return [start[0] + along * x + c * u[0] + s * v[0], start[1] + along * y + c * u[1] + s * v[1], start[2] + along * z + c * u[2] + s * v[2]];
  };
  for (let p = 0; p + 1 < profile.length; p += 1) {
    const from = profile[p]!, to = profile[p + 1]!;
    for (let i = 0; i < segments; i += 1) {
      if (from[1] > 1e-9) b.triangle(point(from, i), point(from, i + 1), point(to, i + 1), finish);
      if (to[1] > 1e-9) b.triangle(point(from, i), point(to, i + 1), point(to, i), finish);
    }
  }
}

/** A box with its long edges and ends bevelled. */
function chamferedBox(b: MeshBuilder, min: Vector3, max: Vector3, bevelM: number, finish: NeiMaterialName): void {
  const outline = (x: number, inset: number): Vector3[] => {
    const y0 = min[1] + inset, y1 = max[1] - inset, z0 = min[2] + inset, z1 = max[2] - inset, c = bevelM;
    return [[x, y0 + c, z0], [x, y1 - c, z0], [x, y1, z0 + c], [x, y1, z1 - c], [x, y1 - c, z1], [x, y0 + c, z1], [x, y0, z1 - c], [x, y0, z0 + c]];
  };
  loft(b, [outline(min[0], bevelM), outline(min[0] + bevelM, 0), outline(max[0] - bevelM, 0), outline(max[0], bevelM)], () => finish, finish);
}

/** Axis-aligned box from min to max corner, outward-facing. */
function box(b: MeshBuilder, min: Vector3, max: Vector3, finish: NeiMaterialName): void {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  b.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], finish); // top
  b.quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], finish); // bottom
  b.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], finish);
  b.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], finish);
  b.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], finish);
  b.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], finish);
}

/** The mesh with `origin` moved to (0, 0, 0). */
export function recentre(mesh: TriangleMesh, origin: Vector3): TriangleMesh {
  const positions = new Float32Array(mesh.positions);
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k += 1) positions[i + k]! -= origin[k]!;
  return { ...mesh, positions };
}

// --- Scenario vehicle shapes -------------------------------------------------------------------

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** A painted material from a #rrggbb colour. */
export function paintMaterial(color: string): NeiMaterial {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  const rgb = match ? [match[1], match[2], match[3]].map(hex => srgbToLinear(parseInt(hex!, 16) / 255) * 0.9) : [0.6, 0.6, 0.6];
  return material(`paint ${color}`, [rgb[0]!, rgb[1]!, rgb[2]!], 0.05, 0.4);
}

/** The scenario's vehicle shape (rocket, cylinder or box) as a mesh, long axis along +x. */
export function vehicleShapeMesh(shape: VehicleShape, fallbackColor = "#c8c8c8"): TriangleMesh {
  const b = new MeshBuilder();
  const paint = paintMaterial(shape.color ?? fallbackColor);
  const length = shape.lengthM, radius = shape.diameterM / 2;
  const segments = 24;
  const ring = (x: number, r: number, i: number): Vector3 => [x, r * Math.cos(2 * Math.PI * i / segments), r * Math.sin(2 * Math.PI * i / segments)];
  if (shape.kind === "box") {
    const half = shape.diameterM / 2;
    const p = (x: number, y: number, z: number): Vector3 => [x, y, z];
    const x0 = -length / 2, x1 = length / 2;
    b.quad(p(x0, -half, half), p(x1, -half, half), p(x1, half, half), p(x0, half, half), paint);
    b.quad(p(x0, -half, -half), p(x0, half, -half), p(x1, half, -half), p(x1, -half, -half), paint);
    b.quad(p(x0, -half, -half), p(x1, -half, -half), p(x1, -half, half), p(x0, -half, half), paint);
    b.quad(p(x0, half, -half), p(x0, half, half), p(x1, half, half), p(x1, half, -half), paint);
    b.quad(p(x0, -half, -half), p(x0, -half, half), p(x0, half, half), p(x0, half, -half), paint);
    b.quad(p(x1, -half, -half), p(x1, half, -half), p(x1, half, half), p(x1, -half, half), paint);
    return b.build();
  }
  const noseLength = shape.kind === "rocket" ? Math.min(length * 0.25, radius * 4) : 0;
  const bodyEnd = length / 2 - noseLength, bodyStart = -length / 2;
  for (let i = 0; i < segments; i += 1) {
    b.quad(ring(bodyStart, radius, i), ring(bodyStart, radius, i + 1), ring(bodyEnd, radius, i + 1), ring(bodyEnd, radius, i), paint);
    b.triangle([bodyStart, 0, 0], ring(bodyStart, radius, i + 1), ring(bodyStart, radius, i), shape.kind === "rocket" ? "darkMetal" : paint);
    if (noseLength > 0) b.triangle(ring(bodyEnd, radius, i), ring(bodyEnd, radius, i + 1), [length / 2, 0, 0], paint);
    else b.triangle([bodyEnd, 0, 0], ring(bodyEnd, radius, i), ring(bodyEnd, radius, i + 1), paint);
  }
  if (shape.kind === "rocket") {
    const finSpan = radius * 1.6, finChord = Math.min(length * 0.15, radius * 5);
    for (let f = 0; f < 4; f += 1) {
      const angle = Math.PI / 4 + f * Math.PI / 2;
      const dir = (r: number): [number, number] => [r * Math.cos(angle), r * Math.sin(angle)];
      const [y0, z0] = dir(radius), [y1, z1] = dir(radius + finSpan);
      b.slab([[bodyStart, y0, z0], [bodyStart + finChord, y0, z0], [bodyStart + finChord * 0.4, y1, z1], [bodyStart, y1, z1]], Math.max(0.005, radius * 0.08), "darkMetal", "darkMetal", "darkMetal");
    }
  }
  return b.build();
}

// --- Wavefront OBJ ---------------------------------------------------------------------------

export type SignedAxis = "+x" | "-x" | "+y" | "-y" | "+z" | "-z";
export const SIGNED_AXES: readonly SignedAxis[] = ["+x", "-x", "+y", "-y", "+z", "-z"];

export interface ObjOptions {
  /** File axis that is the vehicle's nose (body +x). Default "+x". */
  readonly forward?: SignedAxis;
  /** File axis that is the vehicle's top (body +z). Default "+z". */
  readonly up?: SignedAxis;
  /** Multiply file units by this to get metres. Default 1. */
  readonly scale?: number;
  /** Move the centre of the bounding box to the origin. Default true. */
  readonly centre?: boolean;
  /** Text of the companion .mtl file, for Kd/Ks/Ns of materials no keyword matches. */
  readonly mtl?: string;
}

const MATERIAL_KEYWORDS: readonly [RegExp, NeiMaterialName][] = [
  [/gold|mli|kapton/i, "goldFoil"],
  [/silver|alumini?um.?foil|foil/i, "silverFoil"],
  [/solar|cell|panel|array|pv\b/i, "solarCell"],
  [/radiator|mirror/i, "radiator"],
  [/black|dark.?tile|belly|tps/i, "blackTile"],
  [/carbon|rcc|leading/i, "carbon"],
  [/liner|bay/i, "bayLiner"],
  [/white|tile|blanket/i, "whiteTile"],
  [/metal|steel|titanium|truss|boom/i, "metal"],
  [/engine|nozzle/i, "darkMetal"],
];

/** A NEI material for an OBJ/MTL material name: exact name, then keyword, then the MTL colours, then white tile. */
export function materialForName(name: string, mtl: ReadonlyMap<string, NeiMaterial> = new Map()): NeiMaterial {
  const exact = (Object.keys(NEI_MATERIALS) as NeiMaterialName[]).find(key => key.toLowerCase() === name.toLowerCase());
  if (exact) return NEI_MATERIALS[exact];
  const keyword = MATERIAL_KEYWORDS.find(([pattern]) => pattern.test(name));
  if (keyword) return NEI_MATERIALS[keyword[1]];
  return mtl.get(name) ?? NEI_MATERIALS.whiteTile;
}

/** Materials from MTL text: Kd as albedo, Ks as specular, Ns as roughness. */
export function parseMtl(text: string): Map<string, NeiMaterial> {
  const out = new Map<string, NeiMaterial>();
  let name: string | null = null;
  let albedo: [number, number, number] = [0.6, 0.6, 0.6], specular = 0.04, roughness = 0.5;
  const flush = () => { if (name !== null) out.set(name, material(name, albedo, specular, roughness)); };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const [keyword, ...rest] = line.split(/\s+/);
    const numbers = rest.map(Number);
    if (keyword === "newmtl") { flush(); name = rest.join(" "); albedo = [0.6, 0.6, 0.6]; specular = 0.04; roughness = 0.5; }
    else if (keyword === "Kd" && numbers.length >= 3 && numbers.every(Number.isFinite)) albedo = [clamp01(numbers[0]!), clamp01(numbers[1]!), clamp01(numbers[2]!)];
    else if (keyword === "Ks" && numbers.length >= 1 && Number.isFinite(numbers[0])) specular = Math.max(0.02, Math.min(0.9, (numbers[0]! + (numbers[1] ?? numbers[0]!) + (numbers[2] ?? numbers[0]!)) / 3));
    else if (keyword === "Ns" && Number.isFinite(numbers[0])) roughness = Math.max(0.05, Math.min(1, Math.sqrt(2 / (numbers[0]! + 2))));
  }
  flush();
  return out;
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

function axisVector(axis: SignedAxis): Vector3 {
  const sign = axis[0] === "-" ? -1 : 1;
  const index = "xyz".indexOf(axis[1]!);
  return [index === 0 ? sign : 0, index === 1 ? sign : 0, index === 2 ? sign : 0];
}

/**
 * A Wavefront OBJ as a mesh: `v` and `f` lines (any polygon, fanned; v, v/vt, v//vn and
 * v/vt/vn; negative indices), with `usemtl` names mapped by materialForName. Other lines
 * are ignored. Blender's default OBJ export is -Y forward, +Z up for a model built facing -Y.
 */
export function parseObj(text: string, options: ObjOptions = {}): TriangleMesh {
  const forward = axisVector(options.forward ?? "+x"), up = axisVector(options.up ?? "+z");
  if (Math.abs(forward[0] * up[0] + forward[1] * up[1] + forward[2] * up[2]) > 0.5) throw new RangeError("OBJ forward and up axes must differ");
  const left: Vector3 = [up[1] * forward[2] - up[2] * forward[1], up[2] * forward[0] - up[0] * forward[2], up[0] * forward[1] - up[1] * forward[0]];
  const scale = options.scale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError("OBJ scale must be a positive number");
  const mtl = options.mtl ? parseMtl(options.mtl) : new Map<string, NeiMaterial>();
  const vertices: Vector3[] = [];
  const b = new MeshBuilder();
  const vertexIds: number[] = [];
  let current = b.material(NEI_MATERIALS.whiteTile);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [keyword, ...rest] = line.split(/\s+/);
    if (keyword === "v") {
      const [x, y, z] = rest.slice(0, 3).map(Number);
      if (![x, y, z].every(value => Number.isFinite(value))) throw new RangeError(`OBJ: bad vertex line "${line.slice(0, 60)}"`);
      const p: Vector3 = [x!, y!, z!];
      const body: Vector3 = [
        scale * (p[0] * forward[0] + p[1] * forward[1] + p[2] * forward[2]),
        scale * (p[0] * left[0] + p[1] * left[1] + p[2] * left[2]),
        scale * (p[0] * up[0] + p[1] * up[1] + p[2] * up[2]),
      ];
      vertices.push(body);
      vertexIds.push(b.vertex(body));
    } else if (keyword === "usemtl") {
      current = b.material(materialForName(rest.join(" "), mtl));
    } else if (keyword === "f") {
      const corners = rest.map(token => {
        const index = parseInt(token.split("/")[0]!, 10);
        const resolved = index < 0 ? vertices.length + index : index - 1;
        if (!Number.isInteger(resolved) || resolved < 0 || resolved >= vertices.length) throw new RangeError(`OBJ: face refers to a missing vertex: "${line.slice(0, 60)}"`);
        return vertexIds[resolved]!;
      });
      for (let i = 1; i + 1 < corners.length; i += 1) b.indexedTriangle(corners[0]!, corners[i]!, corners[i + 1]!, current);
    }
  }
  const mesh = b.build();
  if (mesh.indices.length === 0) throw new RangeError("OBJ has no faces");
  if (options.centre === false) return mesh;
  const { min, max } = meshBounds(mesh);
  return recentre(mesh, [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]);
}

/** A mesh as OBJ text (with usemtl names of its materials), e.g. to open the procedural spaceplane in Blender. */
export function meshToObj(mesh: TriangleMesh): string {
  const lines = ["# sim95 NEI mesh: +x forward, +y left, +z up, metres"];
  for (let i = 0; i < mesh.positions.length; i += 3) lines.push(`v ${mesh.positions[i]!.toFixed(4)} ${mesh.positions[i + 1]!.toFixed(4)} ${mesh.positions[i + 2]!.toFixed(4)}`);
  let current = -1;
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    if (mesh.front[t] !== current) { current = mesh.front[t]!; lines.push(`usemtl ${mesh.materials[current]!.name}`); }
    lines.push(`f ${mesh.indices[t * 3]! + 1} ${mesh.indices[t * 3 + 1]! + 1} ${mesh.indices[t * 3 + 2]! + 1}`);
  }
  return `${lines.join("\n")}\n`;
}

// --- Ray queries: a bounding volume hierarchy ------------------------------------------------

export interface MeshBvh {
  readonly mesh: TriangleMesh;
  /** Per node: min xyz, max xyz. */
  readonly bounds: Float64Array;
  /** Per node: left child index, or -1 for a leaf. Right child is left + 1. */
  readonly left: Int32Array;
  /** Per leaf: first triangle (into `order`) and count. */
  readonly start: Int32Array;
  readonly count: Int32Array;
  readonly order: Uint32Array;
  /** Triangle vertices, 9 per triangle, in `order`. */
  readonly triangles: Float64Array;
  /** Bounding sphere radius about the origin, m. */
  readonly radiusM: number;
}

export function buildBvh(mesh: TriangleMesh): MeshBvh {
  validateMesh(mesh);
  const triangleCount = mesh.indices.length / 3;
  const centroid = new Float64Array(triangleCount * 3);
  const p = mesh.positions, idx = mesh.indices;
  let radius = 0;
  for (let t = 0; t < triangleCount; t += 1) {
    for (let k = 0; k < 3; k += 1) centroid[t * 3 + k] = (p[idx[t * 3]! * 3 + k]! + p[idx[t * 3 + 1]! * 3 + k]! + p[idx[t * 3 + 2]! * 3 + k]!) / 3;
  }
  for (let i = 0; i < p.length; i += 3) radius = Math.max(radius, Math.hypot(p[i]!, p[i + 1]!, p[i + 2]!));
  const order = new Uint32Array(triangleCount);
  for (let t = 0; t < triangleCount; t += 1) order[t] = t;
  const maxNodes = 2 * triangleCount;
  const bounds = new Float64Array(maxNodes * 6), left = new Int32Array(maxNodes).fill(-1), start = new Int32Array(maxNodes), count = new Int32Array(maxNodes);
  let nodes = 1;
  const stack: [number, number, number][] = [[0, 0, triangleCount]];
  while (stack.length > 0) {
    const [node, first, n] = stack.pop()!;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cminX = Infinity, cminY = Infinity, cminZ = Infinity, cmaxX = -Infinity, cmaxY = -Infinity, cmaxZ = -Infinity;
    for (let i = first; i < first + n; i += 1) {
      const t = order[i]!;
      for (let v = 0; v < 3; v += 1) {
        const o = idx[t * 3 + v]! * 3;
        minX = Math.min(minX, p[o]!); maxX = Math.max(maxX, p[o]!);
        minY = Math.min(minY, p[o + 1]!); maxY = Math.max(maxY, p[o + 1]!);
        minZ = Math.min(minZ, p[o + 2]!); maxZ = Math.max(maxZ, p[o + 2]!);
      }
      cminX = Math.min(cminX, centroid[t * 3]!); cmaxX = Math.max(cmaxX, centroid[t * 3]!);
      cminY = Math.min(cminY, centroid[t * 3 + 1]!); cmaxY = Math.max(cmaxY, centroid[t * 3 + 1]!);
      cminZ = Math.min(cminZ, centroid[t * 3 + 2]!); cmaxZ = Math.max(cmaxZ, centroid[t * 3 + 2]!);
    }
    bounds.set([minX - 1e-6, minY - 1e-6, minZ - 1e-6, maxX + 1e-6, maxY + 1e-6, maxZ + 1e-6], node * 6);
    const extents = [cmaxX - cminX, cmaxY - cminY, cmaxZ - cminZ];
    const axis = extents[0]! >= extents[1]! && extents[0]! >= extents[2]! ? 0 : extents[1]! >= extents[2]! ? 1 : 2;
    if (n <= 4 || extents[axis]! < 1e-9) { start[node] = first; count[node] = n; continue; }
    const split = [cminX, cminY, cminZ][axis]! + extents[axis]! / 2;
    let i = first, j = first + n - 1;
    while (i <= j) {
      if (centroid[order[i]! * 3 + axis]! < split) i += 1;
      else { const swap = order[i]!; order[i] = order[j]!; order[j] = swap; j -= 1; }
    }
    let leftCount = i - first;
    if (leftCount === 0 || leftCount === n) leftCount = Math.floor(n / 2);
    left[node] = nodes;
    stack.push([nodes, first, leftCount], [nodes + 1, first + leftCount, n - leftCount]);
    nodes += 2;
  }
  const triangles = new Float64Array(triangleCount * 9);
  for (let i = 0; i < triangleCount; i += 1) {
    const t = order[i]!;
    for (let v = 0; v < 3; v += 1) for (let k = 0; k < 3; k += 1) triangles[i * 9 + v * 3 + k] = p[idx[t * 3 + v]! * 3 + k]!;
  }
  return { mesh, bounds: bounds.slice(0, nodes * 6), left: left.slice(0, nodes), start: start.slice(0, nodes), count: count.slice(0, nodes), order, triangles, radiusM: radius };
}

/** Nodes a ray has yet to look at: one array for all rays. */
let rayStack = new Int32Array(256);

export interface RayHit {
  readonly distanceM: number;
  /** Triangle index in the mesh. */
  readonly triangle: number;
  /** Geometric unit normal of the triangle (its front side). */
  readonly normal: Vector3;
}

/**
 * Nearest hit of a ray (origin, unit direction) with the mesh, or null. With `anyHit` it
 * returns the first hit found closer than `maxDistanceM` (for shadow rays).
 */
export function intersectBvh(bvh: MeshBvh, origin: Vector3, direction: Vector3, maxDistanceM = Infinity, anyHit = false): RayHit | null {
  const [ox, oy, oz] = origin, [dx, dy, dz] = direction;
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
  let best = maxDistanceM, bestIndex = -1;
  const { triangles: tri, bounds, left, start, count } = bvh;
  // No more can wait than there are.
  if (rayStack.length < left.length + 1) rayStack = new Int32Array(left.length + 1);
  const stack = rayStack;
  let waiting = 1;
  stack[0] = 0;
  while (waiting > 0) {
    const node = stack[waiting -= 1]!;
    const o = node * 6;
    let t0 = (bounds[o]! - ox) * ix, t1 = (bounds[o + 3]! - ox) * ix;
    let tmin = Math.min(t0, t1), tmax = Math.max(t0, t1);
    t0 = (bounds[o + 1]! - oy) * iy; t1 = (bounds[o + 4]! - oy) * iy;
    tmin = Math.max(tmin, Math.min(t0, t1)); tmax = Math.min(tmax, Math.max(t0, t1));
    t0 = (bounds[o + 2]! - oz) * iz; t1 = (bounds[o + 5]! - oz) * iz;
    tmin = Math.max(tmin, Math.min(t0, t1)); tmax = Math.min(tmax, Math.max(t0, t1));
    if (!(tmax >= Math.max(tmin, 0)) || tmin > best) continue;
    if (left[node]! >= 0) { stack[waiting] = left[node]! + 1; stack[waiting + 1] = left[node]!; waiting += 2; continue; }
    const first = start[node]!, end = first + count[node]!;
    for (let i = first; i < end; i += 1) {
      // Möller–Trumbore, two-sided.
      const b = i * 9;
      const e1x = tri[b + 3]! - tri[b]!, e1y = tri[b + 4]! - tri[b + 1]!, e1z = tri[b + 5]! - tri[b + 2]!;
      const e2x = tri[b + 6]! - tri[b]!, e2y = tri[b + 7]! - tri[b + 1]!, e2z = tri[b + 8]! - tri[b + 2]!;
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-14) continue;
      const inv = 1 / det;
      const sx = ox - tri[b]!, sy = oy - tri[b + 1]!, sz = oz - tri[b + 2]!;
      const u = (sx * px + sy * py + sz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (t > 1e-6 && t < best) {
        best = t; bestIndex = i;
        if (anyHit) return hitFor(bvh, i, t);
      }
    }
  }
  return bestIndex < 0 ? null : hitFor(bvh, bestIndex, best);
}

function hitFor(bvh: MeshBvh, ordered: number, distanceM: number): RayHit {
  const tri = bvh.triangles, b = ordered * 9;
  const e1x = tri[b + 3]! - tri[b]!, e1y = tri[b + 4]! - tri[b + 1]!, e1z = tri[b + 5]! - tri[b + 2]!;
  const e2x = tri[b + 6]! - tri[b]!, e2y = tri[b + 7]! - tri[b + 1]!, e2z = tri[b + 8]! - tri[b + 2]!;
  const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const length = Math.hypot(nx, ny, nz) || 1;
  return { distanceM, triangle: bvh.order[ordered]!, normal: [nx / length, ny / length, nz / length] };
}
