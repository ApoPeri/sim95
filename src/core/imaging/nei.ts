import { convolveBand } from "./blur.ts";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { ASTRONOMICAL_UNIT_M, sunPositionEciM } from "../environment/sun.ts";
import { eciToEcefMatrix } from "../frames/frames.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import type { Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { buildBvh, intersectBvh, spaceplaneMesh, type MeshBvh, type SpaceplaneOptions, type TriangleMesh } from "./mesh.ts";
import { airMass, gaussianSource, opticalDepths, OPTICAL_BAND_CENTRES_UM, SOLAR_BAND_IRRADIANCE_1AU } from "./optical.ts";
import { fbm, fbmAlong, seededRandom, valueNoise } from "./scene.ts";

/**
 * Non-Earth imaging (NEI): what one satellite's telescope sees of another spacecraft.
 *
 * The observer and the target come from the scenario at a time, so range, viewing angle,
 * the Sun (ephemeris), whether the target is in Earth's shadow, and what lies behind it
 * (sunlit ocean and cloud, the Earth's limb, or black space) all follow from the clock.
 *
 * The renderer ray-traces a triangle mesh of the target (mesh.ts) in its body frame,
 * oversampled. Each surface is Lambertian plus a GGX microfacet specular lobe (metals tint
 * theirs), lit by the Sun with ray-traced self-shadowing and by Earth-shine, a broad fill from
 * below whose strength follows the Earth's albedo, how much of the sky it fills and how high
 * the Sun is over the point beneath the target. Rays that miss the target continue to the
 * WGS-84 ellipsoid: ocean with Cox–Munk sun glint and fractal cloud, seen through a
 * single-scattering atmosphere (the same RGB bands, solar irradiance and Rayleigh/aerosol
 * optical depths as the optical renderer), or a scattering limb, or nothing.
 *
 * The sensor chain then follows a frame camera tracking the target: background smear from
 * the scene's motion against the tracked line of sight during the exposure, a Gaussian
 * point-spread function (diffraction 0.42 λ/D, plus MTF blur and jitter), pixel integration
 * at IFOV = pixel pitch / focal length, shot and read noise, quantisation, a display stretch
 * with white balance and sRGB gamma, and an optional JPEG-style 8×8 DCT compression with
 * 4:2:0 chroma, for the soft, blocky look of a downlinked product.
 *
 * Nothing is drawn into the image: no text, scale bar or annotation.
 */

export interface NeiSensor {
  /** Telescope aperture diameter, m (diffraction). */
  readonly apertureDiameterM: number;
  readonly focalLengthM: number;
  /** Detector pixel pitch, m. IFOV = pitch / focal length. */
  readonly pixelPitchM: number;
  /** "rgb" colour, or "pan" (one broad band, shown grey). */
  readonly bands: "rgb" | "pan";
  /** Extra blur beyond diffraction (optics MTF, detector), Gaussian σ in detector pixels. */
  readonly mtfBlurPx: number;
  /** Line-of-sight jitter during the exposure, rad RMS. */
  readonly jitterRad: number;
  /** Exposure time, s: sets how far the background smears past the tracked target. */
  readonly exposureS: number;
  readonly bits: number;
  readonly fullWellElectrons: number;
  readonly readNoiseElectrons: number;
  /** Signal of sunlit white paint facing the Sun, as a fraction of full well (sets the exposure). */
  readonly exposureLevel: number;
  readonly noise: boolean;
  /** JPEG-style compression quality 1–100, or 0 (the default) for none. */
  readonly jpegQuality: number;
}

/** A large commercial high-resolution imager: 1.1 m aperture, 13.3 m focal length, 8 µm pixels (0.6 µrad IFOV, about 12 cm at 196 km). */
export const WORLDVIEW_CLASS_SENSOR: NeiSensor = {
  apertureDiameterM: 1.1, focalLengthM: 13.3, pixelPitchM: 8e-6, bands: "rgb", mtfBlurPx: 0.55, jitterRad: 0.1e-6,
  exposureS: 0.4e-3, bits: 11, fullWellElectrons: 40000, readNoiseElectrons: 30, exposureLevel: 0.45, noise: true, jpegQuality: 0,
};

export type NeiModel =
  /** The procedural spaceplane; with trackSun (default) its array turns about the boom to face the Sun. */
  | { readonly kind: "spaceplane"; readonly options?: SpaceplaneOptions; readonly trackSun?: boolean }
  /** Any mesh in the body frame (+x nose, +z up), e.g. from parseObj or vehicleShapeMesh. */
  | { readonly kind: "mesh"; readonly mesh: TriangleMesh };

/** Observer, target and Sun at one instant, ECI (m, m/s). */
export interface NeiScene {
  readonly timeUnixS: number;
  readonly observerEciM: Vector3;
  readonly observerVelocityEciMps: Vector3;
  readonly targetEciM: Vector3;
  readonly targetVelocityEciMps: Vector3;
  readonly sunEciM: Vector3;
}

/** Body-axis offsets from the default attitude (nose along velocity, top to zenith), rad. */
export interface NeiAttitudeOffsets {
  readonly yawRad?: number;
  readonly pitchRad?: number;
  readonly rollRad?: number;
}

export type NeiBackground = "earth" | "limb" | "space";

export interface NeiGeometry {
  readonly rangeM: number;
  readonly ifovRad: number;
  /** Sample distance at the target: range × IFOV, m. */
  readonly gsdM: number;
  /** Sun–target–observer angle: 0 is fully lit as seen, 180° is backlit. */
  readonly phaseAngleRad: number;
  /** Whether the target is outside Earth's shadow. */
  readonly sunlit: boolean;
  /** What lies behind the target on the line of sight. */
  readonly background: NeiBackground;
  /** False when the Earth is between the observer and the target. */
  readonly lineOfSightClear: boolean;
  /** Angle from the target's zenith to the observer: 0 looks straight down on it. */
  readonly viewZenithAtTargetRad: number;
  /** Elevation of the Sun above the target's local horizontal plane. */
  readonly sunElevationAtTargetRad: number;
  /** Angle of the line of sight below the observer's local horizontal (90° is nadir). */
  readonly lookDepressionRad: number;
  readonly relativeSpeedMps: number;
  /** Target altitude above the ellipsoid's equatorial radius, m. */
  readonly targetAltitudeM: number;
}

export interface NeiRenderOptions {
  readonly scene: NeiScene;
  readonly model: NeiModel;
  readonly sensor?: Partial<NeiSensor>;
  /** Detector pixels across the square frame, centred on the target. Default 160. */
  readonly frameSizePx?: number;
  /** Sub-pixel rays per detector pixel along each axis. Default 3. */
  readonly oversample?: number;
  /** Image rotation about the line of sight, rad: 0 puts the target's nose toward the top. */
  readonly imageRotationRad?: number;
  readonly attitude?: NeiAttitudeOffsets;
  /** Cloud cover of the Earth behind the target, 0–1. Default 0.3. */
  readonly cloudCover?: number;
  readonly windSpeedMS?: number;
  readonly shadows?: boolean;
  readonly earthShine?: boolean;
  /** Reflectance of deep water in red, green and blue. Default NEI_SEA. */
  readonly seaReflectance?: readonly [number, number, number];
  /** Fill from interreflection between the vehicle's own surfaces, as a fraction of sunlight. Default NEI_SELF_FILL. */
  readonly selfFill?: number;
  /** The product's black point, as a fraction of white: delivered pictures clip the darkest tones. Default NEI_BLACK_POINT. */
  readonly blackPoint?: number;
  readonly seed?: number;
  /** Detector noise alone. Default: seed. */
  readonly noiseSeed?: number;
}

export interface NeiImage {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  /** Digital numbers, r, g, b interleaved (equal in pan). */
  readonly dn: Uint16Array;
  /** The product: stretched, gamma-encoded, compressed 8-bit r, g, b interleaved. */
  readonly rgb: Uint8ClampedArray;
  /** Fraction of each pixel covered by the target. */
  readonly coverage: Float32Array;
  readonly geometry: NeiGeometry & {
    /** Background smear over the exposure, detector pixels. */
    readonly smearPx: number;
    /** Field of view across the frame at the target's range, m. */
    readonly frameWidthM: number;
    /** Longest extent of the target across the frame, pixels. */
    readonly targetSpanPx: number;
    readonly diffractionBlurPx: number;
  };
  readonly radiometry: {
    readonly meanTargetElectrons: number;
    readonly snr: number;
    readonly saturatedFraction: number;
  };
}

const EARTH_A = WGS84_SEMI_MAJOR_AXIS_M, EARTH_B = WGS84_SEMI_MINOR_AXIS_M;
const EARTH_ROTATION_RAD_S = 7.2921159e-5;
const DEG = Math.PI / 180;
const BANDS = OPTICAL_BAND_CENTRES_UM;
const E0 = SOLAR_BAND_IRRADIANCE_1AU;
/** Earth's bond-like reflectance seen from orbit, per band, for Earth-shine (clear ocean to cloud). */
const EARTH_ALBEDO_CLEAR = [0.06, 0.09, 0.16] as const;
const CLOUD_ALBEDO = 0.75;
const BACKGROUND_VISIBILITY_KM = 25;
export const NEI_SEA = [0.0026, 0.0148, 0.073] as const;
/** Exposure reference: a white surface of this albedo facing the Sun. */
const WHITE_REFERENCE_ALBEDO = 0.75;
/** Most extra gain for a target in Earth's shadow (lit by Earth-shine and the limb only). */
const MAX_NIGHT_GAIN = 2000;
/** Fill from interreflection between the vehicle's own surfaces, as a fraction of sunlight. */
export const NEI_SELF_FILL = 0.02;
/** The product's black point, as a fraction of white: delivered pictures clip the darkest tones. */
export const NEI_BLACK_POINT = 0.002;

const dot3 = (a: Vector3, b: Vector3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross3 = (a: Vector3, b: Vector3): Vector3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a: Vector3): Vector3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const scale3 = (a: Vector3, k: number): Vector3 => [a[0] * k, a[1] * k, a[2] * k];
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const smoothstep = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// --- Geometry --------------------------------------------------------------------------------

/** Observer and target positions and velocities, and the Sun, from a mission at a time. */
export function neiSceneFromMission(mission: Mission, observerId: string, targetId: string, timeUnixS: number): NeiScene {
  finite(timeUnixS, "timeUnixS");
  if (observerId === targetId) throw new RangeError("Pick two different satellites: one observes, the other is the target");
  const state = (id: string, role: string) => {
    const satellite = mission.satellites.find(asset => asset.id === id);
    if (!satellite) throw new RangeError(`Unknown ${role} satellite: ${id}`);
    if (satellite.centralBody === "moon") throw new RangeError(`${satellite.name} orbits the Moon; NEI here is between Earth orbiters`);
    return propagateSatellite(satellite, timeUnixS);
  };
  const observer = state(observerId, "observer"), target = state(targetId, "target");
  return {
    timeUnixS, observerEciM: observer.positionM, observerVelocityEciMps: observer.velocityMps,
    targetEciM: target.positionM, targetVelocityEciMps: target.velocityMps, sunEciM: sunPositionEciM(timeUnixS),
  };
}

/** Whether a point is in Earth's (cylindrical) shadow. */
export function inEarthShadow(positionEciM: Vector3, sunEciM: Vector3): boolean {
  const s = norm3(sunEciM);
  const along = dot3(positionEciM, s);
  if (along > 0) return false;
  const perpendicular = sub3(positionEciM, scale3(s, along));
  // Scale z so the ellipsoid is a sphere of the equatorial radius.
  return Math.hypot(perpendicular[0], perpendicular[1], perpendicular[2] * EARTH_A / EARTH_B) < EARTH_A;
}

/**
 * Body axes of the target in ECI: +x along the velocity (horizontal part), +z to zenith, +y
 * completing a right-handed frame (to port), then yaw (about z), pitch (about y), roll (about x).
 */
export function targetBodyAxes(scene: NeiScene, offsets: NeiAttitudeOffsets = {}): { x: Vector3; y: Vector3; z: Vector3 } {
  const z = norm3(scene.targetEciM);
  const v = scene.targetVelocityEciMps;
  let x = norm3(sub3(v, scale3(z, dot3(v, z))));
  let y = cross3(z, x);
  let zz = z;
  const rotate = (a: Vector3, b: Vector3, angle: number): [Vector3, Vector3] => {
    const c = Math.cos(angle), s = Math.sin(angle);
    return [[c * a[0] + s * b[0], c * a[1] + s * b[1], c * a[2] + s * b[2]], [-s * a[0] + c * b[0], -s * a[1] + c * b[1], -s * a[2] + c * b[2]]];
  };
  if (offsets.yawRad) [x, y] = rotate(x, y, offsets.yawRad);
  if (offsets.pitchRad) [zz, x] = rotate(zz, x, offsets.pitchRad);
  if (offsets.rollRad) [y, zz] = rotate(y, zz, offsets.rollRad);
  return { x, y, z: zz };
}

/** Where a ray from `origin` along unit `direction` first meets the WGS-84 ellipsoid, or null. */
export function rayEllipsoid(origin: Vector3, direction: Vector3): number | null {
  const k = EARTH_A / EARTH_B;
  const ox = origin[0], oy = origin[1], oz = origin[2] * k;
  const dx = direction[0], dy = direction[1], dz = direction[2] * k;
  const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, c = ox * ox + oy * oy + oz * oz - EARTH_A * EARTH_A;
  const disc = b * b - a * c;
  if (disc < 0) return null;
  const t = (-b - Math.sqrt(disc)) / a;
  return t > 0 ? t : null;
}

const LIMB_TOP_M = 120e3;

function classifyBackground(origin: Vector3, direction: Vector3): NeiBackground {
  if (rayEllipsoid(origin, direction) !== null) return "earth";
  const t = -dot3(origin, direction);
  if (t <= 0) return "space";
  const closest = Math.hypot(origin[0] + t * direction[0], origin[1] + t * direction[1], origin[2] + t * direction[2]);
  return closest - EARTH_A < LIMB_TOP_M ? "limb" : "space";
}

/** Range, GSD, lighting and viewing angles for an observer–target pair. */
export function neiGeometry(scene: NeiScene, sensor: Partial<NeiSensor> = {}): NeiGeometry {
  const s = { ...WORLDVIEW_CLASS_SENSOR, ...sensor };
  const line = sub3(scene.targetEciM, scene.observerEciM);
  const rangeM = Math.hypot(...line);
  if (!(rangeM > 1)) throw new RangeError("The observer and the target are at the same place");
  const look = scale3(line, 1 / rangeM);
  const ifovRad = s.pixelPitchM / s.focalLengthM;
  const sun = norm3(sub3(scene.sunEciM, scene.targetEciM));
  const toObserver = scale3(look, -1);
  const zenith = norm3(scene.targetEciM);
  const observerZenith = norm3(scene.observerEciM);
  return {
    rangeM, ifovRad, gsdM: rangeM * ifovRad,
    phaseAngleRad: Math.acos(clamp(dot3(sun, toObserver), -1, 1)),
    sunlit: !inEarthShadow(scene.targetEciM, scene.sunEciM),
    background: classifyBackground(scene.targetEciM, look),
    lineOfSightClear: (rayEllipsoid(scene.observerEciM, look) ?? Infinity) > rangeM,
    viewZenithAtTargetRad: Math.acos(clamp(dot3(zenith, toObserver), -1, 1)),
    sunElevationAtTargetRad: Math.asin(clamp(dot3(zenith, sun), -1, 1)),
    lookDepressionRad: Math.asin(clamp(-dot3(observerZenith, look), -1, 1)),
    relativeSpeedMps: Math.hypot(...sub3(scene.targetVelocityEciMps, scene.observerVelocityEciMps)),
    targetAltitudeM: Math.hypot(...scene.targetEciM) - EARTH_A,
  };
}

export interface NeiOpportunityOptions {
  /** Longest useful range, m. Default 300 km. */
  readonly maxRangeM?: number;
  /** Search span from the start time, s. Default 3 days. */
  readonly durationS?: number;
  readonly stepS?: number;
  /** Largest Sun–target–observer angle, rad. Default 110°. */
  readonly maxPhaseAngleRad?: number;
  /** Only accept times with the Earth behind the target. Default false. */
  readonly requireEarthBackground?: boolean;
}

export interface NeiOpportunity {
  /** Time of closest approach within the window. */
  readonly timeUnixS: number;
  readonly rangeM: number;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly geometry: NeiGeometry;
}

/**
 * The next window in which the target is within range, sunlit and seen from its lit side,
 * and the time of closest approach in it. A window already open at `startUnixS` is skipped,
 * so repeated calls step from one opportunity to the next.
 */
export function findNeiOpportunity(mission: Mission, observerId: string, targetId: string, startUnixS: number, options: NeiOpportunityOptions = {}): NeiOpportunity | null {
  const maxRangeM = options.maxRangeM ?? 300e3, durationS = options.durationS ?? 3 * 86400, stepS = options.stepS ?? 10;
  const maxPhase = options.maxPhaseAngleRad ?? 110 * DEG;
  positive(maxRangeM, "maxRangeM"); positive(durationS, "durationS"); inRange(stepS, 0.1, 600, "stepS");
  const evaluate = (t: number) => {
    const geometry = neiGeometry(neiSceneFromMission(mission, observerId, targetId, t));
    const ok = geometry.rangeM <= maxRangeM && geometry.lineOfSightClear && geometry.sunlit && geometry.phaseAngleRad <= maxPhase && (!options.requireEarthBackground || geometry.background === "earth");
    return { ok, geometry };
  };
  let skipping = evaluate(startUnixS).ok;
  let windowStart: number | null = null, bestT = 0, bestRange = Infinity;
  for (let t = startUnixS; t <= startUnixS + durationS; t += stepS) {
    const { ok, geometry } = evaluate(t);
    if (skipping) { if (!ok) skipping = false; continue; }
    if (ok) {
      if (windowStart === null) windowStart = t;
      if (geometry.rangeM < bestRange) { bestRange = geometry.rangeM; bestT = t; }
      continue;
    }
    if (windowStart !== null) return refine(windowStart, t - stepS);
  }
  return windowStart === null ? null : refine(windowStart, startUnixS + durationS);

  function refine(from: number, to: number): NeiOpportunity {
    // Golden-section search for the closest approach around the best sample.
    let a = Math.max(from, bestT - stepS), b = Math.min(to, bestT + stepS);
    const range = (t: number) => neiGeometry(neiSceneFromMission(mission, observerId, targetId, t)).rangeM;
    const ratio = (Math.sqrt(5) - 1) / 2;
    let c = b - ratio * (b - a), d = a + ratio * (b - a);
    for (let i = 0; i < 40 && b - a > 0.01; i += 1) {
      if (range(c) < range(d)) b = d; else a = c;
      c = b - ratio * (b - a); d = a + ratio * (b - a);
    }
    const timeUnixS = (a + b) / 2;
    const geometry = evaluate(timeUnixS).geometry;
    return { timeUnixS, rangeM: geometry.rangeM, startUnixS: from, endUnixS: to, geometry };
  }
}

// --- Rendering -------------------------------------------------------------------------------

function validateSensor(sensor: NeiSensor): void {
  inRange(sensor.apertureDiameterM, 0.01, 20, "apertureDiameterM");
  inRange(sensor.focalLengthM, 0.01, 200, "focalLengthM");
  inRange(sensor.pixelPitchM, 0.5e-6, 100e-6, "pixelPitchM");
  if (sensor.bands !== "rgb" && sensor.bands !== "pan") throw new RangeError("bands must be rgb or pan");
  inRange(sensor.mtfBlurPx, 0, 10, "mtfBlurPx");
  inRange(sensor.jitterRad, 0, 1e-3, "jitterRad");
  inRange(sensor.exposureS, 0, 1, "exposureS");
  if (!Number.isInteger(sensor.bits) || sensor.bits < 8 || sensor.bits > 16) throw new RangeError("bits must be an integer from 8 to 16");
  positive(sensor.fullWellElectrons, "fullWellElectrons");
  inRange(sensor.readNoiseElectrons, 0, 1e4, "readNoiseElectrons");
  inRange(sensor.exposureLevel, 0.01, 1, "exposureLevel");
  inRange(sensor.jpegQuality, 0, 100, "jpegQuality");
}

function cloudThreshold(cover: number, seed: number): number {
  if (cover <= 0) return Infinity;
  if (cover >= 1) return -Infinity;
  const random = seededRandom(seed);
  const samples = Array.from({ length: 2000 }, () => fbm(random() * 4e6, random() * 4e6, 2500, seed, 6)).sort((a, b) => a - b);
  return samples[Math.min(samples.length - 1, Math.floor((1 - cover) * samples.length))]!;
}

interface Background {
  /** Radiance r, g, b at the sensor. */
  readonly radiance: Float32Array;
  readonly kind: Uint8Array;
}

/** The mesh for a model, given the Sun direction in the body frame. */
export function neiModelMesh(model: NeiModel, sunBody: Vector3 = [0, 0, 1]): TriangleMesh {
  if (model.kind === "mesh") return model.mesh;
  const tracking = model.trackSun ?? true;
  // The array turns about the boom (body y) so its normal (sin θ, 0, cos θ) follows the Sun.
  const arrayRotationRad = tracking ? Math.atan2(sunBody[0], sunBody[2]) : model.options?.arrayRotationRad ?? 0;
  return spaceplaneMesh({ ...model.options, arrayRotationRad });
}

const bvhCache = new WeakMap<TriangleMesh, MeshBvh>();
function bvhFor(mesh: TriangleMesh): MeshBvh {
  let bvh = bvhCache.get(mesh);
  if (!bvh) { bvh = buildBvh(mesh); bvhCache.set(mesh, bvh); }
  return bvh;
}

/** Renders the observer's image of the target. Deterministic for the same inputs and seed. */
export function renderNei(options: NeiRenderOptions): NeiImage {
  const sensor: NeiSensor = { ...WORLDVIEW_CLASS_SENSOR, ...options.sensor };
  validateSensor(sensor);
  const scene = options.scene;
  for (const vector of [scene.observerEciM, scene.targetEciM, scene.sunEciM, scene.observerVelocityEciMps, scene.targetVelocityEciMps]) for (const value of vector) finite(value, "scene vector");
  const frame = options.frameSizePx ?? 160;
  const os = options.oversample ?? 3;
  if (!Number.isInteger(frame) || frame < 16 || frame > 1024) throw new RangeError("frameSizePx must be an integer from 16 to 1024");
  if (!Number.isInteger(os) || os < 1 || os > 6) throw new RangeError("oversample must be an integer from 1 to 6");
  const cloudCover = options.cloudCover ?? 0.3;
  inRange(cloudCover, 0, 1, "cloudCover");
  const wind = options.windSpeedMS ?? 6;
  inRange(wind, 0, 40, "windSpeedMS");
  const { seaReflectance = NEI_SEA, selfFill = NEI_SELF_FILL, blackPoint = NEI_BLACK_POINT } = options;
  for (const value of seaReflectance) inRange(value, 0, 1, "seaReflectance");
  inRange(selfFill, 0, 1, "selfFill");
  inRange(blackPoint, 0, 0.5, "blackPoint");
  const seed = options.seed ?? 1;
  const shadows = options.shadows ?? true;
  const earthShineOn = options.earthShine ?? true;
  const geometry = neiGeometry(scene, sensor);
  if (!geometry.lineOfSightClear) throw new RangeError("The Earth is between the observer and the target at this time");
  const { ifovRad } = geometry;

  // Camera frame: forward along the line of sight, up toward the target's nose (rotated).
  const O = scene.observerEciM, T = scene.targetEciM;
  const forward = norm3(sub3(T, O));
  const body = targetBodyAxes(scene, options.attitude);
  let up0 = sub3(body.x, scale3(forward, dot3(body.x, forward)));
  if (Math.hypot(...up0) < 1e-6) up0 = sub3(body.z, scale3(forward, dot3(body.z, forward)));
  up0 = norm3(up0);
  const right0 = cross3(forward, up0);
  const rotation = options.imageRotationRad ?? 0;
  const up = norm3([Math.cos(rotation) * up0[0] - Math.sin(rotation) * right0[0], Math.cos(rotation) * up0[1] - Math.sin(rotation) * right0[1], Math.cos(rotation) * up0[2] - Math.sin(rotation) * right0[2]]);
  const right = cross3(forward, up);

  const sunDir = norm3(sub3(scene.sunEciM, T));
  const sunDistance = Math.hypot(...sub3(scene.sunEciM, T));
  const irradiance = E0.map(e => e * (ASTRONOMICAL_UNIT_M / sunDistance) ** 2);
  const toBody = (v: Vector3): Vector3 => [dot3(v, body.x), dot3(v, body.y), dot3(v, body.z)];
  const sunBody = toBody(sunDir);
  const mesh = neiModelMesh(options.model, sunBody);
  const bvh = bvhFor(mesh);
  const originBody = toBody(sub3(O, T));
  const targetLit = geometry.sunlit;

  // Earth-shine: the lit Earth below fills the lower hemisphere.
  const zenith = norm3(T);
  const nadirBody = toBody(scale3(zenith, -1));
  const earthView = (EARTH_A / Math.hypot(...T)) ** 2;
  const sunOverSubpoint = Math.max(0, dot3(zenith, sunDir));
  const earthAlbedo = EARTH_ALBEDO_CLEAR.map(a => a * (1 - cloudCover) + CLOUD_ALBEDO * 0.8 * cloudCover);
  const earthShine = irradiance.map((e, band) => earthShineOn ? e * earthAlbedo[band]! * sunOverSubpoint * earthView : 0);

  // Sub-pixel rays.
  const S = frame * os;
  const subIfov = ifovRad / os;
  const target = new Float32Array(S * S * 3);
  const mask = new Uint8Array(S * S);
  const directionFor = (i: number, j: number): Vector3 => {
    const ax = (i + 0.5 - S / 2) * subIfov, ay = (S / 2 - (j + 0.5)) * subIfov;
    return norm3([forward[0] + ax * right[0] + ay * up[0], forward[1] + ax * right[1] + ay * up[1], forward[2] + ax * right[2] + ay * up[2]]);
  };
  const radius = bvh.radiusM;
  const shade = new Float64Array(3);
  for (let j = 0; j < S; j += 1) {
    for (let i = 0; i < S; i += 1) {
      const d = directionFor(i, j);
      const db = toBody(d);
      // Bounding-sphere reject.
      const along = -dot3(originBody, db);
      const cx = originBody[0] + along * db[0], cy = originBody[1] + along * db[1], cz = originBody[2] + along * db[2];
      if (cx * cx + cy * cy + cz * cz > radius * radius) continue;
      const hit = intersectBvh(bvh, originBody, db);
      if (!hit) continue;
      const p: Vector3 = [originBody[0] + hit.distanceM * db[0], originBody[1] + hit.distanceM * db[1], originBody[2] + hit.distanceM * db[2]];
      const facingFront = dot3(hit.normal, db) < 0;
      const material = mesh.materials[(facingFront ? mesh.front : mesh.back)[hit.triangle]!]!;
      const geometric: Vector3 = facingFront ? hit.normal : scale3(hit.normal, -1);
      shadeSurface(material, geometric, p, scale3(db, -1), sunBody, nadirBody, irradiance, earthShine, targetLit, shadows ? bvh : null, seed, selfFill, shade);
      const o = (j * S + i) * 3;
      target[o] = shade[0]!; target[o + 1] = shade[1]!; target[o + 2] = shade[2]!;
      mask[j * S + i] = 1;
    }
  }

  // Background behind the target, then its smear during the exposure.
  const background = renderBackground(S, directionFor, O, sunDir, irradiance, scene.timeUnixS, cloudCover, wind, seed, seaReflectance);
  const smear = backgroundSmear(scene, forward, right, up, sensor.exposureS, subIfov);
  const smeared = smearBackground(background.radiance, S, smear[0], smear[1]);
  const composite = new Float32Array(S * S * 3);
  for (let index = 0; index < S * S; index += 1) {
    const source = mask[index] ? target : smeared;
    for (let band = 0; band < 3; band += 1) composite[index * 3 + band] = source[index * 3 + band]!;
  }

  // Optics: diffraction + MTF + jitter, then pixel integration.
  const diffractionPx = BANDS.map(lambda => 0.42 * lambda * 1e-6 / sensor.apertureDiameterM / ifovRad);
  for (let band = 0; band < 3; band += 1) {
    const sigma = os * Math.hypot(diffractionPx[band]!, sensor.mtfBlurPx, sensor.jitterRad / ifovRad);
    blurBand(composite, S, S, sigma, band);
  }
  const pixels = frame * frame;
  const radiance = new Float32Array(pixels * 3);
  const coverage = new Float32Array(pixels);
  const inv = 1 / (os * os);
  for (let j = 0; j < S; j += 1) {
    const row = Math.floor(j / os);
    for (let i = 0; i < S; i += 1) {
      const out = row * frame + Math.floor(i / os);
      for (let band = 0; band < 3; band += 1) radiance[out * 3 + band]! += composite[(j * S + i) * 3 + band]! * inv;
      coverage[out]! += mask[j * S + i]! * inv;
    }
  }
  // White balance to sunlight, so white paint is white; pan averages the bands.
  for (let index = 0; index < pixels; index += 1) {
    for (let band = 0; band < 3; band += 1) radiance[index * 3 + band]! *= E0[1]! / E0[band]!;
    if (sensor.bands === "pan") {
      const mean = (radiance[index * 3]! + radiance[index * 3 + 1]! + radiance[index * 3 + 2]!) / 3;
      radiance[index * 3] = radiance[index * 3 + 1] = radiance[index * 3 + 2] = mean;
    }
  }

  // Exposure: for a sunlit target, set so white paint facing the Sun reaches exposureLevel of full
  // well (glints then saturate, as they do); in Earth's shadow, scaled to what there is to see.
  let reference = WHITE_REFERENCE_ALBEDO * irradiance[1]! / Math.PI;
  if (!targetLit) {
    const greens: number[] = [];
    for (let index = 0; index < pixels; index += 1) if (coverage[index]! > 0.5) greens.push(radiance[index * 3 + 1]!);
    if (greens.length < 20) for (let index = 0; index < pixels; index += 1) greens.push(radiance[index * 3 + 1]!);
    greens.sort((a, b) => a - b);
    reference = Math.max(reference / MAX_NIGHT_GAIN, greens[Math.floor(0.97 * (greens.length - 1))]!);
  }
  const gain = sensor.exposureLevel * sensor.fullWellElectrons / reference;
  const maxDn = 2 ** sensor.bits - 1;
  const gaussian = gaussianSource((options.noiseSeed ?? seed) + 7);
  const dn = new Uint16Array(pixels * 3);
  let targetSignal = 0, targetNoise = 0, targetCount = 0, saturated = 0;
  for (let index = 0; index < pixels; index += 1) {
    const shared = sensor.bands === "pan" ? gaussian() : 0;
    for (let band = 0; band < 3; band += 1) {
      const electrons = radiance[index * 3 + band]! * gain;
      const sigma = Math.sqrt(electrons + sensor.readNoiseElectrons ** 2);
      const measured = sensor.noise ? Math.max(0, electrons + sigma * (sensor.bands === "pan" ? shared : gaussian())) : electrons;
      const value = Math.round(Math.min(sensor.fullWellElectrons, measured) / sensor.fullWellElectrons * maxDn);
      dn[index * 3 + band] = value;
      if (value >= maxDn) saturated += 1;
      if (band === 1 && coverage[index]! > 0.5) { targetSignal += electrons; targetNoise += sigma; targetCount += 1; }
    }
  }

  // Product: stretch (white at the exposure reference), sRGB gamma, compression.
  const white = sensor.exposureLevel * maxDn * 1.15;
  const rgb = new Uint8ClampedArray(pixels * 3);
  for (let index = 0; index < pixels * 3; index += 1) {
    const linear = clamp((dn[index]! / white - blackPoint) / (1 - blackPoint), 0, 1);
    rgb[index] = Math.round(255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));
  }
  const product = sensor.jpegQuality > 0 ? jpegRoundTrip(rgb, frame, frame, sensor.jpegQuality, sensor.bands === "pan") : rgb;

  // Target extent across the frame.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let index = 0; index < pixels; index += 1) {
    if (coverage[index]! <= 0) continue;
    const x = index % frame, y = Math.floor(index / frame);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return {
    width: frame, height: frame, bits: sensor.bits, dn, rgb: product, coverage,
    geometry: {
      ...geometry,
      smearPx: Math.hypot(smear[0], smear[1]) / os,
      frameWidthM: frame * geometry.gsdM,
      targetSpanPx: Number.isFinite(minX) ? Math.hypot(maxX - minX + 1, maxY - minY + 1) : 0,
      diffractionBlurPx: diffractionPx[1]!,
    },
    radiometry: {
      meanTargetElectrons: targetCount > 0 ? targetSignal / targetCount : 0,
      snr: targetNoise > 0 ? targetSignal / targetNoise : 0,
      saturatedFraction: saturated / (pixels * 3),
    },
  };
}

/** At-sensor radiance (r, g, b) of a target surface point, body frame. */
function shadeSurface(
  material: TriangleMesh["materials"][number], geometric: Vector3, point: Vector3, view: Vector3, sun: Vector3, nadir: Vector3,
  irradiance: readonly number[], earthShine: readonly number[], lit: boolean, bvh: MeshBvh | null, seed: number, selfFill: number, out: Float64Array,
): void {
  let normal = geometric;
  if (material.crinkle) {
    // Crinkled foil: tilt the facet normal by smooth noise at a few-centimetre scale.
    const k = 22;
    const a = (valueNoise(point[0] * k + point[2] * 7, point[1] * k, seed + 11) - 0.5) * 3.4 * material.crinkle;
    const b = (valueNoise(point[1] * k + point[2] * 5, point[0] * k + 31, seed + 12) - 0.5) * 3.4 * material.crinkle;
    const helper: Vector3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const t1 = norm3(cross3(normal, helper)), t2 = cross3(normal, t1);
    normal = norm3([normal[0] + a * t1[0] + b * t2[0], normal[1] + a * t1[1] + b * t2[1], normal[2] + a * t1[2] + b * t2[2]]);
    if (dot3(normal, view) <= 0.02) normal = geometric;
  }
  const cosView = Math.max(0.02, dot3(normal, view));
  const cosSun = dot3(normal, sun);
  let sunlit = lit && cosSun > 0 && dot3(geometric, sun) > 0;
  if (sunlit && bvh) {
    const start: Vector3 = [point[0] + geometric[0] * 2e-3, point[1] + geometric[1] * 2e-3, point[2] + geometric[2] * 2e-3];
    if (intersectBvh(bvh, start, sun, Infinity, true)) sunlit = false;
  }
  // GGX specular with Schlick Fresnel and Smith–Schlick shadowing.
  let specularTerm = 0;
  let fresnelWeight = 0;
  if (sunlit) {
    const half = norm3([sun[0] + view[0], sun[1] + view[1], sun[2] + view[2]]);
    const alpha = Math.max(0.03, material.roughness * material.roughness);
    const cosHalf = Math.max(0, dot3(normal, half));
    const denominator = cosHalf * cosHalf * (alpha * alpha - 1) + 1;
    const distribution = alpha * alpha / (Math.PI * denominator * denominator);
    const k = alpha / 2;
    const shadowing = (cosSun / (cosSun * (1 - k) + k)) * (cosView / (cosView * (1 - k) + k));
    fresnelWeight = (1 - Math.max(0, dot3(view, half))) ** 5;
    specularTerm = distribution * shadowing / (4 * cosView);
  }
  const earthWeight = ((1 + dot3(normal, nadir)) / 2) ** 2;
  let mottle = 1;
  if (material.mottle) {
    const tile = material.tileM ?? 0.2;
    const cell = (value: number) => Math.floor(value / tile);
    mottle = 1 + material.mottle * 2 * (valueNoise(cell(point[0]) + 101 * cell(point[2]), cell(point[1]), seed + 13) - 0.5);
  }
  for (let band = 0; band < 3; band += 1) {
    const albedo = material.albedo[band]! * mottle;
    const f0 = material.metallic ? albedo : material.specular;
    const fresnel = f0 + (1 - f0) * fresnelWeight;
    const diffuse = material.metallic ? 0.04 * albedo : albedo * (1 - material.specular);
    const direct = sunlit ? irradiance[band]! * (diffuse / Math.PI * cosSun + fresnel * specularTerm) : 0;
    // Earth-shine is broad: diffuse plus a dull share of the specular reflectance.
    const fill = earthShine[band]! * earthWeight * (diffuse + (material.metallic ? 0.5 * albedo : 0)) / Math.PI
      // Light scattered off the vehicle's own sunlit surfaces, as a weak uniform fill.
      + (lit ? irradiance[band]! * selfFill * (diffuse + (material.metallic ? 0.3 * albedo : 0)) / Math.PI : 0);
    out[band] = direct + fill;
  }
}

function renderBackground(
  size: number, directionFor: (i: number, j: number) => Vector3, origin: Vector3, sun: Vector3, irradiance: readonly number[],
  timeUnixS: number, cloudCover: number, windSpeedMS: number, seed: number, seaReflectance: readonly number[],
): Background {
  const radiance = new Float32Array(size * size * 3);
  const kind = new Uint8Array(size * size);
  const { rayleigh, aerosol } = opticalDepths(BACKGROUND_VISIBILITY_KM);
  const tau = BANDS.map((_lambda, band) => rayleigh[band]! + aerosol[band]!);
  const scattering = BANDS.map((_lambda, band) => rayleigh[band]! + 0.9 * aerosol[band]!);
  const m = eciToEcefMatrix(timeUnixS);
  const threshold = cloudThreshold(cloudCover, seed + 50);
  const slopeVariance = 0.003 + 0.00512 * windSpeedMS;
  const sphere = Math.sqrt(2 * Math.PI * EARTH_A / 8000);
  const cloudAt = fbmAlong(2500, seed + 50, 6), cloudTextureAt = fbmAlong(180, seed + 60, 4), seaAt = fbmAlong(45, seed + 70, 3), leastSun = Math.sin(1 * DEG);
  /** Light from past the Earth's edge: single scattering along the tangent path, if that path is sunlit. */
  const limb = (i: number, j: number): void => {
    const d = directionFor(i, j), o = (j * size + i) * 3, along = -dot3(origin, d);
    if (along <= 0) return;
    const tangent: Vector3 = [origin[0] + along * d[0], origin[1] + along * d[1], origin[2] + along * d[2]];
    const height = Math.hypot(...tangent) - EARTH_A;
    if (height > LIMB_TOP_M) return;
    kind[j * size + i] = 1;
    const cosScatter = dot3(sun, d), rayleighPhase = 0.75 * (1 + cosScatter * cosScatter), aerosolPhase = (1 - 0.49) / (1 + 0.49 - 1.4 * cosScatter) ** 1.5;
    const lit = smoothstep(-0.06, 0.04, dot3(norm3(tangent), sun));
    for (let band = 0; band < 3; band += 1) {
      const tauTangent = tau[band]! * sphere * Math.exp(-Math.max(0, height) / 8000);
      radiance[o + band] = irradiance[band]! * lit * (rayleighPhase * 0.8 + aerosolPhase * 0.2) / (4 * Math.PI) * (1 - Math.exp(-tauTangent)) * Math.exp(-0.15 * tauTangent);
    }
  };
  /**
   * All that changes smoothly over the ground: map coordinates for clouds and waves (two), then for each band what
   * open sea sends up for its texture and besides it, what cloud does, and the light of the air before them, all
   * as they reach the sensor. False off the Earth.
   */
  const ground = (i: number, j: number, out: Float64Array, at: number): boolean => {
    const d = directionFor(i, j), t = rayEllipsoid(origin, d);
    if (t === null) return false;
    const cosScatter = dot3(sun, d);
    const rayleighPhase = 0.75 * (1 + cosScatter * cosScatter);
    const aerosolPhase = (1 - 0.49) / (1 + 0.49 - 1.4 * cosScatter) ** 1.5;
    const p: Vector3 = [origin[0] + t * d[0], origin[1] + t * d[1], origin[2] + t * d[2]];
    const normal = norm3([p[0] / (EARTH_A * EARTH_A), p[1] / (EARTH_A * EARTH_A), p[2] / (EARTH_B * EARTH_B)]);
    const view: Vector3 = [-d[0], -d[1], -d[2]];
    const muS = dot3(normal, sun), muV = Math.max(0.01, dot3(normal, view));
    // Earth-fixed.
    const ex = m[0] * p[0] + m[1] * p[1] + m[2] * p[2], ey = m[3] * p[0] + m[4] * p[1] + m[5] * p[2], ez = m[6] * p[0] + m[7] * p[1] + m[8] * p[2];
    const latitude = Math.asin(clamp(ez / Math.hypot(ex, ey, ez), -1, 1)), longitude = Math.atan2(ey, ex);
    out[at] = longitude * EARTH_A * Math.cos(latitude); out[at + 1] = latitude * EARTH_A;
    const elevationDeg = Math.asin(clamp(muS, -1, 1)) / DEG;
    const twilight = elevationDeg < 1 ? 10 ** (0.35 * (elevationDeg - 1)) : 1;
    const effective = Math.max(muS, leastSun);
    const sunMass = airMass(Math.asin(effective)), viewMass = airMass(Math.asin(muV)), beamMass = effective === muS || muS <= 0 ? sunMass : airMass(Math.asin(muS));
    let glint = 0;
    if (muS > 0) {
      const half = norm3([sun[0] + view[0], sun[1] + view[1], sun[2] + view[2]]);
      const cosHalf = dot3(normal, half);
      if (cosHalf > 0) {
        const tan2 = (1 - cosHalf * cosHalf) / (cosHalf * cosHalf);
        const fresnel = 0.02 + 0.98 * (1 - Math.max(0, dot3(view, half))) ** 5;
        glint = fresnel * Math.exp(-tan2 / slopeVariance) / (Math.PI * slopeVariance * cosHalf ** 4) / (4 * muV);
      }
    }
    for (let band = 0; band < 3; band += 1) {
      const e0 = irradiance[band]!, through = Math.exp(-tau[band]! * viewMass), to = at + 2 + band * 4;
      const beam = muS > 0 ? e0 * Math.exp(-tau[band]! * beamMass) : 0;
      const sky = e0 * effective * (1 - Math.exp(-scattering[band]! * sunMass)) * 0.5 * twilight;
      out[to] = seaReflectance[band]! / Math.PI * (beam * Math.max(0, muS) + sky) * through;
      out[to + 1] = (glint * beam + 0.02 * sky / Math.PI) * through;
      out[to + 2] = CLOUD_ALBEDO / Math.PI * (e0 * Math.max(0, muS) * Math.exp(-0.3 * tau[band]! * sunMass) + 2 * sky) * through;
      const phaseAlbedo = (rayleigh[band]! * rayleighPhase + 0.9 * aerosol[band]! * aerosolPhase) / tau[band]!;
      out[to + 3] = e0 * phaseAlbedo / (4 * Math.PI) * (1 / sunMass) / (1 / sunMass + 1 / viewMass) * (1 - Math.exp(-tau[band]! * (sunMass + viewMass))) * twilight;
    }
    return true;
  };
  /** Clouds and waves over the smooth part. */
  const finish = (i: number, j: number, at: Float64Array): void => {
    const X = at[0]!, Y = at[1]!, o = (j * size + i) * 3;
    kind[j * size + i] = 2;
    const cloud = threshold === -Infinity ? 1 : threshold === Infinity ? 0 : smoothstep(threshold - 0.015, threshold + 0.06, cloudAt(X, Y));
    // Neither is looked at where the other hides it.
    const cloudTexture = cloud > 0 ? 0.8 + 0.35 * cloudTextureAt(X, Y) : 0;
    const sea = cloud < 1 ? 1 + 0.5 * (seaAt(X, Y) - 0.5) : 0;
    for (let band = 0, k = 2; band < 3; band += 1, k += 4) radiance[o + band] = (at[k]! * sea + at[k + 1]!) * (1 - cloud) + at[k + 2]! * cloudTexture * cloud + at[k + 3]! * (1 - 0.6 * cloud);
  };
  // A frame takes in a few hundred metres of ground, over which the smooth part is all but linear: it is worked
  // out at the corners of blocks and drawn between them, unless a block's middle shows that this would be off.
  const nodes = Math.ceil(size / GROUND_BLOCK) + 1, known = new Float64Array(nodes * nodes * GROUND_TERMS), hits = new Uint8Array(nodes * nodes);
  for (let y = 0; y < nodes; y += 1) for (let x = 0; x < nodes; x += 1) hits[y * nodes + x] = ground(x * GROUND_BLOCK, y * GROUND_BLOCK, known, (y * nodes + x) * GROUND_TERMS) ? 1 : 0;
  const middle = new Float64Array(GROUND_TERMS), here = new Float64Array(GROUND_TERMS), step = new Float64Array(GROUND_TERMS);
  for (let y = 0; y + 1 < nodes; y += 1) {
    for (let x = 0; x + 1 < nodes; x += 1) {
      const node = y * nodes + x, a = node * GROUND_TERMS, b = a + GROUND_TERMS, c = a + nodes * GROUND_TERMS, d = c + GROUND_TERMS;
      const i0 = x * GROUND_BLOCK, j0 = y * GROUND_BLOCK, i1 = Math.min(size, i0 + GROUND_BLOCK), j1 = Math.min(size, j0 + GROUND_BLOCK);
      let even = hits[node]! + hits[node + 1]! + hits[node + nodes]! + hits[node + nodes + 1]! === 4 && ground(i0 + GROUND_BLOCK / 2, j0 + GROUND_BLOCK / 2, middle, 0);
      for (let k = 0; even && k < GROUND_TERMS; k += 1) even = Math.abs((known[a + k]! + known[b + k]! + known[c + k]! + known[d + k]!) / 4 - middle[k]!) <= (k < 2 ? GROUND_OFF_M : GROUND_OFF * Math.abs(middle[k]!));
      for (let j = j0; j < j1; j += 1) {
        if (!even) { for (let i = i0; i < i1; i += 1) if (ground(i, j, here, 0)) finish(i, j, here); else limb(i, j); continue; }
        const v = (j - j0) / GROUND_BLOCK;
        for (let k = 0; k < GROUND_TERMS; k += 1) { const left = known[a + k]! + (known[c + k]! - known[a + k]!) * v; here[k] = left; step[k] = (known[b + k]! + (known[d + k]! - known[b + k]!) * v - left) / GROUND_BLOCK; }
        for (let i = i0; i < i1; i += 1) { finish(i, j, here); for (let k = 0; k < GROUND_TERMS; k += 1) here[k]! += step[k]!; }
      }
    }
  }
  return { radiance, kind };
}
/** Side of the blocks, sub-pixels; the terms; and how far off a block's middle may be, in map metres and as a part of each radiance. */
const GROUND_BLOCK = 16, GROUND_TERMS = 14, GROUND_OFF_M = 1e-4, GROUND_OFF = 2e-7;

/**
 * How far the background moves across the frame during the exposure, in sub-pixels (x right,
 * y down): the camera tracks the target, so the Earth (or limb) behind it sweeps past at the
 * difference of the two lines of sight's angular rates.
 */
function backgroundSmear(scene: NeiScene, forward: Vector3, right: Vector3, up: Vector3, exposureS: number, subIfov: number): [number, number] {
  if (exposureS <= 0) return [0, 0];
  const O = scene.observerEciM;
  let t = rayEllipsoid(O, forward);
  if (t === null) {
    const along = -dot3(O, forward);
    if (along <= 0) return [0, 0];
    t = along;
  }
  const P: Vector3 = [O[0] + t * forward[0], O[1] + t * forward[1], O[2] + t * forward[2]];
  const angularRate = (relative: Vector3, rate: Vector3): Vector3 => {
    const distance = Math.hypot(...relative), unit = scale3(relative, 1 / distance);
    const perpendicular = sub3(rate, scale3(unit, dot3(rate, unit)));
    return scale3(perpendicular, 1 / distance);
  };
  const pointVelocity: Vector3 = [-EARTH_ROTATION_RAD_S * P[1], EARTH_ROTATION_RAD_S * P[0], 0];
  const background = angularRate(sub3(P, O), sub3(pointVelocity, scene.observerVelocityEciMps));
  const tracked = angularRate(sub3(scene.targetEciM, O), sub3(scene.targetVelocityEciMps, scene.observerVelocityEciMps));
  const sweep = scale3(sub3(background, tracked), exposureS);
  return [dot3(sweep, right) / subIfov, -dot3(sweep, up) / subIfov];
}

function smearBackground(data: Float32Array, size: number, dx: number, dy: number): Float32Array {
  const length = Math.hypot(dx, dy);
  if (length < 0.5) return data;
  const limit = size / 2;
  const scaleDown = length > limit ? limit / length : 1;
  const sx = dx * scaleDown, sy = dy * scaleDown;
  const samples = Math.ceil(Math.hypot(sx, sy)) + 1;
  // Every pixel takes its samples from the same places around it, each between four pixels. Neighbouring
  // samples share most of theirs, so what each place counts for is added up first.
  const reach = Math.ceil(Math.max(Math.abs(sx), Math.abs(sy)) / 2) + 1, across = 2 * reach + 1, weights = new Float64Array(across * across);
  for (let k = 0; k < samples; k += 1) {
    const f = k / (samples - 1) - 0.5, x = f * sx + reach, y = f * sy + reach, x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0, at = y0 * across + x0;
    weights[at]! += (1 - tx) * (1 - ty) / samples;
    if (tx > 0) weights[at + 1]! += tx * (1 - ty) / samples;
    if (ty > 0) weights[at + across]! += (1 - tx) * ty / samples;
    if (tx > 0 && ty > 0) weights[at + across + 1]! += tx * ty / samples;
  }
  const taps = [...weights.keys()].filter(at => weights[at]! > 0);
  const out = new Float32Array(data.length), wide = (size + 2 * reach) * 3, held = new Float32Array(wide * size), sums = new Float64Array(size * 3);
  // The edge pixels are held outside the frame.
  for (let j = 0; j < size; j += 1) {
    for (let i = -reach; i < size + reach; i += 1) {
      const from = (j * size + clamp(i, 0, size - 1)) * 3, to = j * wide + (i + reach) * 3;
      held[to] = data[from]!; held[to + 1] = data[from + 1]!; held[to + 2] = data[from + 2]!;
    }
  }
  for (let j = 0; j < size; j += 1) {
    sums.fill(0);
    for (let k = 0; k < taps.length; k += 4) {
      const [a, b, c, d] = [k, k + 1, k + 2, k + 3].map(n => { const at = taps[n]; return at === undefined ? 0 : clamp(j + Math.floor(at / across) - reach, 0, size - 1) * wide + at % across * 3; }) as [number, number, number, number];
      const wa = weights[taps[k]!]!, wb = weights[taps[k + 1] ?? -1] ?? 0, wc = weights[taps[k + 2] ?? -1] ?? 0, wd = weights[taps[k + 3] ?? -1] ?? 0;
      for (let i = 0; i < sums.length; i += 1) sums[i]! += wa * held[a + i]! + wb * held[b + i]! + wc * held[c + i]! + wd * held[d + i]!;
    }
    out.set(sums, j * size * 3);
  }
  return out;
}

function blurBand(data: Float32Array, width: number, height: number, sigma: number, band: number): void {
  if (sigma < 0.2) return;
  const radius = Math.ceil(sigma * 3);
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k += 1) { kernel[k + radius] = Math.exp(-k * k / (2 * sigma * sigma)); sum += kernel[k + radius]!; }
  for (let k = 0; k < kernel.length; k += 1) kernel[k]! /= sum;
  convolveBand(data, width, height, band, kernel);
}

// --- Compression and display -----------------------------------------------------------------

const JPEG_LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const JPEG_CHROMA = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99];
const DCT = (() => {
  const table = new Float64Array(64);
  for (let k = 0; k < 8; k += 1) for (let n = 0; n < 8; n += 1) table[k * 8 + n] = (k === 0 ? Math.SQRT1_2 : 1) / 2 * Math.cos((2 * n + 1) * k * Math.PI / 16);
  return table;
})();

function quantTable(base: readonly number[], quality: number): Float64Array {
  const q = clamp(Math.round(quality), 1, 100);
  const factor = q < 50 ? 5000 / q : 200 - 2 * q;
  return Float64Array.from(base, value => clamp(Math.floor((value * factor + 50) / 100), 1, 255));
}

/** One plane through 8×8 DCT, quantisation and back (in place). */
function dctPlane(plane: Float64Array, width: number, height: number, table: Float64Array): void {
  const block = new Float64Array(64), temp = new Float64Array(64);
  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) block[y * 8 + x] = plane[Math.min(height - 1, by + y) * width + Math.min(width - 1, bx + x)]! - 128;
      // Forward: rows then columns.
      for (let y = 0; y < 8; y += 1) for (let k = 0; k < 8; k += 1) { let s = 0; for (let n = 0; n < 8; n += 1) s += DCT[k * 8 + n]! * block[y * 8 + n]!; temp[y * 8 + k] = s; }
      for (let x = 0; x < 8; x += 1) for (let k = 0; k < 8; k += 1) { let s = 0; for (let n = 0; n < 8; n += 1) s += DCT[k * 8 + n]! * temp[n * 8 + x]!; block[k * 8 + x] = s; }
      for (let k = 0; k < 64; k += 1) block[k] = Math.round(block[k]! / table[k]!) * table[k]!;
      // Inverse.
      for (let x = 0; x < 8; x += 1) for (let n = 0; n < 8; n += 1) { let s = 0; for (let k = 0; k < 8; k += 1) s += DCT[k * 8 + n]! * block[k * 8 + x]!; temp[n * 8 + x] = s; }
      for (let y = 0; y < 8; y += 1) for (let n = 0; n < 8; n += 1) { let s = 0; for (let k = 0; k < 8; k += 1) s += DCT[k * 8 + n]! * temp[y * 8 + k]!; block[y * 8 + n] = s; }
      for (let y = 0; y < 8 && by + y < height; y += 1) for (let x = 0; x < 8 && bx + x < width; x += 1) plane[(by + y) * width + bx + x] = block[y * 8 + x]! + 128;
    }
  }
}

/** JPEG-style lossy round trip of 8-bit RGB: YCbCr, 4:2:0 chroma, 8×8 DCT quantised at a quality 1–100. */
export function jpegRoundTrip(rgb: Uint8ClampedArray, width: number, height: number, quality: number, grey = false): Uint8ClampedArray {
  const pixels = width * height;
  const Y = new Float64Array(pixels);
  const cw = Math.ceil(width / 2), ch = Math.ceil(height / 2);
  const Cb = new Float64Array(cw * ch), Cr = new Float64Array(cw * ch), counts = new Float64Array(cw * ch);
  for (let index = 0; index < pixels; index += 1) {
    const r = rgb[index * 3]!, g = rgb[index * 3 + 1]!, b = rgb[index * 3 + 2]!;
    Y[index] = 0.299 * r + 0.587 * g + 0.114 * b;
    const c = Math.floor(Math.floor(index / width) / 2) * cw + Math.floor((index % width) / 2);
    Cb[c]! += 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    Cr[c]! += 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    counts[c]! += 1;
  }
  for (let c = 0; c < cw * ch; c += 1) { Cb[c]! /= counts[c]!; Cr[c]! /= counts[c]!; }
  dctPlane(Y, width, height, quantTable(JPEG_LUMA, quality));
  if (!grey) {
    const chroma = quantTable(JPEG_CHROMA, quality);
    dctPlane(Cb, cw, ch, chroma);
    dctPlane(Cr, cw, ch, chroma);
  }
  const out = new Uint8ClampedArray(pixels * 3);
  for (let index = 0; index < pixels; index += 1) {
    const x = index % width, y = Math.floor(index / width);
    // Bilinear chroma upsampling from the 2×2 cell centres.
    const fx = clamp((x - 0.5) / 2, 0, cw - 1), fy = clamp((y - 0.5) / 2, 0, ch - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(cw - 1, x0 + 1), y1 = Math.min(ch - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
    const sample = (plane: Float64Array) => (plane[y0 * cw + x0]! * (1 - tx) + plane[y0 * cw + x1]! * tx) * (1 - ty) + (plane[y1 * cw + x0]! * (1 - tx) + plane[y1 * cw + x1]! * tx) * ty;
    const yy = Y[index]!, cb = grey ? 0 : sample(Cb) - 128, cr = grey ? 0 : sample(Cr) - 128;
    out[index * 3] = yy + 1.402 * cr;
    out[index * 3 + 1] = yy - 0.344136 * cb - 0.714136 * cr;
    out[index * 3 + 2] = yy + 1.772 * cb;
  }
  return out;
}

/** Display RGBA of an NEI product, enlarged by an integer factor with bicubic (Catmull–Rom) interpolation. */
export function neiToRgba(image: Pick<NeiImage, "width" | "height" | "rgb">, upsample = 1): { rgba: Uint8ClampedArray; width: number; height: number } {
  if (!Number.isInteger(upsample) || upsample < 1 || upsample > 8) throw new RangeError("upsample must be an integer from 1 to 8");
  const { width, height, rgb } = image;
  const W = width * upsample, H = height * upsample;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const cubic = (t: number): [number, number, number, number] => {
    const t2 = t * t, t3 = t2 * t;
    return [(-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2];
  };
  for (let Y = 0; Y < H; Y += 1) {
    const fy = (Y + 0.5) / upsample - 0.5, y0 = Math.floor(fy), wy = cubic(fy - y0);
    for (let X = 0; X < W; X += 1) {
      const fx = (X + 0.5) / upsample - 0.5, x0 = Math.floor(fx), wx = cubic(fx - x0);
      const o = (Y * W + X) * 4;
      for (let band = 0; band < 3; band += 1) {
        let value = 0;
        for (let m = 0; m < 4; m += 1) {
          const yy = clamp(y0 - 1 + m, 0, height - 1);
          for (let n = 0; n < 4; n += 1) value += wy[m]! * wx[n]! * rgb[(yy * width + clamp(x0 - 1 + n, 0, width - 1)) * 3 + band]!;
        }
        rgba[o + band] = value;
      }
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width: W, height: H };
}
