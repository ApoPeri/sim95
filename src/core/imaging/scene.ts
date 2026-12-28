import type { GeodeticPosition } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import type { GroundArea, GroundBuilding, GroundLine, GroundMap, GroundPhoto, LocalPath } from "./ground-map.ts";

/**
 * Synthetic ground scenes for the imaging simulators.
 *
 * A scene is a square patch of ground in the local east-north-up tangent plane at a target,
 * on a regular grid: a bare-earth height (DTM), a surface height including buildings, ships
 * and trees (DSM), a material per cell, a reflectance per cell and band, and artificial light.
 * It is procedural and seeded, so the same options always give the same scene. The flat
 * tangent plane is adequate for the few kilometres a scene spans (Earth curvature drops
 * 1 m at 3.6 km, 8 m at 10 km).
 */

export const SCENE_KINDS = ["canal", "port", "urban", "rural"] as const;
export type SceneKind = typeof SCENE_KINDS[number];

/** Material codes stored per cell. */
export const MATERIAL = {
  water: 0, grass: 1, forest: 2, soil: 3, sand: 4, asphalt: 5, concrete: 6, roof: 7, metal: 8, rock: 9, runway: 10,
} as const;
export type MaterialName = keyof typeof MATERIAL;
export const MATERIAL_NAMES = Object.keys(MATERIAL) as MaterialName[];

export interface MaterialProperties {
  /** Lambertian reflectance in the red, green and blue bands (0.66, 0.56, 0.48 µm). */
  readonly reflectanceRgb: readonly [number, number, number];
  /** Optical specular lobe (sun glint): mean-square facet slope and normal-incidence Fresnel reflectance. Null for matte surfaces. */
  readonly opticalSpecular: { readonly slopeVariance: number; readonly fresnel: number } | null;
  /** Radar: diffuse gamma-naught (linear), geometric-optics facet slope variance (0 for none), and Fresnel power reflectance. */
  readonly radar: { readonly gamma: number; readonly slopeVariance: number; readonly fresnel: number };
  /** Radar texture: patch-to-patch spread (dB) and patch size (m), and the K-distribution shape of cell-to-cell strength (small is spiky). */
  readonly radarTexture: { readonly patchDb: number; readonly patchM: number; readonly shape: number };
}

// Radar texture figures follow Truth Tracks' material library (radar/rfecho/materials.py, MIT; see docs/third-party-notices.md),
// itself built from published X-band clutter statistics and, for built surfaces, estimates. How bright water, soil, asphalt,
// concrete and rock are was then set against real X-band images of 55 places and checked on 29 others (docs/synthetic-imagery.md).
export const MATERIAL_PROPERTIES: Readonly<Record<MaterialName, MaterialProperties>> = {
  water: { reflectanceRgb: [0.02, 0.035, 0.05], opticalSpecular: { slopeVariance: 0.02, fresnel: 0.02 }, radar: { gamma: 0.0038, slopeVariance: 0.02, fresnel: 0.64 }, radarTexture: { patchDb: 4, patchM: 150, shape: 2 } },
  grass: { reflectanceRgb: [0.05, 0.11, 0.04], opticalSpecular: null, radar: { gamma: 0.08, slopeVariance: 0, fresnel: 0.1 }, radarTexture: { patchDb: 1.5, patchM: 20, shape: 20 } },
  forest: { reflectanceRgb: [0.03, 0.07, 0.025], opticalSpecular: null, radar: { gamma: 0.2, slopeVariance: 0, fresnel: 0.1 }, radarTexture: { patchDb: 1.5, patchM: 10, shape: 4 } },
  soil: { reflectanceRgb: [0.2, 0.15, 0.1], opticalSpecular: null, radar: { gamma: 0.04, slopeVariance: 0.15, fresnel: 0.045 }, radarTexture: { patchDb: 1.5, patchM: 30, shape: 30 } },
  sand: { reflectanceRgb: [0.42, 0.34, 0.24], opticalSpecular: null, radar: { gamma: 0.015, slopeVariance: 0.08, fresnel: 0.1 }, radarTexture: { patchDb: 1.5, patchM: 50, shape: 40 } },
  asphalt: { reflectanceRgb: [0.095, 0.088, 0.076], opticalSpecular: null, radar: { gamma: 0.038, slopeVariance: 0.01, fresnel: 0.2 }, radarTexture: { patchDb: 1.5, patchM: 25, shape: 30 } },
  concrete: { reflectanceRgb: [0.3, 0.29, 0.27], opticalSpecular: null, radar: { gamma: 0.063, slopeVariance: 0.02, fresnel: 0.25 }, radarTexture: { patchDb: 1.5, patchM: 50, shape: 12 } },
  roof: { reflectanceRgb: [0.24, 0.2, 0.18], opticalSpecular: null, radar: { gamma: 0.12, slopeVariance: 0.03, fresnel: 0.3 }, radarTexture: { patchDb: 2, patchM: 30, shape: 3 } },
  metal: { reflectanceRgb: [0.35, 0.33, 0.32], opticalSpecular: { slopeVariance: 0.05, fresnel: 0.05 }, radar: { gamma: 0.35, slopeVariance: 0.01, fresnel: 1 }, radarTexture: { patchDb: 3, patchM: 12, shape: 0.7 } },
  rock: { reflectanceRgb: [0.24, 0.21, 0.18], opticalSpecular: null, radar: { gamma: 0.063, slopeVariance: 0.2, fresnel: 0.12 }, radarTexture: { patchDb: 2, patchM: 10, shape: 1.5 } },
  // Swept and smooth, so darker to a radar than a road or a yard with its kerbs, joints and things left standing.
  runway: { reflectanceRgb: [0.08, 0.08, 0.085], opticalSpecular: null, radar: { gamma: 0.006, slopeVariance: 0.01, fresnel: 0.2 }, radarTexture: { patchDb: 1.5, patchM: 25, shape: 30 } },
};

export interface SceneObject {
  readonly kind: "building" | "ship" | "superstructure" | "containers" | "warehouse" | "tank" | "crane";
  readonly eastM: number;
  readonly northM: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly heightM: number;
  /** Heading of the length axis, clockwise from north. */
  readonly headingRad: number;
  /** Ships: speed through the water (it makes the wake), m/s, and draft, m. */
  readonly speedMS?: number;
  readonly draftM?: number;
  /** Buildings: 0–1, what is made up about its walls. */
  readonly key?: number;
}

/** Something hot that is smaller than what stands about it, for the infrared: a running engine's bonnet, or a ship's funnel. */
export interface HeatSource { readonly kind: "engine" | "funnel" | "idleFunnel"; readonly eastM: number; readonly northM: number; readonly radiusM: number }

export interface SyntheticScene {
  /** A procedural kind, or "map" for real ground (generateMapScene). */
  readonly kind: SceneKind | "map";
  readonly seed: number;
  readonly center: GeodeticPosition;
  /** Side of the square patch. */
  readonly sizeM: number;
  /** Cells per side; cell (ix, iy) is index iy * cells + ix, east by ix and north by iy. */
  readonly cells: number;
  readonly cellM: number;
  /** Bare-earth height above the scene centre's ellipsoid height. */
  readonly terrainM: Float32Array;
  /** Surface height including objects and canopy. */
  readonly surfaceM: Float32Array;
  readonly material: Uint8Array;
  /** Reflectance per cell, three bands interleaved (r, g, b). */
  readonly albedo: Float32Array;
  /** Artificial light per cell and band, W m⁻² sr⁻¹ µm⁻¹ leaving the surface. */
  readonly lights: Float32Array;
  /** Share of the windows lit after dark in the walls below each cell of a building's top (0 elsewhere). */
  readonly windows?: Float32Array;
  /** The building each cell is part of: its place in `objects` plus one, or 0. */
  readonly built?: Uint32Array;
  /** How far each cell of water is open sea, 0–1, by its depth: swell reaches it, and the wind has had room. Absent where none is. */
  readonly openSea?: Float32Array;
  readonly objects: readonly SceneObject[];
  readonly heat?: readonly HeatSource[];
  readonly maxSurfaceM: number;
  /** Mean height of the ground in the middle ninth, where a sensor is aimed. */
  readonly meanTerrainM: number;
  /** Real ground: what the heights count from, m above the map's own zero. */
  readonly datumM?: number;
  /** East and north of the scene's centre from its clip's own origin, m: patterns are fixed to that ground, so they hold still as the view moves over it. */
  readonly anchorM?: readonly [number, number];
}

export interface SceneOptions {
  readonly kind: SceneKind;
  readonly center: GeodeticPosition;
  readonly sizeM?: number;
  readonly cells?: number;
  readonly seed?: number;
}

export const MAX_SCENE_CELLS = 1536;

// --- Deterministic noise -------------------------------------------------------------------

/** mulberry32: a small seeded PRNG returning [0, 1). `skip` leaves out so many of the first numbers, at no cost. */
export function seededRandom(seed: number, skip = 0): () => number {
  let state = ((seed >>> 0 || 0x9e3779b9) + Math.imul(skip, 0x6d2b79f5)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function lattice(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iy, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Where the scene being built sits on its clip's ground (SyntheticScene.anchorM): zero but inside generateMapScene.
let anchorE = 0, anchorN = 0;

/** Smooth value noise in [0, 1] with unit lattice spacing. */
export function valueNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = lattice(ix, iy, seed), b = lattice(ix + 1, iy, seed);
  const c = lattice(ix, iy + 1, seed), d = lattice(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Fractal value noise in about [0, 1], features of `scaleM` metres at the largest octave. */
export function fbm(xM: number, yM: number, scaleM: number, seed: number, octaves = 4): number {
  let total = 0, amplitude = 0.5, norm = 0, frequency = 1 / scaleM;
  for (let octave = 0; octave < octaves; octave += 1) {
    total += amplitude * valueNoise((xM + anchorE) * frequency, (yM + anchorN) * frequency, seed + octave * 101);
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2;
  }
  return total / norm;
}

/**
 * `fbm` for points taken in order, each near the last: every octave keeps the corners of the lattice cell it
 * was in, so they are not hashed again. The same to the last bit.
 */
export function fbmAlong(scaleM: number, seed: number, octaves = 4): (xM: number, yM: number) => number {
  const cellX = new Float64Array(octaves).fill(NaN), cellY = new Float64Array(octaves), corners = new Float64Array(octaves * 4);
  const frequencies = Float64Array.from({ length: octaves }, (_, octave) => 1 / scaleM * 2 ** octave), amplitudes = Float64Array.from({ length: octaves }, (_, octave) => 0.5 ** (octave + 1)), norm = amplitudes.reduce((sum, value) => sum + value, 0);
  return (xM, yM) => {
    let total = 0;
    for (let octave = 0; octave < octaves; octave += 1) {
      const x = (xM + anchorE) * frequencies[octave]!, y = (yM + anchorN) * frequencies[octave]!, ix = Math.floor(x), iy = Math.floor(y), at = octave * 4;
      if (cellX[octave] !== ix || cellY[octave] !== iy) {
        const layer = seed + octave * 101;
        cellX[octave] = ix; cellY[octave] = iy;
        corners[at] = lattice(ix, iy, layer); corners[at + 1] = lattice(ix + 1, iy, layer); corners[at + 2] = lattice(ix, iy + 1, layer); corners[at + 3] = lattice(ix + 1, iy + 1, layer);
      }
      const fx = x - ix, fy = y - iy, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), a = corners[at]!, b = corners[at + 1]!, c = corners[at + 2]!, d = corners[at + 3]!;
      total += amplitudes[octave]! * (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy);
    }
    return total / norm;
  };
}

// --- Scene construction --------------------------------------------------------------------

interface Builder {
  readonly n: number;
  readonly cellM: number;
  readonly sizeM: number;
  readonly terrain: Float32Array;
  readonly surface: Float32Array;
  readonly material: Uint8Array;
  readonly albedo: Float32Array;
  readonly lights: Float32Array;
  readonly windows: Float32Array;
  readonly built: Uint32Array;
  /** Made with the first deep water. */
  openSea?: Float32Array;
  readonly objects: SceneObject[];
  readonly heat: HeatSource[];
  readonly random: () => number;
  readonly seed: number;
}

type Grid = Pick<Builder, "n" | "cellM" | "sizeM" | "seed">;
type Rgb = readonly [number, number, number];

const SODIUM: Rgb = [1, 0.62, 0.22];
const LED: Rgb = [0.95, 0.95, 1];
const WARM_LED: Rgb = [1, 0.74, 0.44];
const NEUTRAL_LED: Rgb = [1, 0.88, 0.7];
const HEADLAMP: Rgb = [0.95, 0.97, 1];
const TAIL_LAMP: Rgb = [1, 0.05, 0.02];

function eastOf(b: Grid, ix: number): number { return (ix + 0.5) * b.cellM - b.sizeM / 2; }
function northOf(b: Grid, iy: number): number { return (iy + 0.5) * b.cellM - b.sizeM / 2; }

function setMaterial(b: Builder, index: number, name: MaterialName, brightness = 1, rgb?: Rgb): void {
  b.material[index] = MATERIAL[name];
  const base = rgb ?? MATERIAL_PROPERTIES[name].reflectanceRgb;
  for (let band = 0; band < 3; band += 1) b.albedo[index * 3 + band] = Math.min(0.95, base[band]! * brightness);
}

/** Blends paint over a cell: `cover` is the painted fraction, so marks finer than a cell keep their mean brightness. */
function paint(b: Builder, index: number, rgb: Rgb, cover: number): void {
  const c = Math.max(0, Math.min(1, cover));
  for (let band = 0; band < 3; band += 1) b.albedo[index * 3 + band] = b.albedo[index * 3 + band]! * (1 - c) + rgb[band]! * c;
}

function addLight(b: Builder, index: number, radiance: number, color: Rgb): void {
  for (let band = 0; band < 3; band += 1) b.lights[index * 3 + band]! += radiance * color[band]!;
}

// Fine texture is drawn from position, never from the builder's random stream, so a scene has
// the same layout at every cell size.
function grain(b: Builder, eastM: number, northM: number, sizeM: number, salt: number): number {
  return lattice(Math.floor((eastM + anchorE) / sizeM), Math.floor((northM + anchorN) / sizeM), b.seed + salt);
}

/** `fbm` at a scene's cells, to the last bit, for a scene painted row by row: worked out a stretch of a row at a time, which is several times sooner. */
export class RowNoise {
  private readonly values: Float64Array;
  /** The row each stretch was last worked out for. */
  private readonly rows: Int32Array;
  private readonly b: Grid;
  private readonly scaleM: number;
  private readonly salt: number;
  private readonly octaves: number;
  constructor(b: Grid, scaleM: number, salt: number, octaves: number) {
    this.b = b; this.scaleM = scaleM; this.salt = salt; this.octaves = octaves;
    this.values = new Float64Array(b.n); this.rows = new Int32Array((b.n >> STRETCH_BITS) + 1).fill(-1);
  }
  at(ix: number, iy: number): number {
    if (this.rows[ix >> STRETCH_BITS] !== iy) this.fill(ix >> STRETCH_BITS, iy);
    return this.values[ix]!;
  }
  private fill(stretch: number, iy: number): void {
    const { b, values, octaves } = this, from = stretch << STRETCH_BITS, to = Math.min(b.n, from + (1 << STRETCH_BITS)), northM = northOf(b, iy) + anchorN;
    this.rows[stretch] = iy;
    values.fill(0, from, to);
    let amplitude = 0.5, norm = 0, frequency = 1 / this.scaleM;
    for (let octave = 0; octave < octaves; octave += 1) {
      const layer = b.seed + this.salt + octave * 101, y = northM * frequency, ly = Math.floor(y), fy = y - ly, sy = fy * fy * (3 - 2 * fy);
      let last = NaN, corner = 0, east = 0, north = 0, both = 0;
      for (let ix = from; ix < to; ix += 1) {
        const x = (eastOf(b, ix) + anchorE) * frequency, lx = Math.floor(x);
        if (lx !== last) {
          const se = lattice(lx + 1, ly, layer), nw = lattice(lx, ly + 1, layer);
          last = lx; corner = lattice(lx, ly, layer); east = se - corner; north = nw - corner; both = corner - se - nw + lattice(lx + 1, ly + 1, layer);
        }
        const fx = x - lx, sx = fx * fx * (3 - 2 * fx);
        values[ix]! += amplitude * (corner + east * sx + north * sy + both * sx * sy);
      }
      norm += amplitude; amplitude *= 0.5; frequency *= 2;
    }
    for (let ix = from; ix < to; ix += 1) values[ix]! /= norm;
  }
}
const STRETCH_BITS = 6;

/** Each cell's centre inside an oriented box (optionally with a rounded bow) calls `visit`. */
function forBox(b: Builder, eastM: number, northM: number, lengthM: number, widthM: number, headingRad: number, visit: (index: number, along: number, across: number, e: number, n: number) => void, bowM = 0): void {
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad);
  const reach = Math.hypot(lengthM, widthM) / 2;
  const lo = (value: number) => Math.max(0, Math.floor((value - reach + b.sizeM / 2) / b.cellM));
  const hi = (value: number) => Math.min(b.n - 1, Math.ceil((value + reach + b.sizeM / 2) / b.cellM));
  const west = lo(eastM), east = hi(eastM), north = hi(northM);
  for (let iy = lo(northM); iy <= north; iy += 1) {
    const n = northOf(b, iy), dn = n - northM, alongN = dn * cosH, acrossN = dn * sinH;
    // The part of the row between the box's ends and between its sides, and a cell more for rounding.
    let from = -reach, to = reach;
    if (Math.abs(sinH) > 1e-6) { const middle = -alongN / sinH, wide = lengthM / 2 / Math.abs(sinH); from = Math.max(from, middle - wide); to = Math.min(to, middle + wide); }
    if (Math.abs(cosH) > 1e-6) { const middle = acrossN / cosH, wide = widthM / 2 / Math.abs(cosH); from = Math.max(from, middle - wide); to = Math.min(to, middle + wide); }
    const last = Math.min(east, Math.ceil((eastM + to + b.sizeM / 2) / b.cellM) + 1);
    for (let ix = Math.max(west, Math.floor((eastM + from + b.sizeM / 2) / b.cellM) - 1); ix <= last; ix += 1) {
      const e = eastOf(b, ix), de = e - eastM;
      const along = de * sinH + alongN;
      const across = de * cosH - acrossN;
      if (Math.abs(along) > lengthM / 2) continue;
      let halfWidth = widthM / 2;
      if (bowM > 0 && along > lengthM / 2 - bowM) halfWidth *= Math.max(0.04, 1 - (1 - (lengthM / 2 - along) / bowM) ** 2);
      if (Math.abs(across) > halfWidth) continue;
      visit(iy * b.n + ix, along, across, e, n);
    }
  }
}

function raise(b: Builder, index: number, baseM: number, heightM: number): void {
  b.surface[index] = Math.max(b.surface[index]!, baseM + heightM);
}

// --- Trees -----------------------------------------------------------------------------------

interface Crown { readonly height: number; readonly tone: number }

/** Tree crowns on a jittered lattice, for points taken in order: the trees round the last one are kept. */
class Trees implements Crown {
  /** Of the crown over the last point: how high it is there (0–1), and its own tone. */
  height = 0;
  tone = 0.5;
  private cellX = NaN;
  private cellY = NaN;
  private readonly kept = new Float64Array(9 * 6);
  private readonly spacingM: number;
  private readonly seed: number;
  constructor(spacingM: number, seed: number) { this.spacingM = spacingM; this.seed = seed; }
  /** Finds the crown over a point. `share` of the trees stand. */
  over(eastM: number, northM: number, share = 1): Crown {
    const gx = (eastM + anchorE) / this.spacingM, gy = (northM + anchorN) / this.spacingM, cx = Math.floor(gx), cy = Math.floor(gy), { kept } = this;
    if (cx !== this.cellX || cy !== this.cellY) this.plant(cx, cy);
    let height = 0, tone = 0.5;
    for (let at = 0, y = cy - 1; y <= cy + 1; y += 1) {
      for (let x = cx - 1; x <= cx + 1; x += 1, at += 6) {
        const de = gx - x - 0.2 - kept[at]!, dn = gy - y - 0.2 - kept[at + 1]!, d2 = (de * de + dn * dn) / kept[at + 2]!;
        if (d2 >= 1 || share < 1 && kept[at + 5]! >= share) continue;
        const h = Math.sqrt(1 - d2) * kept[at + 3]!;
        if (h > height) { height = h; tone = kept[at + 4]!; }
      }
    }
    this.height = height; this.tone = tone;
    return this;
  }
  private plant(cx: number, cy: number): void {
    const { kept, seed } = this;
    this.cellX = cx; this.cellY = cy;
    for (let at = 0, y = cy - 1; y <= cy + 1; y += 1) {
      for (let x = cx - 1; x <= cx + 1; x += 1, at += 6) {
        const size = lattice(x, y, seed + 3), radius = 0.42 + 0.34 * size;
        kept[at] = 0.6 * lattice(x, y, seed); kept[at + 1] = 0.6 * lattice(x, y, seed + 1); kept[at + 2] = radius * radius;
        kept[at + 3] = 0.65 + 0.35 * size; kept[at + 4] = lattice(x, y, seed + 2); kept[at + 5] = lattice(x, y, seed + 4);
      }
    }
  }
}

const CANOPY: Rgb = [0.03, 0.052, 0.02];

function treeCell(b: Builder, index: number, eastM: number, northM: number, heightM: number, crown: Crown): void {
  setMaterial(b, index, "forest", 0.65 + 0.35 * crown.height + 0.25 * valueNoise((eastM + anchorE) / 1.4, (northM + anchorN) / 1.4, b.seed + 21),
    [CANOPY[0] * (0.75 + 0.7 * crown.tone), CANOPY[1] * (0.85 + 0.35 * crown.tone), CANOPY[2] * (0.9 + 0.2 * crown.tone)]);
  b.surface[index] = b.terrain[index]! + heightM;
}

function tree(b: Builder, eastM: number, northM: number, radiusM: number, heightM: number): void {
  const tone = grain(b, eastM, northM, 0.5, 22);
  forBox(b, eastM, northM, radiusM * 2, radiusM * 2, 0, (index, along, across, e, n) => {
    const ragged = radiusM * (0.8 + 0.35 * valueNoise(e / 1.6, n / 1.6, b.seed + 23));
    const d = Math.hypot(along, across) / ragged;
    if (d >= 1 || b.surface[index]! > b.terrain[index]! + heightM) return;
    const height = Math.sqrt(1 - d * d);
    treeCell(b, index, e, n, heightM * (0.45 + 0.55 * height), { height, tone });
  });
}

// --- Buildings and vehicles --------------------------------------------------------------------

interface BuildingOptions {
  readonly material?: MaterialName;
  readonly rgb?: Rgb;
  readonly kind?: SceneObject["kind"];
  /** Share of 3 m bays with a light on at night. */
  readonly windows?: number;
  /** Rise of a gabled roof's ridge, m (0 for a flat roof). */
  readonly gableM?: number;
  /** Rooftop units, parapet and stair head on a flat roof. */
  readonly plant?: boolean;
  /** Ribs along the roof, m apart (sheet metal). */
  readonly ribsM?: number;
}

function building(b: Builder, eastM: number, northM: number, lengthM: number, widthM: number, heightM: number, headingRad: number, options: BuildingOptions = {}): void {
  const tone = 0.8 + 0.4 * b.random();
  const units = options.plant ? 1 + Math.floor(lengthM * widthM / 260 * (0.5 + b.random())) : 0;
  const layout = Array.from({ length: Math.min(14, units) }, () => [b.random() - 0.5, b.random() - 0.5, b.random(), b.random()] as const);
  let base = Infinity;
  forBox(b, eastM, northM, lengthM, widthM, headingRad, index => { base = Math.min(base, b.terrain[index]!); });
  if (!Number.isFinite(base)) return;
  const gable = options.gableM ?? 0;
  forBox(b, eastM, northM, lengthM, widthM, headingRad, (index, along, across, e, n) => {
    raise(b, index, base, heightM + gable * (1 - 2 * Math.abs(across) / widthM));
    const weather = 0.88 + 0.24 * fbm(e, n, 9, b.seed + 24, 3);
    const rib = options.ribsM ? 1 + 0.07 * Math.sin(2 * Math.PI * along / options.ribsM) : 1;
    setMaterial(b, index, options.material ?? "roof", tone * weather * rib, options.rgb);
    if (options.plant && Math.min(lengthM / 2 - Math.abs(along), widthM / 2 - Math.abs(across)) < Math.max(0.6, b.cellM)) {
      raise(b, index, base, heightM + 0.9);
      paint(b, index, [0.4, 0.39, 0.37], 0.55);
    }
    b.windows[index] = options.windows ?? 0;
    b.built[index] = b.objects.length + 1;
  });
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad);
  for (const [a, c, s, t] of layout) {
    const along = a * (lengthM - 7), across = c * (widthM - 7), size = 1.8 + 3.2 * s;
    forBox(b, eastM + along * sinH + across * cosH, northM + along * cosH - across * sinH, size * 1.5, size, headingRad, index => {
      raise(b, index, base, heightM + 1.2 + 2 * t);
      setMaterial(b, index, "metal", 0.6 + 0.6 * t, [0.42, 0.42, 0.42]);
    });
  }
  b.objects.push({ kind: options.kind ?? "building", eastM, northM, lengthM, widthM, heightM, headingRad, key: lattice(Math.round(eastM * 4), Math.round(northM * 4), b.seed + 94) });
}

const VEHICLE_COLOURS: readonly Rgb[] = [
  [0.62, 0.62, 0.62], [0.55, 0.56, 0.57], [0.04, 0.04, 0.045], [0.12, 0.12, 0.13], [0.3, 0.31, 0.32], [0.32, 0.04, 0.03], [0.04, 0.09, 0.22], [0.7, 0.7, 0.68],
];

function vehicle(b: Builder, eastM: number, northM: number, headingRad: number, truck: boolean, moving = false): void {
  const colour = VEHICLE_COLOURS[Math.floor(b.random() * VEHICLE_COLOURS.length)]!;
  const lengthM = truck ? 13 + 3 * b.random() : 4.6, widthM = truck ? 2.5 : 1.9, heightM = truck ? 3.8 : 1.45;
  forBox(b, eastM, northM, lengthM, widthM, headingRad, (index, along) => {
    if (b.surface[index]! > b.terrain[index]! + 2) return;
    raise(b, index, b.terrain[index]!, heightM);
    // Dark glass either side of a car's roof; a gap behind a truck's cab.
    const glass = truck ? Math.abs(along - lengthM / 2 + 2.9) < 0.5 : Math.abs(Math.abs(along + 0.3) - 1.35) < 0.42;
    setMaterial(b, index, "metal", 1, glass ? [0.03, 0.035, 0.04] : colour);
  });
  if (!moving) return;
  // Dipped headlamps throw a pool some 25 m ahead; tail lamps are two small red lights.
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad), reachM = 24, centre = lengthM / 2 + reachM / 2;
  b.heat.push({ kind: "engine", eastM: eastM + (lengthM / 2 - 0.9) * sinH, northM: northM + (lengthM / 2 - 0.9) * cosH, radiusM: truck ? 0.9 : 0.6 });
  forBox(b, eastM + centre * sinH, northM + centre * cosH, reachM, 7, headingRad, (index, along, across) => {
    if (b.surface[index]! > b.terrain[index]! + 2) return;
    const ahead = (along + reachM / 2) / reachM, spread = 1 + 2.4 * ahead;
    addLight(b, index, 0.016 * Math.exp(-2.6 * ahead) * Math.exp(-((across / spread) ** 2)) * b.albedo[index * 3 + 1]! / 0.08, HEADLAMP);
  });
  forBox(b, eastM - lengthM / 2 * sinH, northM - lengthM / 2 * cosH, Math.max(1.2, b.cellM), Math.max(widthM, b.cellM), headingRad, index => addLight(b, index, 0.012, TAIL_LAMP));
}

/** Traffic along a straight road: two lanes, driving on the right. */
function traffic(b: Builder, fromE: number, fromN: number, headingRad: number, lengthM: number, laneOffsetM: number, spacingM: number, truckShare: number): void {
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad);
  for (const side of [1, -1]) {
    for (let along = spacingM * b.random(); along < lengthM; along += spacingM * (0.35 + 1.3 * b.random())) {
      const truck = b.random() < truckShare;
      vehicle(b, fromE + along * sinH + side * laneOffsetM * cosH, fromN + along * cosH - side * laneOffsetM * sinH, headingRad + (side > 0 ? 0 : Math.PI), truck, true);
    }
  }
}

// --- Containers, cranes and ships -----------------------------------------------------------------

const CONTAINER_COLOURS: readonly Rgb[] = [
  [0.3, 0.05, 0.035], [0.05, 0.12, 0.28], [0.42, 0.41, 0.38], [0.06, 0.19, 0.09], [0.42, 0.2, 0.03], [0.2, 0.2, 0.215], [0.22, 0.09, 0.06], [0.1, 0.24, 0.3], [0.5, 0.5, 0.49],
];

/** Rows of 40 ft boxes, one box (2.5 m) wide each, in blocks whose height changes box by box. */
function containerStacks(b: Builder, eastM: number, northM: number, lengthM: number, widthM: number, headingRad: number, baseM: number, maxTiers: number, fill = 1): void {
  const boxM = 12.2, pitchM = 12.8, rowM = 2.6;
  const bays = Math.floor((lengthM + 0.6) / pitchM), rows = Math.floor(widthM / rowM);
  const salt = Math.floor(b.random() * 1e6);
  forBox(b, eastM, northM, bays * pitchM, rows * rowM, headingRad, (index, along, across) => {
    const u = along + bays * pitchM / 2, v = across + rows * rowM / 2;
    const bay = Math.min(bays - 1, Math.floor(u / pitchM)), row = Math.min(rows - 1, Math.floor(v / rowM));
    if (u - bay * pitchM > boxM) return;
    const block = lattice(bay, Math.floor(row / 4), b.seed + salt), box = lattice(bay, row, b.seed + salt + 1);
    if (block > fill) return;
    const tiers = Math.max(1, Math.min(maxTiers, Math.round(maxTiers * (0.45 + 0.55 * block / fill) + (box - 0.5) * 1.6)));
    // Neighbouring boxes often belong to one line.
    const colour = CONTAINER_COLOURS[Math.floor((box < 0.45 ? block / fill * 0.999 : lattice(bay, row, b.seed + salt + 2)) * CONTAINER_COLOURS.length)]!;
    raise(b, index, baseM, tiers * 2.6);
    setMaterial(b, index, "metal", 0.8 + 0.4 * lattice(bay, row, b.seed + salt + 3), colour);
    paint(b, index, [0.03, 0.03, 0.03], Math.max(0, 1 - Math.min(v - row * rowM, (row + 1) * rowM - v) / 0.3) * Math.min(1, 0.3 / b.cellM));
  });
}

/** A ship-to-shore gantry: legs on the quay and a boom out over the water. */
function quayCrane(b: Builder, eastM: number, northM: number, outRad: number, baseM: number): void {
  const colour: Rgb = b.random() < 0.5 ? [0.45, 0.13, 0.03] : [0.08, 0.17, 0.33];
  const sinO = Math.sin(outRad), cosO = Math.cos(outRad);
  const beam = (along: number, across: number, lengthM: number, widthM: number, topM: number) =>
    forBox(b, eastM + along * sinO + across * cosO, northM + along * cosO - across * sinO, lengthM, widthM, outRad, index => { raise(b, index, baseM, topM); setMaterial(b, index, "metal", 1, colour); });
  for (const across of [-9, 9]) { beam(-2, across, 30, 1.6, 32); }
  for (const across of [-2.6, 2.6]) beam(16, across, 88, 1.3, 42);
  beam(-14, 0, 1.6, 19, 34); beam(12, 0, 1.6, 19, 44);
  beam(-20, 0, 9, 7, 45);
  b.objects.push({ kind: "crane", eastM, northM, lengthM: 88, widthM: 19, heightM: 45, headingRad: outRad });
}

type ShipType = "containers" | "tanker" | "tug";

function ship(b: Builder, eastM: number, northM: number, lengthM: number, widthM: number, headingRad: number, cargo: ShipType, speedMS = 0): void {
  const waterM = 0, freeboardM = cargo === "tug" ? 2.5 : cargo === "tanker" ? 11 : 16;
  const hull: Rgb = cargo === "tanker" ? [0.05, 0.05, 0.055] : cargo === "tug" ? [0.03, 0.035, 0.04] : [0.05, 0.09, 0.16];
  const deck: Rgb = cargo === "tanker" ? [0.2, 0.075, 0.05] : cargo === "tug" ? [0.22, 0.1, 0.05] : [0.14, 0.13, 0.125];
  const white: Rgb = [0.62, 0.62, 0.6];
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad);
  const at = (along: number, across = 0) => [eastM + along * sinH + across * cosH, northM + along * cosH - across * sinH] as const;
  const part = (along: number, across: number, length: number, width: number, topM: number, rgb: Rgb, brightness = 1) => {
    const [e, n] = at(along, across);
    forBox(b, e, n, length, width, headingRad, index => { raise(b, index, waterM, topM); setMaterial(b, index, "metal", brightness, rgb); });
  };
  /** Main engines under way; alongside only the generators run. */
  const funnel = (along: number, radiusM: number) => { const [e, n] = at(along); b.heat.push({ kind: speedMS > 0 ? "funnel" : "idleFunnel", eastM: e, northM: n, radiusM }); };
  forBox(b, eastM, northM, lengthM, widthM, headingRad, (index, along, across, e, n) => {
    const foredeck = along > lengthM * 0.42 ? 2.5 : 0;
    b.surface[index] = Math.max(b.surface[index]!, waterM + freeboardM + foredeck);
    const rail = Math.abs(across) > widthM / 2 - 1;
    setMaterial(b, index, "metal", 0.85 + 0.3 * fbm(e, n, 7, b.seed + 27, 3), rail ? hull : deck);
  }, cargo === "tug" ? lengthM * 0.4 : widthM * 1.35);
  b.objects.push({ kind: "ship", eastM, northM, lengthM, widthM, heightM: freeboardM, headingRad, speedMS, draftM: cargo === "tug" ? 3 : 0.3 * widthM });

  if (cargo === "tug") {
    part(lengthM * 0.06, 0, lengthM * 0.3, widthM * 0.55, freeboardM + 5, white);
    part(lengthM * 0.09, 0, lengthM * 0.12, widthM * 0.4, freeboardM + 8, [0.5, 0.5, 0.5]);
    part(-lengthM * 0.12, 0, 1.5, 1.5, freeboardM + 8, [0.5, 0.2, 0.03]);
    funnel(-lengthM * 0.12, 0.35);
    forBox(b, eastM, northM, lengthM * 0.3, widthM * 0.5, headingRad, index => addLight(b, index, 0.02, LED));
    return;
  }
  // Accommodation block near the stern with bridge wings and a funnel, white and lit at night.
  const superM = 24 + 6 * b.random(), superAlong = -lengthM * 0.36;
  const [se, sn] = at(superAlong);
  part(superAlong, 0, 14, widthM * 0.8, freeboardM + superM, white);
  part(superAlong + 2, 0, 4.5, widthM, freeboardM + superM + 3, white, 1.05);
  part(superAlong - 1, 0, 6, widthM * 0.35, freeboardM + superM + 5, [0.3, 0.3, 0.31]);
  part(superAlong - 13, 0, 8, 7, freeboardM + superM - 2, cargo === "tanker" ? [0.4, 0.13, 0.03] : [0.05, 0.12, 0.3]);
  funnel(superAlong - 13, 0.9);
  forBox(b, se, sn, 14, widthM * 0.8, headingRad, index => addLight(b, index, 0.02, LED));
  b.objects.push({ kind: "superstructure", eastM: se, northM: sn, lengthM: 14, widthM: widthM * 0.8, heightM: freeboardM + superM, headingRad });
  if (cargo === "containers") {
    const [ce, cn] = at(0.055 * lengthM);
    const stackM = lengthM * 0.68;
    containerStacks(b, ce, cn, stackM, widthM - 2, headingRad, freeboardM, 6, 0.93);
    const [ae, an] = at(-lengthM * 0.455);
    containerStacks(b, ae, an, 14, widthM - 4, headingRad, freeboardM, 4);
    b.objects.push({ kind: "containers", eastM: ce, northM: cn, lengthM: stackM, widthM: widthM - 2, heightM: freeboardM + 15, headingRad });
  } else {
    // Pipe rack along the centreline, tank hatches either side, and the midships manifold.
    part(lengthM * 0.07, 0, lengthM * 0.68, 2.4, freeboardM + 2.2, [0.36, 0.33, 0.3]);
    for (let along = -lengthM * 0.24; along < lengthM * 0.38; along += 17) {
      for (const side of [-0.27, 0.27]) part(along, side * widthM, 3, 3, freeboardM + 1.4, [0.42, 0.4, 0.37]);
      part(along + 8, 0, 0.9, widthM * 0.86, freeboardM + 0.6, [0.27, 0.12, 0.08]);
    }
    part(lengthM * 0.04, 0, 5, widthM * 0.9, freeboardM + 2.4, [0.33, 0.31, 0.29]);
    for (const side of [-0.18, 0.18]) part(lengthM * 0.04, side * widthM, 2, 2, freeboardM + 14, white);
  }
  // Mooring gear on the bow, foremast.
  part(lengthM * 0.44, 0, 3, widthM * 0.2, freeboardM + 4, [0.35, 0.34, 0.3]);
  for (const along of [lengthM / 2 - 3, -lengthM / 2 + 2]) {
    const [le, ln] = at(along);
    forBox(b, le, ln, 4, 4, headingRad, index => addLight(b, index, 0.05, LED));
  }
}

/** The first point past the scene's edge of a grid that is fixed to the ground. */
function firstOnGrid(b: Builder, spacingM: number, anchorM: number): number {
  const offset = (((anchorM - spacingM / 2) % spacingM) + spacingM) % spacingM;
  return -b.sizeM / 2 + (offset === 0 ? 0 : spacingM - offset);
}

/**
 * The pool of light under a lamp: illuminance falls with the cube of the cosine from the head.
 * It lies on the ground or the deck the lamp stands on, not on roofs beside it.
 */
function lamp(b: Builder, eastM: number, northM: number, heightM: number, radiance: number, color: Rgb): void {
  const reach = 3.2 * heightM, ix = Math.floor((eastM + b.sizeM / 2) / b.cellM), iy = Math.floor((northM + b.sizeM / 2) / b.cellM);
  if (Math.abs(eastM) > b.sizeM / 2 + reach || Math.abs(northM) > b.sizeM / 2 + reach) return;
  const inside = ix >= 0 && iy >= 0 && ix < b.n && iy < b.n, stand = inside ? b.surface[iy * b.n + ix]! : null, cells = Math.ceil(reach / b.cellM);
  if (inside && stand! > b.terrain[iy * b.n + ix]! + 12) return; // inside a building
  const { surface, terrain, albedo, lights } = b, [red, green, blue] = color, height2 = heightM * heightM, west = Math.max(0, ix - cells), east = Math.min(b.n - 1, ix + cells);
  for (let y = Math.max(0, iy - cells), north = Math.min(b.n - 1, iy + cells); y <= north; y += 1) {
    const dn = northOf(b, y) - northM, dn2 = dn * dn;
    for (let x = west; x <= east; x += 1) {
      const cell = y * b.n + x, de = eastOf(b, x) - eastM, r2 = (de * de + dn2) / height2;
      if (r2 > 10.24 || surface[cell]! > (stand ?? terrain[cell]!) + 3) continue;
      // Tapers to nothing at the edge, so a pool has no rim.
      const light = radiance / ((1 + r2) * Math.sqrt(1 + r2)) * (1 - r2 / 10.24) * Math.min(0.35, albedo[cell * 3 + 1]!) / 0.08;
      lights[cell * 3]! += light * red; lights[cell * 3 + 1]! += light * green; lights[cell * 3 + 2]! += light * blue;
    }
  }
}

/** Lamps in rows across a road network that lies on a grid. */
function streetLights(b: Builder, isRoad: (index: number) => boolean, spacingM: number, color: Rgb): void {
  for (let northM = firstOnGrid(b, spacingM, anchorN); northM < b.sizeM / 2; northM += spacingM) {
    for (let eastM = firstOnGrid(b, spacingM, anchorE); eastM < b.sizeM / 2; eastM += spacingM) {
      const ix = Math.floor((eastM + b.sizeM / 2) / b.cellM), iy = Math.floor((northM + b.sizeM / 2) / b.cellM);
      if (isRoad(iy * b.n + ix)) lamp(b, eastM, northM, 7, 0.008, color);
    }
  }
}

/** Lamps by class of road: spacing along it, m, mast height, m, brightness under the lamp, and whether they stand on both sides. */
const ROAD_LAMPS: Readonly<Record<string, readonly [number, number, number, boolean]>> = {
  motorway: [42, 12, 0.007, true], trunk: [40, 12, 0.007, true], primary: [34, 10, 0.0075, true], secondary: [30, 10, 0.011, false], tertiary: [30, 9, 0.01, false],
  minor: [34, 7, 0.0075, false], residential: [34, 7, 0.0075, false], service: [42, 6, 0.004, false], path: [24, 3.5, 0.004, false],
};

/** Lamps along a road, on alternate sides or in pairs. */
function lampsAlong(b: Builder, path: LocalPath, kind: string, key: number, widthM: number): void {
  const plan = ROAD_LAMPS[kind];
  if (!plan) return;
  const [spacingM, heightM, radiance, paired] = plan, pick = lattice(key, 5, b.seed + 82);
  // Main roads are mostly refitted with neutral light; side streets keep warmer lamps, some of them sodium.
  const color = heightM >= 9 ? pick < 0.75 ? NEUTRAL_LED : SODIUM : pick < 0.6 ? WARM_LED : SODIUM;
  let next = spacingM * (0.2 + 0.6 * lattice(key, 6, b.seed + 82)), along = 0, count = 0;
  for (let k = 0; k + 3 < path.length; k += 2) {
    const de = path[k + 2]! - path[k]!, dn = path[k + 3]! - path[k + 1]!, lengthM = Math.hypot(de, dn);
    for (; lengthM > 0 && next <= along + lengthM; next += spacingM, count += 1) {
      const t = (next - along) / lengthM, off = widthM / 2 - 0.5;
      for (const side of paired ? [1, -1] : [count % 2 ? 1 : -1]) lamp(b, path[k]! + de * t + side * off * dn / lengthM, path[k + 1]! + dn * t - side * off * de / lengthM, heightM, radiance, color);
    }
    along += lengthM;
  }
}

const ROAD_PAINT: Rgb = [0.5, 0.5, 0.47];

/** Asphalt with wear, edge lines and a dashed centre line; `across` and `along` are road coordinates. */
function roadCell(b: Builder, index: number, eastM: number, northM: number, along: number, across: number, halfWidthM: number): void {
  const wheel = 0.05 * Math.cos(2 * Math.PI * across / 1.8);
  setMaterial(b, index, "asphalt", 0.8 + 0.35 * fbm(eastM, northM, 14, b.seed + 5, 3) + wheel);
  const cover = (distance: number, widthM: number) => Math.max(0, Math.min(1, (widthM / 2 + b.cellM / 2 - Math.abs(distance)) / b.cellM)) * Math.min(1, widthM / b.cellM);
  if (((along % 12) + 12) % 12 < 5) paint(b, index, ROAD_PAINT, 0.8 * cover(across, 0.2));
  paint(b, index, ROAD_PAINT, 0.8 * cover(Math.abs(across) - halfWidthM + 0.6, 0.2));
}

// --- Scene kinds ----------------------------------------------------------------------------------

function buildCanal(b: Builder): void {
  const edgeAt = new RowNoise(b, 60, 7, 2), murkAt = new RowNoise(b, 90, 3, 3), gritAt = new RowNoise(b, 8, 8, 3), warpAt = new RowNoise(b, 160, 2, 3), reliefAt = new RowNoise(b, 260, 1, 3), duneAt = new RowNoise(b, 120, 9, 2), toneAt = new RowNoise(b, 70, 6, 4), hollowAt = new RowNoise(b, 85, 29, 3), scrubs = new Trees(7, b.seed + 28);
  const axisRad = 0.22 + (b.random() - 0.5) * 0.2; // canal heading, clockwise from north
  const sinA = Math.sin(axisRad), cosA = Math.cos(axisRad);
  const halfWidthM = 95, bankM = 14, roadM = 10;
  const isRoad = (index: number) => b.material[index] === MATERIAL.asphalt;
  const DAMP: Rgb = [0.2, 0.155, 0.1], SAND: Rgb = [0.35, 0.27, 0.175];
  for (let iy = 0; iy < b.n; iy += 1) {
    for (let ix = 0; ix < b.n; ix += 1) {
      const index = iy * b.n + ix, e = eastOf(b, ix), n = northOf(b, iy);
      const across = e * cosA - n * sinA, along = e * sinA + n * cosA;
      const straight = Math.abs(across), d = straight + (edgeAt.at(ix, iy) - 0.5) * 3;
      const roadStart = halfWidthM + bankM + 8;
      if (d < halfWidthM) {
        b.terrain[index] = 0;
        // Shallows over the side slope are paler and greener.
        const shallow = Math.max(0, 1 - (halfWidthM - d) / 22);
        setMaterial(b, index, "water", 0.9 + 0.25 * murkAt.at(ix, iy), [0.012 + 0.04 * shallow, 0.036 + 0.055 * shallow, 0.04 + 0.03 * shallow]);
      } else if (d < halfWidthM + bankM) {
        b.terrain[index] = 3 * (d - halfWidthM) / bankM;
        const wet = d < halfWidthM + 3 ? 0.5 : 1;
        setMaterial(b, index, "rock", wet * (0.6 + 0.75 * grain(b, e, n, 1.3, 4)));
        b.surface[index] = b.terrain[index]! + 0.5 * grain(b, e, n, 1.3, 4);
        continue;
      } else if (straight < roadStart || straight < roadStart + roadM) {
        b.terrain[index] = 3;
        if (straight >= roadStart) roadCell(b, index, e, n, along, straight - roadStart - roadM / 2, roadM / 2);
        else setMaterial(b, index, "sand", 0.85 + 0.2 * gritAt.at(ix, iy), SAND);
      } else {
        const blend = Math.min(1, (straight - roadStart - roadM) / 60), eased = blend * blend * (3 - 2 * blend);
        // Transverse dunes with a sharp lee side, and wind ripples on their backs.
        const warp = 26 * warpAt.at(ix, iy);
        const phase = ((e * 0.86 + n * 0.5 + warp) / 58) % 1, u = phase < 0 ? phase + 1 : phase;
        const dune = u < 0.78 ? u / 0.78 : (1 - u) / 0.22;
        const relief = 3 + 6 * reliefAt.at(ix, iy) + 3.2 * dune * dune * (3 - 2 * dune) * duneAt.at(ix, iy);
        b.terrain[index] = 3 + (relief - 3) * eased;
        const tone = toneAt.at(ix, iy), damp = Math.max(0, Math.min(1, (0.42 - tone) * 5));
        setMaterial(b, index, "sand", 0.86 + 0.28 * tone + 0.05 * (grain(b, e, n, 1, 10) - 0.5), [
          SAND[0] + (DAMP[0] - SAND[0]) * damp, SAND[1] + (DAMP[1] - SAND[1]) * damp, SAND[2] + (DAMP[2] - SAND[2]) * damp]);
        // Graded track parallel to the road, with wheel ruts.
        const track = Math.abs(straight - roadStart - roadM - 46 - 5 * Math.sin(along / 70));
        if (track < 3) paint(b, index, [0.42, 0.335, 0.23], Math.abs(track - 1.2) < 0.7 ? 0.3 : 0.65);
        // Scrub in the hollows.
        const scrub = scrubs.over(e, n);
        if (eased > 0.9 && scrub.height > 0.72 && lattice(Math.floor(e / 7), Math.floor(n / 7), b.seed + 44) < 4 * (hollowAt.at(ix, iy) - 0.52)) {
          setMaterial(b, index, "grass", 0.8 + 0.4 * scrub.tone, [0.09, 0.095, 0.05]);
          b.surface[index] = b.terrain[index]! + 1.2 * scrub.height;
          continue;
        }
      }
      b.surface[index] = b.terrain[index]!;
    }
  }
  streetLights(b, isRoad, 30, WARM_LED);
  // Convoy in the channel: a container ship and a tanker in line along the axis, and a pilot launch.
  const spacing = b.sizeM * 0.42;
  const offset = (b.random() - 0.5) * 40;
  ship(b, offset * cosA - spacing * 0.35 * sinA, -offset * sinA - spacing * 0.35 * cosA, 300, 46, axisRad, "containers", 6.5);
  ship(b, -offset * cosA + spacing * 0.75 * sinA, offset * sinA + spacing * 0.75 * cosA, 230, 38, axisRad, "tanker", 6);
  const launchSide = b.random() < 0.5 ? -1 : 1, launchAlong = -b.sizeM * (0.02 + 0.1 * b.random());
  ship(b, launchSide * 66 * cosA + launchAlong * sinA, -launchSide * 66 * sinA + launchAlong * cosA, 22, 7, axisRad + (launchSide < 0 ? Math.PI : 0), "tug", 8);
  const bank = halfWidthM + bankM + 8 + roadM + 30;
  for (const side of [-1, 1]) {
    const road = side * (halfWidthM + bankM + 8 + roadM / 2);
    traffic(b, road * cosA - b.sizeM * 0.75 * sinA, -road * sinA - b.sizeM * 0.75 * cosA, axisRad, b.sizeM * 1.5, 2.2, 75, 0.45);
  }
  // A pumping station and a few low huts on the east bank.
  for (let k = -1; k <= 1; k += 1) {
    const along = k * 90 + (b.random() - 0.5) * 30;
    building(b, bank * cosA + along * sinA, -bank * sinA + along * cosA, 18 + 10 * b.random(), 12, 5 + 4 * b.random(), axisRad, { material: "concrete", windows: 0.1, plant: true });
  }
  building(b, -(bank + 20) * cosA + 40 * sinA, (bank + 20) * sinA + 40 * cosA, 40, 22, 9, axisRad, { rgb: [0.33, 0.33, 0.34], windows: 0.15, gableM: 3, ribsM: 2.5 });
  // Two storage tanks.
  for (const along of [-80, -120]) tank(b, -(bank + 50) * cosA + along * sinA, (bank + 50) * sinA + along * cosA, 16, 14);
}

function tank(b: Builder, eastM: number, northM: number, radiusM: number, heightM: number): void {
  let base = Infinity;
  forBox(b, eastM, northM, radiusM * 2, radiusM * 2, 0, index => { base = Math.min(base, b.terrain[index]!); });
  if (!Number.isFinite(base)) return;
  forBox(b, eastM, northM, radiusM * 2, radiusM * 2, 0, (index, along, across) => {
    const r = Math.hypot(along, across);
    if (r > radiusM) return;
    raise(b, index, base, heightM + 0.12 * radiusM * (1 - (r / radiusM) ** 2));
    // Radial roof plates and the walkway from rim to centre.
    const seam = Math.abs(Math.sin(Math.atan2(across, along) * 8)) * r < 0.35 ? 0.9 : 1;
    setMaterial(b, index, "metal", seam * (r > radiusM - 0.8 ? 0.85 : 1), [0.55, 0.55, 0.53]);
    if (radiusM > 8 && Math.abs(across) < 0.6 && along > 0) paint(b, index, [0.2, 0.2, 0.2], 0.6);
  });
  b.objects.push({ kind: "tank", eastM, northM, lengthM: radiusM * 2, widthM: radiusM * 2, heightM, headingRad: 0 });
}

function buildPort(b: Builder): void {
  const murkAt = new RowNoise(b, 140, 3, 3), wearAt = new RowNoise(b, 90, 30, 3), grassAt = new RowNoise(b, 12, 8, 3), slabAt = new RowNoise(b, 26, 6, 4);
  const quayNorthM = -b.sizeM * 0.12, east = Math.PI / 2;
  const isRoad = (index: number) => b.material[index] === MATERIAL.asphalt;
  const yardM = quayNorthM + 128, shedM = quayNorthM + 232;
  for (let iy = 0; iy < b.n; iy += 1) {
    for (let ix = 0; ix < b.n; ix += 1) {
      const index = iy * b.n + ix, e = eastOf(b, ix), n = northOf(b, iy);
      if (n < quayNorthM) {
        b.terrain[index] = 0;
        setMaterial(b, index, "water", 0.85 + 0.3 * murkAt.at(ix, iy), [0.014, 0.036, 0.042]);
      } else {
        b.terrain[index] = 3;
        const inland = n - quayNorthM, column = ((e + 1000) % 160) - 80;
        if (Math.abs(inland - 62) < 7) roadCell(b, index, e, n, e, inland - 62, 7);
        else if (Math.abs(inland - 184) < 6) roadCell(b, index, e, n, e, inland - 184, 6);
        else if (Math.abs(column) < 5 && inland > 60) roadCell(b, index, e, n, n, column, 5);
        else if (inland > 272 && inland < 292) {
          // Rail sidings on ballast.
          setMaterial(b, index, "rock", 0.55 + 0.35 * grain(b, e, n, 1.1, 45), [0.2, 0.18, 0.16]);
          const gauge = Math.abs(((inland - 272) % 5) - 2.5);
          if (Math.abs(gauge - 0.72) < b.cellM / 2) paint(b, index, [0.09, 0.06, 0.045], Math.min(1, 0.25 / b.cellM));
        } else if (inland > 300 && Math.abs(column) > 9 && wearAt.at(ix, iy) > 0.5) setMaterial(b, index, "grass", 0.8 + 0.5 * grassAt.at(ix, iy), [0.085, 0.095, 0.045]);
        else {
          // Slabs with dark joints, oil stains and tyre marks.
          const stain = slabAt.at(ix, iy), slab = grain(b, e, n, 7.5, 11);
          setMaterial(b, index, "concrete", 0.62 + 0.3 * stain + 0.1 * slab, [0.24, 0.23, 0.215]);
          const joint = Math.min(((e + 3000) % 7.5), ((n + 3000) % 7.5));
          paint(b, index, [0.1, 0.1, 0.1], joint < b.cellM ? Math.min(0.5, 0.2 / b.cellM) : 0);
          if (inland < 34 && (Math.abs(inland - 4) < 0.5 || Math.abs(inland - 32) < 0.5)) paint(b, index, [0.1, 0.075, 0.06], 0.7);
          if (inland < 1.2) paint(b, index, [0.42, 0.34, 0.05], 0.7);
        }
      }
      b.surface[index] = b.terrain[index]!;
    }
  }
  streetLights(b, isRoad, 25, LED);
  // Container yard: blocks of stacks between the quay road and the warehouses.
  // Plots lie between the north–south roads.
  const plots: number[] = [];
  for (let e = -40 - 160 * Math.ceil(b.sizeM / 320); e < b.sizeM / 2 + 80; e += 160) plots.push(e);
  for (const e of plots) {
    for (const row of [-34, 0, 34]) containerStacks(b, e, yardM + row - 6, 128, 21, east, 3, 5, 0.86);
  }
  for (const e of plots) {
    const white = b.random() < 0.5;
    building(b, e, shedM + 10 * b.random(), 118, 50, 12 + 5 * b.random(), east, { kind: "warehouse", rgb: white ? [0.5, 0.5, 0.5] : [0.24, 0.27, 0.31], windows: 0.05, gableM: 3, ribsM: 6 });
    for (let k = -5; k <= 5; k += 1) if (b.random() < 0.6) vehicle(b, e + k * 9, shedM - 36, 0, true);
  }
  // Behind the sidings: a tank farm and lorry parks.
  for (const [k, e] of plots.entries()) {
    if (k % 2 === 1) { for (const de of [0, 42, 84]) for (const dn of [330, 372]) tank(b, e - 42 + de, quayNorthM + dn, 13 + 4 * b.random(), 13); }
    else for (let row = 0; row < 3; row += 1) for (let lane = 0; lane < 26; lane += 1) if (b.random() < 0.55) vehicle(b, e - 50 + lane * 4, quayNorthM + 318 + row * 24, 0, true);
  }
  // A goods train.
  for (let k = 0; k < 22; k += 1) {
    const colour = CONTAINER_COLOURS[Math.floor(b.random() * CONTAINER_COLOURS.length)]!;
    forBox(b, -b.sizeM * 0.36 + k * 14.4, quayNorthM + 279.5, 12.2, 2.5, east, index => { raise(b, index, 3, 3.9); setMaterial(b, index, "metal", 1, colour); });
  }
  traffic(b, -b.sizeM / 2, quayNorthM + 62, east, b.sizeM, 3, 42, 0.8);
  traffic(b, -b.sizeM / 2, quayNorthM + 184, east, b.sizeM, 2.7, 60, 0.5);
  // Two ships at the quay, one leaving with a tug.
  ship(b, -b.sizeM * 0.18, quayNorthM - 23, 260, 40, east, "containers");
  ship(b, b.sizeM * 0.24, quayNorthM - 19, 190, 32, east, "tanker");
  for (const along of [-86, -22, 40]) quayCrane(b, -b.sizeM * 0.18 + along + 8 * b.random(), quayNorthM + 18, Math.PI, 3);
  ship(b, 0.05 * b.sizeM, quayNorthM - b.sizeM * 0.24, 160, 26, east + 0.3, "containers", 6);
  ship(b, -0.27 * b.sizeM, quayNorthM - b.sizeM * 0.2, 28, 10, east + 0.12, "tug", 6.5);
}

const ROOFS: readonly Rgb[] = [
  [0.09, 0.088, 0.085], [0.17, 0.165, 0.16], [0.26, 0.25, 0.235], [0.42, 0.42, 0.41], [0.2, 0.115, 0.08], [0.24, 0.13, 0.085], [0.13, 0.12, 0.115], [0.3, 0.27, 0.225],
];

function buildUrban(b: Builder): void {
  const reliefAt = new RowNoise(b, 600, 1, 2), asphaltAt = new RowNoise(b, 10, 5, 3), groveAt = new RowNoise(b, 34, 9, 3), parkAt = new RowNoise(b, 9, 8, 3), lawnAt = new RowNoise(b, 11, 8, 3), lotAt = new RowNoise(b, 18, 13, 3), yardAt = new RowNoise(b, 16, 6, 3), parkTrees = new Trees(8.5, b.seed + 32);
  const blockM = 90, streetM = 16, walkM = 3.5;
  const isRoad = (index: number) => b.material[index] === MATERIAL.asphalt;
  const gridRad = (b.random() - 0.5) * 0.4;
  const sinG = Math.sin(gridRad), cosG = Math.cos(gridRad);
  const parkBlock = [Math.floor(b.random() * 4) - 2, Math.floor(b.random() * 4) - 2] as const;
  const blocks = Math.ceil(b.sizeM / 2 * Math.SQRT2 / blockM) + 1;
  // Parking lots, lawns and paved yards alternate block by block.
  const yardOf = (be: number, bn: number) => lattice(be, bn, b.seed + 31);
  for (let iy = 0; iy < b.n; iy += 1) {
    for (let ix = 0; ix < b.n; ix += 1) {
      const index = iy * b.n + ix, e0 = eastOf(b, ix), n0 = northOf(b, iy);
      const e = e0 * cosG - n0 * sinG, n = e0 * sinG + n0 * cosG;
      const be = Math.floor(e / blockM), bn = Math.floor(n / blockM);
      const ue = e - be * blockM, un = n - bn * blockM;
      b.terrain[index] = 8 * reliefAt.at(ix, iy);
      b.surface[index] = b.terrain[index]!;
      const roadE = ue < streetM, roadN = un < streetM;
      if (roadE && roadN) setMaterial(b, index, "asphalt", 0.85 + 0.25 * asphaltAt.at(ix, iy));
      else if (roadE || roadN) {
        const across = (roadE ? ue : un) - streetM / 2, along = roadE ? un : ue;
        roadCell(b, index, e0, n0, along, across, streetM / 2);
        // Zebra crossings where a street meets a junction.
        const fromJunction = Math.min(along - streetM, blockM - along);
        if (fromJunction > 1 && fromJunction < 4 && ((across + 40) % 1.2) < 0.6) paint(b, index, ROAD_PAINT, 0.75);
      } else {
        const inset = Math.min(ue - streetM, un - streetM, blockM - ue, blockM - un), yard = yardOf(be, bn);
        if (inset < walkM) setMaterial(b, index, "concrete", 0.85 + 0.2 * grain(b, e, n, 1.5, 12), [0.24, 0.23, 0.215]);
        else if (be === parkBlock[0] && bn === parkBlock[1]) {
          const crown = parkTrees.over(e0, n0);
          if (groveAt.at(ix, iy) > 0.47 && crown.height > 0.25) treeCell(b, index, e0, n0, 4 + 9 * crown.height, crown);
          else if (Math.abs(Math.hypot(ue - 53, un - 53) - 20) < 1.5 || Math.abs(ue - un) < 1.5) setMaterial(b, index, "sand", 0.75);
          else setMaterial(b, index, "grass", 0.8 + 0.5 * parkAt.at(ix, iy), [0.055, 0.092, 0.032]);
        } else if (yard < 0.42) setMaterial(b, index, "grass", 0.75 + 0.6 * lawnAt.at(ix, iy), [0.068, 0.088, 0.036]);
        else if (yard < 0.72) {
          setMaterial(b, index, "asphalt", 0.95 + 0.4 * lotAt.at(ix, iy));
          if ((ue % 2.6) < b.cellM && (un % 16) < 10) paint(b, index, ROAD_PAINT, Math.min(0.6, 0.15 / b.cellM));
        } else setMaterial(b, index, "concrete", 0.7 + 0.35 * yardAt.at(ix, iy), [0.21, 0.2, 0.185]);
      }
    }
  }
  streetLights(b, isRoad, 28, WARM_LED);
  const world = (ce: number, cn: number) => [ce * cosG + cn * sinG, -ce * sinG + cn * cosG] as const;
  // Buildings are drawn with their long axis along grid north, turned by the grid angle.
  const place = (ce: number, cn: number, northLengthM: number, eastWidthM: number, heightM: number, options: BuildingOptions) => {
    const [e0, n0] = world(ce, cn);
    if (northLengthM >= eastWidthM) building(b, e0, n0, northLengthM, eastWidthM, heightM, gridRad, options);
    else building(b, e0, n0, eastWidthM, northLengthM, heightM, gridRad + Math.PI / 2, options);
  };
  const inside = (e0: number, n0: number, marginM: number) => Math.abs(e0) < b.sizeM / 2 + marginM && Math.abs(n0) < b.sizeM / 2 + marginM;
  for (let bn = -blocks; bn < blocks; bn += 1) {
    for (let be = -blocks; be < blocks; be += 1) {
      const west = be * blockM + streetM, south = bn * blockM + streetM, plot = blockM - streetM;
      const [ce, cn] = world(west + plot / 2, south + plot / 2);
      if (!inside(ce, cn, blockM)) continue;
      const parked = () => b.random() < 0.62;
      // Kerbside cars and street trees.
      for (let k = 0; k < 9; k += 1) {
        const at = streetM + 6 + k * 7.4;
        for (const [pe, pn, turn] of [[be * blockM + 1.9, bn * blockM + at, 0], [be * blockM + streetM - 1.9, bn * blockM + at, 0], [be * blockM + at, bn * blockM + 1.9, Math.PI / 2]] as const) {
          const isParked = parked(), [ve, vn] = world(pe, pn);
          if (isParked && inside(ve, vn, 0)) vehicle(b, ve, vn, gridRad + turn, false);
        }
        const planted = b.random() < 0.55, size = 2 + 1.8 * b.random();
        const [te, tn] = world(west + 2, bn * blockM + at);
        if (planted && inside(te, tn, 5)) tree(b, te, tn, size, 5 + 2 * size);
      }
      if (be === parkBlock[0] && bn === parkBlock[1]) continue;
      const roof = () => ROOFS[Math.floor(b.random() * ROOFS.length)]!;
      const style = b.random();
      if (style < 0.16) {
        // A tower on a podium.
        const tallM = 45 + 55 * b.random();
        place(west + plot / 2, south + plot / 2, plot * 0.74, plot * 0.74, 9, { windows: 0.4, rgb: roof(), plant: true });
        place(west + plot * 0.52, south + plot * 0.5, plot * 0.42, plot * 0.36, tallM, { windows: 0.4, rgb: roof(), plant: true });
      } else if (style < 0.42) {
        // Perimeter block round a courtyard.
        const heightM = 14 + 12 * b.random(), depth = 13, long = plot - 2 * walkM - 2, colour = roof();
        const mid = plot / 2, edge = walkM + 1 + depth / 2;
        place(west + edge, south + mid, long, depth, heightM, { windows: 0.3, rgb: colour, gableM: 3 });
        place(west + plot - edge, south + mid, long, depth, heightM + 3 * b.random(), { windows: 0.3, rgb: colour, gableM: 3 });
        place(west + mid, south + edge, depth, long - 2 * depth, heightM, { windows: 0.3, rgb: roof(), plant: true });
        if (b.random() < 0.7) place(west + mid, south + plot - edge, depth, long - 2 * depth, heightM - 2, { windows: 0.3, rgb: roof(), plant: true });
        for (let k = 0; k < 4; k += 1) { const [te, tn] = world(west + mid + (b.random() - 0.5) * 24, south + mid + (b.random() - 0.5) * 24); tree(b, te, tn, 3 + 2 * b.random(), 9); }
      } else if (style < 0.62) {
        // Two rows of small gabled houses with gardens.
        for (const row of [0.24, 0.76]) for (let k = 0; k < 4; k += 1) {
          const across = 11 + k * (plot - 22) / 3, lengthM = 11 + 4 * b.random(), colour = ROOFS[4 + Math.floor(b.random() * 3)]!;
          place(west + across, south + row * plot, lengthM, 9 + 2 * b.random(), 5 + 2.5 * b.random(), { windows: 0.25, rgb: colour, gableM: 2.6 });
          const [te, tn] = world(west + across + 7, south + plot / 2 + (b.random() - 0.5) * 16);
          tree(b, te, tn, 2.2 + 2.4 * b.random(), 8);
        }
      } else {
        // Separate commercial buildings, with cars in the gaps.
        for (const [de, dn] of [[0.27, 0.27], [0.73, 0.27], [0.27, 0.73], [0.73, 0.73]] as const) {
          const present = b.random() > 0.2, heightM = 7 + 20 * b.random() ** 2, l = plot * (0.32 + 0.12 * b.random()), w = plot * (0.3 + 0.12 * b.random()), colour = roof();
          if (present) place(west + de * plot, south + dn * plot, l, w, heightM, { windows: 0.3, rgb: colour, plant: true });
          else for (let k = 0; k < 8; k += 1) if (b.random() < 0.7) { const [ve, vn] = world(west + de * plot - 10 + k * 2.7, south + dn * plot); vehicle(b, ve, vn, gridRad, false); }
        }
      }
    }
  }
  // Moving traffic on every street.
  for (let k = -blocks; k <= blocks; k += 1) {
    const centre = k * blockM + streetM / 2, reach = blocks * blockM;
    const [ae, an] = world(centre, -reach);
    traffic(b, ae, an, gridRad, 2 * reach, 2, 55, 0.08);
    const [ce, cn] = world(-reach, centre);
    traffic(b, ce, cn, gridRad + Math.PI / 2, 2 * reach, 2, 55, 0.08);
  }
}

/** Crops and field states, from bare plough to ripe grain. */
const FIELDS: readonly { readonly material: MaterialName; readonly rgb: Rgb; readonly heightM: number }[] = [
  { material: "grass", rgb: [0.043, 0.07, 0.03], heightM: 0.5 }, { material: "grass", rgb: [0.058, 0.085, 0.038], heightM: 0.4 },
  { material: "grass", rgb: [0.19, 0.16, 0.092], heightM: 0.8 }, { material: "grass", rgb: [0.08, 0.093, 0.048], heightM: 0.2 },
  { material: "soil", rgb: [0.12, 0.094, 0.067], heightM: 0 }, { material: "soil", rgb: [0.165, 0.132, 0.094], heightM: 0 },
  { material: "grass", rgb: [0.037, 0.06, 0.026], heightM: 1.4 },
];

function buildRural(b: Builder): void {
  const reliefAt = new RowNoise(b, 500, 1, 3), bumpAt = new RowNoise(b, 6, 33, 2), forestAt = new RowNoise(b, 220, 11, 4), pondAt = new RowNoise(b, 300, 12, 3), swayEastAt = new RowNoise(b, 260, 34, 2), swayNorthAt = new RowNoise(b, 260, 35, 2), laneAt = new RowNoise(b, 5, 39, 2), growthAt = new RowNoise(b, 48, 41, 4), hedges = new Trees(5, b.seed + 38), woods = new Trees(8, b.seed + 38);
  const fieldE = 150, fieldN = 210, laneM = 5;
  const turn = (b.random() - 0.5) * 0.5, sinT = Math.sin(turn), cosT = Math.cos(turn);
  const pondLevel = 45 * 0.27;
  for (let iy = 0; iy < b.n; iy += 1) {
    for (let ix = 0; ix < b.n; ix += 1) {
      const index = iy * b.n + ix, e = eastOf(b, ix), n = northOf(b, iy);
      const relief = 45 * reliefAt.at(ix, iy) + 0.25 * bumpAt.at(ix, iy);
      const forest = forestAt.at(ix, iy);
      const pond = pondAt.at(ix, iy);
      const wx = e * cosT - n * sinT + 22 * (swayEastAt.at(ix, iy) - 0.5), wy = e * sinT + n * cosT + 22 * (swayNorthAt.at(ix, iy) - 0.5);
      const fx = Math.floor(wx / fieldE);
      // Fields are staggered column by column, as real ones are.
      const shifted = wy + fieldN * lattice(fx, 0, b.seed + 36), fy = Math.floor(shifted / fieldN);
      const ue = wx - fx * fieldE, un = shifted - fy * fieldN;
      const edge = Math.min(ue, fieldE - ue, un, fieldN - un);
      // Ground dips smoothly to a pond's level, so there is a shore and not a cliff.
      const shore = Math.max(0, Math.min(1, (pond - 0.27) / 0.09)), eased = shore * shore * (3 - 2 * shore);
      b.terrain[index] = pondLevel + (Math.max(relief, pondLevel + 1) - pondLevel) * eased;
      b.surface[index] = b.terrain[index]!;
      if (pond < 0.27) {
        b.terrain[index] = b.surface[index] = pondLevel;
        const shallow = Math.max(0, Math.min(1, (pond - 0.235) / 0.035));
        setMaterial(b, index, "water", 1, [0.014 + 0.035 * shallow, 0.028 + 0.035 * shallow, 0.026 + 0.012 * shallow]);
        continue;
      }
      if (pond < 0.285) { setMaterial(b, index, "soil", 0.7, [0.13, 0.11, 0.07]); continue; }
      const hedge = edge < laneM / 2 + 4 && edge > laneM / 2 && lattice(fx, fy, b.seed + 37) < 0.6;
      if (forest > 0.58 || hedge) {
        const crown = (hedge ? hedges : woods).over(e, n);
        const margin = hedge ? 0.5 : Math.min(1, (forest - 0.58) / 0.02 + 0.45);
        if (crown.height > 0.18) treeCell(b, index, e, n, margin * (6 + 13 * crown.height), crown);
        else setMaterial(b, index, "grass", 0.55, [0.05, 0.065, 0.03]);
        continue;
      }
      if (edge < laneM / 2) {
        const rut = Math.abs(edge - 1) < 0.5;
        setMaterial(b, index, "soil", (rut ? 1.1 : 0.85) + 0.2 * laneAt.at(ix, iy), rut ? [0.2, 0.16, 0.11] : [0.11, 0.1, 0.06]);
        continue;
      }
      const pick = Math.floor(lattice(fx, fy, b.seed + 15) * FIELDS.length), field = FIELDS[pick]!;
      // Drill rows, tramlines every 24 m, headlands turned the other way, and patchy growth.
      const alongE = lattice(fx, fy, b.seed + 40) < 0.5, headland = (alongE ? Math.min(ue, fieldE - ue) : Math.min(un, fieldN - un)) < 13;
      const row = alongE !== headland ? un : ue;
      const tram = !headland && (Math.abs(((row % 24) + 24) % 24 - 11) < 0.45 || Math.abs(((row % 24) + 24) % 24 - 13) < 0.45);
      const rows = 0.05 * Math.sin(2 * Math.PI * row / Math.max(3, 3 * b.cellM));
      const growth = 0.74 + 0.5 * growthAt.at(ix, iy) + 0.08 * (grain(b, e, n, 1.2, 42) - 0.5);
      setMaterial(b, index, field.material, growth + rows, field.rgb);
      if (tram) paint(b, index, [0.14, 0.105, 0.07], Math.min(0.7, 0.6 / b.cellM));
      b.surface[index] = b.terrain[index]! + (tram ? 0 : field.heightM * (0.8 + 0.4 * growth));
    }
  }
  // A farmstead: house, barn, silos, yard and garden trees.
  const fe = (b.random() - 0.5) * b.sizeM * 0.3, fn = (b.random() - 0.5) * b.sizeM * 0.3;
  forBox(b, fe + 8, fn + 14, 95, 72, 0.3, (index, _along, _across, e, n) => {
    if (b.material[index] === MATERIAL.water) return;
    b.surface[index] = b.terrain[index]!;
    setMaterial(b, index, "soil", 0.8 + 0.4 * fbm(e, n, 9, b.seed + 43, 3), [0.19, 0.165, 0.13]);
  });
  building(b, fe, fn, 24, 11, 6, 0.3, { rgb: [0.24, 0.1, 0.065], windows: 0.2, gableM: 4 });
  building(b, fe + 30, fn + 20, 45, 20, 7, 0.3, { rgb: [0.36, 0.36, 0.37], kind: "warehouse", gableM: 4, ribsM: 4 });
  building(b, fe + 24, fn - 12, 26, 12, 5, 0.3 + Math.PI / 2, { rgb: [0.2, 0.11, 0.08], gableM: 3 });
  tank(b, fe - 22, fn + 25, 4, 14);
  tank(b, fe - 22, fn + 36, 4, 14);
  for (let k = 0; k < 9; k += 1) tree(b, fe - 26 + 8 * k + 3 * b.random(), fn - 26 + 2.4 * k + 3 * b.random(), 3 + 2 * b.random(), 10);
  for (let k = 0; k < 4; k += 1) vehicle(b, fe + 6 + 7 * k, fn + 12 + 3 * b.random(), 0.3 + b.random(), k === 1);
}

// --- Real places -------------------------------------------------------------------------------------

/** Runs of cells, from the first index to the last, whose centre lies inside a polygon (even–odd over all its rings, so holes stay open). */
function forRuns(b: Builder, rings: readonly LocalPath[], visit: (first: number, last: number, iy: number) => void): void {
  const half = b.sizeM / 2;
  let low = Infinity, high = -Infinity;
  for (const ring of rings) for (let k = 1; k < ring.length; k += 2) { low = Math.min(low, ring[k]!); high = Math.max(high, ring[k]!); }
  const crossings: number[] = [];
  for (let iy = Math.max(0, Math.floor((low + half) / b.cellM)); iy <= Math.min(b.n - 1, Math.ceil((high + half) / b.cellM)); iy += 1) {
    const n = northOf(b, iy);
    crossings.length = 0;
    for (const ring of rings) {
      for (let k = 0, j = ring.length - 2; k < ring.length; j = k, k += 2) {
        const nk = ring[k + 1]!, nj = ring[j + 1]!;
        if ((nk > n) !== (nj > n)) crossings.push(ring[k]! + (n - nk) / (nj - nk) * (ring[j]! - ring[k]!));
      }
    }
    crossings.sort((p, q) => p - q);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = Math.max(0, Math.ceil((crossings[k]! + half) / b.cellM - 0.5)), to = Math.min(b.n - 1, Math.floor((crossings[k + 1]! + half) / b.cellM - 0.5));
      if (from <= to) visit(iy * b.n + from, iy * b.n + to, iy);
    }
  }
}

/** The same, cell by cell. */
function forPolygon(b: Builder, rings: readonly LocalPath[], visit: (index: number, e: number, n: number) => void): void {
  forRuns(b, rings, (first, last, iy) => {
    const n = northOf(b, iy), row = iy * b.n;
    for (let index = first; index <= last; index += 1) visit(index, eastOf(b, index - row), n);
  });
}

/** The box round a ring along its longest wall, and how much of it the ring fills. */
function orientedBox(ring: LocalPath): { eastM: number; northM: number; lengthM: number; widthM: number; headingRad: number; fill: number; areaM2: number } {
  let longest = 0, headingRad = 0, twice = 0;
  for (let k = 0; k + 3 < ring.length; k += 2) {
    const de = ring[k + 2]! - ring[k]!, dn = ring[k + 3]! - ring[k + 1]!, length = Math.hypot(de, dn);
    if (length > longest) { longest = length; headingRad = Math.atan2(de, dn); }
    twice += ring[k]! * ring[k + 3]! - ring[k + 2]! * ring[k + 1]!;
  }
  const sinH = Math.sin(headingRad), cosH = Math.cos(headingRad);
  let a0 = Infinity, a1 = -Infinity, c0 = Infinity, c1 = -Infinity;
  for (let k = 0; k < ring.length; k += 2) {
    const a = ring[k]! * sinH + ring[k + 1]! * cosH, c = ring[k]! * cosH - ring[k + 1]! * sinH;
    a0 = Math.min(a0, a); a1 = Math.max(a1, a); c0 = Math.min(c0, c); c1 = Math.max(c1, c);
  }
  const a = (a0 + a1) / 2, c = (c0 + c1) / 2, eastM = a * sinH + c * cosH, northM = a * cosH - c * sinH;
  let lengthM = a1 - a0, widthM = c1 - c0;
  if (widthM > lengthM) { [lengthM, widthM] = [widthM, lengthM]; headingRad += Math.PI / 2; }
  const areaM2 = Math.abs(twice) / 2;
  return { eastM, northM, lengthM, widthM, headingRad, fill: areaM2 / Math.max(1e-6, lengthM * widthM), areaM2 };
}

/** Carriageway widths by OpenMapTiles road class, m. */
/** Reflectance of water: a river's, the deep sea's, and what a coast's plankton and the bed under the shallows add. */
export const DEEP_SEA = [0.004, 0.014, 0.034] as const, COASTAL_SEA = [0.004, 0.015, 0.01], SEA_BED = [0.022, 0.042, 0.03], INLAND_WATER = [0.022, 0.036, 0.04];
/** Least depth the sea counts as, m. A river at the sea's level has the colour of sea so deep: satellite photos show no line where the two meet. */
const SHORE_DEPTH_M = 8;
const ramp = (from: number, to: number, value: number): number => { const t = Math.max(0, Math.min(1, (value - from) / (to - from))); return t * t * (3 - 2 * t); };
const ROAD_WIDTH_M: Readonly<Record<string, number>> = { motorway: 15, trunk: 13, primary: 12, secondary: 10, tertiary: 8.5, minor: 7, service: 4, track: 3, path: 2, raceway: 10, busway: 7, bus_guideway: 7 };
const ROAD_RANK = ["path", "track", "service", "minor", "busway", "bus_guideway", "raceway", "tertiary", "secondary", "primary", "trunk", "motorway"];
const RAIL = new Set(["rail", "transit"]);
const PAVED_USE = new Set(["commercial", "industrial", "retail", "railway", "garages", "bus_station", "military"]);
/** The whole grounds, kept clear of anything that grows tall. */
const AIRFIELD = new Set(["aerodrome", "heliport"]);
const LAWN_USE = new Set(["cemetery", "pitch", "playground", "stadium", "school", "university", "college", "hospital", "kindergarten", "library", "zoo", "theme_park"]);

/** Yards fill up between so many buildings a km² and so many more, or so many km of service road: a mine is tagged industrial too, but stands empty, and a container port has hardly a building. */
const YARD_FROM_PER_KM2 = 30, YARD_OVER_PER_KM2 = 90, YARD_FROM_SERVICE_KM = 3, YARD_OVER_SERVICE_KM = 4, LOT_M = [54, 34] as const;
/** Default share of lots in use. */
export const YARDS = 0.85;

/** Default share of the ground a map leaves blank that is under scrub, where the country is as green as forest. */
export const SCRUB = 0.4;
/** Blank land the colour of crops is mostly fields nobody has mapped, with this part of the scrub; from there it grows with how much greener than red the region is. */
const FARMLAND_SCRUB = 0.2, FARMLAND_GREEN = 1.4, FOREST_GREEN = 2.2;
/** Height of five octaves of noise that each of these shares of the ground is over. */
const NOISE_SHARES = [0, 0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 1], NOISE_OVER = [1, 0.778, 0.752, 0.709, 0.668, 0.614, 0.573, 0.5, 0];
function noiseOver(share: number): number {
  const k = Math.max(1, NOISE_SHARES.findIndex(value => value >= share)), from = NOISE_SHARES[k - 1]!, over = NOISE_OVER[k - 1]!;
  return over + (NOISE_OVER[k]! - over) * (share - from) / (NOISE_SHARES[k]! - from);
}

/** Height that it is under. The noise is as often low as high. */
const noiseUnder = (share: number): number => share > 0.5 ? noiseOver(1 - share) : 1 - noiseOver(share);

/** Latitude, degrees, and the usual height there that snow lies above all year, m: highest in the dry subtropics, and sooner low in the south, which is mostly sea. */
const SNOW_LINE: readonly (readonly [number, number])[] = [[-90, 0], [-70, 200], [-54, 1050], [-43, 2100], [-37, 2600], [-30, 5600], [-18, 5900], [0, 4900], [28, 5900], [36, 5200], [43, 3200], [47, 2900], [62, 1800], [67, 1300], [78, 450], [90, 0]];
export function snowLineM(latitudeRad: number): number {
  const latitude = Math.max(-90, Math.min(90, latitudeRad * 180 / Math.PI)), k = Math.max(1, SNOW_LINE.findIndex(([at]) => at >= latitude)), [from, low] = SNOW_LINE[k - 1]!, [to, high] = SNOW_LINE[k]!;
  return low + (high - low) * (latitude - from) / (to - from);
}
/** Where trees end under a snow line, m: some 800 m lower in the Alps and 1200 m in the Himalaya, and at the shore on Svalbard. */
export const treeLineM = (snowM: number): number => 0.87 * snowM - 420;

/** Reflectance of bare stones. */
const SCREE: Rgb = [0.17, 0.152, 0.13];

/** Reflectance of dry grass and of green pasture. */
const STRAW: Rgb = [0.15, 0.128, 0.078], PASTURE: Rgb = [0.062, 0.082, 0.038];
/** Weathered asphalt, as yards are paved with, and the slabs one paving goes on for, m. */
const WORN_ASPHALT: Rgb = [0.14, 0.128, 0.108], SLAB_M = [108, 68] as const, ASPHALT_SHARE = 0.38;

/** Returns the map's height at the centre, which the terrain counts from. */
function buildMap(b: Builder, map: GroundMap, timeS: number, yards: number, greenness: number, scrub: number, snowM: number, tint: number): number {
  const { n } = b;
  let datum = 0;
  // Reflectance from the region's colour seen from orbit: linear, less the haze that lifts it.
  const linear = map.regionRgb?.map(value => Math.max(0.01, (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) * 0.8)) as [number, number, number] | undefined;
  // A coast's average can be mostly sea, which says nothing about its land.
  const region: Rgb | null = linear && linear[2] <= Math.max(linear[0], linear[1]) * 1.15 ? linear : null;
  const bright = region ? (region[0] + region[1] + region[2]) / 3 : 0.08;
  // Snow and ice are bluer than they are red on the day map (1.04 or more to 1), and pale desert is not (0.85 or less).
  const icy = region !== null && bright > 0.45 && region[2] > region[0] * 0.95, dry = region !== null && !icy && (region[0] > region[1] * 1.12 || bright > 0.24);
  // Haze greys a desert seen from orbit: half its own colour, half sand of the same brightness, and no brighter than dunes are.
  const dune = Math.min(1, 0.36 / bright);
  const desert: Rgb = region ? [(region[0] * 0.5 + bright * 0.63) * dune, (region[1] * 0.5 + bright * 0.51) * dune, (region[2] * 0.5 + bright * 0.36) * dune] : [0, 0, 0];
  // Pale sand is as green as it is red, with nothing growing there.
  const lushness = icy ? 0 : region ? Math.max(0, Math.min(1, (region[1] / Math.max(region[0], 1e-3) - 0.8) / 0.5)) * (dry ? 0.4 : 1) : 0.5;

  // Open ground between straw and pasture, by how green the region is. The day map is painted
  // twice as bright as grass is, so it says which kind of grass this is and not how bright.
  const vary = region ? Math.max(0.8, Math.min(1.25, (bright / 0.17) ** 0.4)) : 1;
  const green = Math.max(0, Math.min(1, lushness * greenness)), parched = Math.max(0, 1 - greenness);
  const open = STRAW.map((value, band) => (value + (PASTURE[band]! - value) * green) * vary) as unknown as Rgb;
  const turf: Rgb = dry ? [0.12, 0.11, 0.065] : [0.066, 0.086, 0.04], mown = STRAW.map((value, band) => value + (turf[band]! - value) * Math.min(1, greenness)) as unknown as Rgb;

  // Rock too steep for soil, with what green holds on to it.
  const crag = MATERIAL_PROPERTIES.rock.reflectanceRgb.map((value, band) => value * 0.8 + (open[band]! - value * 0.8) * 0.6 * green) as unknown as Rgb;

  // Terrain: the elevation raster, smoothly interpolated, about the height of the scene's centre.
  const dem = map.elevation;
  if (dem) {
    const at = (x: number, y: number) => dem.heightsM[Math.min(dem.side - 1, Math.max(0, y)) * dem.side + Math.min(dem.side - 1, Math.max(0, x))]!;
    const cubic = (p: number, q: number, r: number, s: number, t: number) => q + 0.5 * t * (r - p + t * (2 * p - 5 * q + 4 * r - s + t * (3 * (q - r) + s - p)));
    const place = (metres: number) => (metres / dem.spanM + 0.5) * (dem.side - 1);
    const along = (e: number, y: number) => { const fx = place(e), x = Math.floor(fx); return cubic(at(x - 1, y), at(x, y), at(x + 1, y), at(x + 2, y), fx - x); };
    const middle = Math.floor(place(0));
    datum = cubic(along(0, middle - 1), along(0, middle), along(0, middle + 1), along(0, middle + 2), place(0) - middle);
    // Each row of the raster is drawn out to the scene's columns once, and serves all the scene's rows beside it.
    const drawn = new Map<number, Float64Array>();
    const line = (y: number) => {
      let heights = drawn.get(y);
      if (!heights) { drawn.delete(y - 4); drawn.set(y, heights = Float64Array.from({ length: n }, (_, ix) => along(eastOf(b, ix), y))); }
      return heights;
    };
    for (let iy = 0; iy < n; iy += 1) {
      const fy = place(northOf(b, iy)), y = Math.floor(fy), ty = fy - y, p = line(y - 1), q = line(y), r = line(y + 1), s = line(y + 2);
      for (let ix = 0; ix < n; ix += 1) b.terrain[iy * n + ix] = cubic(p[ix]!, q[ix]!, r[ix]!, s[ix]!, ty) - datum;
    }
  }
  b.surface.set(b.terrain);

  // Bare ground where the map says nothing: ice, desert, or grass and scrub, by the region's colour.
  const slopeAt = (index: number, ix: number, iy: number) => Math.hypot(
    b.terrain[index + (ix < n - 1 ? 1 : 0)]! - b.terrain[index - (ix > 0 ? 1 : 0)]!,
    b.terrain[index + (iy < n - 1 ? n : 0)]! - b.terrain[index - (iy > 0 ? n : 0)]!) / (2 * b.cellM);
  const patchAt = new RowNoise(b, 90, 61, 5), fineAt = new RowNoise(b, 7, 62, 3), scrubs = new Trees(6, b.seed + 63);
  const forested = region ? Math.max(0, Math.min(1, (region[1] / Math.max(region[0], 1e-3) - FARMLAND_GREEN) / (FOREST_GREEN - FARMLAND_GREEN))) : 0;
  const scrubFrom = noiseOver(scrub * (FARMLAND_SCRUB + (1 - FARMLAND_SCRUB) * forested) * lushness);
  // High ground: no trees, then less and less grass between the stones, then snow wherever it is not too steep to lie.
  const snowFrom = snowLineM(map.center.latitudeRad) + snowM, treesTo = treeLineM(snowFrom), high = dem !== null && dem.heightsM.some(height => height > treesTo);
  const driftAt = new RowNoise(b, 140, 70, 5);
  /** Whether the ground was too high for the lowland's cover, and is done. */
  const highGround = (index: number, ix: number, iy: number, fine: number): boolean => {
    const height = b.terrain[index]! + datum;
    if (height <= treesTo) return false;
    const drift = driftAt.at(ix, iy) - 0.5, slope = slopeAt(index, ix, iy);
    // A radar sees through dry snow to the stones.
    if (height + 900 * drift > snowFrom && slope < 1.2 + 2 * drift) setMaterial(b, index, "rock", 0.94 + 0.2 * drift, [0.8, 0.83, 0.86]);
    else if (dry) return false;
    else if (slope > 0.7 || drift + 0.5 < noiseUnder(Math.min(1, (height - treesTo) / Math.max(1, snowFrom - treesTo)))) setMaterial(b, index, "rock", fine, SCREE);
    else setMaterial(b, index, "grass", fine, open);
    return true;
  };
  const openGround = (index: number, e: number, nn: number, ix: number, iy: number, mownDown = false) => {
    const patch = patchAt.at(ix, iy), fine = 0.8 + 0.4 * fineAt.at(ix, iy), steep = slopeAt(index, ix, iy) > 0.7;
    if (icy) setMaterial(b, index, "sand", 0.92 + 0.12 * patch, [0.8, 0.83, 0.86]);
    else if (high && highGround(index, ix, iy, fine)) return;
    else if (steep) setMaterial(b, index, "rock", fine, dry ? desert : crag);
    else if (dry) setMaterial(b, index, patch > 0.62 ? "soil" : "sand", (0.55 + 0.45 * fine) * (0.86 + 0.28 * patch), desert);
    else {
      const crown = !mownDown && patch > scrubFrom ? scrubs.over(e, nn) : null;
      if (crown && crown.height > 0.35) treeCell(b, index, e, nn, 2 + 6 * crown.height, crown);
      else setMaterial(b, index, "grass", fine * (0.75 + 0.5 * patch), open);
    }
  };

  const bare = (index: number) => { b.surface[index] = b.terrain[index]!; };
  const turfAt = new RowNoise(b, 12, 8, 3), woods = new Trees(8, b.seed + 64), wavyAt = new RowNoise(b, 260, 34, 2), growthAt = new RowNoise(b, 48, 41, 4), asphaltAt = new RowNoise(b, 18, 13, 3), slabAt = new RowNoise(b, 16, 6, 3);
  const lawn = (index: number, _e: number, _nn: number, ix: number, iy: number, brightness = 1) => { bare(index); setMaterial(b, index, "grass", brightness * (0.78 + 0.5 * turfAt.at(ix, iy)), mown); };
  const meadow = (index: number, _e: number, _nn: number, ix: number, iy: number) => { bare(index); setMaterial(b, index, "grass", 0.78 + 0.5 * turfAt.at(ix, iy), open); };
  const wood = (index: number, e: number, nn: number) => {
    const crown = woods.over(e, nn);
    if (crown.height > 0.16) treeCell(b, index, e, nn, 5 + 12 * crown.height, crown); else { bare(index); setMaterial(b, index, "grass", 0.5, [0.05, 0.06, 0.03]); }
  };
  const crops = FIELDS.map(crop => crop.material === "grass" ? { ...crop, rgb: crop.rgb.map((value, band) => value + (STRAW[band]! - value) * parched) as unknown as Rgb } : crop);
  const field = (index: number, e: number, nn: number, ix: number, iy: number) => {
    const ge = e + anchorE, gn = nn + anchorN;
    // Plots about 110 m × 180 m, staggered, each with its own crop state.
    const turn = 0.35, wx = ge * Math.cos(turn) - gn * Math.sin(turn) + 16 * (wavyAt.at(ix, iy) - 0.5), wy = ge * Math.sin(turn) + gn * Math.cos(turn);
    const fx = Math.floor(wx / 110), shifted = wy + 180 * lattice(fx, 0, b.seed + 36), fy = Math.floor(shifted / 180);
    const edge = Math.min(wx - fx * 110, (fx + 1) * 110 - wx, shifted - fy * 180, (fy + 1) * 180 - shifted), crop = crops[Math.floor(lattice(fx, fy, b.seed + 15) * FIELDS.length)]!;
    bare(index);
    if (edge < 1.6) { setMaterial(b, index, "grass", 0.8, [0.09, 0.1, 0.05]); return; }
    const row = lattice(fx, fy, b.seed + 40) < 0.5 ? wx : wy;
    setMaterial(b, index, crop.material, 0.78 + 0.45 * growthAt.at(ix, iy) + 0.05 * Math.sin(2 * Math.PI * row / Math.max(3, 3 * b.cellM)), crop.rgb);
  };
  /** Paving at a point `wx`, `wy` of an area's own axes, piece by piece, each its own age. */
  const pave = (index: number, wx: number, wy: number, ix: number, iy: number) => {
    bare(index);
    const row = Math.floor(wy / SLAB_M[1]), piece = Math.floor(wx / (SLAB_M[0] * (0.7 + 0.9 * lattice(row, 0, b.seed + 67))) + lattice(row, 1, b.seed + 67)), kind = lattice(piece, row, b.seed + 65), age = 0.92 + 0.16 * lattice(piece, row, b.seed + 66);
    if (kind < ASPHALT_SHARE) setMaterial(b, index, "asphalt", age * (0.8 + 0.4 * asphaltAt.at(ix, iy)), WORN_ASPHALT);
    else setMaterial(b, index, "concrete", age * (0.68 + 0.35 * slabAt.at(ix, iy)), [0.21, 0.2, 0.185]);
  };
  const paved = ({ alongRad = 0 }: GroundArea) => {
    const c = Math.cos(alongRad), s = Math.sin(alongRad);
    return (index: number, e: number, nn: number, ix: number, iy: number) => pave(index, (e + anchorE) * c - (nn + anchorN) * s, (e + anchorE) * s + (nn + anchorN) * c, ix, iy);
  };
  /** Working yards where many buildings or service roads are: lots with stacks of boxes and parked vehicles, and lanes between them. */
  const yard = (area: GroundArea) => {
    const share = (value = 0, from: number, over: number) => Math.max(0, Math.min(1, (value - from) / over));
    const fill = yards * Math.min(1, share(area.buildingsPerKm2, YARD_FROM_PER_KM2, YARD_OVER_PER_KM2) + share(area.serviceKmPerKm2, YARD_FROM_SERVICE_KM, YARD_OVER_SERVICE_KM));
    const { alongRad = 0 } = area, c = Math.cos(alongRad), s = Math.sin(alongRad);
    return (index: number, e: number, nn: number, ix: number, iy: number) => {
      const ge = e + anchorE, gn = nn + anchorN, wx = ge * c - gn * s, wy = ge * s + gn * c;
      pave(index, wx, wy, ix, iy);
      const fx = Math.floor(wx / LOT_M[0]), fy = Math.floor(wy / LOT_M[1]), u = wx - fx * LOT_M[0], v = wy - fy * LOT_M[1], use = lattice(fx, fy, b.seed + 90);
      if (use >= fill || u > LOT_M[0] - 7 || v > LOT_M[1] - 9) return;
      const bay = Math.floor(u / 12.6), row = Math.floor(v / 2.7), one = lattice(fx * 5 + bay, fy * 13 + row, b.seed + 91);
      if (u - bay * 12.6 > 12.1) return;
      if (use < 0.6 * fill) {
        if (one < 0.15) return;
        b.surface[index] = b.terrain[index]! + 2.6 * (1 + Math.floor(2 * one));
        setMaterial(b, index, "metal", 0.8 + 0.4 * one, CONTAINER_COLOURS[Math.floor(lattice(fx * 5 + bay, fy * 13 + row, b.seed + 92) * CONTAINER_COLOURS.length)]!);
      } else if (row % 2 === 0 && one > 0.35) {
        b.surface[index] = b.terrain[index]! + 1.5;
        setMaterial(b, index, "metal", 1, VEHICLE_COLOURS[Math.floor(one * VEHICLE_COLOURS.length) % VEHICLE_COLOURS.length]!);
      }
    };
  };
  const cos = Math.cos(0.35), sin = Math.sin(0.35);
  // The plot of the last point: its place, and the drive or terrace on it, as shares of the plot.
  let plotX = NaN, plotY = NaN, west = 0, east = 0, south = 0, north = 0;
  const gardenTrees = new Trees(9, b.seed + 66), terraceAt = new RowNoise(b, 9, 6, 2), dustyAt = new RowNoise(b, 34, 79, 2), dustAt = new RowNoise(b, 22, 80, 3);
  const garden = (index: number, e: number, nn: number, ix: number, iy: number) => {
    // Gardens and yards: lawn, or dust where it is dry, single trees, and a drive or a terrace on most plots.
    const ge = e + anchorE, gn = nn + anchorN, crown = gardenTrees.over(e, nn, (0.2 + 0.28 * lushness) * (0.4 + 1.2 * valueNoise(ge / 60, gn / 60, b.seed + 74)));
    if (crown.height > 0.45) { treeCell(b, index, e, nn, 3 + 7 * crown.height, crown); return; }
    const wx = (ge * cos - gn * sin) / 14, wy = (ge * sin + gn * cos) / 18, px = Math.floor(wx), py = Math.floor(wy);
    if (px !== plotX || py !== plotY) {
      plotX = px; plotY = py;
      const wide = lattice(px, py, b.seed + 67) < 0.72 ? 0.25 + 0.45 * lattice(px, py, b.seed + 75) : 0, long = 0.35 + 0.55 * lattice(px, py, b.seed + 76);
      west = px + (1 - wide) * lattice(px, py, b.seed + 77); east = west + wide;
      south = py + (1 - long) * lattice(px, py, b.seed + 78); north = south + long;
    }
    bare(index);
    if (wx > west && wx < east && wy > south && wy < north) setMaterial(b, index, "concrete", 0.7 + 0.3 * terraceAt.at(ix, iy), [0.19, 0.18, 0.165]);
    else if (dry && dustyAt.at(ix, iy) < 0.6) setMaterial(b, index, "soil", 0.62 + 0.36 * dustAt.at(ix, iy), desert);
    else lawn(index, e, nn, ix, iy, 0.95);
  };
  const stripAt = new RowNoise(b, 30, 68, 3), sandAt = new RowNoise(b, 20, 69, 4), rockAt = new RowNoise(b, 10, 69, 4);
  const areaPainter = (area: GroundArea): ((index: number, e: number, nn: number, ix: number, iy: number) => void) | null => {
    if (AIRFIELD.has(area.kind) && area.layer === "aeroway") return (index, e, nn, ix, iy) => { bare(index); openGround(index, e, nn, ix, iy, true); };
    if (area.layer === "aeroway") return area.kind === "helipad" || area.kind === "apron" || area.kind === "runway" || area.kind === "taxiway"
      ? (index, _e, _nn, ix, iy) => { bare(index); setMaterial(b, index, area.kind === "runway" ? "runway" : "concrete", 0.8 + 0.2 * stripAt.at(ix, iy), area.kind === "runway" ? [0.11, 0.11, 0.11] : [0.24, 0.235, 0.22]); } : null;
    if (area.layer === "transportation") return (index, e, nn) => { bare(index); setMaterial(b, index, "concrete", 0.85 + 0.25 * grain(b, e, nn, 1.5, 12), [0.24, 0.23, 0.215]); };
    if (area.layer === "park") return null; // a boundary, not a surface: what grows there is in landcover
    switch (area.kind) {
      case "wood": case "forest": return wood;
      case "grass": case "wetland": return meadow;
      case "farmland": return field;
      case "ice": return index => { bare(index); setMaterial(b, index, "sand", 1, [0.8, 0.83, 0.86]); };
      case "sand": return (index, _e, _nn, ix, iy) => { bare(index); setMaterial(b, index, "sand", 0.85 + 0.3 * sandAt.at(ix, iy)); };
      case "rock": case "quarry": return (index, _e, _nn, ix, iy) => { bare(index); setMaterial(b, index, "rock", 0.75 + 0.5 * rockAt.at(ix, iy), SCREE); };
      case "residential": case "suburb": case "quarter": case "neighbourhood": return garden;
      case "industrial": case "railway": return yard(area);
      default: return PAVED_USE.has(area.kind) ? paved(area) : LAWN_USE.has(area.kind) ? lawn : null;
    }
  };
  const order = (area: GroundArea) => area.layer === "aeroway" && AIRFIELD.has(area.kind) ? -1 : area.layer === "landuse" ? (area.kind === "pitch" || area.kind === "playground" ? 3 : 0) : area.layer === "landcover" ? 1 : 4;
  const painters: ((index: number, e: number, nn: number, ix: number, iy: number) => void)[] = [openGround], coat = new Uint32Array(n * n);
  for (const area of [...map.areas].filter(item => item.layer !== "water").sort((p, q) => order(p) - order(q))) {
    const painter = areaPainter(area);
    if (!painter) continue;
    painters.push(painter);
    forRuns(b, area.rings, (first, last) => { coat.fill(painters.length - 1, first, last + 1); });
  }
  // One sheet of water comes in pieces, cut at the edges of the map's tiles.
  const wet = new Uint8Array(n * n);
  for (const area of map.areas) if (area.layer === "water") forRuns(b, area.rings, (first, last) => { wet.fill(1, first, last + 1); });
  // Each kind of ground covers what is under it whole, so only the last needs painting.
  for (let iy = 0; iy < n; iy += 1) {
    const nn = northOf(b, iy);
    for (let ix = 0; ix < n; ix += 1) { const index = iy * n + ix; if (wet[index] === 0) painters[coat[index]!]!(index, eastOf(b, ix), nn, ix, iy); }
  }

  // Water: level at the low side of the terrain it covers (rasters are noisy over water).
  const water = (cells: readonly number[], e: (index: number) => number) => {
    if (cells.length === 0) return;
    const step = Math.max(1, Math.floor(cells.length / 4000)), heights: number[] = [];
    for (let k = 0; k < cells.length; k += step) heights.push(b.terrain[cells[k]!]!);
    heights.sort((p, q) => p - q);
    const level = heights[Math.floor(heights.length * 0.2)]!;
    const tidal = 1 - ramp(1, 8, level + datum);
    for (const index of cells) {
      // Shallows show their bed, and the deep is blue. Within a coarse cell of the shore the depth is a guess.
      const depthM = salt[index] === 1 ? Math.hypot(SHORE_DEPTH_M, Math.max(0, bedDepthM(index)) * (0.5 + fbm(eastOf(b, index % n), northOf(b, Math.floor(index / n)), 240, b.seed + 31, 4))) : SHORE_DEPTH_M, sea = salt[index] === 1 ? 1 : tidal, bed = Math.exp(-depthM / 9), green = Math.exp(-depthM / 60);
      b.terrain[index] = b.surface[index] = level;
      const colour = [0, 1, 2].map(band => INLAND_WATER[band]! * (1 - sea) + sea * (DEEP_SEA[band]! + COASTAL_SEA[band]! * green + SEA_BED[band]! * bed)) as [number, number, number];
      setMaterial(b, index, "water", 0.9 + 0.2 * e(index), colour);
      if (depthM > 10) (b.openSea ??= new Float32Array(n * n))[index] = ramp(10, 60, depthM);
    }
  };
  const murk = (index: number) => fbm(eastOf(b, index % n), northOf(b, Math.floor(index / n)), 200, b.seed + 70, 3);
  const salt = new Uint8Array(n * n), bed = map.seaBed;
  const bedDepthM = (index: number): number => {
    if (!bed) return 0;
    const at = (metres: number) => Math.max(0, Math.min(bed.side - 1.001, (metres / bed.spanM + 0.5) * (bed.side - 1))), fx = at(eastOf(b, index % n)), fy = at(northOf(b, Math.floor(index / n))), x = Math.floor(fx), y = Math.floor(fy), tx = fx - x, ty = fy - y, h = (dx: number, dy: number) => bed.heightsM[(y + dy) * bed.side + x + dx]!;
    return -((h(0, 0) * (1 - tx) + h(1, 0) * tx) * (1 - ty) + (h(0, 1) * (1 - tx) + h(1, 1) * tx) * ty);
  };
  for (const area of map.areas) if (area.layer === "water" && area.kind === "ocean") forRuns(b, area.rings, (first, last) => { salt.fill(1, first, last + 1); });
  // Level what water touches together.
  for (let start = 0; start < wet.length; start += 1) {
    if (wet[start] !== 1) continue;
    const cells = [start];
    wet[start] = 2;
    const flood = (index: number) => { if (wet[index] === 1) { wet[index] = 2; cells.push(index); } };
    for (let k = 0; k < cells.length; k += 1) {
      const index = cells[k]!, ix = index % n;
      if (ix > 0) flood(index - 1);
      if (ix < n - 1) flood(index + 1);
      if (index >= n) flood(index - n);
      if (index < n * (n - 1)) flood(index + n);
    }
    water(cells, murk);
  }
  const segments = (path: LocalPath, visit: (e: number, nn: number, lengthM: number, headingRad: number, along: number) => void) => {
    let along = 0;
    for (let k = 0; k + 3 < path.length; k += 2) {
      const de = path[k + 2]! - path[k]!, dn = path[k + 3]! - path[k + 1]!, lengthM = Math.hypot(de, dn);
      if (lengthM > 0) visit((path[k]! + path[k + 2]!) / 2, (path[k + 1]! + path[k + 3]!) / 2, lengthM, Math.atan2(de, dn), along);
      along += lengthM;
    }
  };
  for (const line of map.lines) {
    if (line.layer !== "waterway") continue;
    const widthM = line.kind === "river" ? 12 : line.kind === "canal" ? 9 : 2.5;
    segments(line.path, (e, nn, lengthM, headingRad) => {
      const cells: number[] = [];
      forBox(b, e, nn, lengthM + widthM * 0.6, widthM, headingRad, index => { if (b.material[index] !== MATERIAL.water) cells.push(index); });
      water(cells, murk);
    });
  }

  // Runways, rails and roads, lesser first so main roads cross over.
  const isRoad = new Uint8Array(n * n);
  for (const line of map.lines) {
    if (line.layer !== "aeroway") continue;
    const runway = line.kind === "runway", widthM = runway ? 45 : 18;
    if (runway || line.kind === "taxiway") segments(line.path, (e, nn, lengthM, headingRad, start) => forBox(b, e, nn, lengthM + 1, widthM, headingRad, (index, along, across, ce, cn) => {
      bare(index);
      setMaterial(b, index, "runway", 0.9 + 0.3 * fbm(ce, cn, 25, b.seed + 68, 3) - (runway && Math.abs(across) < 6 ? 0.2 : 0), [0.12, 0.12, 0.12]);
      if (runway && (Math.abs(across) < 0.5 && (start + along + lengthM / 2) % 50 < 30 || Math.abs(Math.abs(across) - widthM / 2 + 1.5) < 0.5)) paint(b, index, ROAD_PAINT, Math.min(1, 0.9 / b.cellM));
    }));
  }
  const rank = (line: GroundLine) => RAIL.has(line.kind) ? -1 : ROAD_RANK.indexOf(line.kind);
  const ways = map.lines.filter(line => line.layer === "transportation" && (RAIL.has(line.kind) || ROAD_WIDTH_M[line.kind] !== undefined || line.kind === "pier"));
  ways.sort((p, q) => Number(p.bridge) - Number(q.bridge) || rank(p) - rank(q));
  const heightAt = (e: number, nn: number) => b.terrain[Math.min(n - 1, Math.max(0, Math.floor((nn + b.sizeM / 2) / b.cellM))) * n + Math.min(n - 1, Math.max(0, Math.floor((e + b.sizeM / 2) / b.cellM)))]!;
  for (const way of ways) {
    const { path } = way, rail = RAIL.has(way.kind), path0 = way.kind === "path" || way.kind === "track", pier = way.kind === "pier";
    const widthM = rail ? 3.6 : pier ? 5 : ROAD_WIDTH_M[way.kind]! * (way.minor && way.kind !== "service" ? 0.6 : 1);
    let total = 0;
    segments(path, (_e, _n, lengthM) => { total += lengthM; });
    // A bridge's deck runs straight between its ends, clear of what it crosses.
    const from = heightAt(path[0]!, path[1]!), to = heightAt(path[path.length - 2]!, path[path.length - 1]!), clearM = Math.min(6, total / 10);
    const deck = way.bridge ? (distance: number) => from + (to - from) * Math.max(0, Math.min(1, distance / Math.max(1, total))) + clearM : null;
    segments(path, (e, nn, lengthM, headingRad, start) => forBox(b, e, nn, lengthM + widthM * 0.7, widthM, headingRad, (index, along, across, ce, cn) => {
      const distance = start + along + lengthM / 2;
      if (deck) b.surface[index] = Math.max(b.terrain[index]! + 1, deck(distance));
      else if (pier) b.surface[index] = b.terrain[index]! + 2;
      else if (b.material[index] === MATERIAL.water) return; // a ford or a map misfit, not a road on water
      else bare(index);
      if (rail) {
        setMaterial(b, index, "rock", 0.7 + 0.3 * fbm(ce, cn, 5, b.seed + 71, 2), [0.13, 0.115, 0.1]);
        if (Math.abs(Math.abs(across) - 0.72) < Math.max(0.1, b.cellM / 2)) paint(b, index, [0.3, 0.27, 0.25], Math.min(1, 0.15 / b.cellM));
      } else if (path0) setMaterial(b, index, way.kind === "track" ? "soil" : "concrete", 0.8 + 0.25 * fbm(ce, cn, 6, b.seed + 71, 2), way.kind === "track" ? [0.17, 0.14, 0.1] : [0.2, 0.19, 0.17]);
      else if (pier) setMaterial(b, index, "concrete", 0.9);
      else {
        isRoad[index] = 1;
        if (widthM >= 8) roadCell(b, index, ce, cn, distance, across, widthM / 2);
        else setMaterial(b, index, "asphalt", 0.85 + 0.35 * fbm(ce, cn, 14, b.seed + 5, 3));
      }
    }));
  }

  // Buildings: gabled when small and box-shaped, flat with parapet and rooftop plant otherwise.
  const owner = new Int32Array(n * n);
  const roofBase = (building: GroundBuilding): number => { let base = Infinity; forPolygon(b, building.rings, index => { base = Math.min(base, b.terrain[index]!); }); return base; };
  map.buildings.forEach((item, at) => {
    const base = roofBase(item);
    if (!Number.isFinite(base)) return;
    const box = orientedBox(item.rings[0]!), key = lattice(item.key, 0, b.seed + 72), tone = lattice(item.key, 0, b.seed + 73);
    // The tiles give 5 m to a building of unknown height.
    const heightM = item.heightM === 5 ? Math.min(14, 3.5 + 0.12 * Math.sqrt(box.areaM2) * 2 + 3 * key) : item.heightM;
    const house = box.areaM2 < 450 && heightM < 16 && box.fill > 0.72 && !dry, shed = box.areaM2 > 1500 && heightM < 16;
    const colour = shed ? ([[0.36, 0.36, 0.37], [0.46, 0.46, 0.45], [0.22, 0.27, 0.32], [0.3, 0.28, 0.25]] as const)[Math.floor(key * 4)]! : house ? ROOFS[4 + Math.floor(key * 3)]! : dry ? ([[0.36, 0.31, 0.24], [0.42, 0.38, 0.31], [0.3, 0.26, 0.2]] as const)[Math.floor(key * 3)]! : heightM > 20 ? ROOFS[[0, 1, 2, 3, 6, 7][Math.floor(key * 6)]!]! : ROOFS[Math.floor(key * ROOFS.length)]!;
    const sinH = Math.sin(box.headingRad), cosH = Math.cos(box.headingRad), gable = house ? Math.min(4, box.widthM * 0.28) : 0;
    forPolygon(b, item.rings, (index, e, nn) => {
      const de = e - box.eastM, dn = nn - box.northM, along = de * sinH + dn * cosH, across = de * cosH - dn * sinH;
      const top = heightM + gable * Math.max(0, 1 - 2 * Math.abs(across) / box.widthM);
      if (b.surface[index]! > base + top && owner[index]! > 0) return; // a taller part already stands here
      b.surface[index] = base + top;
      owner[index] = at + 1;
      b.built[index] = b.objects.length + 1;
      isRoad[index] = 0;
      setMaterial(b, index, shed ? "metal" : "roof", (0.8 + 0.4 * tone) * (0.88 + 0.24 * fbm(e, nn, 9, b.seed + 24, 3)) * (shed ? 1 + 0.07 * Math.sin(2 * Math.PI * along / 4) : 1), colour);
      b.windows[index] = shed ? 0.03 : house ? 0.22 : 0.05 + 0.4 * lattice(item.key, 7, b.seed + 73) ** 2;
    });
    if (!house && box.areaM2 > 180) {
      const units = Math.min(12, Math.floor(box.areaM2 / 260 * (0.5 + tone)));
      for (let k = 0; k < units; k += 1) {
        const along = (lattice(item.key, k, b.seed + 74) - 0.5) * (box.lengthM - 6), across = (lattice(item.key, k, b.seed + 75) - 0.5) * (box.widthM - 6), size = 1.8 + 3 * lattice(item.key, k, b.seed + 76);
        forBox(b, box.eastM + along * sinH + across * cosH, box.northM + along * cosH - across * sinH, size * 1.5, size, box.headingRad, index => {
          if (owner[index] !== at + 1) return;
          b.surface[index] = base + heightM + 1.2 + size * 0.4;
          setMaterial(b, index, "metal", 0.6 + 0.5 * tone, [0.42, 0.42, 0.42]);
        });
      }
    }
    b.objects.push({ kind: shed ? "warehouse" : "building", eastM: box.eastM, northM: box.northM, lengthM: box.lengthM, widthM: box.widthM, heightM, headingRad: box.headingRad, key });
  });
  // A parapet darkens and lifts the rim of flat roofs.
  for (let iy = 1; iy < n - 1; iy += 1) for (let ix = 1; ix < n - 1; ix += 1) {
    const index = iy * n + ix, id = owner[index]!;
    if (id > 0 && b.material[index] === MATERIAL.roof && (owner[index - 1] !== id || owner[index + 1] !== id || owner[index - n] !== id || owner[index + n] !== id)) paint(b, index, [0.4, 0.39, 0.37], 0.35);
  }

  // Traffic and street lights where people live.
  if (map.buildings.length > 15) for (const way of ways) if (!RAIL.has(way.kind) && way.kind !== "pier") lampsAlong(b, way.path, way.kind, way.key, ROAD_WIDTH_M[way.kind] ?? 6);
  for (const way of ways) {
    const place = ROAD_RANK.indexOf(way.kind), busy = place >= ROAD_RANK.indexOf("tertiary");
    if (place < ROAD_RANK.indexOf("minor") || way.bridge) continue;
    drive(b, way.path, way.key, { spacingM: busy ? 45 : 90, laneM: Math.min(2.2, ROAD_WIDTH_M[way.kind]! / 4), speedMS: ROAD_SPEED_MS[way.kind] ?? 8, truckShare: busy ? 0.12 : 0 }, timeS);
  }
  if (map.photo && tint > 0) tintGround(b, map.photo, tint, tint * Math.max(0, 1 - Math.abs(greenness - 1)));
  return datum;
}

/** Default share of a photo's colour that natural ground takes. */
export const TINT = 0.8;
/** How far a photo's pixel is spread over the ground's own detail: finer than this is ours, broader is the photo's, m. No more than a tile's rim, in cells. */
const TINT_REACH_M = 15, TINT_MOST_CELLS = 8;
/** What a wood of ours looks like from above, its crowns' own shade included, and the most a photo changes open ground, woods and water by either way: a tree on a pale field is no paler for it. */
const WOOD_SEEN: Rgb = [0.023, 0.037, 0.0145], TINT_MOST = [3, 1.5, 1.8] as const;
/** Sky that water mirrors, in a photo's reflectance. */
const SKY_ON_WATER: Rgb = [0.026, 0.031, 0.037];

/** Gives natural ground the broad colours a satellite photo shows there, under the detail it has. Open ground less so in a season that is not the photo's. */
function tintGround(b: Builder, photo: GroundPhoto, strength: number, openStrength: number): void {
  const { n } = b, reach = Math.max(1, Math.min(TINT_MOST_CELLS, Math.round(TINT_REACH_M / b.cellM))), open = new Uint8Array(n * n), sums = [0, 1, 2, 3].map(() => new Float64Array((n + 1) * (n + 1)));
  for (let index = 0; index < n * n; index += 1) {
    const material = b.material[index]!, at = index * 3;
    // Snow is the season's, not the photo's.
    if (b.built[index]! > 0 || b.albedo[at]! + b.albedo[at + 1]! + b.albedo[at + 2]! > 1.5) continue;
    open[index] = material === MATERIAL.grass || material === MATERIAL.soil || material === MATERIAL.sand || material === MATERIAL.rock ? 1 : material === MATERIAL.forest ? 2 : material === MATERIAL.water ? 3 : 0;
  }
  for (let iy = 0; iy < n; iy += 1) {
    const run = [0, 0, 0, 0];
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix;
      if (open[index] === 1) { for (let band = 0; band < 3; band += 1) run[band]! += b.albedo[index * 3 + band]!; run[3]! += 1; }
      for (let k = 0; k < 4; k += 1) sums[k]![(iy + 1) * (n + 1) + ix + 1] = sums[k]![iy * (n + 1) + ix + 1]! + run[k]!;
    }
  }
  const { rgb, side, spanM } = photo, over = (k: number, x0: number, y0: number, x1: number, y1: number) => { const sum = sums[k]!, w = n + 1; return sum[y1 * w + x1]! - sum[y0 * w + x1]! - sum[y1 * w + x0]! + sum[y0 * w + x0]!; };
  for (let iy = 0; iy < n; iy += 1) {
    const fy = Math.max(0, Math.min(side - 1.001, (northOf(b, iy) / spanM + 0.5) * (side - 1))), y = Math.floor(fy), ty = fy - y, y0 = Math.max(0, iy - reach), y1 = Math.min(n, iy + reach + 1);
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix, kind = open[index]!;
      if (kind === 0) continue;
      const fx = Math.max(0, Math.min(side - 1.001, (eastOf(b, ix) / spanM + 0.5) * (side - 1))), x = Math.floor(fx), tx = fx - x, p = (y * side + x) * 3, q = p + side * 3, x0 = Math.max(0, ix - reach), x1 = Math.min(n, ix + reach + 1), count = kind === 1 ? over(3, x0, y0, x1, y1) : 0, most = TINT_MOST[kind - 1]!;
      for (let band = 0; band < 3; band += 1) {
        const seen = (rgb[p + band]! * (1 - tx) + rgb[p + 3 + band]! * tx) * (1 - ty) + (rgb[q + band]! * (1 - tx) + rgb[q + 3 + band]! * tx) * ty, at = index * 3 + band, own = b.albedo[at]!;
        if (!(seen > 0) || !(own > 0)) continue;
        const change = kind === 1 ? seen / (over(band, x0, y0, x1, y1) / count) : kind === 2 ? seen / WOOD_SEEN[band]! : Math.max(0.003, seen - SKY_ON_WATER[band]!) / own;
        b.albedo[at] = Math.min(0.95, own * Math.max(1 / most, Math.min(most, change)) ** (kind === 1 ? openStrength : strength));
      }
    }
  }
}

/** Typical speeds by road class, m/s. */
const ROAD_SPEED_MS: Readonly<Record<string, number>> = { motorway: 29, trunk: 24, primary: 14, secondary: 13, tertiary: 11 };

/** Vehicles along a road in both directions at a time. Each keeps its look and speed, and starts over at the road's end. */
function drive(b: Builder, path: LocalPath, key: number, road: { spacingM: number; laneM: number; speedMS: number; truckShare: number }, timeS: number): void {
  const reach = b.sizeM / 2 + 10, starts: number[] = [0];
  for (let k = 0; k + 3 < path.length; k += 2) starts.push(starts.at(-1)! + Math.hypot(path[k + 2]! - path[k]!, path[k + 3]! - path[k + 1]!));
  const total = starts.at(-1)!;
  if (total < 5) return;
  for (const side of [1, -1]) {
    const count = Math.floor(total / road.spacingM + lattice(key, side, b.seed + 80));
    for (let k = 0; k < count; k += 1) {
      const random = seededRandom(Math.floor(lattice(key, 2 * k + (side > 0 ? 1 : 0), b.seed + 81) * 4294967296));
      const from = random() * total, speed = road.speedMS * (0.8 + 0.4 * random()), truck = random() < road.truckShare;
      const along = (((from + side * speed * timeS) % total) + total) % total;
      let at = 0;
      while (at < starts.length - 2 && starts[at + 1]! <= along) at += 1;
      const de = path[2 * at + 2]! - path[2 * at]!, dn = path[2 * at + 3]! - path[2 * at + 1]!, lengthM = Math.hypot(de, dn) || 1, t = along - starts[at]!;
      const e = path[2 * at]! + (de * t + side * road.laneM * dn) / lengthM, n = path[2 * at + 1]! + (dn * t - side * road.laneM * de) / lengthM;
      if (Math.abs(e) < reach && Math.abs(n) < reach) vehicle({ ...b, random }, e, n, Math.atan2(de, dn) + (side > 0 ? 0 : Math.PI), truck, true);
    }
  }
}

function checkGrid(center: GeodeticPosition, sizeM: number, cells: number, seed: number): void {
  inRange(center.latitudeRad, -Math.PI / 2, Math.PI / 2, "center.latitudeRad");
  finite(center.longitudeRad, "center.longitudeRad");
  positive(sizeM, "sizeM");
  inRange(sizeM, 100, 20_000, "sizeM");
  if (!Number.isInteger(cells) || cells < 32 || cells > MAX_SCENE_CELLS) throw new RangeError(`cells must be an integer between 32 and ${MAX_SCENE_CELLS}`);
  if (!Number.isInteger(seed)) throw new RangeError("seed must be an integer");
}

function newBuilder(sizeM: number, n: number, seed: number): Builder {
  return {
    n, sizeM, cellM: sizeM / n, seed, random: seededRandom(seed * 7919 + 17), objects: [], heat: [],
    terrain: new Float32Array(n * n), surface: new Float32Array(n * n), material: new Uint8Array(n * n),
    albedo: new Float32Array(n * n * 3), lights: new Float32Array(n * n * 3), windows: new Float32Array(n * n), built: new Uint32Array(n * n),
  };
}

/** Whether one of `count` places in a row is in its middle third. */
export const inMiddle = (index: number, count: number): boolean => 3 * index + 3 > count && 3 * index < 2 * count;

function finishScene(b: Builder, kind: SyntheticScene["kind"], center: GeodeticPosition): SyntheticScene {
  const { n } = b;
  let maxSurfaceM = -Infinity, terrainSum = 0, middle = 0;
  for (let index = 0; index < n * n; index += 1) {
    maxSurfaceM = Math.max(maxSurfaceM, b.surface[index]!);
    if (inMiddle(index % n, n) && inMiddle(Math.floor(index / n), n)) { terrainSum += b.terrain[index]!; middle += 1; }
  }
  return {
    kind, seed: b.seed, center, sizeM: b.sizeM, cells: n, cellM: b.cellM,
    terrainM: b.terrain, surfaceM: b.surface, material: b.material, albedo: b.albedo, lights: b.lights, windows: b.windows, built: b.built, ...(b.openSea ? { openSea: b.openSea } : {}),
    objects: b.objects, heat: b.heat, maxSurfaceM, meanTerrainM: terrainSum / middle,
  };
}

export interface MapSceneOptions extends Omit<SceneOptions, "kind" | "center"> {
  /** Moves the traffic along: seconds from any fixed moment. */
  readonly timeS?: number;
  /** See SyntheticScene.anchorM. */
  readonly anchorM?: readonly [number, number];
  /** East and north of that origin on the Earth, m: groundAnchor of it. What is made up about the ground then differs from place to place, and is the same in every image of one place. */
  readonly groundM?: readonly [number, number];
  /** Share of the lots in busy industrial and railway land with goods or vehicles on them, 0–1. Default YARDS. */
  readonly yards?: number;
  /** Share of the ground the map leaves blank that is under scrub, where the country is as green as forest; a fifth of it on land the colour of crops, 0–1. Default SCRUB. */
  readonly scrub?: number;
  /** How green grass is beside what is usual there: 0 is a dry season, 1 the usual, more a wet one. */
  readonly greenness?: number;
  /** How far above its usual height for the latitude the snow line lies, and the tree line with it, m. Default 0. */
  readonly snowM?: number;
  /** How far natural ground takes the colours of the map's satellite photo, where it has one, 0–1. Default TINT. */
  readonly tint?: number;
}

/**
 * A scene of real ground: the map's terrain, water, land cover, roads and buildings, with the
 * detail a map does not hold (roof shapes, trees, paint, traffic) filled in from the seed. It
 * shows what stands where, not what a photograph of the place would show.
 */
export function generateMapScene(map: GroundMap, options: MapSceneOptions = {}): SyntheticScene {
  const sizeM = options.sizeM ?? 800, cells = options.cells ?? 384, seed = options.seed ?? 1;
  checkGrid(map.center, sizeM, cells, seed);
  const b = newBuilder(sizeM, cells, seed);
  const [east, north] = options.anchorM ?? [0, 0], [groundE, groundN] = options.groundM ?? [0, 0];
  anchorE = groundE + east; anchorN = groundN + north;
  let datumM = 0;
  try { datumM = buildMap(b, map, options.timeS ?? 0, options.yards ?? YARDS, options.greenness ?? 1, options.scrub ?? SCRUB, options.snowM ?? 0, options.tint ?? TINT); } finally { anchorE = 0; anchorN = 0; }
  return { ...finishScene(b, "map", map.center), anchorM: [east, north], datumM };
}

/** Builds a seeded synthetic scene centred on a ground target. */
export function generateScene(options: SceneOptions): SyntheticScene {
  if (!SCENE_KINDS.includes(options.kind)) throw new RangeError(`scene kind must be one of ${SCENE_KINDS.join(", ")}`);
  const sizeM = options.sizeM ?? 800, cells = options.cells ?? 384, seed = options.seed ?? 1;
  checkGrid(options.center, sizeM, cells, seed);
  const b = newBuilder(sizeM, cells, seed);
  switch (options.kind) {
    case "canal": buildCanal(b); break;
    case "port": buildPort(b); break;
    case "urban": buildUrban(b); break;
    case "rural": buildRural(b); break;
  }
  return finishScene(b, options.kind, options.center);
}

/** Surface height (DSM) at a local east/north position, nearest cell; outside the patch, the nearest edge cell. */
export function surfaceHeightAt(scene: SyntheticScene, eastM: number, northM: number): number {
  const n = scene.cells;
  const ix = Math.min(n - 1, Math.max(0, Math.floor((eastM + scene.sizeM / 2) / scene.cellM)));
  const iy = Math.min(n - 1, Math.max(0, Math.floor((northM + scene.sizeM / 2) / scene.cellM)));
  return scene.surfaceM[iy * n + ix]!;
}
