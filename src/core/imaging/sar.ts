import type { Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { ecefToLocal, fillNormals, forWalls, localFrame, missionPlatform, normalize3, shadowTracer, wallFacets, type PlatformTrack } from "./geometry.ts";
import type { GroundElevation } from "./ground-map.ts";
import { gaussianSource } from "./optical.ts";
import { MATERIAL, MATERIAL_NAMES, MATERIAL_PROPERTIES, type MaterialName, seededRandom, valueNoise, type SyntheticScene } from "./scene.ts";
import { waterField, type WaterField } from "./ocean.ts";

/**
 * Synthetic aperture radar imagery: monostatic, bistatic and multistatic.
 *
 * One transmitter illuminates the scene; each receiver (the transmitter itself for
 * monostatic, or any other satellite or ground station) forms its own image. For one
 * transmitter–receiver pair the measured phase of a point r is the bistatic range
 * R(r) = |T − r| + |R − r| times the wavenumber, so over the band and the synthetic aperture
 * the pair samples the scene's reflectivity at spatial frequencies
 *
 *   k = (2π f / c) · (û_T + û_R),       f across the band, û over the aperture,
 *
 * where û_T and û_R are unit vectors from the scene to the transmitter and receiver. That
 * patch of k-space is the pair's whole story:
 *
 * - its extent along û_T + û_R (set by the bandwidth) gives the bistatic range resolution,
 *   c / (B |û_T + û_R|_ground); monostatic this is the familiar c / (2B sin θ);
 * - its extent across (set by how fast û_T + û_R turns during the aperture) gives the
 *   Doppler (cross-range) resolution, λ / (T |d(û_T + û_R)/dt|_ground);
 * - the angle between the two is the skew of the resolution cell, which a bistatic geometry
 *   can make far from square; and the cell area is (2π)² / |det|;
 * - points off the focus surface map along the iso-range and iso-Doppler contours, giving
 *   layover toward the pair (the displacement solved per metre of height).
 *
 * The image is formed in the image domain: every scatterer is laid down as the pair's point
 * response, the inverse Fourier transform of its k-space patch (sinc × sinc on the skewed
 * axes, with optional Hann weighting), carrying the exact carrier phase. That is what
 * backprojection of the pair's phase history would produce under the far-field, small-scene
 * linearisation, at a tiny fraction of the cost. Speckle arises from the fixed random phase
 * of each scatterer; shadow from line-of-sight tests to both ends of the pair; double bounce
 * from wall–ground dihedrals at building and hull feet; and the bistatic radar equation sets
 * the noise-equivalent sigma-zero of each pair.
 *
 * Multistatic images combine the pairs: incoherently (summed intensity: speckle falls as the
 * pairs decorrelate), or coherently (summed complex images: the k-space patches add, which
 * sharpens the response if the receivers are phase-synchronised, with grating lobes where
 * the patches leave gaps).
 *
 * Not modelled: raw echo data and range migration (the linearised model is exact only for
 * a scene small against the range), antenna patterns, ambiguities, platform motion errors,
 * polarimetry, and multiple bounces beyond the wall–ground dihedral.
 */

export const SPEED_OF_LIGHT_M_S = 299_792_458;
const BOLTZMANN = 1.380649e-23;
const T0_K = 290;
const DEG = Math.PI / 180;

export interface SarTransmitter {
  readonly centerFrequencyHz: number;
  readonly bandwidthHz: number;
  /** Mean transmitted power (peak × duty cycle), W. */
  readonly averagePowerW: number;
  readonly antennaAreaM2: number;
  readonly antennaEfficiency: number;
  /** System and propagation losses, dB. */
  readonly lossesDb: number;
}

export interface SarReceiver {
  readonly antennaAreaM2: number;
  readonly antennaEfficiency: number;
  readonly noiseFigureDb: number;
}

export const DEFAULT_SAR_TRANSMITTER: SarTransmitter = {
  centerFrequencyHz: 9.65e9, bandwidthHz: 150e6, averagePowerW: 500, antennaAreaM2: 3.2, antennaEfficiency: 0.6, lossesDb: 3,
};

export const DEFAULT_SAR_RECEIVER: SarReceiver = { antennaAreaM2: 3.2, antennaEfficiency: 0.6, noiseFigureDb: 3 };

export const SAR_BANDS = {
  L: 1.27e9, S: 3.2e9, C: 5.405e9, X: 9.65e9, Ku: 13.5e9, Ka: 35.75e9,
} as const;

export type SarCombine = "incoherent" | "coherent";

/** How strongly the ground answers the radar. What is left out keeps its default. */
export interface SarSurfaces {
  /** Diffuse brightness of a material, gamma-naught, dB. Default: the material table's. */
  readonly gammaDb?: Partial<Record<MaterialName, number>>;
  /** Spread of the bright and dark patches on water, dB. Default: the material table's. */
  readonly waterPatchDb?: number;
  /** Strength of building walls: windows, ledges and balconies over a plain wall. */
  readonly walls?: number;
  /** Share of a perfect corner's echo where a wall meets the ground. */
  readonly corners?: number;
  /** Share of its echo that ground in shadow still gives, by way of what stands round it. Walls in shadow give none. */
  readonly shadows?: number;
}
/** Set against real images, like the brightness of the materials. */
export const SAR_WALLS = 2, SAR_CORNERS = 0.01, SAR_SHADOWS = 0.1;

export interface SarCollectionOptions {
  readonly surfaces?: SarSurfaces;
  /** Wind at 10 m, m/s and clockwise from north: raises waves and sea clutter. */
  readonly windSpeedMS?: number;
  readonly windFromRad?: number;
  /** Patchy, K-distributed clutter (the default) rather than uniform materials. */
  readonly texture?: boolean;
  /** Centre of the aperture. */
  readonly timeUnixS: number;
  readonly transmitter: PlatformTrack;
  readonly transmitterSystem?: Partial<SarTransmitter>;
  /** Receivers; one with the transmitter's id is the monostatic channel. */
  readonly receivers: readonly { readonly track: PlatformTrack; readonly system?: Partial<SarReceiver> }[];
  /** Requested Doppler (cross-range) resolution; sets each pair's aperture time. */
  readonly crossRangeResolutionM?: number;
  /** Spectral weighting of the response: uniform (sinc, −13 dB sidelobes) or Hann (−31 dB, 1.6× wider). */
  readonly weighting?: "uniform" | "hann";
  /** Focus on the flat datum, or on the bare-earth terrain (terrain layover removed, buildings still lay over). */
  readonly focus?: "datum" | "terrain";
  readonly combine?: SarCombine;
  /** Add receiver noise at each pair's NESZ. */
  readonly thermalNoise?: boolean;
  readonly seed?: number;
  /** Output pixel size; default half the finest resolution, but no finer than half a scene cell. */
  readonly pixelM?: number;
  readonly maxPixels?: number;
  /** Side of the picture, m: the middle of the scene, or by default all of it. High ground round it still lays over into it: see sarSceneSide. */
  readonly pictureM?: number;
  /** Longest aperture allowed, s. */
  readonly maxApertureS?: number;
}

/** Geometry and performance of one transmitter–receiver pair at the aperture centre. */
export interface SarPairGeometry {
  readonly receiverId: string;
  readonly receiverName: string;
  readonly monostatic: boolean;
  /** Angle at the scene between the transmitter and the receiver. */
  readonly bistaticAngleRad: number;
  readonly transmitterIncidenceRad: number;
  readonly receiverIncidenceRad: number;
  readonly transmitterRangeM: number;
  readonly receiverRangeM: number;
  readonly apertureTimeS: number;
  /** Spacing of iso-range lines on the ground. */
  readonly rangeResolutionM: number;
  /** Spacing of iso-Doppler lines on the ground. */
  readonly dopplerResolutionM: number;
  /** Angle between the range and Doppler gradients on the ground (90° is a square cell). */
  readonly gradientAngleRad: number;
  readonly resolutionCellAreaM2: number;
  /** Ground direction of increasing bistatic range (unit east, north). */
  readonly rangeDirection: readonly [number, number];
  /** Ground direction of the Doppler gradient (unit east, north). */
  readonly dopplerDirection: readonly [number, number];
  /** Ground displacement of a point per metre of height above the focus surface (east, north). */
  readonly layoverPerMetre: readonly [number, number];
  readonly neszDb: number;
  readonly dopplerCentroidHz: number;
  /** Corners of the ground-plane k-space support (rad/m, east, north), in order around the patch. */
  readonly kSupport: readonly (readonly [number, number])[];
  /**
   * Nearer platform range over the scene diagonal. The model treats the directions to both
   * platforms as the same across the scene; below about 20 they are not, and resolution,
   * layover and phase drift across the image.
   */
  readonly farFieldRatio: number;
}

export interface SarImage {
  readonly width: number;
  readonly height: number;
  /** Row 0 is the north edge, column 0 the west edge. */
  readonly pixelM: number;
  /** Combined image as sigma-nought (linear). */
  readonly sigma0: Float32Array;
  /** Each pair's sigma-nought image, in the order of `pairs`. */
  readonly pairImages: readonly Float32Array[];
  readonly pairs: readonly SarPairGeometry[];
  readonly combine: SarCombine;
  readonly wavelengthM: number;
  readonly scatterers: number;
}

interface PairModel {
  readonly geometry: SarPairGeometry;
  readonly uT: Vector3;
  readonly uR: Vector3;
  /** Carrier wavenumber vector (3D, rad/m). */
  readonly kc: Vector3;
  /** Response axes: a1 (range), a2 (Doppler), 2D, rad/m. */
  readonly a1: readonly [number, number];
  readonly a2: readonly [number, number];
  readonly layover: readonly [number, number];
  readonly neszLinear: number;
  readonly responseArea: number;
}

function dot3(a: Vector3, b: Vector3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function unitTo(from: Vector3, to: Vector3): Vector3 {
  return normalize3([to[0] - from[0], to[1] - from[1], to[2] - from[2]]);
}

function sinc(x: number): number {
  if (Math.abs(x) < 1e-9) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

const KERNEL_HALF_WIDTH = 3;
const KERNEL_SAMPLES_PER_UNIT = 256;

function kernelTable(weighting: "uniform" | "hann"): { table: Float32Array; energy: number } {
  const size = 2 * KERNEL_HALF_WIDTH * KERNEL_SAMPLES_PER_UNIT + 1;
  const table = new Float32Array(size);
  let energy = 0;
  for (let index = 0; index < size; index += 1) {
    const s = index / KERNEL_SAMPLES_PER_UNIT - KERNEL_HALF_WIDTH;
    const value = weighting === "hann" ? sinc(s) + 0.5 * (sinc(s - 1) + sinc(s + 1)) : sinc(s);
    table[index] = value;
    energy += value * value / KERNEL_SAMPLES_PER_UNIT;
  }
  return { table, energy };
}

function solve2(a: number, b: number, c: number, d: number, e: number, f: number): [number, number] {
  // [a b; c d] x = [e; f]
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-18) return [0, 0];
  return [(e * d - b * f) / det, (a * f - e * c) / det];
}

/** Geometry, resolution and NESZ of one transmitter–receiver pair. */
function pairModel(scene: SyntheticScene, options: SarCollectionOptions, receiver: SarCollectionOptions["receivers"][number], tx: SarTransmitter): PairModel {
  const frame = localFrame(scene.center);
  const t0 = options.timeUnixS, dt = 0.5;
  const local = (track: PlatformTrack, t: number) => ecefToLocal(frame, track.positionEcefM(t));
  const monostatic = receiver.track.id === options.transmitter.id;
  const T = local(options.transmitter, t0), R = monostatic ? T : local(receiver.track, t0);
  const origin: Vector3 = [0, 0, 0];
  const uT = unitTo(origin, T), uR = unitTo(origin, R);
  if (uT[2] < Math.sin(10 * DEG)) throw new RangeError(`${options.transmitter.name} is ${(Math.asin(uT[2]) / DEG).toFixed(1)}° above the scene's horizon; a SAR transmitter needs at least 10°`);
  if (uR[2] < Math.sin(1 * DEG)) throw new RangeError(`${receiver.track.name} cannot see the scene (${(Math.asin(uR[2]) / DEG).toFixed(1)}° elevation)`);
  const sumAt = (t: number): Vector3 => {
    const a = unitTo(origin, local(options.transmitter, t));
    const b = monostatic ? a : unitTo(origin, local(receiver.track, t));
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  };
  const u: Vector3 = [uT[0] + uR[0], uT[1] + uR[1], uT[2] + uR[2]];
  const plus = sumAt(t0 + dt), minus = sumAt(t0 - dt);
  const w: Vector3 = [(plus[0] - minus[0]) / (2 * dt), (plus[1] - minus[1]) / (2 * dt), (plus[2] - minus[2]) / (2 * dt)];
  const lambda = SPEED_OF_LIGHT_M_S / tx.centerFrequencyHz;
  const kappa0 = 2 * Math.PI / lambda;
  const deltaKappa = 2 * Math.PI * tx.bandwidthHz / SPEED_OF_LIGHT_M_S;
  const uGround = Math.hypot(u[0], u[1]);
  const wGround = Math.hypot(w[0], w[1]);
  if (uGround < 1e-6) throw new RangeError(monostatic ? `${receiver.track.name} is straight overhead, where a radar cannot tell near from far. Pick another target or time.` : `${receiver.track.name} and the transmitter are evenly to either side of straight up, where a radar cannot tell near from far. Pick another receiver, target or time.`);
  if (wGround < 1e-9) throw new RangeError(`${receiver.track.name}: the pair's geometry does not turn during the aperture, so it has no Doppler resolution`);
  const requested = options.crossRangeResolutionM ?? 1;
  const maxAperture = options.maxApertureS ?? 60;
  const apertureTimeS = Math.min(maxAperture, Math.max(0.01, lambda / (requested * wGround)));
  const a1: [number, number] = [deltaKappa * u[0], deltaKappa * u[1]];
  const a2: [number, number] = [kappa0 * apertureTimeS * w[0], kappa0 * apertureTimeS * w[1]];
  const det = Math.abs(a1[0] * a2[1] - a1[1] * a2[0]);
  if (det < 1e-12) throw new RangeError(`${receiver.track.name}: range and Doppler gradients are parallel; the pair cannot resolve the ground`);
  const cellArea = 4 * Math.PI * Math.PI / det;
  const rangeRes = 2 * Math.PI / Math.hypot(...a1), dopplerRes = 2 * Math.PI / Math.hypot(...a2);
  // A geostationary radar, say, hardly moves against the ground: each echo would smear over all of the scene.
  const coarsest = Math.max(rangeRes, dopplerRes);
  const sizeM = options.pictureM ?? scene.sizeM;
  if (coarsest > sizeM / 4) throw new RangeError(`${receiver.track.name} resolves only ${coarsest < 10_000 ? `${Math.round(coarsest)} m` : `${Math.round(coarsest / 1000)} km`} from here: too coarse for a scene of ${Math.round(sizeM)} m`);
  const cosGradient = (a1[0] * a2[0] + a1[1] * a2[1]) / (Math.hypot(...a1) * Math.hypot(...a2));
  // Layover: u·d = u_z and w·d = w_z, with d the ground shift per metre of height.
  const layover = solve2(u[0], u[1], w[0], w[1], u[2], w[2]);
  const rx: SarReceiver = { ...DEFAULT_SAR_RECEIVER, ...receiver.system };
  const gainT = 4 * Math.PI * tx.antennaEfficiency * tx.antennaAreaM2 / (lambda * lambda);
  const gainR = 4 * Math.PI * rx.antennaEfficiency * rx.antennaAreaM2 / (lambda * lambda);
  const rangeT = Math.hypot(...T), rangeR = Math.hypot(...R);
  const noise = BOLTZMANN * T0_K * 10 ** (rx.noiseFigureDb / 10) * 10 ** (tx.lossesDb / 10);
  const nesz = (4 * Math.PI) ** 3 * rangeT ** 2 * rangeR ** 2 * noise / (tx.averagePowerW * apertureTimeS * gainT * gainR * lambda * lambda * cellArea);
  // Doppler centroid from the bistatic range rate.
  const rangeSum = (t: number) => Math.hypot(...local(options.transmitter, t)) + (monostatic ? Math.hypot(...local(options.transmitter, t)) : Math.hypot(...local(receiver.track, t)));
  const rangeRate = (rangeSum(t0 + dt) - rangeSum(t0 - dt)) / (2 * dt);
  const k0: [number, number] = [kappa0 * u[0], kappa0 * u[1]];
  const corner = (sa: number, sb: number): [number, number] => [k0[0] + sa * a1[0] / 2 + sb * a2[0] / 2, k0[1] + sa * a1[1] / 2 + sb * a2[1] / 2];
  const incidence = (v: Vector3) => Math.acos(Math.max(-1, Math.min(1, v[2])));
  const a1n = Math.hypot(...a1), a2n = Math.hypot(...a2);
  return {
    uT, uR, kc: [kappa0 * u[0], kappa0 * u[1], kappa0 * u[2]], a1, a2, layover,
    neszLinear: nesz, responseArea: 0,
    geometry: {
      receiverId: receiver.track.id, receiverName: receiver.track.name, monostatic,
      bistaticAngleRad: Math.acos(Math.max(-1, Math.min(1, dot3(uT, uR)))),
      transmitterIncidenceRad: incidence(uT), receiverIncidenceRad: incidence(uR),
      transmitterRangeM: rangeT, receiverRangeM: rangeR, apertureTimeS,
      rangeResolutionM: rangeRes, dopplerResolutionM: dopplerRes,
      gradientAngleRad: Math.acos(Math.max(-1, Math.min(1, cosGradient))),
      resolutionCellAreaM2: cellArea,
      rangeDirection: [-a1[0] / a1n, -a1[1] / a1n],
      dopplerDirection: [a2[0] / a2n, a2[1] / a2n],
      layoverPerMetre: layover,
      neszDb: 10 * Math.log10(nesz),
      dopplerCentroidHz: -rangeRate / lambda,
      kSupport: [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)],
      farFieldRatio: Math.min(rangeT, rangeR) / (scene.sizeM * Math.SQRT2),
    },
  };
}

const SURFACE = 0, FACADE = 1, DIHEDRAL = 2;

/**
 * Takes one scatterer: where it is (`z` its height, `h` that above the focus surface), its facet's normal and
 * area, its strength against the material's mean, the two uniform draws its complex reflectivity comes from
 * (unit mean power: strength −ln u, phase 2πv), and, for a dihedral, the height of its wall. They run to a million
 * and more, so none is kept, and nothing is worked out for those the radar does not see.
 */
type ScattererSink = (kind: number, e: number, n: number, z: number, h: number, nx: number, ny: number, nz: number, material: number, areaM2: number, strength: number, u: number, v: number, wallM: number, cell: number) => void;

/** Diffuse strength of water against wind speed, relative to the table's 3.5 m/s, by the usual steps from calm (−35 dB) over light (−28) to fresh winds (−20). */
export function windClutterDb(windSpeedMS: number): number {
  const points = [[1.5, -35], [3.5, -28], [8.5, -20], [15, -16]] as const;
  if (windSpeedMS <= points[0][0]) return points[0][1] + 28;
  for (let k = 1; k < points.length; k += 1) {
    const [u1, d1] = points[k]!, [u0, d0] = points[k - 1]!;
    if (windSpeedMS <= u1) return d0 + (d1 - d0) * Math.log(windSpeedMS / u0) / Math.log(u1 / u0) + 28;
  }
  return points[3][1] + 28;
}

/**
 * Strength of each cell relative to its material's mean, averaging one: patches a few tens of
 * metres across, and gamma-distributed texture from cell to cell, so clutter times speckle is
 * K-distributed. The scheme and figures follow Truth Tracks' rfecho (MIT; docs/third-party-notices.md).
 */
function fillTexture(texture: Float32Array, scene: SyntheticScene, seed: number, waterPatchDb: number | undefined, from: number, to: number): void {
  // One draw of each kind a cell, so any row's are known without the rows before it.
  const n = scene.cells, gaussian = gaussianSource(seed, from * n), random = seededRandom(seed + 1, from * n);
  const properties = MATERIAL_NAMES.map(name => ({ ...MATERIAL_PROPERTIES[name].radarTexture, ...(name === "water" && waterPatchDb !== undefined ? { patchDb: waterPatchDb } : {}) }));
  for (let iy = from; iy < to; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix, material = scene.material[index]!, { patchDb, patchM, shape } = properties[material]!;
      // Value noise is roughly uniform with a spread of 0.21; scale it to the patch spread in nepers of power.
      const spread = patchDb * Math.LN10 / 10;
      const patch = (valueNoise(ix * scene.cellM / patchM, iy * scene.cellM / patchM, seed + material * 13) - 0.5) / 0.21 * spread - spread * spread / 2;
      // Wilson–Hilferty for a gamma variate of shape + 1, brought down to `shape` by U^(1/shape).
      const a = shape + 1, c = 1 / (9 * a);
      const gamma = a * Math.max(1e-3, 1 - c + gaussian() * Math.sqrt(c)) ** 3 * Math.max(1e-12, random()) ** (1 / shape) / shape;
      texture[index] = Math.exp(patch) * gamma;
    }
  }
}

/** What shares of a scene need worked out first. Normals and texture are filled in for the rows that shares ask for. */
interface Ground {
  readonly normals: Float32Array;
  readonly texture: Float32Array | null;
  readonly filled: Uint8Array;
  readonly water: WaterField | null;
  /** How many walls, and points up walls, stand on the rows before each. */
  readonly wallsBefore: Int32Array;
  readonly levelsBefore: Int32Array;
}
/** Points up a wall, one a cell's height. */
const wallLevels = (heightM: number, cellM: number): number => Math.max(1, Math.round(heightM / cellM));

/** The last of these made for a scene, so that a worker with several shares makes it once. */
const grounds = new WeakMap<SyntheticScene, { readonly key: string; readonly ground: Ground }>();

/** The ground of a scene as a share of its rows needs it. */
function groundOf(scene: SyntheticScene, options: SarCollectionOptions, windSpeedMS: number, seed: number, from: number, to: number): Ground {
  const n = scene.cells, timeS = ((options.timeUnixS % 86400) + 86400) % 86400, textured = options.texture ?? true, waterPatchDb = options.surfaces?.waterPatchDb;
  const key = [windSpeedMS, options.windFromRad, timeS, textured, seed, waterPatchDb].join("|"), last = grounds.get(scene);
  let ground = last?.key === key ? last.ground : null;
  if (!ground) {
    const wallsBefore = new Int32Array(n + 1), levelsBefore = new Int32Array(n + 1);
    forWalls(scene, 0, n, (_index, _ix, iy, _east, _north, baseM, topM) => { wallsBefore[iy + 1]! += 1; levelsBefore[iy + 1]! += wallLevels(topM - baseM, scene.cellM); });
    for (let iy = 0; iy < n; iy += 1) { wallsBefore[iy + 1]! += wallsBefore[iy]!; levelsBefore[iy + 1]! += levelsBefore[iy]!; }
    ground = {
      normals: new Float32Array(n * n * 3), texture: textured ? new Float32Array(n * n) : null, filled: new Uint8Array(n),
      water: waterField(scene, { windSpeedMS, windFromRad: options.windFromRad, timeS }), wallsBefore, levelsBefore,
    };
    grounds.set(scene, { key, ground });
  }
  const { normals, texture, filled } = ground;
  for (let row = from; row < to; row += 1) {
    if (filled[row] === 1) continue;
    let end = row + 1;
    while (end < to && filled[end] === 0) end += 1;
    fillNormals(scene, normals, row, end);
    if (texture) fillTexture(texture, scene, seed + 31, waterPatchDb, row, end);
    filled.fill(1, row, end);
    row = end;
  }
  return ground;
}

/** One of several equal shares of a scene's scatterers. */
interface Share { readonly part: number; readonly parts: number }
const rowsOf = (n: number, { part, parts }: Share): readonly [number, number] => [Math.floor(n * part / parts), Math.floor(n * (part + 1) / parts)];

/** Hands a share of the scene's scatterers to `add`, always in the same order, and counts them. A scatterer is the same whatever the shares. */
function eachScatterer({ part, parts }: Share, scene: SyntheticScene, focus: "datum" | "terrain", seed: number, perCell: number, { normals, texture, water, wallsBefore, levelsBefore }: Ground, walls: number, add: ScattererSink): number {
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, { surfaceM, terrainM, material } = scene;
  const reference = (index: number) => focus === "terrain" ? scene.terrainM[index]! : 0;
  const sub = Math.max(1, Math.round(Math.sqrt(perCell))), areaM2 = cell * cell / (sub * sub);
  const [from, to] = rowsOf(n, { part, parts });
  let count = (to - from) * n * sub * sub;
  // Two numbers of each kind a scatterer, so any row's are known without the rows before it.
  const random = seededRandom(seed, 2 * from * n * sub * sub), draw = seededRandom(seed + 1, 2 * from * n * sub * sub);
  for (let iy = from; iy < to; iy += 1) {
    for (let ix = 0; ix < n; ix += 1) {
      const index = iy * n + ix;
      let nx = normals[index * 3]!, ny = normals[index * 3 + 1]!, nz = normals[index * 3 + 2]!;
      let strength = texture ? texture[index]! : 1;
      if (water && material[index] === MATERIAL.water) {
        // Waves tilt the surface toward and away from the radar; a ship's track is smoother, its foam rougher.
        const sE = water.slopeE[index]!, sN = water.slopeN[index]!, length = Math.hypot(sE, sN, 1);
        nx = -sE / length; ny = -sN / length; nz = 1 / length;
        strength *= water.roughness[index]! ** 2 + 6 * water.foam[index]!;
      }
      // Points follow the slope inside their cell: at one height, those of a steep slope would lie in lines far apart in the image.
      let riseE = 0, riseN = 0;
      if (material[index] === MATERIAL.forest) {
        // Between crowns the steps are the trees'. The hill is what the wood stands on.
        const west = ix > 0 ? index - 1 : index, east = ix < n - 1 ? index + 1 : index, south = iy > 0 ? index - n : index, north = iy < n - 1 ? index + n : index;
        riseE = (terrainM[east]! - terrainM[west]!) / ((ix > 0 && ix < n - 1 ? 2 : 1) * cell); riseN = (terrainM[north]! - terrainM[south]!) / ((iy > 0 && iy < n - 1 ? 2 : 1) * cell);
      } else if (material[index] !== MATERIAL.water) { riseE = -nx / nz; riseN = -ny / nz; }
      const middleE = (ix + 0.5) * cell - half, middleN = (iy + 0.5) * cell - half, ground = reference(index);
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const e = (ix + (sx + random()) / sub) * cell - half, nn = (iy + (sy + random()) / sub) * cell - half;
          const rise = riseE * (e - middleE) + riseN * (nn - middleN), z = surfaceM[index]! + rise;
          add(SURFACE, e, nn, z, focus === "terrain" ? z - ground - rise : z, nx, ny, nz, material[index]!, areaM2, strength, draw(), draw(), 0, index);
        }
      }
    }
  }
  // Facades: scatterers up each wall (they lay over toward the radar), and a dihedral at each foot.
  const drawn = 2 * (n * n * sub * sub + levelsBefore[from]!), wallRandom = seededRandom(seed, drawn), wallDraw = seededRandom(seed + 1, drawn + 2 * wallsBefore[from]!);
  for (const wall of wallFacets(scene, from, to)) {
    const { normalEast, normalNorth } = wall, heightM = wall.topM - wall.baseM;
    const levels = wallLevels(heightM, cell);
    const footIndex = Math.min(n * n - 1, Math.max(0, wall.highIndex + normalEast + normalNorth * n));
    for (let level = 0; level < levels; level += 1) {
      const z = wall.baseM + (level + wallRandom()) * heightM / levels;
      const along = (wallRandom() - 0.5) * cell;
      const e = wall.eastM + (normalNorth !== 0 ? along : 0), nn = wall.northM + (normalEast !== 0 ? along : 0);
      add(FACADE, e, nn, z, z - reference(footIndex), normalEast, normalNorth, 0, material[wall.highIndex]!, cell * heightM / levels, walls, wallDraw(), wallDraw(), 0, -1);
    }
    add(DIHEDRAL, wall.eastM + normalEast * 0.05, wall.northM + normalNorth * 0.05, wall.baseM, wall.baseM - reference(footIndex),
      normalEast, normalNorth, 0, material[footIndex]!, cell, 1, wallDraw(), wallDraw(), heightM, -1);
    count += levels + 1;
  }
  return count;
}

/** Bistatic sigma-nought of a facet (diffuse cosine law plus geometric-optics specular lobe). */
export function bistaticSigma0(material: number, normal: Vector3, uT: Vector3, uR: Vector3, diffuseScale = 1): number {
  const { gamma, fresnel, slopeVariance } = MATERIAL_PROPERTIES[MATERIAL_NAMES[material]!].radar, [hx, hy, hz] = normalize3([uT[0] + uR[0], uT[1] + uR[1], uT[2] + uR[2]]);
  return facetSigma0(gamma, fresnel, slopeVariance, dot3(normal, uT), dot3(normal, uR), normal[0] * hx + normal[1] * hy + normal[2] * hz, diffuseScale);
}

/**
 * Side of the square scene a radar picture this wide needs, m. High ground shows nearer the radar
 * than it lies and low ground farther, so some from outside the picture falls in it. `toRadar`
 * points from the ground to the radar, or between a pair of them.
 */
export function sarSceneSide(toRadar: Vector3, pictureM: number, { heightsM, side, spanM }: GroundElevation): number {
  const level = Math.hypot(toRadar[0], toRadar[1]);
  if (level < 1e-6 * toRadar[2]) return pictureM;
  const shiftE = toRadar[0] * toRadar[2] / level ** 2, shiftN = toRadar[1] * toRadar[2] / level ** 2, middleM = heightsM[(side >> 1) * (side + 1)]!;
  let reachM = pictureM / 2;
  heightsM.forEach((height, k) => {
    const east = (k % side / (side - 1) - 0.5) * spanM, north = (Math.floor(k / side) / (side - 1) - 0.5) * spanM, up = height - middleM;
    if (Math.max(Math.abs(east + up * shiftE), Math.abs(north + up * shiftN)) <= pictureM / 2) reachM = Math.max(reachM, Math.abs(east), Math.abs(north));
  });
  return 2 * reachM;
}

/** The same from the cosines between the facet's normal and the transmitter, the receiver and the direction halfway between them. */
function facetSigma0(gamma: number, fresnel: number, slopeVariance: number, cosI: number, cosS: number, cosB: number, diffuseScale: number): number {
  if (cosI <= 0 || cosS <= 0) return 0;
  let sigma = gamma * diffuseScale * Math.sqrt(cosI * cosS);
  if (slopeVariance > 0 && cosB > 0) {
    const tan2 = (1 - cosB * cosB) / (cosB * cosB);
    sigma += fresnel * Math.exp(-tan2 / (2 * slopeVariance)) / (2 * slopeVariance * cosB ** 4);
  }
  return sigma;
}

/** Radar cross-section of a wall–ground dihedral per metre of wall, for a pair. `nx`, `ny`: the wall's normal. */
function dihedralRcs(nx: number, ny: number, material: number, wallM: number, areaM2: number, uT: Vector3, uR: Vector3, lambda: number, corners: number): number {
  const hT = Math.hypot(uT[0], uT[1]), hR = Math.hypot(uR[0], uR[1]);
  if (hT < 1e-6 || hR < 1e-6) return 0;
  // Both ends must be on the wall's open side, and the horizontal bisector near the wall normal.
  const facingT = (uT[0] * nx + uT[1] * ny) / hT;
  const facingR = (uR[0] * nx + uR[1] * ny) / hR;
  if (facingT <= 0 || facingR <= 0) return 0;
  const bisectorE = uT[0] / hT + uR[0] / hR, bisectorN = uT[1] / hT + uR[1] / hR;
  const length = Math.hypot(bisectorE, bisectorN);
  if (length < 1e-6) return 0;
  const cosOff = (bisectorE * nx + bisectorN * ny) / length;
  const offRad = Math.acos(Math.max(-1, Math.min(1, cosOff)));
  const radar = MATERIAL_PROPERTIES[MATERIAL_NAMES[material]!].radar;
  // Peak per-metre RCS of a dihedral ~ 2π h² / λ · Fresnel, with an azimuth lobe a few degrees wide (rough walls).
  const lobe = Math.exp(-((offRad / (4 * DEG)) ** 2));
  return Math.min(1e4, 2 * Math.PI * wallM ** 2 / lambda * radar.fresnel * corners) * lobe * areaM2;
}

/**
 * Adds one scatterer's point response over a pixel window: s1 and s2, in resolution cells, change evenly along a
 * row, so the pixels the response reaches are known beforehand. The carrier is the same for all that reaches a
 * pixel and waits for `addCarrier`. Kept small so the engine optimises it early.
 */
function splat(image: Float32Array, side: number, table: Float32Array,
  row0: number, row1: number, col0: number, col1: number, s1Start: number, s2Start: number, s1x: number, s1y: number, s2x: number, s2y: number, baseRe: number, baseIm: number): void {
  const w = KERNEL_HALF_WIDTH, perUnit = KERNEL_SAMPLES_PER_UNIT, step1 = s1x * perUnit, step2 = s2x * perUnit, most = col1 - col0;
  for (let row = row0; row <= row1; row += 1) {
    const s1 = s1Start + (row - row0) * s1y, s2 = s2Start + (row - row0) * s2y;
    let from = 0, to = most;
    if (s1x !== 0) { const p = (-w - s1) / s1x, q = (w - s1) / s1x, low = p < q ? p : q, high = p < q ? q : p; if (low >= from) from = Math.floor(low) + 1; if (high <= to) to = Math.ceil(high) - 1; }
    else if (s1 <= -w || s1 >= w) continue;
    if (s2x !== 0) { const p = (-w - s2) / s2x, q = (w - s2) / s2x, low = p < q ? p : q, high = p < q ? q : p; if (low >= from) from = Math.floor(low) + 1; if (high <= to) to = Math.ceil(high) - 1; }
    else if (s2 <= -w || s2 >= w) continue;
    if (from > to) continue;
    // Half a sample more, so that cutting off the fraction rounds.
    let at1 = (s1 + from * s1x + w) * perUnit + 0.5, at2 = (s2 + from * s2x + w) * perUnit + 0.5;
    for (let index = (row * side + col0 + from) * 2, end = index + 2 * (to - from); index <= end; index += 2, at1 += step1, at2 += step2) {
      const response = table[at1 | 0]! * table[at2 | 0]!;
      image[index]! += response * baseRe;
      image[index + 1]! += response * baseIm;
    }
  }
}

/** Turns each pixel by the carrier at its middle: e^{j k·p} = e^{j kx x} · e^{j ky y}. */
function addCarrier(image: Float32Array, side: number, pixelM: number, half: number, kc: readonly number[]): void {
  const colRe = new Float64Array(side), colIm = new Float64Array(side);
  for (let col = 0; col < side; col += 1) { const x = (col + 0.5) * pixelM - half; colRe[col] = Math.cos(kc[0]! * x); colIm[col] = Math.sin(kc[0]! * x); }
  for (let row = 0; row < side; row += 1) {
    const y = half - (row + 0.5) * pixelM, rowRe = Math.cos(kc[1]! * y), rowIm = Math.sin(kc[1]! * y);
    for (let col = 0, index = row * side * 2; col < side; col += 1, index += 2) {
      const cRe = colRe[col]! * rowRe - colIm[col]! * rowIm, cIm = colRe[col]! * rowIm + colIm[col]! * rowRe, re = image[index]!, im = image[index + 1]!;
      image[index] = re * cRe - im * cIm; image[index + 1] = re * cIm + im * cRe;
    }
  }
}

/** What a collection's options come to for a scene, checked. */
function sarPlan(scene: SyntheticScene, options: SarCollectionOptions) {
  finite(options.timeUnixS, "timeUnixS");
  const tx: SarTransmitter = { ...DEFAULT_SAR_TRANSMITTER, ...options.transmitterSystem };
  inRange(tx.centerFrequencyHz, 1e8, 1e11, "centerFrequencyHz");
  inRange(tx.bandwidthHz, 1e6, 3e9, "bandwidthHz");
  positive(tx.averagePowerW, "averagePowerW");
  positive(tx.antennaAreaM2, "antennaAreaM2");
  inRange(tx.antennaEfficiency, 0.01, 1, "antennaEfficiency");
  if (options.receivers.length === 0) throw new RangeError("A SAR collection needs at least one receiver");
  if (options.receivers.length > 8) throw new RangeError("At most 8 receivers");
  if (options.crossRangeResolutionM !== undefined) inRange(options.crossRangeResolutionM, 0.1, 100, "crossRangeResolutionM");
  const surfaces = options.surfaces ?? {}, { walls = SAR_WALLS, corners = SAR_CORNERS, shadows = SAR_SHADOWS } = surfaces;
  inRange(walls, 0, 100, "walls");
  inRange(corners, 0, 1, "corners");
  inRange(shadows, 0, 1, "shadows");
  if (surfaces.waterPatchDb !== undefined) inRange(surfaces.waterPatchDb, 0, 20, "waterPatchDb");
  // Diffuse brightness against the table's.
  const brightness = MATERIAL_NAMES.map(name => {
    const gammaDb = surfaces.gammaDb?.[name];
    if (gammaDb !== undefined) inRange(gammaDb, -80, 20, `gammaDb of ${name}`);
    return gammaDb === undefined ? 1 : 10 ** (gammaDb / 10) / MATERIAL_PROPERTIES[name].radar.gamma;
  });
  const weighting = options.weighting ?? "hann";
  const focus = options.focus ?? "datum";
  const combine = options.combine ?? "incoherent";
  const seed = options.seed ?? scene.seed;
  const lambda = SPEED_OF_LIGHT_M_S / tx.centerFrequencyHz;
  const { table, energy } = kernelTable(weighting);
  const models = options.receivers.map(receiver => pairModel(scene, options, receiver, tx));
  const finest = Math.min(...models.map(model => Math.min(model.geometry.rangeResolutionM, model.geometry.dopplerResolutionM)));
  const maxPixels = options.maxPixels ?? 768;
  const pictureM = options.pictureM ?? scene.sizeM;
  if (!(pictureM > 0 && pictureM <= scene.sizeM * (1 + 1e-9))) throw new RangeError("pictureM must be within the scene");
  const pixelM = Math.max(options.pixelM ?? finest / 2, scene.cellM / 2, pictureM / maxPixels);
  const side = Math.round(pictureM / pixelM);
  const half = pictureM / 2;
  const perCell = Math.min(4, Math.max(1, Math.round((scene.cellM / finest) ** 2 * 2)));
  const windSpeedMS = options.windSpeedMS ?? 3.5;
  inRange(windSpeedMS, 0, 60, "windSpeedMS");
  // Integrated |response|² over the ground of each pair: converts image power to sigma-nought.
  const responseAreas = models.map(({ a1, a2 }) => 4 * Math.PI * Math.PI / Math.abs(a1[0] * a2[1] - a1[1] * a2[0]) * energy * energy);
  return { surfaces, walls, corners, shadows, brightness, focus, combine, seed, lambda, table, models, pixelM, side, half, perCell, windSpeedMS, responseAreas };
}

/** What a share of a scene's scatterers adds to each pair's complex image: the rows it reaches, from `row` on. */
export interface SarShare { readonly images: readonly { readonly row: number; readonly data: Float32Array }[]; readonly scatterers: number }

/**
 * Focuses one of `parts` equal shares of the scene's scatterers. An image is the sum of its shares, so they can be
 * worked out side by side; how many there are changes only the last digits.
 */
export function sarShare(scene: SyntheticScene, options: SarCollectionOptions, share: Share = { part: 0, parts: 1 }): SarShare {
  const { walls, corners, shadows, brightness, focus, seed, lambda, table, models, pixelM, side, half, perCell, windSpeedMS } = sarPlan(scene, options);
  const waterScale = 10 ** (windClutterDb(windSpeedMS) / 10);
  const ground = groundOf(scene, options, windSpeedMS, seed, ...rowsOf(scene.cells, share));
  const radar = MATERIAL_NAMES.map(name => MATERIAL_PROPERTIES[name].radar);
  const gammas = Float64Array.from(radar, item => item.gamma), fresnels = Float64Array.from(radar, item => item.fresnel), slopeVariances = Float64Array.from(radar, item => item.slopeVariance);

  /** One pair's image, and what adds a scatterer to it. */
  const pictures = models.map(model => {
    const { a1, a2, kc, uT, uR, layover } = model, [uTx, uTy, uTz] = uT, [uRx, uRy, uRz] = uR, { monostatic } = model.geometry;
    const image = new Float32Array(side * side * 2);
    // Dual basis b_j (a_i · b_j = 2π δij): the response's extent on the ground.
    const det = a1[0] * a2[1] - a1[1] * a2[0];
    const b1 = [2 * Math.PI * a2[1] / det, -2 * Math.PI * a2[0] / det], b2 = [-2 * Math.PI * a1[1] / det, 2 * Math.PI * a1[0] / det];
    const reachE = KERNEL_HALF_WIDTH * (Math.abs(b1[0]!) + Math.abs(b2[0]!)), reachN = KERNEL_HALF_WIDTH * (Math.abs(b1[1]!) + Math.abs(b2[1]!));
    const s1x = a1[0] * pixelM / (2 * Math.PI), s1y = -a1[1] * pixelM / (2 * Math.PI);
    const s2x = a2[0] * pixelM / (2 * Math.PI), s2y = -a2[1] * pixelM / (2 * Math.PI);
    const [halfE, halfN, halfU] = normalize3([uTx + uRx, uTy + uRy, uTz + uRz]), { cellM } = scene;
    const shadowT = shadowTracer(scene, uT), shadowR = monostatic ? shadowT : shadowTracer(scene, uR), { cells } = scene;
    const lit = (e: number, n: number, z: number) => !shadowT(e, n, z, 0.4) && (monostatic || !shadowR(e, n, z, 0.4));
    const dim = gammas.map((gamma, material) => shadows * facetSigma0(gamma, fresnels[material]!, slopeVariances[material]!, uTz, uRz, halfU, brightness[material]! * (material === MATERIAL.water ? waterScale : 1)));
    let top = side, bottom = -1;
    // The points of one cell come one after another, and are in sight of both ends or not as its middle is.
    let cellSeen = -1, cellLit = false;
    const add: ScattererSink = (kind, e, n, z, h, nx, ny, nz, material, areaM2, strength, u, v, wallM, cell) => {
      let sigma: number;
      if (kind === DIHEDRAL) sigma = dihedralRcs(nx, ny, material, wallM, areaM2, uT, uR, lambda, corners);
      else {
        const cosI = nx * uTx + ny * uTy + nz * uTz, cosS = nx * uRx + ny * uRy + nz * uRz;
        // Bragg scattering from water falls steeply with incidence (about cos⁶), so wave slopes modulate it far more than land.
        const scale = material === MATERIAL.water ? brightness[material]! * waterScale * Math.min(6, Math.max(0, (cosI + cosS) / (uTz + uRz)) ** 5) : brightness[material]!;
        sigma = facetSigma0(gammas[material]!, fresnels[material]!, slopeVariances[material]!, cosI, cosS, nx * halfE + ny * halfN + nz * halfU, scale) * areaM2 * strength;
      }
      if (cell < 0) { if (!(sigma > 0) || !lit(e + nx * 0.4, n + ny * 0.4, z)) return; }
      else {
        if (cell !== cellSeen) { cellSeen = cell; cellLit = lit((cell % cells + 0.5) * cellM - scene.sizeM / 2, (Math.floor(cell / cells) + 0.5) * cellM - scene.sizeM / 2, scene.surfaceM[cell]!); }
        // What reaches a shadow comes from all round, so how the ground tilts does not matter there.
        if (!cellLit || !(sigma > 0)) sigma = dim[material]! * areaM2 * strength;
      }
      if (!(sigma > 0)) return;
      const pe = e + h * layover[0], pn = n + h * layover[1];
      const col0 = Math.max(0, Math.floor((pe - reachE + half) / pixelM)), col1 = Math.min(side - 1, Math.ceil((pe + reachE + half) / pixelM));
      const row0 = Math.max(0, Math.floor((half - pn - reachN) / pixelM)), row1 = Math.min(side - 1, Math.ceil((half - pn + reachN) / pixelM));
      if (col0 > col1 || row0 > row1) return;
      if (row0 < top) top = row0;
      if (row1 > bottom) bottom = row1;
      // Phase of the scatterer: its own random phase, less the carrier at its true 3D position.
      const phase = 2 * Math.PI * v - (kc[0] * e + kc[1] * n + kc[2] * z), amplitude = Math.sqrt(-sigma * Math.log(Math.max(1e-12, u)));
      const dx0 = (col0 + 0.5) * pixelM - half - pe, dy0 = half - (row0 + 0.5) * pixelM - pn;
      splat(image, side, table, row0, row1, col0, col1,
        (a1[0] * dx0 + a1[1] * dy0) / (2 * Math.PI), (a2[0] * dx0 + a2[1] * dy0) / (2 * Math.PI), s1x, s1y, s2x, s2y, amplitude * Math.cos(phase), amplitude * Math.sin(phase));
    };
    // A whole image is handed on as it is. A share's is mostly empty.
    const reached = () => share.parts === 1 ? { row: 0, data: image } : top > bottom ? { row: 0, data: new Float32Array(0) } : { row: top, data: image.slice(top * side * 2, (bottom + 1) * side * 2) };
    return { add, reached };
  });
  const sinks = pictures.map(picture => picture.add), only = sinks.length === 1 ? sinks[0]! : null;
  const scatterers = eachScatterer(share, scene, focus, seed + 11, perCell, ground, walls,
    only ?? ((...of) => { for (const add of sinks) add(...of); }));
  return { images: pictures.map(picture => picture.reached()), scatterers };
}

/** The last picture's receiver noise, up to 16 MB: the next of the same scene has the same, and drawing it takes most of the time a finished picture needs. */
let noise: { readonly seed: number; readonly values: Float64Array } | null = null;
const MOST_NOISE = 2 ** 21;

/** `gaussianSource`, for `count` values. */
function keptNoise(seed: number, count: number): () => number {
  if (count > MOST_NOISE) return gaussianSource(seed);
  if (noise?.seed !== seed || noise.values.length < count) {
    const draw = gaussianSource(seed), values = new Float64Array(count);
    for (let index = 0; index < count; index += 1) values[index] = draw();
    noise = { seed, values };
  }
  const { values } = noise;
  let at = 0;
  return () => values[at++]!;
}

/** The image of a collection from all the shares of its scatterers. A single share's arrays become the image's. */
export function sarFromShares(scene: SyntheticScene, options: SarCollectionOptions, shares: readonly SarShare[]): SarImage {
  const { combine, seed, lambda, models, pixelM, side, half, responseAreas } = sarPlan(scene, options);
  const sums = models.map((_, pair) => {
    const first = shares[0]!.images[pair]!.data;
    if (shares.length === 1 && first.length === side * side * 2) return first;
    const sum = new Float32Array(side * side * 2);
    for (const { images } of shares) { const { row, data } = images[pair]!, from = row * side * 2; for (let index = 0; index < data.length; index += 1) sum[from + index]! += data[index]!; }
    return sum;
  });

  const gaussian = keptNoise(seed + 23, models.length * side * side * 2);
  const pairImages: Float32Array[] = [];
  const complexImages: Float32Array[] = [];
  for (const [pair, model] of models.entries()) {
    const image = sums[pair]!, responseArea = responseAreas[pair]!;
    addCarrier(image, side, pixelM, half, model.kc);
    // Receiver noise at the pair's NESZ (in image power units: NESZ × response area).
    if (options.thermalNoise ?? true) {
      const noiseSigma = Math.sqrt(model.neszLinear * responseArea / 2);
      for (let index = 0; index < image.length; index += 1) image[index]! += noiseSigma * gaussian();
    }
    const intensity = new Float32Array(side * side);
    for (let index = 0; index < side * side; index += 1) intensity[index] = (image[index * 2]! ** 2 + image[index * 2 + 1]! ** 2) / responseArea;
    pairImages.push(intensity);
    // Scale the complex image so its power is also in sigma-nought units, for the coherent sum.
    const scale = 1 / Math.sqrt(responseArea);
    for (let index = 0; index < image.length; index += 1) image[index]! *= scale;
    complexImages.push(image);
  }

  const sigma0 = new Float32Array(side * side);
  if (combine === "incoherent" || models.length === 1) {
    for (const image of pairImages) for (let index = 0; index < sigma0.length; index += 1) sigma0[index]! += image[index]! / pairImages.length;
  } else {
    for (let index = 0; index < sigma0.length; index += 1) {
      let re = 0, im = 0;
      for (const image of complexImages) { re += image[index * 2]!; im += image[index * 2 + 1]!; }
      sigma0[index] = (re * re + im * im) / complexImages.length;
    }
  }
  return { width: side, height: side, pixelM, sigma0, pairImages, pairs: models.map(model => model.geometry), combine, wavelengthM: lambda, scatterers: shares.reduce((sum, item) => sum + item.scatterers, 0) };
}

/** Simulates a (multi)static SAR collection of a scene. */
export function simulateSar(scene: SyntheticScene, options: SarCollectionOptions): SarImage { return sarFromShares(scene, options, [sarShare(scene, options)]); }

/** Grey display bytes for a sigma-nought image over a dB window. */
export function sarToRgba(sigma0: Float32Array, width: number, height: number, minDb = -25, maxDb = 5): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const db = 10 * Math.log10(Math.max(1e-12, sigma0[index]!));
    const value = Math.round(255 * Math.max(0, Math.min(1, (db - minDb) / (maxDb - minDb))));
    out[index * 4] = value; out[index * 4 + 1] = value; out[index * 4 + 2] = value; out[index * 4 + 3] = 255;
  }
  return out;
}

/** A SAR collection from a mission: the transmitter and receivers by satellite or station id. */
export function sarCollectionFromMission(mission: Mission, transmitterId: string, receiverIds: readonly string[], timeUnixS: number, systems: { transmitter?: Partial<SarTransmitter>; receiver?: Partial<SarReceiver> } = {}): Pick<SarCollectionOptions, "timeUnixS" | "transmitter" | "transmitterSystem" | "receivers"> {
  const transmitter = missionPlatform(mission, transmitterId);
  if (transmitter.kind !== "satellite") throw new RangeError("The SAR transmitter must be a satellite");
  const ids = receiverIds.length > 0 ? receiverIds : [transmitterId];
  return {
    timeUnixS, transmitter, transmitterSystem: systems.transmitter ?? {},
    receivers: ids.map(id => id === transmitterId
      ? { track: transmitter, system: { antennaAreaM2: systems.transmitter?.antennaAreaM2 ?? DEFAULT_SAR_TRANSMITTER.antennaAreaM2, antennaEfficiency: systems.transmitter?.antennaEfficiency ?? DEFAULT_SAR_TRANSMITTER.antennaEfficiency, ...systems.receiver } }
      : { track: missionPlatform(mission, id), system: systems.receiver ?? {} }),
  };
}
