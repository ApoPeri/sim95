import { convolveBand } from "./blur.ts";
import { ASTRONOMICAL_UNIT_M } from "../environment/sun.ts";
import type { Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import {
  directionFromElevationAzimuth, ecefToLocal, elevationAzimuth, illuminatorsAt, localFrame, missionPlatform, normalize3,
  HEIGHT_BLOCK_CELLS, naturalGround, shadowTracer, stepsInBlock, surfaceBlockMax, surfaceNormals,
} from "./geometry.ts";
import { waterField } from "./ocean.ts";
import type { GroundElevation } from "./ground-map.ts";
import { fbm, inMiddle, lattice, MATERIAL, MATERIAL_PROPERTIES, MATERIAL_NAMES, type SceneObject, seededRandom, type SyntheticScene } from "./scene.ts";

/**
 * Synthetic optical (visible, RGB) imagery of a scene.
 *
 * The at-sensor radiance per band is
 *
 *   L = T_view · L_ground + L_path
 *   L_ground = ρ/π · (E_beam · cos i · unshadowed · cloud + E_sky · skyView) + specular + emitted
 *
 * with the Sun's beam attenuated by Rayleigh and aerosol extinction along the Kasten–Young air
 * mass, diffuse sky light from the scattered part, single-scattering path radiance (Rayleigh
 * and Henyey–Greenstein aerosol phase functions), and twilight continued below the horizon as
 * an exponential fall of sky brightness. Shadows are cast by ray-marching the surface model
 * toward the Sun (and the Moon at night); the view ray is marched the same way, so tall
 * objects lean away from the sensor (relief displacement) and hide what is behind them.
 * Water and metal carry a microfacet specular lobe, which gives sun glint. Water is a wind sea
 * with ship wakes and foam (ocean.ts): the waves the grid resolves tilt the surface, and the
 * rest of the Cox–Munk slope variance spreads the glint. Moonlight follows
 * the Krisciunas–Schaefer phase law, and lit cells (streets, ships, windows) emit their own
 * radiance; that light spills onto the walls and trees beside it, a little comes back from the
 * sky, and lit windows show in the walls the sensor sees. With the Sun down bright lamps also get
 * the soft aureole that haze and optics put around them.
 *
 * The sensor is a pushbroom/frame camera: instantaneous field of view sets the ground sample
 * distance, a Gaussian point-spread function stands in for diffraction and detector
 * blur, and shot noise, read noise and quantisation give the signal-to-noise a dim scene
 * really has. "fixed" exposure keeps daytime settings (a low Sun makes a dark image); "auto"
 * raises the gain up to a limit, trading a brighter picture for noise.
 *
 * By default the picture is laid out on the ground, north up. With a `frame` it is what the
 * camera itself sees: the image plane stands square to the line of sight with up away from the
 * sensor, so a low pass foreshortens the ground and shows buildings standing, by their walls.
 * Walls take the heading of their building and have windows, glass and light off the street.
 *
 * The view and illumination rays are parallel across the patch (a sensor hundreds of km
 * away), and multiple scattering, adjacency, terrain-reflected light and atmospheric
 * refraction are left out.
 */

export interface OpticalSensor {
  /** Instantaneous field of view of one detector, rad. GSD ≈ range × IFOV. */
  readonly ifovRad: number;
  /** Aperture diameter for the diffraction blur, m. */
  readonly apertureDiameterM: number;
  /** Quantisation, bits per sample. */
  readonly bits: number;
  readonly fullWellElectrons: number;
  readonly readNoiseElectrons: number;
  /** "fixed" keeps the daytime gain; "auto" scales it to the scene up to maxExposureGain. */
  readonly exposure: "fixed" | "auto";
  /** Most extra gain (longer integration / more TDI stages) auto exposure may use. */
  readonly maxExposureGain: number;
}

export interface OpticalAtmosphere {
  /** Meteorological visibility, km: 5 hazy, 23 clear, 50+ very clear. */
  readonly visibilityKm: number;
  /** Fraction of the sky covered by cloud, 0–1. */
  readonly cloudCover: number;
  readonly cloudHeightM: number;
  /** Wind speed at 10 m, which roughens water (Cox–Munk) and spreads sun glint. */
  readonly windSpeedMS: number;
  /** Direction the wind blows from, clockwise from north. */
  readonly windFromRad?: number;
  /** Open water upwind, m; the default depends on the kind of scene. */
  readonly fetchM?: number;
}

export const DEFAULT_OPTICAL_SENSOR: OpticalSensor = {
  ifovRad: 3e-6, apertureDiameterM: 0.35, bits: 12, fullWellElectrons: 40000, readNoiseElectrons: 25, exposure: "fixed", maxExposureGain: 64,
};

export const DEFAULT_ATMOSPHERE: OpticalAtmosphere = { visibilityKm: 23, cloudCover: 0, cloudHeightM: 1500, windSpeedMS: 5 };

export interface OpticalIllumination {
  /** Local east-north-up unit vector toward the Sun. */
  readonly sunLocal: Vector3;
  readonly sunDistanceM?: number;
  /** Local unit vector toward the Moon, or null to leave moonlight out. */
  readonly moonLocal?: Vector3 | null;
  readonly moonPhaseAngleRad?: number;
}

export interface OpticalRenderOptions {
  /** Sensor position in the scene's local east-north-up frame, m. */
  readonly sensorLocalM: Vector3;
  readonly illumination: OpticalIllumination;
  readonly sensor?: Partial<OpticalSensor>;
  readonly atmosphere?: Partial<OpticalAtmosphere>;
  readonly shadows?: boolean;
  readonly seed?: number;
  /** Detector noise alone, so a clip's frames differ in grain and nothing else. Default: seed. */
  readonly noiseSeed?: number;
  /** Seconds, for the phase of the waves. */
  readonly waterTimeS?: number;
  /** Largest output image side, pixels. */
  readonly maxPixels?: number;
  /** Pictures the scene as the camera sees it, this wide and high square to the line of sight, instead of laid out on the ground. See sceneSideFor. */
  readonly frame?: OpticalFrame;
  /** Cells along each edge of the scene that a picture laid out on the ground leaves out: ground that only leans into it. See sceneSideOver. */
  readonly marginCells?: number;
}

/** Size of a picture taken in the camera's own plane, m. */
export interface OpticalFrame { readonly widthM: number; readonly heightM: number }

export type LightingRegime = "day" | "low sun" | "civil twilight" | "nautical twilight" | "astronomical twilight" | "night";

export interface OpticalImage {
  readonly width: number;
  readonly height: number;
  /** Output pixel size, m: on the ground, where row 0 is the north edge and column 0 the west edge; or with a frame, square to the line of sight, where row 0 is the far edge. */
  readonly pixelM: number;
  readonly bits: number;
  /** Digital numbers, r, g, b interleaved. */
  readonly dn: Uint16Array;
  /** Noise-free at-sensor radiance, W m⁻² sr⁻¹ µm⁻¹, r, g, b interleaved. */
  readonly radiance: Float32Array;
  readonly lighting: LightingRegime;
  /** At-sensor radiance of a white surface in this light (level ground, or the mix of ground and walls a frame sees) per band, relative to green: what to divide by for neutral greys. */
  readonly whiteBalance: readonly [number, number, number];
  /** The air's own light in the picture, digital numbers a band: a display takes off no more than that as haze. */
  readonly mostHaze: readonly [number, number, number];
  readonly geometry: {
    readonly rangeM: number;
    readonly viewZenithRad: number;
    readonly viewAzimuthRad: number;
    readonly sunElevationRad: number;
    readonly sunAzimuthRad: number;
    readonly moonElevationRad: number | null;
    readonly moonIlluminatedFraction: number | null;
    /** Sun–target–sensor angle. */
    readonly phaseAngleRad: number;
    /** Angle between the sensor and the mirror reflection of the Sun off level water. */
    readonly glintAngleRad: number;
    /** Range × IFOV over √cos(view zenith): the geometric-mean ground sample distance. */
    readonly gsdM: number;
    /** True when the GSD is finer than the scene's own cells, so detail is scene-limited. */
    readonly sceneLimited: boolean;
    /** Shadow length of a 10 m object on level ground, m (Infinity with the Sun down). */
    readonly shadowLengthPer10mM: number;
    /** Apparent lean of the top of a 10 m object away from the sensor, m. */
    readonly reliefDisplacementPer10mM: number;
  };
  readonly radiometry: {
    /** Gain applied relative to the fixed daytime setting. */
    readonly exposureGain: number;
    readonly meanSignalElectrons: number;
    readonly snr: number;
    readonly saturatedFraction: number;
    /** Share of the mean green radiance that is atmospheric path radiance (haze). */
    readonly pathRadianceFraction: number;
    /** Direct-beam and diffuse irradiance on level ground in the green band, W m⁻² µm⁻¹. */
    readonly beamIrradiance: number;
    readonly diffuseIrradiance: number;
  };
}

// Band centres (µm) and mean exo-atmospheric solar irradiance at 1 AU (W m⁻² µm⁻¹).
const BAND_UM = [0.66, 0.56, 0.48] as const;
const SOLAR_E0 = [1530, 1830, 1980] as const;
/** Red, green and blue band centres, µm (shared with the NEI renderer). */
export const OPTICAL_BAND_CENTRES_UM = BAND_UM;
/** Mean exo-atmospheric solar irradiance in each band at 1 AU, W m⁻² µm⁻¹. */
export const SOLAR_BAND_IRRADIANCE_1AU = SOLAR_E0;
export const AEROSOL_SINGLE_SCATTER_ALBEDO = 0.9;
export const AEROSOL_ASYMMETRY = 0.7;
// Full-moon to Sun irradiance ratio at the top of the atmosphere (≈0.27 lx vs 1.3×10⁵ lx).
export const FULL_MOON_RATIO = 2.1e-6;
// Starlight and airglow on a moonless night (~1 mlx), as a fraction of sunlight.
export const NIGHT_SKY_RATIO = 8e-9;
// Sky brightness falls about 0.35 decades per degree of solar depression in twilight.
export const TWILIGHT_DECADES_PER_DEG = 0.35;
export const TWILIGHT_REFERENCE_DEG = 1;
const DEG = Math.PI / 180;

/** Kasten–Young relative optical air mass for an elevation angle (finite at the horizon). */
export function airMass(elevationRad: number): number {
  const zenithDeg = 90 - Math.max(0, elevationRad) / DEG;
  return 1 / (Math.cos(zenithDeg * DEG) + 0.50572 * (96.07995 - zenithDeg) ** -1.6364);
}

/** Rayleigh and aerosol optical depth per band for a visibility. */
export function opticalDepths(visibilityKm: number): { rayleigh: number[]; aerosol: number[] } {
  positive(visibilityKm, "visibilityKm");
  // Koschmieder extinction 3.912/V km⁻¹ over a 1.2 km aerosol scale height, Ångström exponent 1.3.
  const aerosol550 = 3.912 / visibilityKm * 1.2;
  return {
    rayleigh: BAND_UM.map(lambda => 0.0088 * lambda ** -4.05),
    aerosol: BAND_UM.map(lambda => aerosol550 * (lambda / 0.55) ** -1.3),
  };
}

export function lightingRegime(sunElevationRad: number): LightingRegime {
  const deg = sunElevationRad / DEG;
  if (deg >= 15) return "day";
  if (deg >= 0) return "low sun";
  if (deg >= -6) return "civil twilight";
  if (deg >= -12) return "nautical twilight";
  if (deg >= -18) return "astronomical twilight";
  return "night";
}

/** Krisciunas–Schaefer lunar phase law, relative to full moon. */
export function moonPhaseFactor(phaseAngleRad: number): number {
  const alpha = Math.abs(phaseAngleRad) / DEG;
  return 10 ** (-0.4 * (0.026 * alpha + 4e-9 * alpha ** 4));
}

function henyeyGreenstein(cosTheta: number, g: number): number {
  return (1 - g * g) / (1 + g * g - 2 * g * cosTheta) ** 1.5;
}

export interface Atmospherics {
  /** Beam irradiance normal to the Sun at the ground, per band. */
  readonly sunBeam: number[];
  /** Diffuse sky irradiance on level ground, per band. */
  readonly sky: number[];
  readonly moonBeam: number[];
  /** Path radiance per band. */
  readonly path: number[];
  /** View-path transmittance per band. */
  readonly viewTransmittance: number[];
  /** Radiance of a lit cloud top per band. */
  readonly cloudRadiance: number[];
}

function atmospherics(sun: Vector3, view: Vector3, moon: Vector3 | null, moonPhaseAngleRad: number, sunDistanceM: number, visibilityKm: number): Atmospherics {
  const { rayleigh, aerosol } = opticalDepths(visibilityKm);
  const scale = (ASTRONOMICAL_UNIT_M / sunDistanceM) ** 2;
  const sunElevation = Math.asin(Math.max(-1, Math.min(1, sun[2])));
  const sunDeg = sunElevation / DEG;
  const viewMass = airMass(Math.asin(view[2]));
  const twilight = sunDeg < TWILIGHT_REFERENCE_DEG ? 10 ** (TWILIGHT_DECADES_PER_DEG * (sunDeg - TWILIGHT_REFERENCE_DEG)) : 1;
  const effectiveElevation = Math.max(sunElevation, TWILIGHT_REFERENCE_DEG * DEG);
  const sunMass = airMass(effectiveElevation);
  const mu = Math.sin(effectiveElevation);
  const cosScatter = -(sun[0] * view[0] + sun[1] * view[1] + sun[2] * view[2]);
  const rayleighPhase = 0.75 * (1 + cosScatter * cosScatter);
  const aerosolPhase = henyeyGreenstein(cosScatter, AEROSOL_ASYMMETRY);
  const moonUp = moon !== null && moon[2] > 0;
  const moonMass = moonUp ? airMass(Math.asin(moon![2])) : 0;
  const moonScale = moonUp ? FULL_MOON_RATIO * moonPhaseFactor(moonPhaseAngleRad) : 0;
  const out: Atmospherics = { sunBeam: [], sky: [], moonBeam: [], path: [], viewTransmittance: [], cloudRadiance: [] };
  for (let band = 0; band < 3; band += 1) {
    const e0 = SOLAR_E0[band]! * scale;
    const tauR = rayleigh[band]!, tauA = aerosol[band]!;
    const tau = tauR + tauA;
    const scattering = tauR + AEROSOL_SINGLE_SCATTER_ALBEDO * tauA;
    const downward = (0.5 * tauR + AEROSOL_SINGLE_SCATTER_ALBEDO * tauA * (1 + AEROSOL_ASYMMETRY) / 2) / scattering;
    const beam = sunElevation > 0 ? e0 * Math.exp(-tau * airMass(sunElevation)) : 0;
    // Scattered light reaching the ground is itself attenuated on a long slant path; the damping
    // keeps a low Sun's sky from outshining its beam (no change with the Sun overhead). Below some 9°
    // light scattered more than once fills in, and it falls off more slowly: a sunset still lights the ground.
    const slantPath = 0.5 * tau * (sunMass - 1), skyDay = e0 * mu * (1 - Math.exp(-scattering * sunMass)) * downward * Math.max(Math.exp(-slantPath), 0.6 / (1 + slantPath));
    const phaseAlbedo = (tauR * rayleighPhase + AEROSOL_SINGLE_SCATTER_ALBEDO * tauA * aerosolPhase) / tau;
    const pathDay = e0 * phaseAlbedo / (4 * Math.PI) * (1 / sunMass) / (1 / sunMass + 1 / viewMass) * (1 - Math.exp(-tau * (sunMass + viewMass)));
    const moonBeam = moonUp ? e0 * moonScale * Math.exp(-tau * moonMass) : 0;
    const nightSky = e0 * NIGHT_SKY_RATIO + (moonUp ? moonBeam * moon![2] * 0.12 : 0);
    out.sunBeam.push(beam);
    out.sky.push(skyDay * twilight + nightSky);
    out.moonBeam.push(moonBeam);
    out.path.push(pathDay * twilight + nightSky * 0.05);
    out.viewTransmittance.push(Math.exp(-tau * viewMass));
    out.cloudRadiance.push(0.75 / Math.PI * (e0 * Math.max(0, sun[2]) * Math.exp(-0.3 * tau * sunMass) + 2 * skyDay * twilight + moonBeam * Math.max(0, moonUp ? moon![2] : 0) + nightSky));
  }
  return out;
}

const skyViewCache = new WeakMap<SyntheticScene, Float32Array>();
const SKY_DIRECTIONS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]] as const;
const SKY_REACH_M = 40;

/** Values not worked out yet are −1. */
function skyViewStore(scene: SyntheticScene): Float32Array {
  let store = skyViewCache.get(scene);
  if (!store) { store = new Float32Array(scene.cells * scene.cells).fill(-1); skyViewCache.set(scene, store); }
  return store;
}

function skyViewAt(scene: SyntheticScene, store: Float32Array, index: number): number {
  const known = store[index]!;
  if (known >= 0) return known;
  const n = scene.cells, h = scene.surfaceM, cell = scene.cellM;
  const reachCells = Math.max(2, Math.round(SKY_REACH_M / cell)), stride = Math.max(1, Math.round(reachCells / 12));
  const ix = index % n, iy = (index - ix) / n, h0 = h[index]!;
  let sum = 0;
  for (let d = 0; d < 8; d += 1) {
    const dx = SKY_DIRECTIONS[d]![0], dy = SKY_DIRECTIONS[d]![1];
    const stepLength = (dx !== 0 && dy !== 0 ? Math.SQRT2 : 1) * cell;
    let maxTan = 0;
    for (let k = stride; k <= reachCells; k += stride) {
      const x = ix + dx * k, y = iy + dy * k;
      if (x < 0 || y < 0 || x >= n || y >= n) break;
      const tan = (h[y * n + x]! - h0) / (k * stepLength);
      if (tan > maxTan) maxTan = tan;
    }
    sum += 1 / (1 + maxTan * maxTan); // cos² of the horizon elevation
  }
  store[index] = sum / 8;
  // As it is kept, so that the first to ask gets the same as the next.
  return store[index]!;
}

/** Fraction of the sky hemisphere each cell sees past its local horizon (1 on open level ground). */
export function skyViewFactor(scene: SyntheticScene): Float32Array {
  const store = skyViewStore(scene);
  for (let index = 0; index < store.length; index += 1) skyViewAt(scene, store, index);
  return store;
}

interface LampGlow { readonly side: number; readonly blockM: number; /** Lamp radiance averaged over ~20 m, three bands. */ readonly near: Float32Array; /** The scene's mean. */ readonly mean: readonly number[] }
const glowCache = new WeakMap<SyntheticScene, LampGlow>();

/** The scene's lamps, smoothed: how much of their light reaches what stands near them. */
function lampGlow(scene: SyntheticScene): LampGlow {
  const known = glowCache.get(scene);
  if (known) return known;
  const n = scene.cells, block = Math.max(1, Math.round(5 / scene.cellM)), side = Math.ceil(n / block), near = new Float32Array(side * side * 3), counts = new Uint32Array(side * side), mean = [0, 0, 0];
  for (let iy = 0; iy < n; iy += 1) for (let ix = 0; ix < n; ix += 1) {
    const to = Math.floor(iy / block) * side + Math.floor(ix / block), from = (iy * n + ix) * 3;
    counts[to]! += 1;
    for (let band = 0; band < 3; band += 1) near[to * 3 + band]! += scene.lights[from + band]!;
  }
  for (let index = 0; index < side * side; index += 1) for (let band = 0; band < 3; band += 1) mean[band]! += (near[index * 3 + band]! /= counts[index]!) / (side * side);
  const blockM = block * scene.cellM;
  for (let band = 0; band < 3; band += 1) gaussianBlur(near, side, side, 11 / blockM, band);
  const glow = { side, blockM, near, mean };
  glowCache.set(scene, glow);
  return glow;
}

export const FLOOR_M = 3.3, BAY_M = 3.2;
/** Colours of lit rooms: warm homes, neutral and cool offices. */
export const ROOM_LIGHT: readonly (readonly [number, number, number])[] = [[1, 0.6, 0.27], [1, 0.72, 0.42], [1, 0.88, 0.68], [0.75, 0.9, 1]];
const room = [0, 0, 0];

/** Light from the windows at a point of a wall, into `room`: floors and bays, some of them lit. */
function windowLight(alongM: number, heightM: number, face: number, share: number, cellM: number, seed: number): void {
  room[0] = room[1] = room[2] = 0;
  if (heightM < 0) return;
  const storey = Math.floor(heightM / FLOOR_M), bay = Math.floor(alongM / BAY_M), up = heightM / FLOOR_M - storey, pick = lattice(bay, storey * 8 + face, seed + 90);
  // Whole floors of an office stay lit; shops light the street.
  const floorLit = lattice(storey * 8 + face, Math.floor(alongM / 45), seed + 91) < 0.06 * Math.min(1, share * 3), lit = storey === 0 ? Math.min(0.55, share * 1.6) : floorLit ? 0.9 : share;
  if (pick >= lit) return;
  // Glass is the middle of each storey. Coarse cells see the average of glass and wall.
  const glass = cellM > 1.6 ? 0.55 : up > 0.22 && up < 0.85 ? 0.95 : 0.12;
  const colour = ROOM_LIGHT[Math.floor(lattice(bay >> 1, storey * 8 + face, seed + 92) * ROOM_LIGHT.length)]!, strength = (storey === 0 ? 0.018 : 0.016) * (0.12 + 1.3 * lattice(bay, storey * 8 + face, seed + 93) ** 2.5) * glass;
  for (let band = 0; band < 3; band += 1) room[band] = strength * colour[band]!;
}

export function cloudThreshold(cover: number, seed: number): number {
  if (cover <= 0) return Infinity;
  if (cover >= 1) return -Infinity;
  const random = seededRandom(seed);
  const samples = Array.from({ length: 1500 }, () => fbm(random() * 40000, random() * 40000, 900, seed, 5)).sort((a, b) => a - b);
  return samples[Math.min(samples.length - 1, Math.floor((1 - cover) * samples.length))]!;
}

function cloudDensity(eastM: number, northM: number, threshold: number, seed: number): number {
  if (threshold === Infinity) return 0;
  if (threshold === -Infinity) return 1;
  const value = fbm(eastM, northM, 900, seed, 5);
  const t = Math.max(0, Math.min(1, (value - threshold) / 0.08));
  return t * t * (3 - 2 * t);
}

function gaussianBlur(data: Float32Array, width: number, height: number, sigmaPx: number, band: number): void {
  const kernel = gaussianKernel(sigmaPx);
  if (kernel) convolveBand(data, width, height, band, kernel);
}

/** Weights that sum to one; null for a blur too small to see. */
function gaussianKernel(sigmaPx: number): Float32Array | null {
  if (sigmaPx < 0.2) return null;
  const radius = Math.ceil(sigmaPx * 3);
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k += 1) { kernel[k + radius] = Math.exp(-k * k / (2 * sigmaPx * sigmaPx)); sum += kernel[k + radius]!; }
  for (let k = 0; k < kernel.length; k += 1) kernel[k]! /= sum;
  return kernel;
}

/** Normal draws from a seed. `skip` leaves out so many of the first ones, at no cost. */
export function gaussianSource(seed: number, skip = 0): () => number {
  const random = seededRandom(seed, skip - skip % 2);
  let spare: number | null = null;
  const draw = (): number => {
    if (spare !== null) { const value = spare; spare = null; return value; }
    const u = Math.max(1e-12, random()), v = random();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  if (skip % 2 === 1) draw();
  return draw;
}

let gaussianDraws: Float32Array | null = null;

/** 65,536 normal draws to pick from: image noise needs millions, and Box–Muller for each is slow. */
function gaussianTable(): Float32Array {
  if (!gaussianDraws) { const source = gaussianSource(12345); gaussianDraws = Float32Array.from({ length: 65536 }, source); }
  return gaussianDraws;
}

function validateSensor(sensor: OpticalSensor): void {
  inRange(sensor.ifovRad, 1e-8, 1e-3, "ifovRad");
  inRange(sensor.apertureDiameterM, 0.01, 50, "apertureDiameterM");
  if (!Number.isInteger(sensor.bits) || sensor.bits < 8 || sensor.bits > 16) throw new RangeError("bits must be an integer from 8 to 16");
  positive(sensor.fullWellElectrons, "fullWellElectrons");
  inRange(sensor.readNoiseElectrons, 0, 1e4, "readNoiseElectrons");
  if (sensor.exposure !== "fixed" && sensor.exposure !== "auto") throw new RangeError("exposure must be fixed or auto");
  inRange(sensor.maxExposureGain, 1, 1e6, "maxExposureGain");
}

/** What the sensor half of a render needs to know about a scene. */
export type OpticalPatch = Pick<SyntheticScene, "seed" | "cells" | "cellM" | "sizeM">;

/** The samples of the scene a picture is made from. */
export interface OpticalRaster { readonly columns: number; readonly rows: number; readonly stepM: number }
const MOST_SAMPLES = 1400;

/** The grid `renderOpticalRows` fills, row by row from the bottom: the scene's own cells, or the image plane of a frame. */
export function opticalRaster(patch: OpticalPatch, options: OpticalRenderOptions): OpticalRaster {
  const { frame } = options;
  if (!frame) {
    const cells = patch.cells - 2 * (options.marginCells ?? 0);
    if (!Number.isInteger(cells) || cells < 1 || cells > patch.cells) throw new RangeError("marginCells must leave some of the scene");
    return { columns: cells, rows: cells, stepM: patch.cellM };
  }
  positive(frame.widthM, "frame.widthM"); positive(frame.heightM, "frame.heightM");
  const pixelM = Math.hypot(...options.sensorLocalM) * (options.sensor?.ifovRad ?? DEFAULT_OPTICAL_SENSOR.ifovRad);
  const across = Math.min(options.maxPixels ?? 1024, Math.max(16, Math.round(frame.widthM / pixelM)));
  const columns = Math.min(Math.max(MOST_SAMPLES, across), across * 2), stepM = frame.widthM / columns;
  return { columns, rows: Math.max(1, Math.round(frame.heightM / stepM)), stepM };
}

/** Where a point of the image plane, m right and up of its middle, lies on level ground, east and north. */
export function framedGround(sensorLocalM: Vector3, rightM: number, upM: number): [number, number] {
  const view = normalize3(sensorLocalM), level = Math.hypot(view[0], view[1]);
  const awayE = level > 1e-6 ? -view[0] / level : 0, awayN = level > 1e-6 ? -view[1] / level : 1, reach = upM / view[2];
  return [awayN * rightM + awayE * reach, -awayE * rightM + awayN * reach];
}

/** Side of the square scene a frame needs, m. */
export function sceneSideFor(sensorLocalM: Vector3, { widthM, heightM }: OpticalFrame): number {
  return 2.04 * Math.max(...[1, -1].flatMap(side => framedGround(sensorLocalM, side * widthM / 2, heightM / 2).map(Math.abs)));
}

/**
 * Side of the square scene a picture needs over hilly ground, m: a frame, or this wide laid out
 * on the ground. Its edges meet high ground nearer the sensor than level ground, and low ground
 * farther off. `elevation` should reach as far as the answer; past its edge the ground goes on level.
 */
export function sceneSideOver(sensorLocalM: Vector3, picture: OpticalFrame | number, { heightsM, side, spanM }: GroundElevation): number {
  const view = normalize3(sensorLocalM), leanE = view[0] / view[2], leanN = view[1] / view[2], lean = Math.hypot(leanE, leanN), postM = spanM / (side - 1);
  const place = (m: number) => Math.min(side - 1, Math.max(0, Math.round((m + spanM / 2) / postM))), heightAt = (e: number, n: number) => heightsM[place(n) * side + place(e)]!;
  const { widthM, heightM } = typeof picture === "number" ? { widthM: picture, heightM: picture } : picture;
  let highM = -Infinity, lowM = Infinity, sum = 0, count = 0, reachM = 0;
  heightsM.forEach((height, k) => {
    highM = Math.max(highM, height); lowM = Math.min(lowM, height);
    if (inMiddle(k % side, side) && inMiddle(Math.floor(k / side), side)) { sum += height; count += 1; }
  });
  const aimedM = sum / count, stepM = Math.max(0.5, postM / 2 / Math.max(lean, 1e-6));
  for (let k = 0; k < 4 * EDGE_RAYS; k += 1) {
    const along = (k % EDGE_RAYS + 0.5) / EDGE_RAYS - 0.5, edge = k < 2 * EDGE_RAYS ? 0.5 : -0.5, [right, up] = Math.floor(k / EDGE_RAYS) % 2 === 0 ? [along * widthM, edge * heightM] : [edge * widthM, along * heightM];
    const [east, north] = typeof picture === "number" ? [right, up] : framedGround(sensorLocalM, right, up);
    for (let z = highM; ; z -= stepM) {
      const e = east + (z - aimedM) * leanE, n = north + (z - aimedM) * leanN;
      if (z > lowM && heightAt(e, n) < z) continue;
      reachM = Math.max(reachM, Math.abs(e), Math.abs(n));
      break;
    }
  }
  return 2 * reachM;
}
const EDGE_RAYS = 48;

// --- Walls by day ------------------------------------------------------------------------------

export const WALL_COLOURS: readonly (readonly [number, number, number])[] = [
  [0.4, 0.37, 0.31], [0.31, 0.3, 0.285], [0.2, 0.115, 0.08], [0.33, 0.27, 0.2], [0.46, 0.45, 0.425], [0.15, 0.14, 0.13], [0.26, 0.19, 0.14], [0.36, 0.35, 0.34],
];
export const GLASS = [0.025, 0.034, 0.04] as const;
/** A wall point's reflectance and the share of it that is glass. */
const face = { rgb: [0, 0, 0], glass: 0 };

/** Share of [t − wide/2, t + wide/2] covered by a pulse filling the first `share` of every unit. */
function pulse(t: number, share: number, wide: number): number {
  const w = Math.max(1e-3, wide), sum = (x: number) => Math.floor(x) * share + Math.min(x - Math.floor(x), share);
  return Math.max(0, Math.min(1, (sum(t + w / 2) - sum(t - w / 2)) / w));
}

/** What is made up about a building's walls goes by this number, 16 bits. */
export const wallId = ({ key }: Pick<SceneObject, "key">): number => Math.floor((key ?? 0.5) * 65535);

/** Windows, floors and piers of a building's wall, averaged over a sample `alongStepM` by `upStepM`. */
function facade(object: SceneObject, alongM: number, upM: number, alongStepM: number, upStepM: number, seed: number): void {
  const id = wallId(object), pick = (salt: number) => lattice(id, salt, seed + 95);
  const { heightM } = object, tall = heightM > 45, home = heightM < 12, style = pick(1);
  const colour = WALL_COLOURS[Math.floor(pick(2) * WALL_COLOURS.length)]!;
  const storeyM = home ? 2.9 : 3.4 + 0.7 * pick(3), bayM = home ? 3.6 : 2.6 + 2.6 * pick(4);
  let across: number, upright: number, spandrel = 1;
  if (object.kind === "warehouse") { across = 0; upright = 0; }
  else if (style < (tall ? 0.34 : 0.12)) { across = 0.9; upright = 0.78; spandrel = 0.45; } // curtain wall
  else if (style < (tall ? 0.5 : 0.3)) { across = 1; upright = 0.48; } // ribbon windows
  else if (style < (tall ? 0.68 : 0.36)) { across = 0.55; upright = 1; } // piers from street to roof
  else { across = home ? 0.32 : 0.46 + 0.14 * pick(5); upright = home ? 0.42 : 0.55; } // windows in masonry
  const streetM = home || object.kind === "warehouse" ? 0 : 4.6;
  let glass = across * upright === 0 ? 0 : pulse(alongM / bayM, across, alongStepM / bayM) * (upright >= 1 ? 0.9 : pulse((upM - streetM) / storeyM - 0.28, upright, upStepM / storeyM));
  // Shop fronts at the street, a blank band under the roof.
  if (upM < streetM) glass = 0.62 * pulse(alongM / (bayM * 2), 0.8, alongStepM / (bayM * 2));
  if (upM > heightM - 1.1) glass = 0;
  const stain = (0.86 + 0.28 * fbm(alongM, upM * 0.4, 14, seed + 96, 2)) * spandrel;
  face.glass = glass;
  for (let band = 0; band < 3; band += 1) face.rgb[band] = colour[band]! * stain * (1 - glass) + GLASS[band]! * glass;
}

const outward = { east: 0, north: 0, side: 0 };
/** Which way the wall at a cell faces, clockwise from north: across the edge of what stands higher than `z` about it, squared to its building. Null where there is no clear edge. */
export function wallHeading({ cells: n, surfaceM }: Pick<SyntheticScene, "cells" | "surfaceM">, index: number, z: number, headingRad: number | null): number | null {
  const x = index % n, y = (index - x) / n, reach = 4;
  let e = 0, north = 0;
  for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) {
    if (dx * dx + dy * dy > reach * reach + 1) continue;
    const px = x + dx, py = y + dy;
    if (px >= 0 && py >= 0 && px < n && py < n && surfaceM[py * n + px]! > z) { e -= dx; north -= dy; }
  }
  if (Math.hypot(e, north) < 2) return null;
  const angle = Math.atan2(e, north), quarter = Math.PI / 2;
  let to = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12);
  if (headingRad !== null) {
    const squared = headingRad + Math.round((angle - headingRad) / quarter) * quarter;
    if (Math.abs(angle - squared) < 0.56) to = squared;
  }
  return to;
}
/** Sets `outward` for the wall at a cell as the sensor sees it; false if it cannot tell. */
function wallFacing(scene: SyntheticScene, index: number, z: number, headingRad: number | null, view: Vector3): boolean {
  const heading = wallHeading(scene, index, z, headingRad), quarter = Math.PI / 2;
  if (heading === null) return false;
  let to = heading;
  const seen = (heading: number) => Math.sin(heading) * view[0] + Math.cos(heading) * view[1];
  // A sample cannot see the back of a wall: at a corner it is the one round it.
  if (seen(to) <= 0.12) { const left = seen(to - quarter), right = seen(to + quarter); to += left > right ? -quarter : quarter; }
  if (seen(to) <= 0.02) return false;
  const east = Math.sin(to), northward = Math.cos(to);
  outward.east = east; outward.north = northward; outward.side = ((Math.round(to / (Math.PI / 12)) % 24) + 24) % 24;
  return true;
}

/** The light, the air and the sensor of a render, before any ground. */
export function prepare(patch: OpticalPatch, options: OpticalRenderOptions) {
  const sensor: OpticalSensor = { ...DEFAULT_OPTICAL_SENSOR, ...options.sensor };
  const atmosphere: OpticalAtmosphere = { ...DEFAULT_ATMOSPHERE, ...options.atmosphere };
  validateSensor(sensor);
  positive(atmosphere.visibilityKm, "visibilityKm");
  inRange(atmosphere.cloudCover, 0, 1, "cloudCover");
  positive(atmosphere.cloudHeightM, "cloudHeightM");
  inRange(atmosphere.windSpeedMS, 0, 60, "windSpeedMS");
  for (const value of options.sensorLocalM) finite(value, "sensorLocalM");
  const view = normalize3(options.sensorLocalM);
  if (view[2] < Math.sin(5 * DEG)) throw new RangeError("The sensor is below 5° elevation from the scene; it cannot image it");
  const sun = normalize3(options.illumination.sunLocal);
  const moon = options.illumination.moonLocal ? normalize3(options.illumination.moonLocal) : null;
  const moonPhaseAngleRad = options.illumination.moonPhaseAngleRad ?? 0;
  return {
    sensor, atmosphere, view, sun, moon, moonPhaseAngleRad, rangeM: Math.hypot(...options.sensorLocalM), seed: options.seed ?? patch.seed,
    air: atmospherics(sun, view, moon, moonPhaseAngleRad, options.illumination.sunDistanceM ?? ASTRONOMICAL_UNIT_M, atmosphere.visibilityKm),
  };
}

/** Cox–Munk slope variance, less what the waves drawn already carry; the ripples on them keep more than half. */
export const unresolvedSlopeVariance = (windSpeedMS: number, resolved: number): number => { const all = 0.003 + 0.00512 * windSpeedMS; return Math.max(0.002, 0.6 * all, all - resolved); };
export const FOAM_REFLECTANCE = 0.42;
/** How much brighter the sky is about the Sun than away from it, for what water mirrors. */
export const SUNWARD_SKY = 2.5;
/** Mean reflectance of streets, yards and the walls opposite. */
export const STREET_REFLECTANCE = [0.2, 0.19, 0.17] as const;
/** Share of a town's light that haze sends back down on it. */
export const SKYGLOW = 0.16;

const normalsKept = new WeakMap<Float32Array, Float32Array>();
/** `surfaceNormals`, kept for a scene's next rows. */
function normalsOf(scene: SyntheticScene): Float32Array {
  let normals = normalsKept.get(scene.surfaceM);
  if (!normals) normalsKept.set(scene.surfaceM, normals = surfaceNormals(scene));
  return normals;
}

/**
 * At-sensor radiance (r, g, b interleaved) on the picture's raster (opticalRaster) for rows
 * `rowStart` up to `rowEnd`, counted from the south or the near edge. Rows are independent, so
 * bands can be rendered in parallel and joined for `finishOptical`.
 */
export function renderOpticalRows(scene: SyntheticScene, options: OpticalRenderOptions, rowStart = 0, rowEnd = opticalRaster(scene, options).rows): Float32Array {
  const framed = options.frame !== undefined, { columns, rows, stepM } = opticalRaster(scene, options);
  const { atmosphere, view, sun, moon, seed, air } = prepare(scene, options);
  const shadows = options.shadows ?? true;
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, surface = scene.surfaceM;
  const normals = normalsOf(scene), skyStore = skyViewStore(scene);
  const blocks = surfaceBlockMax(scene), blockSide = Math.ceil(n / HEIGHT_BLOCK_CELLS);
  const threshold = cloudThreshold(atmosphere.cloudCover, seed + 50);
  const never = () => false, sunBlocked = shadows ? shadowTracer(scene, sun) : never, moonBlocked = shadows && moon ? shadowTracer(scene, moon) : never;
  const cloudSeed = seed + 50, [anchorE, anchorN] = scene.anchorM ?? [0, 0];
  const water = waterField(scene, { windSpeedMS: atmosphere.windSpeedMS, windFromRad: atmosphere.windFromRad, fetchM: atmosphere.fetchM, timeS: options.waterTimeS });
  const waterSlopeVariance = unresolvedSlopeVariance(atmosphere.windSpeedMS, water?.resolvedSlopeVariance ?? 0);
  const moonLit = moon !== null && moon[2] > 0 && air.moonBeam[1]! > 0.02 * air.sky[1]!;

  // Lamplight matters once the Sun is about down.
  const glow = sun[2] < Math.sin(5 * DEG) ? lampGlow(scene) : null;

  // Ground radiance at scene resolution, from parallel view rays through each cell.
  const kx = view[0] / view[2], ky = view[1] / view[2];
  const horizontalPerMetre = Math.hypot(kx, ky);
  const reference = scene.meanTerrainM, margin = options.marginCells ?? 0;
  const dz = horizontalPerMetre > 1e-6 ? Math.min(cell * 0.5 / horizontalPerMetre, 1) : 0;
  // One step down the view ray, in cells.
  const stepX = -dz * kx / cell, stepY = -dz * ky / cell;
  const wallStepM = 1.5 * cell;
  const out = new Float32Array((rowEnd - rowStart) * columns * 3);
  const [rightE, rightN] = framedGround(options.sensorLocalM, stepM, 0), [upE, upN] = framedGround(options.sensorLocalM, 0, stepM);
  const upStepM = Math.min(stepM / Math.max(0.2, Math.sqrt(1 - view[2] ** 2)), 50);
  const skyMean = [0, 1, 2].map(band => air.sunBeam[band]! * Math.max(0, sun[2]) * 0.55 + air.sky[band]! * 0.7);
  const halfVector = normalize3([sun[0] + view[0], sun[1] + view[1], sun[2] + view[2]]);
  const viewHalf = Math.max(0, view[0] * halfVector[0] + view[1] * halfVector[1] + view[2] * halfVector[2]);
  const schlickSun = (1 - viewHalf) ** 5;
  const clamp = (value: number) => value < 0 ? 0 : value >= n ? n - 1 : Math.floor(value);

  for (let iy = rowStart; iy < rowEnd; iy += 1) {
    for (let ix = 0; ix < columns; ix += 1) {
      const right = ix + 0.5 - columns / 2, above = iy + 0.5 - rows / 2;
      const x = framed ? right * rightE + above * upE : (ix + margin + 0.5) * cell - half, y = framed ? right * rightN + above * upN : (iy + margin + 0.5) * cell - half;
      // March down the view ray from above the tallest object to the first surface hit.
      const under = framed ? clamp((y + half) / cell) * n + clamp((x + half) / cell) : (iy + margin) * n + ix + margin;
      let hitIndex = under, hitE = x, hitN = y, hitZ = surface[hitIndex]!;
      let wallEast = 0, wallNorth = 0;
      if (dz > 0) {
        const top = scene.maxSurfaceM + 0.01;
        const x0 = (framed ? (x + half) / cell : ix + margin + 0.5) + (top - reference) * kx / cell, y0 = (framed ? (y + half) / cell : iy + margin + 0.5) + (top - reference) * ky / cell;
        // A slanting ray may start far outside the scene, over ground with nothing on it.
        let first = 0;
        if (framed) {
          const enter = (from: number, step: number) => step > 0 ? -from / step : step < 0 ? (n - from) / step : 0;
          first = Math.max(0, Math.min(Math.floor(Math.max(enter(x0, stepX), enter(y0, stepY))), Math.floor((top - reference) / dz)));
        }
        for (let k = first; k < 100_000; ) {
          const z = top - k * dz, px = x0 + k * stepX, py = y0 + k * stepY;
          if (px >= 0 && py >= 0 && px < n && py < n) {
            // Skip air above everything in this block.
            const bx = Math.floor(px / HEIGHT_BLOCK_CELLS), by = Math.floor(py / HEIGHT_BLOCK_CELLS);
            const clear = Math.ceil((z - blocks[by * blockSide + bx]!) / dz);
            if (clear > 1) { k += Math.max(1, Math.min(clear, stepsInBlock(px, bx, stepX), stepsInBlock(py, by, stepY))); continue; }
          }
          const index = clamp(py) * n + clamp(px), height = framed && (px < 0 || py < 0 || px >= n || py >= n) ? scene.terrainM[index]! : surface[index]!;
          if (height >= z) {
            hitIndex = index; hitE = px * cell - half; hitN = py * cell - half; hitZ = height;
            if (k > 0) {
              const previousX = clamp(px - stepX), previousY = clamp(py - stepY), previousIndex = previousY * n + previousX;
              // Entered the cell through its side: a wall facing the sensor. Gentle terrain steps are not walls.
              if (index !== previousIndex && height > z + dz && height - surface[previousIndex]! > wallStepM && !naturalGround(scene, index)) {
                hitZ = z;
                const dxCells = previousX - index % n, dyCells = previousY - Math.floor(index / n);
                if (dxCells !== 0 && (dyCells === 0 || Math.abs(kx) >= Math.abs(ky))) wallEast = Math.sign(dxCells);
                else wallNorth = Math.sign(dyCells);
              }
            }
            break;
          }
          k += 1;
        }
      }
      const wall = wallEast !== 0 || wallNorth !== 0;
      const material = scene.material[hitIndex]!, isWater = material === MATERIAL.water && !wall;
      let nx: number, ny: number, nz: number, glass = 0, painted = false, alongM = 0, side = 0;
      const object = wall ? scene.objects[(scene.built?.[hitIndex] ?? 0) - 1] : undefined;
      if (wall && object && material !== MATERIAL.forest) {
        if (wallFacing(scene, hitIndex, hitZ, object.headingRad, view)) { nx = outward.east; ny = outward.north; side = outward.side; }
        else { nx = wallEast; ny = wallNorth; side = wallEast ? 26 + wallEast : 29 + wallNorth; }
        nz = 0;
        const upM = hitZ - scene.terrainM[hitIndex]!;
        alongM = (hitN + anchorN) * nx - (hitE + anchorE) * ny;
        painted = upM < object.heightM + 0.95;
        if (painted) {
          facade(object, alongM, upM, stepM / Math.max(0.25, Math.abs(nx * view[0] + ny * view[1]) / Math.max(1e-6, Math.hypot(view[0], view[1]))), upStepM, scene.seed);
          glass = face.glass;
        }
      } else if (wall) {
        // Foliage has no vertical faces: its sides catch some light from above.
        const lean = material === MATERIAL.forest ? 0.75 : 1;
        nx = wallEast * lean; ny = wallNorth * lean; nz = material === MATERIAL.forest ? 0.66 : 0;
      } else if (isWater && water) {
        const sE = water.slopeE[hitIndex]!, sN = water.slopeN[hitIndex]!, length = Math.sqrt(sE * sE + sN * sN + 1);
        nx = -sE / length; ny = -sN / length; nz = 1 / length;
      } else { nx = normals[hitIndex * 3]!; ny = normals[hitIndex * 3 + 1]!; nz = normals[hitIndex * 3 + 2]!; }
      const startE = hitE + nx * 0.3, startN = hitN + ny * 0.3;
      // A slope is stairs of flat cells: on one that climbs toward the light, start clear of the next stair.
      const stairs = !wall && naturalGround(scene, hitIndex), clearOf = (light: Vector3): number => stairs ? 0.3 + 0.75 * cell * Math.max(0, -(nx * light[0] + ny * light[1]) / (nz * Math.max(1e-6, Math.hypot(light[0], light[1])))) : 0.3;
      const cosIncidence = nx * sun[0] + ny * sun[1] + nz * sun[2];
      let sunLit = 0;
      if (sun[2] > 0 && cosIncidence > 0) {
        sunLit = shadows && sunBlocked(startE, startN, hitZ, clearOf(sun)) ? 0 : cosIncidence;
        if (sunLit > 0 && threshold !== Infinity) {
          const lift = (atmosphere.cloudHeightM - hitZ) / sun[2];
          sunLit *= 1 - 0.88 * cloudDensity(hitE + sun[0] * lift + anchorE, hitN + sun[1] * lift + anchorN, threshold, cloudSeed);
        }
      }
      let moonLight = 0;
      if (moonLit) {
        const cosMoon = nx * moon![0] + ny * moon![1] + nz * moon![2];
        if (cosMoon > 0) moonLight = shadows && moonBlocked(startE, startN, hitZ, clearOf(moon!)) ? 0 : cosMoon;
      }
      const skyView = wall ? object ? 0.26 + 0.24 * (1 - Math.exp(-Math.max(0, hitZ - scene.terrainM[hitIndex]!) / 14)) : 0.45 : skyViewAt(scene, skyStore, hitIndex);
      // Roofs and what stands on them are weathered, not polished.
      const specular = scene.built?.[hitIndex] ? null : MATERIAL_PROPERTIES[MATERIAL_NAMES[material]!].opticalSpecular;
      const foam = isWater && water ? water.foam[hitIndex]! : 0;
      let glint = 0, skyReflect = 0;
      if (specular) {
        const cosView = Math.max(0.05, nx * view[0] + ny * view[1] + nz * view[2]);
        const slopeVariance = isWater ? waterSlopeVariance * (water?.roughness[hitIndex] ?? 1) : specular.slopeVariance;
        const cosHalf = nx * halfVector[0] + ny * halfVector[1] + nz * halfVector[2];
        if (cosHalf > 0 && sunLit > 0) {
          const cos2 = cosHalf * cosHalf;
          const facets = (variance: number) => Math.exp(-(1 - cos2) / (cos2 * variance)) / (Math.PI * variance * cos2 * cos2);
          // Ripples are oftener steep than a bell curve has them.
          const distribution = isWater ? 0.75 * facets(slopeVariance) + 0.25 * facets(3 * slopeVariance) : facets(slopeVariance);
          glint = (specular.fresnel + (1 - specular.fresnel) * schlickSun) * distribution / (4 * cosView) * (1 - foam);
          // Cloud over the Sun dims the glint with the rest of the beam.
          glint *= Math.min(1, sunLit / cosIncidence);
        }
        skyReflect = (specular.fresnel + (1 - specular.fresnel) * (1 - cosView) ** 5) * (1 - foam);
        // A clear sky is about twice as bright near the horizon as overhead, and brighter still about the Sun, so wave faces differ.
        if (isWater) { const up = Math.max(0, Math.min(1, 2 * cosView * nz - view[2])), toSun = Math.max(0, 2 * cosView * (nx * sun[0] + ny * sun[1] + nz * sun[2]) - (view[0] * sun[0] + view[1] * sun[1] + view[2] * sun[2])); skyReflect *= (0.75 + 1.1 * (1 - up)) * (1 + SUNWARD_SKY * toSun ** 6); }
      }
      if (glass > 0) {
        // Panes mirror the low sky opposite, and now and then the Sun.
        const cosView = Math.max(0.05, nx * view[0] + ny * view[1] + nz * view[2]), cosHalf = nx * halfVector[0] + ny * halfVector[1] + nz * halfVector[2];
        skyReflect = glass * (0.07 + 0.93 * (1 - cosView) ** 5) * 1.3;
        if (cosHalf > 0 && sunLit > 0) {
          const cos2 = cosHalf * cosHalf, distribution = Math.exp(-(1 - cos2) / (cos2 * 0.006)) / (Math.PI * 0.006 * cos2 * cos2);
          glint = Math.min(1.5, glass * (0.05 + 0.95 * schlickSun) * distribution / (4 * cosView));
        }
      }
      let cloudOnView = 0;
      if (threshold !== Infinity) {
        const lift = atmosphere.cloudHeightM - hitZ;
        cloudOnView = cloudDensity(hitE + kx * lift + anchorE, hitN + ky * lift + anchorN, threshold, cloudSeed);
      }
      let spillAt = -1, spill = 0;
      if (glow) {
        const share = wall ? scene.windows?.[hitIndex] ?? 0 : 0, aboveM = hitZ - scene.terrainM[hitIndex]!;
        room[0] = room[1] = room[2] = 0;
        if (share > 0) windowLight(object ? alongM : wallEast ? hitN + anchorN : hitE + anchorE, aboveM, object ? side : wallEast ? 2 + wallEast : 5 + wallNorth, share, cell, scene.seed);
        spillAt = (Math.min(glow.side - 1, Math.max(0, Math.floor((hitN + half) / glow.blockM))) * glow.side + Math.min(glow.side - 1, Math.max(0, Math.floor((hitE + half) / glow.blockM)))) * 3;
        // Lamps light the lower storeys and the trees under them; roofs only get what comes back down.
        spill = Math.PI * (wall ? 0.9 : 0.3) * Math.exp(-Math.max(0, aboveM) / 11);
      }
      const shade = wall ? 0.85 : 1, target = ((iy - rowStart) * columns + ix) * 3;
      for (let band = 0; band < 3; band += 1) {
        const albedo = painted ? face.rgb[band]! : (scene.albedo[hitIndex * 3 + band]! * (1 - foam) + FOAM_REFLECTANCE * foam) * shade;
        // Walls also take light off the street and what stands opposite.
        const irradiance = air.sunBeam[band]! * sunLit + air.sky[band]! * skyView * (1 - 0.4 * cloudOnView) + air.moonBeam[band]! * moonLight + (object ? 0.5 * STREET_REFLECTANCE[band]! * skyMean[band]! : 0);
        let ground = albedo / Math.PI * irradiance + (wall ? scene.windows?.[hitIndex] ? 0 : 0.6 : 1) * scene.lights[hitIndex * 3 + band]!;
        if (glow) ground += albedo / Math.PI * (spill * glow.near[spillAt + band]! + SKYGLOW * Math.PI * glow.mean[band]! * skyView) + room[band]!;
        ground += glint * air.sunBeam[band]! + skyReflect * air.sky[band]! / Math.PI;
        const atSensor = ground * air.viewTransmittance[band]! + air.path[band]!;
        out[target + band] = atSensor * (1 - cloudOnView * 0.92) + cloudOnView * 0.92 * air.cloudRadiance[band]!;
      }
    }
  }
  return out;
}

/** Spreads some of every light over its surroundings, as haze and optics do. Worked out at a quarter of the resolution. */
function addAureole(radiance: Float32Array, side: number, high: number): void {
  const step = 4, small = Math.ceil(side / step), low = Math.ceil(high / step), tight = new Float32Array(small * low * 3), counts = new Uint32Array(small * low);
  for (let y = 0, index = 0; y < high; y += 1) for (let x = 0; x < side; x += 1, index += 3) {
    const to = Math.floor(y / step) * small + Math.floor(x / step);
    counts[to]! += 1;
    tight[to * 3]! += radiance[index]!; tight[to * 3 + 1]! += radiance[index + 1]!; tight[to * 3 + 2]! += radiance[index + 2]!;
  }
  for (let index = 0; index < counts.length; index += 1) for (let band = 0; band < 3; band += 1) tight[index * 3 + band]! /= counts[index]!;
  const wide = tight.slice();
  for (let band = 0; band < 3; band += 1) { gaussianBlur(tight, small, low, 0.9, band); gaussianBlur(wide, small, low, 5, band); }
  const across = between(side, small, x => (x + 0.5) / step - 0.5), down = between(high, low, y => (y + 0.5) / step - 0.5);
  for (let y = 0; y < high; y += 1) {
    const ty = down.part[y]!, uy = 1 - ty, near = down.low[y]! * small * 3, far = down.high[y]! * small * 3;
    for (let x = 0; x < side; x += 1) {
      const tx = across.part[x]!, ux = 1 - tx, west = across.low[x]! * 3, east = across.high[x]! * 3;
      for (let band = 0; band < 3; band += 1) {
        const a = near + west + band, b = near + east + band, c = far + west + band, d = far + east + band, index = (y * side + x) * 3 + band;
        const close = (tight[a]! * ux + tight[b]! * tx) * uy + (tight[c]! * ux + tight[d]! * tx) * ty, broad = (wide[a]! * ux + wide[b]! * tx) * uy + (wide[c]! * ux + wide[d]! * tx) * ty;
        radiance[index] = 0.84 * radiance[index]! + 0.11 * close + 0.05 * broad;
      }
    }
  }
}

/** For samples of a line of `length` values: the two values each lies between, held at the ends, and how far it is from the first to the second. */
function between(count: number, length: number, place: (sample: number) => number): { readonly low: Int32Array; readonly high: Int32Array; readonly part: Float64Array } {
  const low = new Int32Array(count), high = new Int32Array(count), part = new Float64Array(count);
  for (let k = 0; k < count; k += 1) {
    const at = Math.min(length - 1, Math.max(0, place(k)));
    low[k] = Math.floor(at); high[k] = Math.min(length - 1, low[k]! + 1); part[k] = at - low[k]!;
  }
  return { low, high, part };
}

/** The Sun this far down leaves the picture to the lamps. */
export const isDark = (sun: Vector3): boolean => sun[2] < Math.sin(-6 * DEG);

/** At-sensor radiance of a white surface in this light, per band: level ground, or the mix of ground and walls a frame sees. */
export function whiteRadiance({ air, sun, view }: Pick<ReturnType<typeof prepare>, "air" | "sun" | "view">, framed: boolean): number[] {
  // Walls fill much of a low picture: against the Sun they have only the sky's blue light, and the eye takes that for grey.
  const walls = framed ? Math.hypot(view[0], view[1]) : 0, facing = Math.max(0, sun[0] * view[0] + sun[1] * view[1]) / Math.max(1e-6, walls);
  const sunlit = (1 - walls) * Math.max(0, sun[2]) + (framed ? 0.6 * walls * facing : 0);
  return [0, 1, 2].map(band => (air.sunBeam[band]! * sunlit + air.sky[band]!) * air.viewTransmittance[band]!);
}

/** Electrons per unit of radiance: a daytime setting, or for automatic exposure one that suits these samples of green (which it sorts). */
export function detectorGain(greens: Float32Array, sensor: OpticalSensor, dark: boolean): { gain: number; fixedGain: number } {
  const referenceRadiance = 0.3 / Math.PI * SOLAR_E0[1] * 0.75;
  const fixedGain = 0.5 * sensor.fullWellElectrons / referenceRadiance;
  if (sensor.exposure !== "auto") return { gain: fixedGain, fixedGain };
  greens.sort();
  // Lamps are few and far brighter than the rest: leave room for them.
  const p99 = greens[Math.floor((dark ? 0.997 : 0.99) * (greens.length - 1))]!;
  return { gain: Math.min(fixedGain * sensor.maxExposureGain, Math.max(fixedGain * 0.25, 0.8 * sensor.fullWellElectrons / Math.max(p99, 1e-12))), fixedGain };
}

/** Renders a synthetic optical image of a scene seen from a sensor position. */
export function renderOptical(scene: SyntheticScene, options: OpticalRenderOptions): OpticalImage {
  return finishOptical(scene, options, renderOpticalRows(scene, options));
}

/** The sensor's own pixels over the samples of a scene: how many, and which samples each lies between. */
function pixelsOver(scene: OpticalPatch, options: OpticalRenderOptions, { sensor, view, rangeM }: Pick<ReturnType<typeof prepare>, "sensor" | "view" | "rangeM">) {
  const framed = options.frame !== undefined, { columns, rows, stepM: cell } = opticalRaster(scene, options), widthM = columns * cell, heightM = rows * cell;
  // Its ground sample distance (row 0 = north, or the far edge).
  const gsdM = rangeM * sensor.ifovRad / Math.sqrt(view[2]);
  const side = Math.max(16, Math.min(options.maxPixels ?? 1024, Math.round(widthM / (framed ? rangeM * sensor.ifovRad : gsdM))));
  const pixelM = widthM / side, high = framed ? Math.max(1, Math.round(heightM / pixelM)) : side, sub = Math.max(1, Math.ceil(pixelM / cell));
  const metres = (at: number) => (Math.floor(at / sub) + (at % sub + 0.5) / sub) * pixelM;
  const blurs = BAND_UM.map(um => gaussianKernel(Math.hypot(0.45 * um * 1e-6 / sensor.apertureDiameterM * rangeM / pixelM, 0.35)));
  return {
    columns, rows, gsdM, side, high, pixelM, sub, blurs, across: between(side * sub, columns, at => metres(at) / cell - 0.5), down: between(high * sub, rows, at => (heightM - metres(at)) / cell - 0.5),
    /** Rows beside a row that blur into it. */
    beside: Math.max(...blurs.map(kernel => kernel ? (kernel.length - 1) / 2 : 0)),
  };
}

/** Rows of `opticalPart` in a picture. */
export const opticalHeight = (scene: OpticalPatch, options: OpticalRenderOptions): number => pixelsOver(scene, options, prepare(scene, options)).high;

/** What falls on the detector in rows `from` up to `to` of a picture, resampled and blurred. Rows on their own are the same as in the whole, so bands can be made in parallel and joined for `exposeOptical`. */
export function opticalPart(scene: SyntheticScene, options: OpticalRenderOptions, from: number, to: number): Float32Array {
  const pixels = pixelsOver(scene, options, prepare(scene, options)), { sub, down, side, high, beside } = pixels, first = Math.max(0, from - beside), last = Math.min(high, to + beside);
  // The picture's rows run down, and the scene's up.
  const low = down.low[last * sub - 1]!, top = down.high[first * sub]! + 1;
  return sampled(pixels, renderOpticalRows(scene, options, low, top), low, first, last).slice((from - first) * side * 3, (to - first) * side * 3);
}

/** Rows `first` up to `last` of a picture, from the scene's rows from `low` on. */
function sampled({ columns, side, sub, across, down, blurs }: ReturnType<typeof pixelsOver>, sceneRadiance: Float32Array, low: number, first: number, last: number): Float32Array {
  const radiance = new Float32Array(side * (last - first) * 3), share = sub * sub;
  for (let row = first; row < last; row += 1) {
    for (let col = 0, out = (row - first) * side * 3; col < side; col += 1, out += 3) {
      let red = 0, green = 0, blue = 0;
      for (let sy = row * sub; sy < (row + 1) * sub; sy += 1) {
        const ty = down.part[sy]!, uy = 1 - ty, near = (down.low[sy]! - low) * columns * 3, far = (down.high[sy]! - low) * columns * 3;
        for (let sx = col * sub; sx < (col + 1) * sub; sx += 1) {
          const tx = across.part[sx]!, ux = 1 - tx, west = across.low[sx]! * 3, east = across.high[sx]! * 3, a = near + west, b = near + east, c = far + west, d = far + east;
          red = Math.fround(red + ((sceneRadiance[a]! * ux + sceneRadiance[b]! * tx) * uy + (sceneRadiance[c]! * ux + sceneRadiance[d]! * tx) * ty) / share);
          green = Math.fround(green + ((sceneRadiance[a + 1]! * ux + sceneRadiance[b + 1]! * tx) * uy + (sceneRadiance[c + 1]! * ux + sceneRadiance[d + 1]! * tx) * ty) / share);
          blue = Math.fround(blue + ((sceneRadiance[a + 2]! * ux + sceneRadiance[b + 2]! * tx) * uy + (sceneRadiance[c + 2]! * ux + sceneRadiance[d + 2]! * tx) * ty) / share);
        }
      }
      radiance[out] = red; radiance[out + 1] = green; radiance[out + 2] = blue;
    }
  }
  for (const [band, kernel] of blurs.entries()) if (kernel) convolveBand(radiance, side, last - first, band, kernel);
  return radiance;
}

/** The sensor half of a render: resampling, blur, noise and quantisation of the radiance `renderOpticalRows` gives for every row. */
export function finishOptical(scene: OpticalPatch, options: OpticalRenderOptions, sceneRadiance: Float32Array): OpticalImage {
  const pixels = pixelsOver(scene, options, prepare(scene, options));
  if (sceneRadiance.length !== pixels.columns * pixels.rows * 3) throw new RangeError("sceneRadiance must cover the whole raster");
  return exposeOptical(scene, options, sampled(pixels, sceneRadiance, 0, 0, pixels.high));
}

/** A picture from what falls on the detector in all its rows (which it may change): the glow round lights, exposure, noise and quantisation. */
export function exposeOptical(scene: OpticalPatch, options: OpticalRenderOptions, radiance: Float32Array): OpticalImage {
  const prepared = prepare(scene, options), { sensor, view, sun, moon, moonPhaseAngleRad, rangeM, seed, air } = prepared;
  const framed = options.frame !== undefined, { side, high, pixelM, gsdM } = pixelsOver(scene, options, prepared);
  if (radiance.length !== side * high * 3) throw new RangeError("radiance must cover the whole picture");
  const horizontalPerMetre = Math.hypot(view[0], view[1]) / view[2];

  const dark = isDark(sun);
  if (dark) addAureole(radiance, side, high);

  // Electrons, noise and quantisation.
  const greens = new Float32Array(Math.ceil(side * high / 3));
  for (let index = 0; index < greens.length; index += 1) greens[index] = radiance[index * 9 + 1]!;
  const { gain, fixedGain } = detectorGain(greens, sensor, dark);
  const maxDn = 2 ** sensor.bits - 1;
  const gaussian = gaussianTable(), random = seededRandom((options.noiseSeed ?? seed) + 99), { fullWellElectrons } = sensor, readVariance = sensor.readNoiseElectrons ** 2;
  const inDn = (radiance: number) => radiance * gain / fullWellElectrons * maxDn;
  const dn = new Uint16Array(side * high * 3);
  let signalSum = 0, noiseSum = 0, saturated = 0, greenSum = 0;
  const record = (index: number): number => {
    const electrons = radiance[index]! * gain, noise = Math.sqrt(electrons + readVariance), measured = Math.max(0, electrons + noise * gaussian[(random() * 65536) | 0]!);
    const value = Math.round(Math.min(fullWellElectrons, measured) / fullWellElectrons * maxDn);
    dn[index] = value;
    if (value >= maxDn) saturated += 1;
    return noise;
  };
  for (let index = 0; index < side * high * 3; index += 3) {
    record(index);
    const green = radiance[index + 1]!;
    signalSum += green * gain; noiseSum += record(index + 1); greenSum += green;
    record(index + 2);
  }
  const pixels = side * high;
  const sunAngles = elevationAzimuth(sun);
  const viewAngles = elevationAzimuth(view);
  const mirror: Vector3 = [-sun[0], -sun[1], sun[2]];
  const cosPhase = sun[0] * view[0] + sun[1] * view[1] + sun[2] * view[2];
  const moonAngles = moon ? elevationAzimuth(moon) : null;
  const white = whiteRadiance({ air, sun, view }, framed);
  // With the Sun well down, lamps light the picture and there is nothing to balance.
  const whiteBalance: [number, number, number] = dark ? [1, 1, 1] : [white[0]! / white[1]!, 1, white[2]! / white[1]!];
  return {
    width: side, height: high, pixelM, bits: sensor.bits, dn, radiance,
    lighting: lightingRegime(sunAngles.elevationRad), whiteBalance,
    mostHaze: [inDn(air.path[0]!), inDn(air.path[1]!), inDn(air.path[2]!)],
    geometry: {
      rangeM, viewZenithRad: Math.PI / 2 - viewAngles.elevationRad, viewAzimuthRad: viewAngles.azimuthRad,
      sunElevationRad: sunAngles.elevationRad, sunAzimuthRad: sunAngles.azimuthRad,
      moonElevationRad: moonAngles ? moonAngles.elevationRad : null,
      moonIlluminatedFraction: moon ? (1 + Math.cos(moonPhaseAngleRad)) / 2 : null,
      phaseAngleRad: Math.acos(Math.max(-1, Math.min(1, cosPhase))),
      glintAngleRad: Math.acos(Math.max(-1, Math.min(1, mirror[0] * view[0] + mirror[1] * view[1] + mirror[2] * view[2]))),
      gsdM, sceneLimited: (framed ? pixelM : gsdM) < scene.cellM,
      shadowLengthPer10mM: sun[2] > 0 ? 10 / Math.tan(sunAngles.elevationRad) : Infinity,
      reliefDisplacementPer10mM: 10 * horizontalPerMetre,
    },
    radiometry: {
      exposureGain: gain / fixedGain,
      meanSignalElectrons: signalSum / pixels,
      snr: signalSum / Math.max(1e-9, noiseSum),
      saturatedFraction: saturated / (pixels * 3),
      pathRadianceFraction: Math.min(1, air.path[1]! / Math.max(1e-12, greenSum / pixels)),
      beamIrradiance: air.sunBeam[1]! * Math.max(0, sun[2]),
      diffuseIrradiance: air.sky[1]!,
    },
  };
}

/** Most the automatic stretch multiplies full scale by: enough for land under the same Sun, so open sea stays dark. */
const mostLift = (sunElevationRad: number): number => Math.min(20, 5 / Math.max(0.1, Math.sin(sunElevationRad)));

/** What the display needs of an image. */
export type OpticalPicture = Pick<OpticalImage, "width" | "height" | "bits" | "dn" | "whiteBalance"> & { readonly geometry: Pick<OpticalImage["geometry"], "sunElevationRad" | "viewZenithRad">; readonly radiometry?: Pick<OpticalImage["radiometry"], "exposureGain"> };

/**
 * The settings of an "auto" display stretch: use one image's for a whole clip and it does not flicker.
 * `gain` is the detector gain they were measured at; an image recorded at another is allowed for.
 */
export interface OpticalStretch { readonly low: readonly number[]; readonly scale: readonly number[]; readonly exposure: number; readonly white: number; readonly gain?: number }

/** The balanced level at which the first of the bands is full. What is brighter shows as white: past it only some bands still rise, which would colour it. */
const whiteLevel = (maxDn: number, low: readonly number[], scale: readonly number[]): number => Math.min(...low.map((level, band) => (maxDn - level) * scale[band]!));

/** How far a picture's contrast stands out of the detector's noise: 0 for noise alone, as over open sea, 1 for a scene that shows clearly. */
function contrastOverNoise({ dn, bits, width, height }: OpticalPicture): number {
  const pixels = width * height, maxDn = 2 ** bits - 1, { fullWellElectrons, readNoiseElectrons } = DEFAULT_OPTICAL_SENSOR, counts = new Uint32Array(maxDn + 1);
  for (let index = 1; index < pixels * 3; index += 3) counts[dn[index]!]! += 1;
  /** The green that this share of the pixels is no brighter than. */
  const at = (share: number): number => { let left = Math.floor(share * (pixels - 1)), level = 0; while ((left -= counts[level]!) >= 0) level += 1; return level; }, electrons = at(0.5) / maxDn * fullWellElectrons, noise = Math.hypot(Math.sqrt(electrons + readNoiseElectrons ** 2) / fullWellElectrons * maxDn, 0.3);
  // Noise alone spreads its middle four fifths over 2.56 deviations.
  return Math.max(0, Math.min(1, ((at(0.9) - at(0.1)) / (2.56 * noise) - 1.05) / 0.15));
}

/** The display curve for a picture; `mostHaze`, digital numbers a band, where the haze is known and the scene may have nothing dark to tell it by; `darkShare`, how much of it may be darker than the haze. */
export function opticalStretch(image: OpticalPicture & { readonly mostHaze?: readonly number[] | undefined; readonly darkShare?: number }): OpticalStretch {
  const pixels = image.width * image.height, maxDn = 2 ** image.bits - 1, dn = image.dn, gain = image.radiometry?.exposureGain ?? 1;
  // Balancing a low Sun's red beam to white would turn all that the blue sky lights deep blue: let the evening be warm.
  const balanced = Math.max(0, Math.min(1, image.geometry.sunElevationRad * 180 / Math.PI / 25));
  const sunDeg = image.geometry.sunElevationRad / DEG, dusk = Math.max(0, Math.min(1, (12 - sunDeg) / 3)), lamplit = Math.max(0, Math.min(1, (-4 - sunDeg) / 4));
  // About sunset nearly all the light is the air's own, and what the ground adds is a few percent: still a picture, if it stands out of the detector's noise.
  const content = dusk > 0 ? contrastOverNoise(image) : 1;
  const slant = Math.max(0, Math.min(1, (image.geometry.viewZenithRad / DEG - 35) / 25), dusk * content);
  const low = [0, 0, 0], scale = image.whiteBalance.map(balance => balance ** -balanced), kept = [0, 0, 0];
  for (let band = 0; band < 3; band += 1) {
    const counts = new Uint32Array(maxDn + 1);
    for (let index = 0; index < pixels; index += 1) counts[dn[index * 3 + band]!]! += 1;
    let seen = 0, level = 0;
    const most = Math.min(maxDn, Math.round(image.mostHaze?.[band] ?? maxDn));
    while (level < most && (seen += counts[level]!) < (image.darkShare ?? 0.003) * pixels) level += 1;
    // Leave a little of the darkest tone, so shadows are dark and not black.
    // Less from a picture that is nearly even, such as open sea: taking all but its noise away would stretch that.
    let above = 0, top = maxDn;
    while (top > level && (above += counts[top]!) < 0.03 * pixels) top -= 1;
    // A low view has haze over everything, so less contrast than that is still a picture.
    const spread = Math.max(0, Math.min(1, (top / Math.max(1, level) - 1.25 + 0.17 * slant) / (0.5 - 0.38 * slant)));
    // Through deep haze that is a share of the contrast, not of the haze.
    low[band] = level - 0.06 * Math.min(level, Math.max(0, top - level) + level * (1 - spread) * (1 - slant));
    kept[band] = level * 0.22 * (1 - spread) * (1 - slant) * (1 - lamplit) * scale[band]!;
  }
  // What is kept of an even picture's haze is mostly grey: all of its blue would drown the sea's own colour.
  const grey = Math.min(...kept);
  for (let band = 0; band < 3; band += 1) low[band]! -= Math.sqrt(kept[band]! * grey) / scale[band]!;
  const stride = Math.max(1, Math.floor(pixels / 60_000));
  const luminance = new Float32Array(Math.ceil(pixels / stride)), full = whiteLevel(maxDn, low, scale);
  for (let sample = 0; sample < luminance.length; sample += 1) {
    const at = sample * stride * 3;
    luminance[sample] = 0.3 * Math.min(full, (dn[at]! - low[0]!) * scale[0]!) + 0.59 * Math.min(full, (dn[at + 1]! - low[1]!) * scale[1]!) + 0.11 * Math.min(full, (dn[at + 2]! - low[2]!) * scale[2]!);
  }
  luminance.sort();
  const middle = Math.max(1e-6, luminance[Math.floor(0.55 * (luminance.length - 1))]!), bright = Math.max(1, luminance[Math.floor(0.997 * (luminance.length - 1))]!);
  // Extended Reinhard: mid-tones near 0.3, `white` maps to full scale. A mostly dark scene is not lifted past 5x.
  const lift = mostLift(image.geometry.sunElevationRad) * (1 + dusk * content);
  const dim = 0.02 + 0.13 * Math.max(0, Math.min(1, (sunDeg + 12) / 21)), tone = (usual: number) => usual + (Math.min(usual, dim) - usual) * dusk * (1 - content);
  // A picture that recorded next to nothing stays dark: lifting it would only show the detector's noise.
  // Nor is an even one, all haze at sunset, driven up to white: open sea at dusk is dim.
  const exposure = Math.max(Math.min(1 / Math.max(bright, maxDn / lift), tone(0.6) / middle), Math.min(tone(0.31) / middle, 5 / bright, lift / maxDn)), white = Math.max(1, bright * exposure);
  // By lamplight most of the picture should stay dark: set the exposure from the lamps, not from the middle. They take over as twilight ends.
  const byLamps = tone(1.9 * middle / Math.max(bright, maxDn / 20)) / middle, blend = (from: number, to: number) => from ** (1 - lamplit) * to ** lamplit;
  return { low, scale, exposure: blend(exposure, byLamps), white: blend(white, 1.9), gain };
}

/**
 * The mean of some stretches: a moving view's brightness follows its neighbours instead of jumping.
 * An automatic exposure gives every frame its own detector gain, which follows the light, many times
 * over in a sunset. So levels are averaged as recorded, and stand for the frames' middling gain.
 */
export function meanStretch(items: readonly OpticalStretch[]): OpticalStretch {
  const mean = (of: (item: OpticalStretch) => number) => items.reduce((sum, item) => sum + of(item), 0) / items.length;
  return { low: [0, 1, 2].map(band => mean(item => item.low[band]!)), scale: [0, 1, 2].map(band => mean(item => item.scale[band]!)), exposure: mean(item => item.exposure), white: mean(item => item.white), gain: Math.exp(mean(item => Math.log(item.gain ?? 1))) };
}

/** Three interleaved bands, each averaged over 5 × 5 pixels. */
function smoothed(dn: ArrayLike<number>, width: number, height: number): Float32Array {
  const values = width * 3, across = new Float32Array(values * height), out = new Float32Array(values * height);
  for (let row = 0; row < height; row += 1) for (let band = 0; band < 3; band += 1) {
    const start = row * values + band, end = start + (width - 1) * 3;
    let sum = 0;
    for (let d = -2; d <= 2; d += 1) sum += dn[Math.min(end, Math.max(start, start + d * 3))]!;
    for (let at = start; at <= end; at += 3) {
      across[at] = sum / 5;
      sum += dn[at + 9 <= end ? at + 9 : end]! - dn[at - 6 >= start ? at - 6 : start]!;
    }
  }
  // Down all the columns together, as the rows lie in memory.
  const sums = new Float64Array(values), last = height - 1;
  for (let d = -2; d <= 2; d += 1) for (let at = 0, from = Math.min(last, Math.max(0, d)) * values; at < values; at += 1) sums[at]! += across[from + at]!;
  for (let row = 0; row < height; row += 1) {
    const to = row * values, next = Math.min(last, row + 3) * values, gone = Math.max(0, row - 2) * values;
    for (let at = 0; at < values; at += 1) {
      out[to + at] = sums[at]! / 5;
      sums[at]! += across[next + at]! - across[gone + at]!;
    }
  }
  return out;
}

/**
 * Display bytes for an optical image. "linear" shows digital numbers as recorded. "auto"
 * takes off the haze (each band's darkest 0.3 %), balances the light to white, sets the
 * exposure from the middle of the scene and rolls highlights off, so bright roofs keep their
 * shape. sRGB-like gamma either way.
 */
export function opticalToRgba(image: OpticalPicture, stretch: "linear" | "auto" | OpticalStretch = "auto"): Uint8ClampedArray {
  const pixels = image.width * image.height, maxDn = 2 ** image.bits - 1, dn = image.dn;
  const out = new Uint8ClampedArray(pixels * 4);
  const gamma = new Uint8Array(4097);
  for (let index = 0; index < gamma.length; index += 1) gamma[index] = Math.round(255 * (index / 4096) ** (1 / 2.2));
  if (stretch === "linear") {
    for (let index = 0; index < pixels; index += 1) {
      for (let band = 0; band < 3; band += 1) out[index * 4 + band] = gamma[Math.round(4096 * Math.min(1, dn[index * 3 + band]! / maxDn))]!;
      out[index * 4 + 3] = 255;
    }
    return out;
  }
  const settings = stretch === "auto" ? opticalStretch(image) : stretch, { scale, white } = settings;
  const regain = (image.radiometry?.exposureGain ?? 1) / (settings.gain ?? 1), low = settings.low.map(level => level * regain), exposure = settings.exposure / regain;
  // A strong stretch shows the detector's noise as coloured grain: smooth the colour there, and keep the detail.
  const quiet = Math.max(0, Math.min(1, (exposure * maxDn - 6) / 8)), { width, height } = image, soft = quiet > 0 ? smoothed(dn, width, height) : null;
  // About sunset there is little left but noise, so the detail gives way too; at night it is lamps, and stays.
  const detail = 0.35 + 0.65 * Math.min(1, Math.abs(image.geometry.sunElevationRad) * 180 / Math.PI / 6);
  const [low0, low1, low2] = low as [number, number, number], [scale0, scale1, scale2] = scale as unknown as [number, number, number];
  const full = whiteLevel(maxDn, low, scale), curve = (level: number): number => { const value = Math.max(0, Math.min(full, level) * exposure); return value * (1 + value / (white * white)) / (1 + value); };
  // Without smoothing a band's tone is a matter of its digital number alone.
  const tones = soft ? null : [0, 1, 2].map(band => Float64Array.from({ length: maxDn + 1 }, (_, level) => curve((level - low[band]!) * scale[band]!))), [reds, greens, blues] = tones ?? [];
  for (let index = 0; index < pixels; index += 1) {
    const at = index * 3;
    let r = 0, g = 0, b = 0;
    if (soft) {
      const v0 = (dn[at]! - low0) * scale0, v1 = (dn[at + 1]! - low1) * scale1, v2 = (dn[at + 2]! - low2) * scale2;
      const s0 = (soft[at]! - low0) * scale0, s1 = (soft[at + 1]! - low1) * scale1, s2 = (soft[at + 2]! - low2) * scale2;
      const light = detail * (0.3 * (v0 - s0) + 0.59 * (v1 - s1) + 0.11 * (v2 - s2));
      r = curve(v0 + quiet * (s0 + light - v0)); g = curve(v1 + quiet * (s1 + light - v1)); b = curve(v2 + quiet * (s2 + light - v2));
    } else { r = reds![dn[at]!]!; g = greens![dn[at + 1]!]!; b = blues![dn[at + 2]!]!; }
    // The curve mutes colour; put back what it took.
    const grey = 0.3 * r + 0.59 * g + 0.11 * b;
    out[index * 4] = gamma[Math.round(4096 * Math.max(0, Math.min(1, grey + (r - grey) * 1.25)))]!;
    out[index * 4 + 1] = gamma[Math.round(4096 * Math.max(0, Math.min(1, grey + (g - grey) * 1.25)))]!;
    out[index * 4 + 2] = gamma[Math.round(4096 * Math.max(0, Math.min(1, grey + (b - grey) * 1.25)))]!;
    out[index * 4 + 3] = 255;
  }
  return out;
}

/** Sun direction override for lighting studies: replaces the ephemeris Sun with a chosen elevation and azimuth. */
export interface SunOverride {
  readonly elevationRad: number;
  readonly azimuthRad: number;
}

/** The optical render inputs for a mission satellite (or station) viewing a scene at a time. */
export function opticalViewFromMission(mission: Mission, scene: Pick<SyntheticScene, "center">, platformId: string, timeUnixS: number, sunOverride?: SunOverride): Pick<OpticalRenderOptions, "sensorLocalM" | "illumination" | "waterTimeS"> {
  const frame = localFrame(scene.center);
  const platform = missionPlatform(mission, platformId);
  const sensorLocalM = ecefToLocal(frame, platform.positionEcefM(timeUnixS));
  const light = illuminatorsAt(frame, timeUnixS);
  const sunLocal = sunOverride ? directionFromElevationAzimuth(sunOverride.elevationRad, sunOverride.azimuthRad) : light.sunLocal;
  return { sensorLocalM, illumination: { sunLocal, sunDistanceM: light.sunDistanceM, moonLocal: light.moonLocal, moonPhaseAngleRad: light.moonPhaseAngleRad }, waterTimeS: ((timeUnixS % 86400) + 86400) % 86400 };
}
