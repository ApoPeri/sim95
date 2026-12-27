import {
  AdditiveBlending,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  NearestFilter,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Line,
  LineBasicMaterial,
  LineSegments,
  Material,
  NoColorSpace,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NormalBlending,
  CanvasTexture,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Ray,
  Raycaster,
  Scene,
  ShaderMaterial,
  Sphere,
  Texture,
  SphereGeometry,
  Vector2,
  Quaternion as ThreeQuaternion,
  Vector3 as ThreeVector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  DEG_TO_RAD,
  EARTH_MU_M3_S2,
  TAU,
  WGS84_SEMI_MAJOR_AXIS_M,
  WGS84_SEMI_MINOR_AXIS_M,
} from "../../core/constants.ts";
import { ageOfDataAt, type CoverageResult } from "../../core/access/coverage.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../core/frames/geodesy.ts";
import type { NetworkEdge } from "../../core/network/network.ts";
import { ephemerisSpan, propagateEphemeris, type SatelliteEphemeris } from "../../core/propagation/ephemeris.ts";
import { snapshotTargetResolver } from "../../core/scenario/mission.ts";
import { ConstellationHandles, type ConstellationMember } from "./constellation-handles.ts";
import type { HandleTool, HandleView } from "./handle-kit.ts";
import { type CoverageRegion, RegionHandles, type RegionShape } from "./region-handles.ts";
import { SensorHandles } from "./sensor-handles.ts";
import type { ViewEdit } from "./view-edit.ts";
import { WaypointHandles } from "./waypoint-handles.ts";
import { type CapEdge, CapLayout, closedCapEdge, createCapGeometry, MOST_CAP_RINGS, newCapEdge, ringsFor, widestCellRad } from "./sensor-caps.ts";
import { capGrid, castCapRays, RAY_EARTH, RAY_MOON, RAY_SPACE } from "../../core/sensors/cap-rays.ts";
import { boundaryDirection, intersectEarthRay, mountedSensors, sensorBasis, sensorCutoutHalfAngleRad, sensorFootprint, sensorRayEnd, type SensorSurfaces, type SensorTargetResolver } from "../../core/sensors/sensors.ts";
import { buildCoverageSurface, type CoverageSurface } from "../../core/access/coverage-surface.ts";
import { computeCustomFootprint, computeGsdFootprint, scalarToColor, type FootprintField } from "../../core/sensors/footprint-fields.ts";
import type { FieldJob, FieldReply } from "./field-worker.ts";
import { computeRequiredEirpFootprint, type RequiredEirpFootprint } from "../../core/network/rf.ts";
import { buildFoldGrid, computeFoldCounts, FOLD_COLORS, type FoldGrid, type FoldSatellite } from "../../core/access/fold.ts";
import { add, magnitude, scale, subtract } from "../../core/vector.ts";
import type { CartesianState, CentralBody, Frame, Mission, MissionSnapshot, SatelliteAsset, SatelliteSnapshot, Sensor, Vector3 } from "../../core/types.ts";
import { fromRenderCoordinates, liftRenderPointAboveEarth, toRenderCoordinates } from "./render-frame.ts";
import { atmosphereShader, cloudShader, dayNightShader, surfaceShader } from "./earth-shaders.ts";
import { DEFAULT_LINK_STYLE, DEFAULT_SENSOR_STYLE, inkColor, loadWorldMap, MAP_THEME_STYLES, mapLines, themeMaterial, themeTexture, type LinkStyle, type MapTheme, type SensorStyle } from "./map-theme.ts";
import { loadCloudTexture, loadEarthDetail, loadEarthTextures } from "./earth-textures.ts";
import { SkyGrid, type SkyGridFrame } from "./sky-grid.ts";
import { SkyDome, type SkyMode } from "./sky-dome.ts";
import { AtmospherePass, atmosphereStrength } from "./atmosphere-pass.ts";
import type { FilmLight } from "../cinematic/film-light.ts";
import { GLOW_LAYER, GlowPass } from "./glow-pass.ts";
import { RenderScale, softwareRendered } from "./render-scale.ts";
import { solarIlluminationFraction, solarIlluminationFractionEarthMoon } from "../../core/environment/eclipse.ts";
import { subsolarPoint, sunDirectionEci, sunPositionEciM } from "../../core/environment/sun.ts";
import { enuAxesEcef } from "../../core/frames/local-frames.ts";

export interface ReachabilitySurface {
  readonly trianglesM: Float32Array;
  readonly color: string;
  readonly opacity: number;
}
import { eciToEcef, eciToEcefMatrix, eciVectorToEcef, isSimplifiedFrames } from "../../core/frames/frames.ts";
import type { AttitudeOffset, OrbitalElements } from "../../core/types.ts";
import { ORBIT_HANDLE_COLOR, MAX_KIN_MEMBERS, ORBIT_HANDLE_SYMBOL, ORBIT_HANDLES, OrbitHandles } from "./orbit-handles.ts";
import { dragShape, epochElementsForShape, handleChange, nudgeShape, orbitShapeFromState, showsAsCircular, type ElementChange, type OrbitEditLimits, type OrbitHandle, type OrbitShape } from "../../core/propagation/orbit-edit.ts";

/** One live orbit edit from the handles; `group` makes it a whole-constellation change. */
export interface OrbitEdit {
  readonly satelliteId: string;
  readonly orbit: OrbitalElements;
  readonly gesture: string;
  readonly done: boolean;
  readonly group?: { readonly groupId: string; readonly change: ElementChange };
}
import { SpacecraftModel, type RingKind } from "./spacecraft-model.ts";
import { VehicleShapes } from "./vehicle-shapes.ts";
import { MegaconstellationPoints } from "./megaconstellation-points.ts";
import type { TrailEndSet, TrailEnds, TrailKind, TrailSpan, TrailSpans } from "./trail-set.ts";
import type { TrailColor } from "./trail-arena.ts";
import { maneuverTimeline } from "../../core/maneuvers/propulsion.ts";
import { TrailArena } from "./trail-arena.ts";
import type { TrailPoint } from "../../core/view/trail-cache.ts";
import { type OrbitCurve, OrbitCurves, keplerBasis, pathRun } from "./orbit-curves.ts";
import { type CurveRun, type CurveSource, SmoothDetail, finiteTangents, hermiteSag, pixelsPerRadian, sagAttribute, smoothUniforms } from "./smooth-lines.ts";
import { GroundPatch } from "./ground-patch.ts";
import { vehicleShapeSpanM } from "../../core/spacecraft/vehicle-shape.ts";
import { NetworkChainOverlay, type ChainNode } from "./network-chain.ts";
import { ManeuverOverlay, type ManeuverScenePlan } from "./maneuver-overlay.ts";
import { MoonOverlay } from "./moon-overlay.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../../core/environment/moon.ts";
import { attitudeCentre, satelliteBody } from "../../core/scenario/central-body.ts";
import { moonPoleEci, selenographicToMoonFixed } from "../../core/environment/moon-orientation.ts";
import { moonSurface } from "../../core/frames/body-surface.ts";
import { coneWallDistance, leastConeWallDistance } from "./near-plane.ts";

export type PassTrailKind = "groundTrack" | "ecef" | "eci";

export interface PassOverlayPass {
  readonly satelliteId: string;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly label: string;
  // One entry per drawn trail kind, plus the annotation anchor for each.
  readonly tracks: { readonly [K in PassTrailKind]?: readonly Vector3[] };
  readonly apex: { readonly [K in PassTrailKind]?: Vector3 };
}

export interface PassOverlay {
  readonly kinds: readonly PassTrailKind[];
  readonly footprintEcefM: readonly Vector3[];
  readonly passes: readonly PassOverlayPass[];
  // Seconds either side of the displayed instant whose passes are drawn, or null for all
  // of them. Passes spanning the instant are always drawn bright and annotated.
  readonly windowS: number | null;
}

export interface CameraView {
  readonly position: Vector3;
  readonly target: Vector3;
  readonly up: Vector3;
  /** Vertical field of view, degrees; the current one when left out. */
  readonly fovDeg?: number;
}

/** The viewer's own field of view, degrees (vertical). */
export const DEFAULT_FOV_DEG = 42;

export interface ViewerOptions {
  readonly selectedSatelliteId: string | null;
  readonly selectedStationId: string | null;
  readonly selectedMoverId: string | null;
  readonly showOrbits: boolean;
  readonly showGroundTrack: boolean;
  readonly showFootprints: boolean;
  readonly showLinks: boolean;
  readonly networkEdges: readonly NetworkEdge[];
  // Node IDs of the active routed chain, source first; drawn as a highlighted overlay.
  readonly networkChain?: readonly string[] | null;
  // Per-hop length readouts on the routed chain (default on).
  readonly showLinkLengths?: boolean;
  readonly showSatellites?: boolean;
  // The selected satellite's 3D bus model, and its attitude-offset rings. Both off unless asked for.
  readonly showModel?: boolean;
  readonly showAttitudeRings?: boolean;
  /** Draggable handles on the selected satellite's orbit (periapsis, apoapsis, node, inclination, satellite). */
  readonly showOrbitHandles?: boolean;
  /** A constellation chosen in the tree: its orbit handles move every member together. */
  readonly orbitHandleGroupId?: string | null;
  /** The custom coverage region, drawn on its body with handles to resize it. */
  readonly coverageRegion?: CoverageRegion | null;
  readonly showNames?: boolean;
  readonly showSensors?: boolean;
  readonly showClouds?: boolean;
  // The latitude/longitude graticule on the surface; off unless asked for.
  readonly showGrid?: boolean;
  /** Globe style (default natural): see map-theme.ts. */
  readonly mapTheme?: MapTheme;
  readonly showEciAxes?: boolean;
  readonly showEcefAxes?: boolean;
  readonly showEciTrail?: boolean;
  readonly showEcefTrail?: boolean;
  readonly showTrailGroundTrack?: boolean;
  /** The inertial path near the Moon, as seen from the Moon: loops about it instead of a wave along its orbit. */
  readonly showMoonTrail?: boolean;
  /** Each trail kind's runs of cached cells, per satellite (see trail-set.ts). */
  readonly trails?: TrailSpans;
  /** The pieces joining each run of cells to the exact window edges; new every frame. */
  readonly trailEnds?: TrailEndSet;
  readonly rpoTrail?: readonly Vector3[];
  // The Moon and the Earth–Moon libration points; the Moon is on unless turned off.
  readonly showMoon?: boolean;
  readonly showLagrangePoints?: boolean;
  // Rotate the inertial scene with the Earth–Moon line (Earth-centred synodic view).
  readonly earthMoonRotating?: boolean;
  // The sky behind the scene: stars, a sunlit daytime sky, or whichever the Sun gives near the ground.
  readonly skyMode?: SkyMode;
  // Atmospheric haze and aberration for views from near the ground (on unless false).
  readonly atmosphereEffects?: boolean;
  /** Draw the worlds and the sky with the slower film renderer (cinematic/film-light.ts), on the natural map. */
  readonly filmLight?: boolean;
  /** With film light: the Moon's mountains and their shadows, worked out the first time this is asked for. */
  readonly lunarTerrain?: boolean;
  /** A soft glow around network links and city lights (natural map only); off when absent. */
  readonly glow?: boolean;
}

/** Eye height of the interactive ground view above its site, m (as for cinematic ground shots). */
const GROUND_VIEW_EYE_HEIGHT_M = 200;
/** A tracked satellite below this elevation is waited for on the horizon, radians. */
const GROUND_VIEW_MIN_TRACK_ELEVATION_RAD = 2 * Math.PI / 180;
const GROUND_VIEW_FOV_DEG = 60;

/** The interactive ground-to-space view's site and where it is looking. */
export interface GroundViewState {
  readonly kind: "station" | "mover";
  readonly id: string;
  /** Degrees clockwise from north. */
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  readonly fovDeg: number;
  /** The satellite the view follows, if any. */
  readonly trackId: string | null;
}

/** Distance (Earth radii) the far plane must reach to include the Moon and L3–L5 with margin. */
const MOON_SCENE_RADIUS = 72;
/** How long the view takes to glide back onto a satellite its orbit handles moved, ms. */
const FOLLOW_RESUME_MS = 450;
/** Closest the camera may come to a followed satellite or mover: about 5 m, in Earth radii. */
const FOLLOW_MIN_DISTANCE = 8e-7;
/** Most ordinary satellite names placed in one frame. */
const MAX_ORDINARY_NAMES = 250;
/** Where the renderer takes a set of markers to be when it orders what it draws. Markers are opaque, so any order draws the same; their true bounds cost a pass over all of them. */
const MARKER_BOUNDS = new Sphere();
/** Smallest near plane: about 6 mm, so a close-up of a vehicle a few metres across is never cut. */
const NEAR_FLOOR = 1e-9;
/** Lowest the camera may go above the ellipsoid, m. */
const CAMERA_MIN_ALTITUDE_M = 2;

type CoverageMetric = "coverageFraction" | "maxGapS" | "meanTimeToAccessS" | "ageOfDataS" | "accessCount";
type CoverageScaleStop = { readonly thresholdS: number; readonly color: string };
type MarkerMesh = InstancedMesh<BufferGeometry, MeshBasicMaterial>;
type SegmentLine = LineSegments<BufferGeometry, LineBasicMaterial>;

interface AxisLabel {
  readonly element: HTMLSpanElement;
  readonly position: ThreeVector3;
  readonly parent: Group;
}

const orbitSamples = 256;
/** An ephemeris satellite's ECI path over its table, as orbitSamples + 1 points (cached per table). */
const ephemerisPaths = new WeakMap<SatelliteEphemeris, readonly Vector3[]>();
function ephemerisPath(ephemeris: SatelliteEphemeris): readonly Vector3[] {
  const cached = ephemerisPaths.get(ephemeris);
  if (cached) return cached;
  const { startUnixS, endUnixS } = ephemerisSpan(ephemeris);
  const path = Array.from({ length: orbitSamples + 1 }, (_, index) => propagateEphemeris(ephemeris, startUnixS + (endUnixS - startUnixS) * index / orbitSamples).positionM);
  ephemerisPaths.set(ephemeris, path);
  return path;
}
/** An ephemeris satellite's path as a smooth run (render coordinates, time), finer where it bends. */
const ephemerisRuns = new WeakMap<SatelliteEphemeris, ReturnType<typeof pathRun>>();
function ephemerisRun(ephemeris: SatelliteEphemeris): ReturnType<typeof pathRun> {
  const cached = ephemerisRuns.get(ephemeris);
  if (cached) return cached;
  const { startUnixS, endUnixS } = ephemerisSpan(ephemeris);
  const run = pathRun(t => propagateEphemeris(ephemeris, t), startUnixS, endUnixS, orbitSamples);
  ephemerisRuns.set(ephemeris, run);
  return run;
}
const orbitCurve = (satellite: SatelliteAsset): OrbitCurve => satellite.ephemeris
  ? { kind: "path", run: ephemerisRun(satellite.ephemeris) }
  : { kind: "kepler", basis: keplerBasis(satellite.orbit), samples: orbitSamples };
const footprintSamples = 128;
const SPEED_OF_LIGHT_M_S = 299_792_458;
const formatKm = (meters: number): string => `${Math.round(meters / 1000).toLocaleString("en-US")} km`;
const sensorSamples = 64;
export { SENSOR_DISPLAY_LIMIT } from "./render-limits.ts";
const sensorSurfaceOffset = 1.004;
const GLOW_STRENGTH = 0.5;
const surfaceOverlayScale = 1.0012;
const atmosphereShellRadius = 1.06;
// Below this camera radius the limb glow has faded out (see atmosphereShader).
const atmosphereMinCameraRadius = 1.006;
const cloudShellRadius = 1.012;
const activeViewers = new Set<OrbitViewer>();
const ZERO_VECTOR = new ThreeVector3();
// Attitude rings turn this fraction of the pointer's sweep around them (Shift: finer).
const RING_GAIN = 0.35;
const RING_FINE_GAIN = 0.08;
// W/S tilt the body (elevation ring), A/D turn it (azimuth ring). A tap moves one step;
// a held key turns at a steady rate. Shift is fine for both.
const NUDGE_KEYS: Readonly<Record<string, { readonly ring: RingKind; readonly sign: number }>> = {
  KeyW: { ring: "elevation", sign: 1 }, KeyS: { ring: "elevation", sign: -1 },
  KeyA: { ring: "azimuth", sign: -1 }, KeyD: { ring: "azimuth", sign: 1 },
};
const NUDGE_STEP_RAD = Math.PI / 180;
const NUDGE_FINE_STEP_RAD = 0.1 * Math.PI / 180;
const NUDGE_RATE_RAD_S = 20 * Math.PI / 180;
const NUDGE_FINE_RATE_RAD_S = 2 * Math.PI / 180;
const NUDGE_HOLD_DELAY_MS = 250;
const NUDGE_COMMIT_DELAY_MS = 400;
const ORBIT_ARROWS: Readonly<Record<string, "left" | "right" | "up" | "down">> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
const ORBIT_NUDGE_IDLE_MS = 700;
/** A handle drag or a run of arrow presses: what it started from and where it is now. */
interface OrbitGesture {
  readonly handle: OrbitHandle;
  readonly satelliteId: string;
  readonly groupId: string | null;
  readonly asset: SatelliteAsset;
  readonly timeUnixS: number;
  readonly mu: number;
  readonly limits: OrbitEditLimits;
  readonly startShape: OrbitShape;
  preview: OrbitShape;
  readonly gesture: string;
}
const NATURAL_BACKGROUND = "#111218";
/** Camera height (Earth radii) below which the 4K startup maps are visibly soft and the 8K ones load. */
const EARTH_DETAIL_HEIGHT = 1.8;
/** Graticule colours of the natural globe: grid, equator, prime meridian. */
const NATURAL_GRATICULE = ["#777084", "#d4c3a4", "#b9a4d5"] as const;


function renderPoint(positionM: Vector3): ThreeVector3 {
  return new ThreeVector3(...toRenderCoordinates(positionM));
}

/** How far along its boresight a cone goes. The longest ray drawn decides: turned off nadir, the far edge runs to the limb or out into space, well past where the boresight lands. */
function coneReachM(origin: Vector3, basis: ReturnType<typeof sensorBasis>, geometry: Sensor["geometry"], surfaces: SensorSurfaces): number {
  let reachM = magnitude(subtract(sensorRayEnd(origin, basis.z, surfaces).pointM, origin));
  for (let index = 0; index < 8; index += 1) {
    const local = boundaryDirection(geometry, index / 8);
    const edge = add(add(scale(basis.x, local[0]), scale(basis.y, local[1])), scale(basis.z, local[2]));
    reachM = Math.max(reachM, magnitude(subtract(sensorRayEnd(origin, edge, surfaces).pointM, origin)) * local[2] / magnitude(local));
  }
  return reachM;
}
const nearAxis = new ThreeVector3(0, 1, 0);
const nearApex = new ThreeVector3();
const nearBase = new ThreeVector3();

function sensorHalfAngle(geometry: SatelliteAsset["sensors"][number]["geometry"]): number {
  if (geometry.shape === "rectangular") return Math.max(geometry.alongTrackHalfAngleRad, geometry.crossTrackHalfAngleRad);
  return geometry.halfAngleRad;
}

const moonRelative = new WeakMap<TrailPoint, { readonly position: Vector3; readonly velocity: Vector3 }>();
/** A trail point's place and velocity seen from the Moon at the point's own time, inertial axes, render units. */
function fromMoon(point: TrailPoint): { readonly position: Vector3; readonly velocity: Vector3 } {
  let seen = moonRelative.get(point);
  if (!seen) {
    const moon = moonStateEci(point.t);
    moonRelative.set(point, seen = { position: toRenderCoordinates(subtract(point.eci, moon.positionM)), velocity: toRenderCoordinates(subtract(point.velocity, moon.velocityMps)) });
  }
  return seen;
}

const EARTH_ROTATION_RAD_S = 7.2921159e-5;
/**
 * d/dt of a trail point's ECI, ECEF or ground position, in render units per second: exact for
 * ECI; for the Earth-fixed ones the velocity turned into the rotating frame (about the pole,
 * close enough for a tangent), and for the ground its part along the surface, scaled down.
 */
function endTangent(field: "eci" | "ecef" | "ground"): (point: TrailPoint) => Vector3 {
  if (field === "eci") return point => toRenderCoordinates(point.velocity);
  return point => {
    const angle = Math.atan2(point.ecef[1], point.ecef[0]) - Math.atan2(point.eci[1], point.eci[0]);
    const c = Math.cos(angle), s = Math.sin(angle), v = point.velocity;
    const r = point.ecef;
    let fixed: Vector3 = [c * v[0] - s * v[1] + EARTH_ROTATION_RAD_S * r[1], s * v[0] + c * v[1] - EARTH_ROTATION_RAD_S * r[0], v[2]];
    if (field === "ground") {
      const radius = Math.hypot(r[0], r[1], r[2]);
      const g = Math.hypot(point.ground[0], point.ground[1], point.ground[2]) / radius;
      const radial = (fixed[0] * r[0] + fixed[1] * r[1] + fixed[2] * r[2]) / (radius * radius);
      fixed = [g * (fixed[0] - radial * r[0]), g * (fixed[1] - radial * r[1]), g * (fixed[2] - radial * r[2])];
    }
    return toRenderCoordinates(fixed);
  };
}

/** A footprint edge turning more than this at one sample is a corner, not a curve. */
const RING_CORNER_RAD = 0.5;
const CAP_EDGE_PARAMS = Float64Array.from({ length: sensorSamples + 1 }, (_, k) => k);

function writeRenderPoint(attribute: BufferAttribute, index: number, positionM: Vector3): void {
  attribute.setXYZ(index, ...toRenderCoordinates(positionM));
}

// Sensor field overlays (GSD, required EIRP, custom expression) are sampled on a regular
// latitude/longitude grid. They are drawn as a filled contour: neighbouring samples are
// joined into triangles whose vertex colours blend across each cell, so the field reads
// as a continuous surface rather than a cloud of dots.
// Contour fields sit this far above the ellipsoid. Their triangles are flat chords between
// surface points (a 2° cell's chord sags about 1 km), so on the ground they would dip under the
// Earth's own mesh and vanish at grazing angles near the footprint's rim.
const FIELD_LIFT_M = 2000;
/** Where a field sample sits: just above the Earth's ellipsoid (ECEF) or the Moon's sphere (Moon-fixed). */
type FieldPoint = (latitudeRad: number, longitudeRad: number) => Vector3;
const earthFieldPoint: FieldPoint = (latitudeRad, longitudeRad) => geodeticToEcef({ latitudeRad, longitudeRad, heightM: FIELD_LIFT_M });
const moonFieldPoint: FieldPoint = (latitudeRad, longitudeRad) => selenographicToMoonFixed(latitudeRad, longitudeRad, FIELD_LIFT_M, MOON_RADIUS_M);

const WHITE = new Color("#ffffff");

/** Electric thrust arcs of a satellite as sorted [start, end) pairs, or null if it never thrusts. */
interface ThrustArcs { readonly starts: Float64Array; readonly ends: Float64Array }
const thrustArcCache = new WeakMap<SatelliteAsset, ThrustArcs | null>();
function thrustArcs(asset: SatelliteAsset): ThrustArcs | null {
  if (thrustArcCache.has(asset)) return thrustArcCache.get(asset)!;
  let arcs: ThrustArcs | null = null;
  if (asset.propulsion && asset.maneuvers?.length) {
    const electric = maneuverTimeline(asset).thrustIntervals().filter(arc => arc.kind === "electric" && arc.endUnixS > arc.startUnixS);
    if (electric.length) arcs = { starts: Float64Array.from(electric, arc => arc.startUnixS), ends: Float64Array.from(electric, arc => arc.endUnixS) };
  }
  thrustArcCache.set(asset, arcs);
  return arcs;
}
function insideArc(arcs: ThrustArcs, timeUnixS: number): boolean {
  // Last arc starting at or before the time.
  let lo = 0, hi = arcs.starts.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arcs.starts[mid]! <= timeUnixS) lo = mid + 1; else hi = mid; }
  return lo > 0 && timeUnixS < arcs.ends[lo - 1]!;
}

/** How a sampled field's values map onto colours (the arguments of scalarToColor). */
interface FieldRequest {
  readonly kind: "custom" | "gsd";
  readonly sensor: Sensor;
  readonly state: CartesianState<"ECI">;
  readonly basis: FieldJob["basis"];
  readonly scale: FieldScale;
  readonly satelliteId: string;
  readonly ecefPositionM: Vector3;
  readonly ecefVelocityMps: Vector3;
}

export interface FieldScale {
  readonly minValue: number;
  readonly maxValue: number;
  readonly colorScale: string;
  readonly steps: number;
  readonly logarithmic: boolean;
}

/**
 * Where a value sits on its colour scale, 0 to 1, or −1 where it has no colour. The same
 * mapping as scalarToColor before quantisation: the colour is applied per pixel, not per vertex.
 */
export function fieldUnit(value: number, scale: FieldScale): number {
  if (!Number.isFinite(value) || (scale.logarithmic && value <= 0)) return -1;
  const map = (v: number): number => scale.logarithmic ? Math.log10(Math.max(v, 1e-12)) : v;
  const low = map(scale.minValue);
  const span = Math.max(map(scale.maxValue) - low, 1e-6);
  return Math.min(Math.max((map(value) - low) / span, 0), 1);
}

// A colour scale as a 1-D texture. A banded scale is sampled nearest-neighbour, so each band edge
// falls exactly on its threshold of the interpolated value; a continuous one is filtered linearly.
const RAMP_TEXELS = 256;
const rampTextures = new Map<string, DataTexture>();
function fieldRampTexture(colorScale: string, steps: number): DataTexture {
  const key = `${colorScale}|${steps}`;
  let texture = rampTextures.get(key);
  if (texture) return texture;
  const data = new Uint8Array(RAMP_TEXELS * 4);
  for (let index = 0; index < RAMP_TEXELS; index += 1) {
    const color = scalarToColor((index + 0.5) / RAMP_TEXELS, 0, 1, colorScale, steps);
    data.set([Math.round(color.r * 255), Math.round(color.g * 255), Math.round(color.b * 255), 255], index * 4);
  }
  texture = new DataTexture(data, RAMP_TEXELS, 1);
  texture.colorSpace = NoColorSpace;
  texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
  texture.magFilter = texture.minFilter = steps >= 1 ? NearestFilter : LinearFilter;
  texture.needsUpdate = true;
  rampTextures.set(key, texture);
  return texture;
}

// Sensor fields are drawn by interpolating the value across each triangle and looking its
// colour up per pixel. Interpolating vertex colours instead blurs bands into gradients and
// leaves band edges stair-stepped along the triangle edges.
function fieldContourMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { ramp: { value: null }, opacity: { value: 0.72 } },
    vertexShader: `
      attribute float fieldUnit;
      varying float vUnit;
      void main() {
        vUnit = fieldUnit;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D ramp;
      uniform float opacity;
      varying float vUnit;
      void main() {
        vec3 color = vUnit < -0.5 ? vec3(0.3) : texture2D(ramp, vec2(clamp(vUnit, 0.0, 1.0), 0.5)).rgb;
        gl_FragColor = vec4(color, opacity);
        #include <colorspace_fragment>
      }`,
    transparent: true, side: DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
}

interface FieldSample { readonly latitudeRad: number; readonly longitudeRad: number; readonly unit: number }

// Smallest positive spacing in a list of coordinates (the grid step), or 0.
function gridStep(values: readonly number[]): number {
  const sorted = [...new Set(values.map(value => Math.round(value * 1e9) / 1e9))].sort((a, b) => a - b);
  let step = Infinity;
  for (let index = 1; index < sorted.length; index += 1) step = Math.min(step, sorted[index]! - sorted[index - 1]!);
  return Number.isFinite(step) ? step : 0;
}

export function fieldContourGeometry(samples: readonly FieldSample[], point: FieldPoint = earthFieldPoint): BufferGeometry {
  const geometry = new BufferGeometry();
  if (samples.length < 3) return geometry;
  const latStep = gridStep(samples.map(sample => sample.latitudeRad));
  const lonStep = gridStep(samples.map(sample => sample.longitudeRad));
  if (!(latStep > 0) || !(lonStep > 0)) return geometry;
  let lat0 = Infinity, lon0 = Infinity;
  for (const sample of samples) { lat0 = Math.min(lat0, sample.latitudeRad); lon0 = Math.min(lon0, sample.longitudeRad); }
  const positions = new Float32Array(samples.length * 3);
  const units = new Float32Array(samples.length);
  const slots = new Map<number, number>();
  const stride = 1 << 16;
  samples.forEach((sample, index) => {
    const row = Math.round((sample.latitudeRad - lat0) / latStep);
    const column = Math.round((sample.longitudeRad - lon0) / lonStep);
    slots.set(row * stride + column, index);
    const [x, y, z] = toRenderCoordinates(point(sample.latitudeRad, sample.longitudeRad));
    positions[index * 3] = x; positions[index * 3 + 1] = y; positions[index * 3 + 2] = z;
    units[index] = sample.unit;
  });
  const indices: number[] = [];
  for (const [key, a] of slots) {
    const b = slots.get(key + 1);
    const c = slots.get(key + stride);
    const d = slots.get(key + stride + 1);
    if (b !== undefined && c !== undefined && d !== undefined) indices.push(a, b, d, a, d, c);
    // Edge cells with three samples keep the outline smooth instead of stair-stepped.
    else if (b !== undefined && c !== undefined) indices.push(a, b, c);
    else if (b !== undefined && d !== undefined) indices.push(a, b, d);
    else if (c !== undefined && d !== undefined) indices.push(a, d, c);
  }
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("fieldUnit", new BufferAttribute(units, 1));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * An Earth-fixed basis that rides with a satellite, in render coordinates: x up through the
 * sub-satellite point, y along the ground track, z completing the right-handed set. Turning a
 * footprint by basis(now) · basis(then)ᵀ carries it rigidly along the ground with the satellite.
 */
export function groundTrackBasis(positionEcefM: Vector3, velocityEcefMps: Vector3, out: Matrix4): Matrix4 {
  const up = new ThreeVector3(...toRenderCoordinates(positionEcefM)).normalize();
  const along = new ThreeVector3(...toRenderCoordinates(velocityEcefMps));
  along.addScaledVector(up, -along.dot(up));
  if (!(along.lengthSq() > 0)) along.set(0, 1, 0).addScaledVector(up, -up.y);
  if (!(along.lengthSq() > 0)) along.set(1, 0, 0).addScaledVector(up, -up.x);
  along.normalize();
  return out.makeBasis(up, along, new ThreeVector3().crossVectors(up, along));
}

/** A field already meshed up to its footprint's edge (see core/sensors/footprint-grid.ts). */
export function fieldMeshGeometry(vertices: readonly FieldSample[], triangles: readonly number[], point: FieldPoint = earthFieldPoint): BufferGeometry {
  const geometry = new BufferGeometry();
  if (vertices.length < 3 || triangles.length < 3) return geometry;
  const positions = new Float32Array(vertices.length * 3);
  const units = new Float32Array(vertices.length);
  vertices.forEach((vertex, index) => {
    const [x, y, z] = toRenderCoordinates(point(vertex.latitudeRad, vertex.longitudeRad));
    positions[index * 3] = x; positions[index * 3 + 1] = y; positions[index * 3 + 2] = z;
    units[index] = vertex.unit;
  });
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("fieldUnit", new BufferAttribute(units, 1));
  geometry.setIndex([...triangles]);
  return geometry;
}

function createGeometry(capacity: number, colored: boolean, dynamic: boolean): BufferGeometry {
  const geometry = new BufferGeometry();
  const positions = new BufferAttribute(new Float32Array(Math.max(2, capacity) * 3), 3);
  if (dynamic) positions.setUsage(DynamicDrawUsage);
  geometry.setAttribute("position", positions);
  if (colored) {
    const colors = new BufferAttribute(new Float32Array(Math.max(2, capacity) * 3), 3);
    if (dynamic) colors.setUsage(DynamicDrawUsage);
    geometry.setAttribute("color", colors);
  }
  geometry.setDrawRange(0, 0);
  return geometry;
}

function ensureGeometryCapacity(object: SegmentLine, vertices: number, colored = false): void {
  if (object.geometry.getAttribute("position").count >= vertices) return;
  const previous = object.geometry;
  object.geometry = createGeometry(2 ** Math.ceil(Math.log2(Math.max(2, vertices))), colored, true);
  previous.dispose();
}

function ensureSensorGeometryCapacity(mesh: Mesh<BufferGeometry, MeshBasicMaterial>, capacity: number, samples: number): boolean {
  if (mesh.geometry.getAttribute("position").count >= capacity * (2 + MOST_CAP_RINGS * samples)) return false;
  const previous = mesh.geometry;
  mesh.geometry = createCapGeometry(capacity, samples);
  previous.dispose();
  return true;
}

function uploadSensorGeometry(geometry: BufferGeometry, vertices: number, indices: number, colors: boolean): void {
  geometry.setDrawRange(0, indices);
  for (const name of colors ? ["position", "color"] : ["position"]) {
    const attribute = geometry.getAttribute(name) as BufferAttribute | undefined;
    if (!attribute || vertices === 0) continue;
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(0, vertices * 3);
    attribute.needsUpdate = true;
  }
}

function uploadGeometry(geometry: BufferGeometry, vertices: number): void {
  geometry.setDrawRange(0, vertices);
  for (const name of ["position", "color"]) {
    const attribute = geometry.getAttribute(name) as BufferAttribute | undefined;
    if (!attribute || vertices === 0) continue;
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(0, vertices * 3);
    attribute.needsUpdate = true;
  }
}

function passTrailLine(opacity: number): SegmentLine {
  const line = new LineSegments(createGeometry(2, true, true), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity, depthWrite: false }));
  line.frustumCulled = false;
  line.visible = false;
  return line;
}

function createMarkers(geometry: BufferGeometry, material: MeshBasicMaterial, capacity: number): MarkerMesh {
  const mesh = new InstancedMesh(geometry, material, Math.max(1, capacity));
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  mesh.setColorAt(0, new Color("#ffffff"));
  mesh.instanceColor?.setUsage(DynamicDrawUsage);
  mesh.count = 0;
  mesh.frustumCulled = false;
  return mesh;
}

function growMarkers(mesh: MarkerMesh, capacity: number): MarkerMesh {
  if (mesh.instanceMatrix.count >= capacity) return mesh;
  const replacement = createMarkers(mesh.geometry, mesh.material, 2 ** Math.ceil(Math.log2(capacity)));
  mesh.parent?.add(replacement);
  mesh.removeFromParent();
  mesh.dispose();
  return replacement;
}

function createEmojiTexture(character: string): CanvasTexture | null {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = '200px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", system-ui, sans-serif';
  context.fillText(character, size / 2, size / 2);
  const texture = new CanvasTexture(canvas);
  texture.generateMipmaps = false;
  return texture;
}

const TLE_SATELLITE_COLOR = "#ffaa00";
const TARGET_MARKER_PIXELS = 24;
const MOVER_MARKER_MAX_PIXELS = 12;
/** Highest a ground-site pin is drawn above its site, Earth radii (64 km). */
const TARGET_MARKER_MAX_LIFT = 0.01;

function stationColor(id: string): Color {
  const palette = ["#c3b2de", "#e2d6bc", "#a6c6bb", "#d5abc1"];
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return new Color(palette[hash % palette.length] ?? "#c3b2de");
}

export class OrbitViewer {
  private readonly container: HTMLElement;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(DEFAULT_FOV_DEG, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly earth = new Group();
  private readonly inertial = new Group();
  // ECI-aligned root of everything physical; rotated only in the Earth–Moon rotating view.
  private readonly world = new Group();
  private readonly worldRotation = new Matrix4();
  private readonly moonOverlay: MoonOverlay;
  private earthMoonRotating = false;
  private readonly frameRotation = new Matrix4();
  private readonly globe: Mesh<SphereGeometry, Material>;
  private readonly atmosphereMesh: Mesh<SphereGeometry, ShaderMaterial>;
  private earthUniforms: { dayTexture: { value: Texture | null }; nightTexture: { value: Texture | null }; normalMap: { value: Texture }; normalStrength: { value: number }; nightLights: { value: number }; glowOnly: { value: number }; sunPosition: { value: Vector2 }; earthRotation: { value: number } } | null = null;
  private atmosphereUniforms: { sunPosition: { value: Vector2 }; earthRotation: { value: number }; polarScale: { value: number }; shellRadius: { value: number }; eclipse: { value: number } } | null = null;
  private cloudsUniforms: { cloudTexture: { value: Texture }; sunPosition: { value: Vector2 }; earthRotation: { value: number } } | null = null;
  private satellites: MarkerMesh;
  private readonly stationMarkers: Points<BufferGeometry, PointsMaterial>;
  private movers: MarkerMesh;
  private readonly orbit = new LineSegments(createGeometry(2, true, false), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.48, depthWrite: false }));
  /** The orbit lines' curves, for redrawing the stretch by the camera smooth. */
  private orbitCurves: OrbitCurves | null = null;
  private readonly orbitDetail = new SmoothDetail(this.orbit);
  private readonly groundTrack = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#f2b19d", transparent: true, opacity: 0.9, depthWrite: false }));
  private readonly footprints = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#e0c5eb", depthWrite: false }));
  private readonly links = new LineSegments(createGeometry(2, true, true), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.7, depthWrite: false }));
  private readonly coverage = new Mesh(new BufferGeometry(), new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.7, side: DoubleSide, depthWrite: false }));
  private coverageSurface: CoverageSurface | null = null;
  private readonly rfFootprint = new Mesh(new BufferGeometry(), fieldContourMaterial());
  private readonly gsdFootprint = new Mesh(new BufferGeometry(), fieldContourMaterial());
  private readonly customFootprint = new Mesh(new BufferGeometry(), fieldContourMaterial());
  private coverageResult: CoverageResult | null = null;
  private coverageMetric: CoverageMetric = "coverageFraction";
  private coverageStops: readonly { thresholdS: number; color: Color }[] | null = null;
  private foldMesh: Mesh | null = null;
  private foldGrid: FoldGrid | null = null;
  private foldCounts: Uint16Array | null = null;
  private foldEnabled = false;
  private readonly resizeObserver: ResizeObserver;
  private readonly axisLabels: AxisLabel[] = [];
  private readonly eciAxes = new Group();
  private readonly ecefAxes = new Group();
  private readonly nameLabels = new Map<string, HTMLSpanElement>();
  /** What each name label on the page has been given, so that only what differs is written. */
  private readonly labelsShown = new Map<HTMLSpanElement, readonly [weight: string, transform: string, left: string, top: string]>();
  // Lines never write depth: trails, orbits and the handles' conic often lie within a pixel of each
  // other, and whichever won the depth test would change from pixel to pixel and frame to frame.
  private readonly eciTrail = new LineSegments(createGeometry(2, true, true), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.65, depthWrite: false }));
  private readonly ecefTrail = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#ffff00", transparent: true, opacity: 0.65, depthWrite: false }));
  private readonly trailGroundTrack = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#ff8800", transparent: true, opacity: 0.85, depthWrite: false }));
  /** Ground tracks and fixed trails of lunar satellites: Moon-fixed, drawn in the Moon's surface frame. */
  private readonly lunarGroundTrack = new LineSegments(createGeometry(2, false, true), this.trailGroundTrack.material);
  private readonly lunarFixedTrail = new LineSegments(createGeometry(2, false, true), this.ecefTrail.material);
  private readonly passTrails: Readonly<Record<PassTrailKind, { readonly dim: SegmentLine; readonly active: SegmentLine }>> = {
    groundTrack: { dim: passTrailLine(0.45), active: passTrailLine(1) },
    ecef: { dim: passTrailLine(0.45), active: passTrailLine(1) },
    eci: { dim: passTrailLine(0.45), active: passTrailLine(1) },
  };
  private readonly passFootprint = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#ffcc33", transparent: true, opacity: 0.9, depthWrite: false }));
  private readonly passLabels = new Map<string, HTMLSpanElement>();
  private passOverlay: PassOverlay | null = null;
  private activePassKey = "";
  private shownPassKey = "";
  private readonly rpoTrail = new LineSegments(createGeometry(2, false, true), new LineBasicMaterial({ color: "#00e5ff", transparent: true, opacity: 0.95, depthWrite: false }));
  // Reachable-domain envelopes (src/core/maneuvers/reachability.ts), inertial frame.
  private readonly reachability = new Group();
  private readonly footprintRings = new LineSegments(createGeometry(2, true, true), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false }));
  private sensorVolumes = new Mesh(createCapGeometry(1, 16), new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.1, side: DoubleSide, depthWrite: false, blending: AdditiveBlending }));
  private cloudsMesh: Mesh<SphereGeometry, ShaderMaterial> | null = null;
  private cloudsRequested = false;
  // The 8K Earth maps replace the 4K startup ones when the camera comes close (see earth-textures.ts).
  private earthDetailRequested = false;
  private readonly graticule: LineSegments<BufferGeometry, LineBasicMaterial>[] = [];
  // Map themes: the theme shown, the lit natural material, the stylized materials built so far
  // (by theme) and the coastline/border lines they share.
  private mapTheme: MapTheme = "natural";
  private wantedMapTheme: MapTheme = "natural";
  private naturalMaterial: Material | null = null;
  private readonly themeMaterials = new Map<MapTheme, ShaderMaterial>();
  private mapLineSets: { coastline: SegmentLine; borders: SegmentLine } | null = null;
  /** The trail lines, uploaded by the cell as the window slides (see trail-arena.ts). */
  private readonly trailArenas: { readonly [K in Exclude<TrailKind, "moon">]: TrailArena } = {
    // ECI trails are smooth along the true velocity; the others fit tangents through their points.
    eci: new TrailArena(this.eciTrail, true, point => toRenderCoordinates(point.eci), point => toRenderCoordinates(point.velocity)),
    ecef: new TrailArena(this.ecefTrail, false, point => toRenderCoordinates(point.ecef)),
    ground: new TrailArena(this.trailGroundTrack, false, point => toRenderCoordinates(point.ground)),
  };
  private readonly lunarGroundArena = new TrailArena(this.lunarGroundTrack, false, point => toRenderCoordinates(point.ground));
  private readonly lunarGroundTrailEnds = new LineSegments(createGeometry(2, false, true), this.trailGroundTrack.material);
  private readonly lunarFixedArena = new TrailArena(this.lunarFixedTrail, false, point => toRenderCoordinates(point.ecef));
  private readonly lunarFixedTrailEnds = new LineSegments(createGeometry(2, false, true), this.ecefTrail.material);
  /** Fixed-frame spans split by body, kept per source array so the arenas see a stable array. */
  private readonly spansByBody = new WeakMap<readonly TrailSpan[], { readonly earth: readonly TrailSpan[]; readonly moon: readonly TrailSpan[] }>();
  private readonly rotatingTrailArena: TrailArena;
  private readonly cameraWorld = new ThreeVector3();
  /** Holds the Moon-centred trail: placed at the Moon each frame, never turned. */
  private readonly moonCentred = new Group();
  private readonly moonTrail = new LineSegments(createGeometry(2, true, true), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.65, depthWrite: false }));
  private readonly moonTrailEnds = new LineSegments(createGeometry(2, true, true), this.moonTrail.material);
  private readonly moonTrailArena = new TrailArena(this.moonTrail, true, point => fromMoon(point).position, point => fromMoon(point).velocity);
  private readonly eciTrailEnds = new LineSegments(createGeometry(2, true, true), this.eciTrail.material);
  private readonly ecefTrailEnds = new LineSegments(createGeometry(2, false, true), this.ecefTrail.material);
  private readonly groundTrailEnds = new LineSegments(createGeometry(2, false, true), this.trailGroundTrack.material);
  /** The Earth trails' end pieces as smooth curves: each piece's runs, rebuilt with the pieces. */
  /** The footprint rings' edges as smooth curves, and the detail line that redraws them up close. */
  private ringRuns: CurveRun[] = [];
  private readonly ringDetail = new SmoothDetail(this.footprintRings);
  /** Edges that are one closed curve, used over from frame to frame: so many now. */
  private readonly capEdges: CapEdge[] = [];
  private capEdgeCount = 0;
  private readonly ringSource: CurveSource = (camera, kOverTolerance, emit) => {
    for (let k = 0; k < this.capEdgeCount; k += 1) {
      const { points, tangents, cx, cy, cz, radius, sag } = this.capEdges[k]!;
      if (Math.hypot(camera[0] - cx, camera[1] - cy, camera[2] - cz) - radius <= sag * kOverTolerance) emit({ points, tangents, params: CAP_EDGE_PARAMS, colorVertex: this.capEdgeVertices[k]! }, 0, sensorSamples);
    }
    for (const run of this.ringRuns) emit(run, 0, run.params.length - 1);
  };
  /** Where each one's colours are. */
  private readonly capEdgeVertices: number[] = [];
  private readonly endDetails = new Map<LineSegments, { readonly detail: SmoothDetail; runs: CurveRun[] }>();
  private lastSensorTimeUnixS = Number.NaN;
  // Whether sensor rays land on the Moon this frame (it is drawn), and its state at sensorMoonTimeUnixS.
  private moonSurfaceShown = true;
  private sensorMoon: CartesianState<"ECI"> | null = null;
  private sensorMoonTimeUnixS = Number.NaN;
  private cameraPlayback = false;
  private readonly projected = new ThreeVector3();
  private readonly markerPosition = new ThreeVector3();
  private readonly cameraForward = new ThreeVector3();
  private readonly markerMatrix = new Matrix4();
  private readonly ringColor = new Color();
  private readonly ringHighlight = new Color("#ffffff");
  private sensorStyle: SensorStyle = DEFAULT_SENSOR_STYLE;
  private readonly sensorInkColor = new Color();
  private linkStyle: LinkStyle = DEFAULT_LINK_STYLE;
  /** Link colours as this map draws them, by the colour they have. */
  private readonly linkInks = new Map<string, Color>();
  private readonly passColor = new Color();
  private readonly moverUp = new ThreeVector3();
  private readonly moverNorth = new ThreeVector3();
  private readonly moverEast = new ThreeVector3();
  private readonly moverHeading = new ThreeVector3();
  private readonly moverSide = new ThreeVector3();
  private readonly moverScale = new ThreeVector3();
  private readonly raycaster = new Raycaster();
  private readonly globePickingRay = new Ray();
  private readonly globePickingSphere = new Sphere(new ThreeVector3(), 1);
  private readonly globeIntersection = new ThreeVector3();
  private readonly pointer = new Vector2();
  private readonly satelliteAssets = new Map<string, SatelliteAsset>();
  private readonly vehicleShapes = new VehicleShapes();
  private readonly megaconstellations = new MegaconstellationPoints();
  private groundPatch: GroundPatch | null = null;
  private readonly skyGrid: SkyGrid;
  private readonly inertialInverse = new Matrix4();
  private readonly skyDome = new SkyDome();
  private readonly atmospherePass = new AtmospherePass();
  private film: FilmLight | null = null;
  private filmRequested = false;
  private reliefWorker: Worker | null = null;
  private reliefState: "none" | "working" | "ready" | "failed" = "none";
  /** Set while a video is recorded: the exact picture size, and the time each frame stands for. */
  private capture: { readonly width: number; readonly height: number; readonly pixelRatio: number; readonly nowMs: () => number } | null = null;
  private readonly glowPass = new GlowPass();
  private readonly renderScale: RenderScale;
  /** The camera's height above the ellipsoid in the last frame, m. */
  private cameraHeightM = Number.POSITIVE_INFINITY;
  private readonly skyUp = new ThreeVector3();
  private readonly skySun = new ThreeVector3();
  private groundView: {
    kind: "station" | "mover"; id: string; azimuthRad: number; elevationRad: number; fovDeg: number; trackId: string | null;
    drag: { pointerId: number; x: number; y: number; moved: boolean } | null;
  } | null = null;
  private groundHud: HTMLDivElement | null = null;
  private mission: Mission | null = null;
  /** Satellites whose true-scale shape is big enough on screen to stand in for the marker. */
  private shapesShown = new Set<string>();
  private readonly shapePoint = new ThreeVector3();
  private readonly levelUp = new ThreeVector3();
  private readonly pinPoint = new ThreeVector3();
  private readonly pinWorld = new ThreeVector3();
  private readonly satelliteColors = new Map<string, Color>();
  private readonly sensorColors = new Map<string, Color>();
  private readonly trailColors = new Map<string, Color>();
  private readonly stationColors = new Map<string, Color>();
  // Stations and movers on the Moon: their pins stand up from the Moon's surface.
  private readonly lunarSites = new Set<string>();
  // The Moon's centre and pole in the frame being drawn, set each frame for lunar sites.
  private readonly siteMoonCentre = new ThreeVector3();
  private readonly siteMoonPole = new ThreeVector3();
  private readonly moverColors = new Map<string, Color>();
  private readonly markerSatelliteIds: string[] = [];
  private readonly endpoints = new Map<string, Vector3>();
  private readonly spaceLinkColor = new Color("#b4a1d2");
  private readonly groundLinkColor = new Color("#dfb49c");
  private readonly linkColor = new Color();
  // Parsed CSS link colours, so a frame with thousands of links does not re-parse strings.
  private readonly chain = new NetworkChainOverlay();
  private maneuverOverlay: ManeuverOverlay | null = null;
  private readonly chainNodes: ChainNode[] = [];
  // Display name and kind of every network node, for chain icons and hover text.
  private readonly nodeInfo = new Map<string, { readonly name: string; readonly kind: "satellite" | "ground" }>();
  private chainTooltip: HTMLDivElement | null = null;
  private readonly onFailure: (message: string) => void;
  private readonly onSelect: ((satelliteId: string) => void) | undefined;
  private readonly onAttitudeOffset: ((satelliteId: string, offset: AttitudeOffset) => void) | undefined;
  // Orbit handles: live edits go out as they happen, with a gesture key so the app can fold
  // one drag (or one run of arrow-key presses) into a single undo step; `done` ends it.
  private readonly onOrbitEdit: ((edit: OrbitEdit) => void) | undefined;
  private readonly orbitHandles = new OrbitHandles();
  // Handles for sensors, mover waypoints, the coverage region and a constellation's layout
  // (see handle-kit.ts); their edits go to onEdit.
  private readonly onEdit: ((edit: ViewEdit) => void) | undefined;
  private readonly sensorHandles: SensorHandles;
  private readonly waypointHandles: WaypointHandles;
  private readonly regionHandles: RegionHandles;
  private readonly constellationHandles: ConstellationHandles;
  private editDrag: { tool: HandleTool; pointerId: number } | null = null;
  private orbitDrag: (OrbitGesture & { pointerId: number }) | null = null;
  private orbitNudge: (OrbitGesture & { timer: ReturnType<typeof setTimeout> | null }) | null = null;
  // The constellation the shown handles edit, if any (see ViewerOptions.orbitHandleGroupId).
  private orbitHandleGroup: string | null = null;
  private readonly orbitSymbols = new Map<OrbitHandle, HTMLDivElement>();
  private hoverHandle: OrbitHandle | null = null;
  // The handle arrow keys act on: the one last hovered or dragged.
  private armedHandle: OrbitHandle | null = null;
  private orbitGestures = 0;
  private orbitLabel: HTMLDivElement | null = null;
  private readonly spacecraft = new SpacecraftModel();
  private ringDrag: { ring: RingKind; pointerId: number; satelliteId: string; lastAngle: number; turnedRad: number; start: AttitudeOffset } | null = null;
  // W/A/S/D attitude nudges: held keys (code → time pressed, ms) and the preview they steer.
  private keyNudge: { satelliteId: string; held: Map<string, number>; lastMs: number; commitTimer: ReturnType<typeof setTimeout> | null } | null = null;
  private previewOffset: { satelliteId: string; offset: AttitudeOffset } | null = null;
  private hoverRing: RingKind | null = null;
  private pointerDown: { id: number; x: number; y: number } | null = null;
  private follow: { kind: "satellite" | "mover"; id: string } | { kind: "moon"; id: null } | null = null;
  private readonly followPrevious = new ThreeVector3();
  /** After an orbit drag moved the followed satellite: the view glides back onto it from `lag` away. */
  private followResume: { startMs: number; lag: ThreeVector3 | null } | null = null;
  /** Whether the handles last showed this satellite's orbit as circular (see showsAsCircular). */
  private handleCircular: { satelliteId: string; circular: boolean } | null = null;
  private focusAnimation: { kind: "satellite" | "station" | "mover" | "earth" | "moon"; id: string | null; startMs: number; fromPosition: ThreeVector3; fromTarget: ThreeVector3; distance: number } | null = null;
  /** The satellites whose orbits are in the orbit buffer, in order. */
  private orbitsDrawn: readonly SatelliteAsset[] = [];
  private missionExtent = 0;
  private frameNextMission = false;
  private lastFootprintSatelliteId: string | null = null;
  private lastFootprintTimeUnixS = Number.NaN;
  private width = 1;
  private height = 1;
  private disposed = false;
  private contextLost = false;

  constructor(container: HTMLElement, onFailure: (message: string) => void, onSelect?: (satelliteId: string) => void, onAttitudeOffset?: (satelliteId: string, offset: AttitudeOffset) => void, onOrbitEdit?: (edit: OrbitEdit) => void, onEdit?: (edit: ViewEdit) => void) {
    this.container = container;
    this.onEdit = onEdit;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const viewer = this;
    const view: HandleView = { get camera() { return viewer.camera; }, container, get width() { return viewer.width; }, get height() { return viewer.height; } };
    const emit = (edit: ViewEdit): void => { this.onEdit?.(edit); };
    this.sensorHandles = new SensorHandles(view, emit);
    this.waypointHandles = new WaypointHandles(view, emit);
    this.regionHandles = new RegionHandles(view, emit);
    this.constellationHandles = new ConstellationHandles(view, emit);
    this.onFailure = onFailure;
    this.onSelect = onSelect;
    this.onAttitudeOffset = onAttitudeOffset;
    this.onOrbitEdit = onOrbitEdit;
    try {
      this.renderer = new WebGLRenderer({ antialias: true, alpha: false });
    } catch (error) {
      onFailure("WebGL is unavailable. Mission calculations and telemetry remain available without the 3D view.");
      throw error;
    }
    this.renderScale = new RenderScale(softwareRendered(this.renderer.getContext()));
    this.renderer.setPixelRatio(this.renderScale.next(performance.now(), window.devicePixelRatio, 1, 1));
    this.renderer.domElement.className = "orbit-canvas";
    this.renderer.domElement.setAttribute("aria-label", "Mission visualization. Drag to rotate, scroll to zoom, and click a satellite to select it. Markers are enlarged for visibility; exact coordinates are in telemetry.");
    this.renderer.domElement.setAttribute("role", "img");
    this.renderer.domElement.addEventListener("webglcontextlost", this.handleContextLost);
    this.renderer.domElement.addEventListener("pointerdown", this.handlePointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.handlePointerUp);
    this.renderer.domElement.addEventListener("pointercancel", this.handlePointerCancel);
    this.renderer.domElement.addEventListener("pointermove", this.handlePointerMove);
    this.renderer.domElement.addEventListener("dblclick", this.handleDoubleClick);
    document.addEventListener("keydown", this.handleKeyDown);
    document.addEventListener("keyup", this.handleKeyUp);
    window.addEventListener("blur", this.handleWindowBlur);
    this.container.prepend(this.renderer.domElement);
    this.scene.background = new Color(NATURAL_BACKGROUND);
    for (const object of [this.links, ...this.chain.glowing]) object.layers.enable(GLOW_LAYER);
    this.camera.position.set(3.2, 2.1, 3.4);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.enablePan = false;
    this.controls.minDistance = 1.01;
    this.controls.maxDistance = 100;
    this.controls.target.set(0, 0, 0);

    const globeGeometry = new SphereGeometry(1, 128, 96, 0, Math.PI * 2, 0, Math.PI);
    globeGeometry.scale(1, WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M, 1);
    this.globe = new Mesh(globeGeometry, new MeshBasicMaterial({ color: "#24252f" }));
    this.globe.layers.enable(GLOW_LAYER);
    this.earth.add(this.globe);
    // The textured material and the cloud shell are attached once, at the end of the
    // constructor: adding them here as well left a second, uncontrolled cloud shell in the
    // scene, so clouds stayed visible with the toolbar toggle off.
    const atmosphereGeometry = new SphereGeometry(atmosphereShellRadius, 128, 96, 0, Math.PI * 2, 0, Math.PI);
    atmosphereGeometry.scale(1, WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M, 1);
    this.atmosphereUniforms = {
      sunPosition: { value: new Vector2() },
      earthRotation: { value: 0.0 },
      polarScale: { value: WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M },
      shellRadius: { value: atmosphereShellRadius },
      eclipse: { value: 0 },
    };
    this.atmosphereMesh = new Mesh(atmosphereGeometry, new ShaderMaterial({
      uniforms: this.atmosphereUniforms,
      vertexShader: atmosphereShader.vertexShader,
      fragmentShader: atmosphereShader.fragmentShader,
      transparent: true,
      side: BackSide,
      depthWrite: false,
      blending: AdditiveBlending,
    }));
    this.earth.add(this.atmosphereMesh);
    this.addGraticule();
    this.satellites = createMarkers(new IcosahedronGeometry(1, 0), new MeshBasicMaterial({ color: "#ffffff" }), 1);
    const pinTexture = createEmojiTexture("\u{1F4CD}");
    this.stationMarkers = new Points(createGeometry(2, false, true), new PointsMaterial({ size: TARGET_MARKER_PIXELS, sizeAttenuation: false, transparent: true, alphaTest: 0.2, depthWrite: false, ...(pinTexture ? { map: pinTexture } : { color: "#ff69b4" }) }));
    this.stationMarkers.frustumCulled = false;
    const moverGeometry = new ConeGeometry(0.012, 0.03, 4);
    moverGeometry.rotateX(Math.PI / 2);
    this.movers = createMarkers(moverGeometry, new MeshBasicMaterial({ color: "#ffffff" }), 1);
    this.groundTrack.scale.setScalar(surfaceOverlayScale);
    this.footprints.scale.setScalar(surfaceOverlayScale);
    this.coverage.scale.setScalar(surfaceOverlayScale);
    this.rfFootprint.visible = this.gsdFootprint.visible = this.customFootprint.visible = false;
    this.rfFootprint.scale.setScalar(surfaceOverlayScale);
    this.gsdFootprint.scale.setScalar(surfaceOverlayScale);
    this.customFootprint.scale.setScalar(surfaceOverlayScale);
    for (const object of [this.orbit, this.groundTrack, this.footprints, this.links, this.coverage, this.rfFootprint, this.gsdFootprint, this.customFootprint]) object.frustumCulled = false;
    this.earth.add(this.groundTrack, this.coverage, this.rfFootprint, this.gsdFootprint, this.customFootprint, this.passFootprint);
    this.passFootprint.scale.setScalar(surfaceOverlayScale);
    this.inertial.add(this.orbit, this.footprints);
    this.world.add(this.earth, this.inertial, this.satellites, this.stationMarkers, this.movers, this.links, this.chain.group, this.spacecraft.group, this.vehicleShapes.group);
    this.inertial.add(this.orbitHandles.group, this.sensorHandles.group, this.constellationHandles.group);
    this.vehicleShapes.attachLights(this.scene);
    this.moonOverlay = new MoonOverlay(this.container);
    this.rotatingTrailArena = new TrailArena(this.moonOverlay.rotatingTrail, true, point => this.moonOverlay.rotatedRender(point.eci, point.t));
    // The Moon and L1–L5 are placed at ECI positions, so they ride the inertial group: in the
    // Earth-fixed frame it turns them to their ECEF places with the trails and sensor volumes.
    this.inertial.add(this.moonOverlay.group);
    this.scene.add(this.world, this.moonOverlay.rotatingTrail, this.moonOverlay.rotatingTrailEnds);
    this.skyGrid = new SkyGrid(container);
    this.scene.add(this.skyGrid.object);
    this.scene.add(this.skyDome.object);
    this.renderer.domElement.addEventListener("wheel", this.handleGroundWheel, { passive: false });
    const radius = WGS84_SEMI_MAJOR_AXIS_M * 1.18;
    const axes: ReadonlyArray<readonly [string, Vector3]> = [
      ["+X", [radius, 0, 0]],
      ["+Y", [0, radius, 0]],
      ["+Z · N", [0, 0, radius]],
    ];
    this.earth.add(this.ecefAxes, this.ecefTrail, this.trailGroundTrack, this.ecefTrailEnds, this.groundTrailEnds);
    this.moonCentred.add(this.moonTrail, this.moonTrailEnds);
    this.moonTrailEnds.frustumCulled = false;
    this.inertial.add(this.moonCentred, this.eciAxes, this.eciTrail, this.eciTrailEnds, this.sensorVolumes, this.footprintRings, this.rpoTrail);
    this.inertial.add(this.reachability);
    this.inertial.add(this.megaconstellations.object);
    this.chain.attachLabels(this.container);
    this.maneuverOverlay = new ManeuverOverlay(this.container);
    this.inertial.add(this.maneuverOverlay.group);
    this.trailGroundTrack.scale.setScalar(surfaceOverlayScale);
    this.groundTrailEnds.scale.setScalar(surfaceOverlayScale);
    // Lunar ground-track points are already lifted off the Moon's sphere.
    this.moonOverlay.surface.add(this.lunarGroundTrack, this.lunarGroundTrailEnds, this.lunarFixedTrail, this.lunarFixedTrailEnds);
    for (const line of [this.lunarGroundTrack, this.lunarGroundTrailEnds, this.lunarFixedTrail, this.lunarFixedTrailEnds]) line.frustumCulled = false;
    for (const line of [this.eciTrailEnds, this.ecefTrailEnds, this.groundTrailEnds]) line.frustumCulled = false;
    for (const line of [this.eciTrail, this.ecefTrail, this.trailGroundTrack, this.sensorVolumes, this.footprintRings, this.rpoTrail, this.passFootprint]) line.frustumCulled = false;
    for (const [frameName, parent] of [["ECI", this.eciAxes], ["ECEF", this.ecefAxes]] as const) {
      const geometry = createGeometry(6, true, false);
      const positions = geometry.getAttribute("position") as BufferAttribute;
      const colors = geometry.getAttribute("color") as BufferAttribute;
      axes.forEach(([name, position], index) => {
        writeRenderPoint(positions, index * 2, [0, 0, 0]);
        writeRenderPoint(positions, index * 2 + 1, position);
        const color = new Color(["#ff7777", "#88ff88", "#88aaff"][index]!);
        for (const vertex of [index * 2, index * 2 + 1]) colors.setXYZ(vertex, color.r, color.g, color.b);
        const element = document.createElement("span");
        element.className = "axis-label";
        element.textContent = `${frameName} ${name}`;
        element.style.cssText = "position:absolute;pointer-events:none;color:white;font:10px monospace;transform:translate(4px,-50%);";
        element.setAttribute("aria-hidden", "true");
        element.hidden = true;
        this.container.append(element);
        this.axisLabels.push({ element, position: renderPoint(position), parent });
      });
      geometry.setDrawRange(0, 6);
      parent.add(new LineSegments(geometry, new LineBasicMaterial({ vertexColors: true })));
    }
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    activeViewers.add(this);
    this.initializeEarthMaterial();
  }

  private async initializeEarthMaterial(): Promise<void> {
    const { day, night, normal } = await loadEarthTextures();
    if (this.disposed) return;
    // Stand-in when the normal map is missing: a flat tangent-space normal.
    const flatNormal = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    flatNormal.colorSpace = NoColorSpace;
    flatNormal.needsUpdate = true;
    this.earthUniforms = {
      dayTexture: { value: day },
      nightTexture: { value: night },
      normalMap: { value: normal ?? flatNormal },
      normalStrength: { value: normal ? 0.6 : 0 },
      nightLights: { value: 1 },
      glowOnly: { value: 0 },
      sunPosition: { value: new Vector2() },
      earthRotation: { value: 0.0 },
    };
    const material = new ShaderMaterial({
      uniforms: this.earthUniforms,
      vertexShader: dayNightShader.vertexShader,
      fragmentShader: dayNightShader.fragmentShader,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    this.naturalMaterial = material;
    if (this.mapTheme === "natural") {
      const previous = this.globe.material;
      this.globe.material = material;
      previous.dispose();
    }
  }

  /** Builds the cloud shell; called the first time clouds are shown, since the map is 11 MB. */
  private async loadClouds(): Promise<void> {
    const clouds = await loadCloudTexture();
    if (this.disposed) { clouds?.dispose(); return; }
    if (clouds) {
      const cloudGeometry = new SphereGeometry(cloudShellRadius, 128, 96, 0, Math.PI * 2, 0, Math.PI);
      cloudGeometry.scale(1, WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M, 1);
      this.cloudsUniforms = {
        cloudTexture: { value: clouds },
        sunPosition: { value: new Vector2() },
        earthRotation: { value: 0.0 },
      };
      this.cloudsMesh = new Mesh(cloudGeometry, new ShaderMaterial({
        uniforms: this.cloudsUniforms,
        vertexShader: cloudShader.vertexShader,
        fragmentShader: cloudShader.fragmentShader,
        transparent: true,
        side: DoubleSide,
        depthWrite: false,
      }));
      this.earth.add(this.cloudsMesh);
    }
  }

  /**
   * Swaps in the 8K Earth maps. Each GPU upload blocks for up to ~200 ms, so they go in one per
   * frame rather than all at once.
   */
  private async loadEarthDetail(): Promise<void> {
    const detail = await loadEarthDetail();
    if (this.disposed || !detail || !this.earthUniforms) { for (const texture of Object.values(detail ?? {})) texture.dispose(); return; }
    const uniforms = this.earthUniforms;
    const swaps: [{ value: Texture | null }, Texture][] = [[uniforms.dayTexture, detail.day], [uniforms.normalMap, detail.normal], [uniforms.nightTexture, detail.night]];
    const next = (): void => {
      const swap = swaps.shift();
      if (!swap || this.disposed) { for (const [, texture] of [...(swap ? [swap] : []), ...swaps]) texture.dispose(); return; }
      swap[0].value?.dispose();
      swap[0].value = swap[1];
      if (swap[0] === uniforms.normalMap) uniforms.normalStrength.value = 0.6;
      requestAnimationFrame(next);
    };
    next();
  }

  /**
   * Switches the globe style. A stylized theme needs the vector world map, which loads once in the
   * background; the globe keeps its current look until it arrives.
   */
  private setMapTheme(theme: MapTheme): void {
    if (theme === this.wantedMapTheme) return;
    this.wantedMapTheme = theme;
    if (theme === "natural") { this.showMapTheme("natural"); return; }
    if (this.themeMaterials.has(theme)) { this.showMapTheme(theme); return; }
    void loadWorldMap().then((map) => {
      if (this.disposed || this.wantedMapTheme !== theme) return;
      if (!map) { this.onFailure("The world map for this theme could not be loaded; showing the natural globe."); this.showMapTheme("natural"); return; }
      if (!this.mapLineSets) {
        const coastline = mapLines(map.coastline, { color: "#ffffff", opacity: 1 });
        const borders = mapLines(map.borders, { color: "#ffffff", opacity: 1 });
        for (const line of [coastline, borders]) { line.scale.setScalar(surfaceOverlayScale); line.visible = false; this.earth.add(line); }
        this.mapLineSets = { coastline, borders };
      }
      if (!this.themeMaterials.has(theme)) {
        const style = MAP_THEME_STYLES[theme];
        this.themeMaterials.set(theme, themeMaterial(style, themeTexture(style, map), surfaceShader));
      }
      this.showMapTheme(theme);
    });
  }

  private showMapTheme(theme: MapTheme): void {
    this.mapTheme = theme;
    const style = theme === "natural" ? null : MAP_THEME_STYLES[theme];
    const material = style ? this.themeMaterials.get(theme) ?? null : this.naturalMaterial;
    // Before the natural textures load the globe keeps its plain placeholder.
    if (material && this.globe.material !== material) {
      const previous = this.globe.material;
      this.globe.material = material;
      if (previous !== this.naturalMaterial && ![...this.themeMaterials.values()].includes(previous as ShaderMaterial)) previous.dispose();
    }
    (this.scene.background as Color).set(style?.background ?? NATURAL_BACKGROUND);
    // The followed satellite's Earth-fixed trail is bright yellow, which vanishes on white.
    this.ecefTrail.material.color.set(theme === "paper" ? "#b38600" : "#ffff00");
    this.applySensorStyle(style?.sensors ?? DEFAULT_SENSOR_STYLE);
    this.linkStyle = style?.links ?? DEFAULT_LINK_STYLE;
    this.linkInks.clear();
    this.chain.setStyle(this.linkStyle);
    // Lets the HTML overlays (hop readouts) swap their dark halo for a light one.
    this.container.classList.toggle("light-map", theme === "paper");
    const graticuleColors = style?.graticule ?? NATURAL_GRATICULE;
    this.graticule.forEach((line, index) => line.material.color.set(graticuleColors[index]!));
    if (this.mapLineSets) {
      for (const key of ["coastline", "borders"] as const) {
        const line = this.mapLineSets[key];
        line.visible = style !== null;
        if (style) { line.material.color.set(style[key].color); line.material.opacity = style[key].opacity; }
      }
    }
  }

  private applySensorStyle(style: SensorStyle): void {
    if (style === this.sensorStyle) return;
    this.sensorStyle = style;
    const fill = this.sensorVolumes.material;
    fill.blending = style.blend === "additive" ? AdditiveBlending : NormalBlending;
    fill.opacity = style.fillOpacity;
    fill.needsUpdate = true;
    this.footprintRings.material.opacity = style.edgeOpacity;
    // Sensor colours are baked into the geometry: redraw both on the next frame.
    this.lastSensorTimeUnixS = Number.NaN;
    this.lastFootprintSatelliteId = null;
  }

  private disposeMapThemes(): void {
    for (const material of this.themeMaterials.values()) {
      (material.uniforms.mapTexture!.value as Texture).dispose();
      material.dispose();
    }
    this.themeMaterials.clear();
    this.naturalMaterial?.dispose();
  }

  private addGraticule(): void {
    const grids: number[][] = [[], [], []];
    const append = (target: number[], latitudeA: number, longitudeA: number, latitudeB: number, longitudeB: number): void => {
      target.push(...toRenderCoordinates(geodeticToEcef({ latitudeRad: latitudeA, longitudeRad: longitudeA, heightM: 0 })));
      target.push(...toRenderCoordinates(geodeticToEcef({ latitudeRad: latitudeB, longitudeRad: longitudeB, heightM: 0 })));
    };
    const grid = grids[0]!;
    const equator = grids[1]!;
    const meridian = grids[2]!;
    for (let latitudeDegrees = -75; latitudeDegrees <= 75; latitudeDegrees += 15) {
      for (let index = 0; index < 180; index += 1) {
        append(latitudeDegrees === 0 ? equator : grid, latitudeDegrees * Math.PI / 180, index * TAU / 180, latitudeDegrees * Math.PI / 180, (index + 1) * TAU / 180);
      }
    }
    for (let longitudeDegrees = -180; longitudeDegrees < 180; longitudeDegrees += 15) {
      for (let index = 0; index < 90; index += 1) {
        append(longitudeDegrees === 0 ? meridian : grid, -Math.PI / 2 + index * Math.PI / 90, longitudeDegrees * Math.PI / 180, -Math.PI / 2 + (index + 1) * Math.PI / 90, longitudeDegrees * Math.PI / 180);
      }
    }
    const colors = NATURAL_GRATICULE;
    for (let index = 0; index < grids.length; index += 1) {
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(new Float32Array(grids[index]!), 3));
      const line = new LineSegments(geometry, new LineBasicMaterial({ color: colors[index]!, transparent: true, opacity: index === 0 ? 0.36 : 0.66, depthWrite: false }));
      line.scale.setScalar(surfaceOverlayScale);
      line.visible = false;
      this.graticule.push(line);
      this.earth.add(line);
    }
  }

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    if (this.disposed || this.contextLost) return;
    this.contextLost = true;
    this.onFailure("The graphics context was lost. Mission calculations and telemetry remain available. Reload to restore the 3D view.");
  };

  private setRayFromEvent(event: MouseEvent): boolean {
    const bounds = this.renderer.domElement.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return false;
    this.pointer.set((event.clientX - bounds.left) / bounds.width * 2 - 1, 1 - (event.clientY - bounds.top) / bounds.height * 2);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    return true;
  }

  private currentOffset(satelliteId: string): AttitudeOffset {
    if (this.previewOffset?.satelliteId === satelliteId) return this.previewOffset.offset;
    return this.satelliteAssets.get(satelliteId)?.bus?.attitudeOffset ?? { azimuthRad: 0, elevationRad: 0 };
  }

  // A satellite's sensors turned with its body: the committed attitude offset, or the
  // live ring-drag preview so the sensors follow the rings while dragging.
  private sensorsOf(asset: SatelliteAsset): readonly Sensor[] {
    return mountedSensors(asset, this.previewOffset?.satelliteId === asset.id ? this.previewOffset.offset : undefined);
  }

  private editHandlesActive(): boolean {
    return Boolean(this.onEdit) && !this.groundView && !this.cameraPlayback && !this.disposed && !this.contextLost;
  }

  /** The edit tools in the order they get the pointer. */
  private editTools(): readonly HandleTool[] {
    return [this.constellationHandles, this.sensorHandles, this.waypointHandles, this.regionHandles];
  }

  /** A ray that hits nothing, to clear a tool's hover. */
  private readonly offRay = (() => { const ray = new Raycaster(); ray.set(new ThreeVector3(0, 0, 1e9), new ThreeVector3(0, 0, 1)); return ray; })();

  private endEditDrag(commit: boolean): void {
    const drag = this.editDrag;
    if (!drag) return;
    this.editDrag = null;
    drag.tool.end(commit);
    this.controls.enabled = !this.cameraPlayback;
    this.renderer.domElement.style.cursor = "";
  }

  private readonly handleDoubleClick = (event: MouseEvent): void => {
    if (!this.editHandlesActive() || !this.waypointHandles.moverId || !this.setRayFromEvent(event)) return;
    if (this.waypointHandles.append(this.raycaster)) event.preventDefault();
  };

  private updateEditHandles(selected: SatelliteSnapshot | null, snapshot: MissionSnapshot, options: ViewerOptions): void {
    const on = Boolean(this.onEdit) && options.showOrbitHandles === true && !this.cameraPlayback && !this.groundView;
    const groupId = options.orbitHandleGroupId ?? null;
    // Sensors: on the selected satellite, when no constellation is being laid out.
    const asset = selected ? this.satelliteAssets.get(selected.id) : undefined;
    if (on && selected && asset && groupId === null && options.showSatellites !== false) this.sensorHandles.update(asset.id, selected.eci, this.sensorsOf(asset), snapshotTargetResolver(snapshot));
    else this.sensorHandles.hide();
    // Waypoints: on the selected mover.
    const mover = on && options.selectedMoverId ? this.mission?.movers?.find(item => item.id === options.selectedMoverId) : undefined;
    if (mover) this.waypointHandles.update(mover, mover.body === "moon" ? this.moonOverlay.surface : this.earth);
    else this.waypointHandles.hide();
    // The coverage region: whenever a custom one is set, or a draw is armed.
    if (this.onEdit && !this.groundView) {
      const region = options.coverageRegion ?? null;
      const body = this.regionHandles.armedBody ?? region?.body ?? "earth";
      this.regionHandles.update(region && region.body === body ? region : null, body === "moon" ? this.moonOverlay.surface : this.earth);
    } else this.regionHandles.hide();
    // A constellation's layout: with its orbit handles, on the satellite they are on.
    const group = on && groupId !== null ? this.mission?.groups.find(item => item.id === groupId) : undefined;
    const referenceId = this.orbitHandles.visible ? this.orbitHandles.satelliteId : null;
    const reference = referenceId ? this.satelliteAssets.get(referenceId) : undefined;
    if (group && reference && this.mission) {
      const states = new Map(snapshot.satellites.map(item => [item.id, item.eci]));
      const members: ConstellationMember[] = this.mission.satellites.filter(item => item.groupId === groupId && !item.ephemeris && (item.centralBody ?? "earth") === (reference.centralBody ?? "earth"))
        .map(item => ({ id: item.id, orbit: item.orbit, eci: states.get(item.id) ?? null }));
      const body = this.orbitBody(reference, snapshot.timeUnixS);
      this.constellationHandles.update(group.id, group.name, members, reference.id, body);
    } else this.constellationHandles.hide();
  }

  /** The waypoint knob under a viewport point (client pixels): its mover and index, or null. */
  pickWaypointAt(clientX: number, clientY: number): { readonly moverId: string; readonly index: number } | null {
    const moverId = this.waypointHandles.moverId;
    if (!moverId || !this.editHandlesActive()) return null;
    const bounds = this.renderer.domElement.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return null;
    this.pointer.set((clientX - bounds.left) / bounds.width * 2 - 1, 1 - (clientY - bounds.top) / bounds.height * 2);
    this.scene.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const index = this.waypointHandles.pickIndex(this.raycaster);
    return index === null ? null : { moverId, index };
  }

  /** Deletes or inserts a waypoint of the mover whose waypoints are shown. */
  deleteWaypoint(index: number): void { this.waypointHandles.deleteAt(index); }
  insertWaypoint(index: number): void { this.waypointHandles.insertAfter(index); }

  /** Arms a coverage-region draw: the next drag on the body pulls out a region. */
  armRegionDraw(body: "earth" | "moon", shape: RegionShape = "rectangle"): void { this.endEditDrag(false); this.regionHandles.armDraw(body, shape); }

  private gizmoActive(): boolean {
    return Boolean(this.onAttitudeOffset) && this.spacecraft.group.visible && this.spacecraft.ringsVisible && this.spacecraft.satelliteId !== null && !this.cameraPlayback && !this.disposed && !this.contextLost;
  }

  private readonly handlePointerMove = (event: PointerEvent): void => {
    const look = this.groundView?.drag;
    if (look && look.pointerId === event.pointerId && this.groundView) {
      const dx = event.clientX - look.x, dy = event.clientY - look.y;
      if (!look.moved && Math.hypot(dx, dy) < 3) return;
      look.moved = true;
      // Grab the sky: it moves with the pointer, one screen height spanning the field of view.
      const radiansPerPixel = this.camera.fov * Math.PI / 180 / Math.max(1, this.height);
      const view = this.groundView;
      view.trackId = null;
      view.azimuthRad -= dx * radiansPerPixel;
      view.elevationRad = Math.max(-Math.PI / 18, Math.min(Math.PI / 2 - 1e-4, view.elevationRad + dy * radiansPerPixel));
      look.x = event.clientX;
      look.y = event.clientY;
      return;
    }
    const editDrag = this.editDrag;
    if (editDrag && editDrag.pointerId === event.pointerId) {
      if (this.setRayFromEvent(event)) editDrag.tool.move(this.raycaster, event);
      return;
    }
    const orbitDrag = this.orbitDrag;
    if (orbitDrag && orbitDrag.pointerId === event.pointerId) {
      if (!this.setRayFromEvent(event)) return;
      const point = this.orbitHandles.dragPoint(orbitDrag.handle, this.raycaster.ray, orbitDrag.startShape);
      if (!point) return;
      orbitDrag.preview = dragShape(orbitDrag.startShape, orbitDrag.handle, point, orbitDrag.limits);
      this.sendOrbitEdit(orbitDrag, false);
      return;
    }
    const drag = this.ringDrag;
    if (drag && drag.pointerId === event.pointerId) {
      if (!this.setRayFromEvent(event)) return;
      const angle = this.spacecraft.ringAngle(drag.ring, this.raycaster.ray, drag.start.azimuthRad);
      if (angle === null) return;
      // The ring turns slower than the pointer (finer still with Shift), summed step by
      // step so it keeps turning past half a revolution of the pointer.
      const step = angle - drag.lastAngle;
      drag.lastAngle = angle;
      drag.turnedRad += Math.atan2(Math.sin(step), Math.cos(step)) * (event.shiftKey ? RING_FINE_GAIN : RING_GAIN);
      const delta = drag.turnedRad;
      const offset = drag.ring === "azimuth"
        ? { azimuthRad: Math.atan2(Math.sin(drag.start.azimuthRad + delta), Math.cos(drag.start.azimuthRad + delta)), elevationRad: drag.start.elevationRad }
        : { azimuthRad: drag.start.azimuthRad, elevationRad: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, drag.start.elevationRad + delta)) };
      this.previewOffset = { satelliteId: drag.satelliteId, offset };
      // Sensor outlines and volumes are cached per sim time; a paused drag must redraw them.
      this.lastFootprintTimeUnixS = Number.NaN;
      this.lastSensorTimeUnixS = Number.NaN;
      return;
    }
    if (event.buttons === 0) this.updateChainHover(event); else this.hideChainTooltip();
    const handlesOn = this.orbitHandlesActive();
    const editsOn = this.editHandlesActive();
    if (event.buttons !== 0 || (!handlesOn && !editsOn && !this.gizmoActive()) || !this.setRayFromEvent(event)) return;
    if (editsOn && this.regionHandles.armedBody) { this.regionHandles.hover(this.raycaster); this.renderer.domElement.style.cursor = "crosshair"; return; }
    const handle = handlesOn ? this.orbitHandles.pick(this.raycaster) : null;
    if (handle !== this.hoverHandle) {
      this.hoverHandle = handle;
      if (handle) this.armedHandle = handle;
    }
    // One tool highlights what is under the pointer; the others let go of their hover.
    let editHover = false;
    for (const tool of editsOn && !handle ? this.editTools() : []) {
      if (editHover) { tool.hover(this.offRay); continue; }
      editHover = tool.hover(this.raycaster);
    }
    if (!editsOn || handle) for (const tool of this.editTools()) tool.hover(this.offRay);
    const ring = !handle && !editHover && this.gizmoActive() ? this.spacecraft.pickRing(this.raycaster) : null;
    if (ring !== this.hoverRing) this.hoverRing = ring;
    this.renderer.domElement.style.cursor = handle || ring || editHover ? "grab" : "";
  };

  private endRingDrag(commit: boolean): void {
    const drag = this.ringDrag;
    if (!drag) return;
    this.ringDrag = null;
    this.controls.enabled = !this.cameraPlayback;
    this.renderer.domElement.style.cursor = this.hoverRing ? "grab" : "";
    const preview = this.previewOffset;
    // The commit re-enters setMission synchronously with the new offset, so the
    // preview can always be dropped afterwards (also when the commit is rejected).
    if (commit && preview && preview.satelliteId === drag.satelliteId) this.onAttitudeOffset?.(drag.satelliteId, preview.offset);
    this.previewOffset = null;
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    this.shiftHeld = event.shiftKey;
    if (event.key === "Enter" && this.regionHandles.armedBody && !(event.target instanceof Element && event.target.closest("input, textarea, select"))) {
      if (this.regionHandles.finishSketch()) { event.preventDefault(); this.renderer.domElement.style.cursor = ""; return; }
    }
    if (event.key === "Escape" && (this.editDrag || this.regionHandles.armedBody)) {
      this.endEditDrag(false);
      this.regionHandles.cancelDraw();
      this.renderer.domElement.style.cursor = "";
      return;
    }
    if (this.nudgeOrbit(event)) return;
    const axis = NUDGE_KEYS[event.code];
    if (!axis || event.ctrlKey || event.metaKey || event.altKey || this.ringDrag) return;
    if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
    if (!this.gizmoActive()) return;
    event.preventDefault();
    if (event.repeat) return;
    const satelliteId = this.spacecraft.satelliteId!;
    if (this.keyNudge && this.keyNudge.satelliteId !== satelliteId) this.endKeyNudge(true);
    const now = this.now();
    const nudge = this.keyNudge ??= { satelliteId, held: new Map(), lastMs: now, commitTimer: null };
    if (nudge.commitTimer !== null) { clearTimeout(nudge.commitTimer); nudge.commitTimer = null; }
    // A tap moves one step; holding the key keeps turning (see stepKeyNudge).
    nudge.held.set(event.code, now);
    nudge.lastMs = now;
    this.nudgeAttitude(satelliteId, axis, (event.shiftKey ? NUDGE_FINE_STEP_RAD : NUDGE_STEP_RAD));
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.shiftHeld = event.shiftKey;
    const nudge = this.keyNudge;
    if (!nudge || !nudge.held.delete(event.code) || nudge.held.size > 0) return;
    // Taps in quick succession make one attitude change (one undo step).
    nudge.commitTimer = setTimeout(() => this.endKeyNudge(true), NUDGE_COMMIT_DELAY_MS);
  };

  private readonly handleWindowBlur = (): void => { this.endKeyNudge(true); };

  private nudgeAttitude(satelliteId: string, axis: { readonly ring: RingKind; readonly sign: number }, rad: number): void {
    const start = this.currentOffset(satelliteId);
    const turned = axis.sign * rad;
    const offset = axis.ring === "azimuth"
      ? { azimuthRad: Math.atan2(Math.sin(start.azimuthRad + turned), Math.cos(start.azimuthRad + turned)), elevationRad: start.elevationRad }
      : { azimuthRad: start.azimuthRad, elevationRad: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, start.elevationRad + turned)) };
    this.previewOffset = { satelliteId, offset };
    this.lastFootprintTimeUnixS = Number.NaN;
    this.lastSensorTimeUnixS = Number.NaN;
  }

  // Held W/A/S/D keys turn the body at a steady rate once past the tap delay.
  private stepKeyNudge(): void {
    const nudge = this.keyNudge;
    if (!nudge || nudge.held.size === 0) return;
    if (!this.gizmoActive() || this.spacecraft.satelliteId !== nudge.satelliteId) { this.endKeyNudge(true); return; }
    const now = this.now();
    const dt = Math.min(0.1, (now - nudge.lastMs) / 1000);
    nudge.lastMs = now;
    const fine = this.shiftHeld;
    for (const [code, pressedMs] of nudge.held) {
      if (now - pressedMs < NUDGE_HOLD_DELAY_MS) continue;
      this.nudgeAttitude(nudge.satelliteId, NUDGE_KEYS[code]!, (fine ? NUDGE_FINE_RATE_RAD_S : NUDGE_RATE_RAD_S) * dt);
    }
  }

  private endKeyNudge(commit: boolean): void {
    const nudge = this.keyNudge;
    if (!nudge) return;
    this.keyNudge = null;
    if (nudge.commitTimer !== null) clearTimeout(nudge.commitTimer);
    const preview = this.previewOffset;
    if (commit && preview && preview.satelliteId === nudge.satelliteId) this.onAttitudeOffset?.(nudge.satelliteId, preview.offset);
    if (!this.ringDrag) this.previewOffset = null;
  }

  private shiftHeld = false;

  private orbitHandlesActive(): boolean {
    return Boolean(this.onOrbitEdit) && this.orbitHandles.visible && this.orbitHandles.satelliteId !== null && !this.cameraPlayback && !this.disposed && !this.contextLost;
  }

  private lastOrbitTimeUnixS = 0;

  // The body a satellite's elements are about: its centre and velocity (ECI), μ, and the
  // limits an edit keeps to.
  private orbitBody(asset: SatelliteAsset, timeUnixS: number): { centre: Vector3; velocity: Vector3; mu: number; radiusM: number; limits: OrbitEditLimits } {
    if (asset.centralBody === "moon") {
      const moon = moonStateEci(timeUnixS);
      return { centre: moon.positionM, velocity: moon.velocityMps, mu: MOON_GM_M3_S2, radiusM: MOON_RADIUS_M, limits: { bodyRadiusM: MOON_RADIUS_M, maxSemiMajorAxisM: 60_000_000 } };
    }
    return { centre: [0, 0, 0], velocity: [0, 0, 0], mu: EARTH_MU_M3_S2, radiusM: WGS84_SEMI_MAJOR_AXIS_M, limits: { bodyRadiusM: WGS84_SEMI_MAJOR_AXIS_M, maxSemiMajorAxisM: 400_000_000 } };
  }

  private endOrbitDrag(): void {
    const drag = this.orbitDrag;
    if (!drag) return;
    this.orbitDrag = null;
    this.followResume = { startMs: this.now(), lag: null };
    this.controls.enabled = !this.cameraPlayback;
    this.renderer.domElement.style.cursor = this.hoverHandle ? "grab" : "";
    if (drag.preview !== drag.startShape) this.sendOrbitEdit(drag, true);
  }

  private startOrbitGesture(asset: SatelliteAsset, handle: OrbitHandle, shape: OrbitShape): OrbitGesture {
    const body = this.orbitBody(asset, this.lastOrbitTimeUnixS);
    return {
      handle, satelliteId: asset.id, groupId: this.orbitHandleGroup, asset, timeUnixS: this.lastOrbitTimeUnixS, mu: body.mu, limits: body.limits,
      startShape: shape, preview: shape, gesture: `orbit:${this.orbitHandleGroup ?? asset.id}:${++this.orbitGestures}`,
    };
  }

  private sendOrbitEdit(gesture: OrbitGesture, done: boolean): void {
    const orbit = epochElementsForShape(gesture.asset, gesture.startShape, gesture.preview, gesture.timeUnixS, gesture.mu, gesture.limits);
    this.onOrbitEdit?.({
      satelliteId: gesture.satelliteId, orbit, gesture: gesture.gesture, done,
      ...(gesture.groupId ? { group: { groupId: gesture.groupId, change: handleChange(gesture.handle, gesture.startShape, gesture.preview) } } : {}),
    });
  }

  // ←/→ turn the armed handle's angle and ↑/↓ raise or lower an apse; Shift is fine.
  private nudgeOrbit(event: KeyboardEvent): boolean {
    const direction = ORBIT_ARROWS[event.key];
    if (!direction || event.ctrlKey || event.metaKey || event.altKey || this.orbitDrag || !this.armedHandle || !this.orbitHandlesActive()) return false;
    if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true], [role=tree], [role=treeitem], [role=menu], [role=listbox]")) return false;
    const satelliteId = this.orbitHandles.satelliteId!;
    const asset = this.satelliteAssets.get(satelliteId);
    const shape = this.orbitHandles.currentShape;
    if (!asset || !shape) return false;
    event.preventDefault();
    // A run of presses on one handle is one gesture; another handle or satellite starts a new one.
    if (this.orbitNudge && (this.orbitNudge.satelliteId !== satelliteId || this.orbitNudge.handle !== this.armedHandle || this.orbitNudge.groupId !== this.orbitHandleGroup)) this.endOrbitNudge();
    const nudge = this.orbitNudge ??= { ...this.startOrbitGesture(asset, this.armedHandle, shape), timer: null };
    nudge.preview = nudgeShape(nudge.preview, nudge.handle, direction, event.shiftKey, nudge.limits);
    this.sendOrbitEdit(nudge, false);
    if (nudge.timer !== null) clearTimeout(nudge.timer);
    // Presses in quick succession (or a held key) make one undo step.
    nudge.timer = setTimeout(() => this.endOrbitNudge(), ORBIT_NUDGE_IDLE_MS);
    return true;
  }

  private endOrbitNudge(): void {
    const nudge = this.orbitNudge;
    if (!nudge) return;
    this.orbitNudge = null;
    if (nudge.timer !== null) clearTimeout(nudge.timer);
    this.sendOrbitEdit(nudge, true);
  }

  private updateOrbitHandles(selectedSatellite: SatelliteSnapshot | null, snapshot: MissionSnapshot, options: ViewerOptions): void {
    // A chosen constellation shows its handles on the selected satellite if it is a member,
    // otherwise on its first member.
    const groupId = options.orbitHandleGroupId ?? null;
    const memberOf = (id: string): boolean => this.satelliteAssets.get(id)?.groupId === groupId;
    const selected = groupId === null ? selectedSatellite
      : selectedSatellite && memberOf(selectedSatellite.id) ? selectedSatellite
      : snapshot.satellites.find(item => memberOf(item.id)) ?? null;
    if (groupId !== this.orbitHandleGroup) { this.endOrbitDrag(); this.endOrbitNudge(); this.orbitHandleGroup = groupId; }
    const asset = selected ? this.satelliteAssets.get(selected.id) : undefined;
    if (!selected || !asset || asset.ephemeris || !this.onOrbitEdit || options.showOrbitHandles !== true || options.showSatellites === false || this.cameraPlayback) {
      this.endOrbitDrag();
      this.endOrbitNudge();
      this.hoverHandle = null;
      this.orbitHandles.hide();
      this.placeOrbitLabel(null, null);
      this.placeOrbitSymbols();
      return;
    }
    this.lastOrbitTimeUnixS = selected.eci.timeUnixS;
    const body = this.orbitBody(asset, selected.eci.timeUnixS);
    // While dragging or nudging, the handles follow the edit, not the re-flown orbit.
    let shape = this.orbitDrag?.satelliteId === asset.id ? this.orbitDrag.preview : this.orbitNudge?.satelliteId === asset.id ? this.orbitNudge.preview : null;
    if (!shape) {
      const was = this.handleCircular?.satelliteId === asset.id ? this.handleCircular.circular : undefined;
      const r = selected.eci.positionM, v = selected.eci.velocityMps;
      try {
        shape = orbitShapeFromState({ ...selected.eci, positionM: [r[0] - body.centre[0], r[1] - body.centre[1], r[2] - body.centre[2]], velocityMps: [v[0] - body.velocity[0], v[1] - body.velocity[1], v[2] - body.velocity[2]] }, body.mu, was);
        this.handleCircular = { satelliteId: asset.id, circular: showsAsCircular(shape.eccentricity, was) };
      } catch {
        this.orbitHandles.hide();
        this.placeOrbitLabel(null, null);
        this.placeOrbitSymbols();
        return;
      }
    }
    this.inertial.updateMatrixWorld(true);
    const world = new ThreeVector3();
    const pixelSize = (local: ThreeVector3): number => {
      world.copy(local).applyMatrix4(this.inertial.matrixWorld);
      const depth = Math.max(this.camera.near, world.sub(this.camera.position).dot(this.cameraForward));
      return 2 * depth * Math.tan(this.camera.fov * Math.PI / 360) / this.height;
    };
    const highlight = this.orbitDrag?.handle ?? this.hoverHandle;
    this.orbitHandles.update(asset.id, shape, body.centre, body.radiusM, asset.color, highlight, pixelSize);
    this.orbitHandles.updateKin(groupId === null ? [] : this.memberShapes(groupId, asset.id, snapshot), asset.color, highlight ?? (this.orbitNudge ? this.armedHandle : null), pixelSize);
    this.placeOrbitLabel(highlight ?? (this.orbitNudge ? this.armedHandle : null), shape);
    this.placeOrbitSymbols();
  }

  /** The orbits of a constellation's other members now, about their own body. */
  private memberShapes(groupId: string, exceptId: string, snapshot: MissionSnapshot): OrbitShape[] {
    const shapes: OrbitShape[] = [];
    const members = snapshot.satellites.filter(item => item.id !== exceptId && this.satelliteAssets.get(item.id)?.groupId === groupId);
    // A very large constellation is sampled evenly, so every plane still shows.
    const step = Math.ceil(members.length / MAX_KIN_MEMBERS) || 1;
    for (let k = 0; k < members.length; k += step) {
      const item = members[k]!, asset = this.satelliteAssets.get(item.id)!;
      if (asset.ephemeris) continue;
      const body = this.orbitBody(asset, item.eci.timeUnixS), r = item.eci.positionM, v = item.eci.velocityMps;
      try {
        shapes.push(orbitShapeFromState({ ...item.eci, positionM: [r[0] - body.centre[0], r[1] - body.centre[1], r[2] - body.centre[2]], velocityMps: [v[0] - body.velocity[0], v[1] - body.velocity[1], v[2] - body.velocity[2]] }, body.mu));
      } catch { /* not a closed orbit just now: nothing to mark */ }
    }
    return shapes;
  }

  // The element each handle sets, as a small symbol beside it (ω, Ω, i, ν …).
  private placeOrbitSymbols(): void {
    for (const handle of ORBIT_HANDLES) {
      let symbol = this.orbitSymbols.get(handle);
      const position = this.orbitHandles.worldPosition(handle);
      const ndc = position?.project(this.camera);
      // The readout stands in for the symbol of the handle in hand.
      if (!ndc || handle === (this.orbitDrag?.handle ?? this.hoverHandle) || ndc.z > 1 || Math.abs(ndc.x) > 1.1 || Math.abs(ndc.y) > 1.1) { if (symbol) symbol.hidden = true; continue; }
      if (!symbol) {
        symbol = document.createElement("div");
        symbol.className = "orbit-handle-symbol";
        symbol.textContent = ORBIT_HANDLE_SYMBOL[handle];
        symbol.style.color = ORBIT_HANDLE_COLOR[handle];
        symbol.setAttribute("aria-hidden", "true");
        this.container.append(symbol);
        this.orbitSymbols.set(handle, symbol);
      }
      symbol.hidden = false;
      symbol.style.left = `${(ndc.x + 1) / 2 * this.width + 9}px`;
      symbol.style.top = `${(1 - ndc.y) / 2 * this.height - 9}px`;
    }
  }

  private placeOrbitLabel(handle: OrbitHandle | null, shape: OrbitShape | null): void {
    const position = handle && shape ? this.orbitHandles.worldPosition(handle) : null;
    const ndc = position?.project(this.camera);
    if (!handle || !shape || !ndc || ndc.z > 1) { if (this.orbitLabel) this.orbitLabel.hidden = true; return; }
    if (!this.orbitLabel) {
      this.orbitLabel = document.createElement("div");
      this.orbitLabel.className = "chain-tooltip orbit-handle-label";
      this.orbitLabel.setAttribute("role", "status");
      this.container.append(this.orbitLabel);
    }
    const label = this.orbitLabel;
    label.textContent = this.orbitHandles.describe(handle, shape);
    label.hidden = false;
    label.style.left = `${Math.min((ndc.x + 1) / 2 * this.width + 18, this.width - label.offsetWidth - 4)}px`;
    label.style.top = `${Math.min((1 - ndc.y) / 2 * this.height - 8, this.height - label.offsetHeight - 4)}px`;
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.isPrimary && event.button === 0 && this.orbitHandlesActive() && this.setRayFromEvent(event)) {
      const handle = this.orbitHandles.pick(this.raycaster);
      const shape = this.orbitHandles.currentShape;
      const satelliteId = this.orbitHandles.satelliteId;
      const asset = satelliteId ? this.satelliteAssets.get(satelliteId) : undefined;
      if (handle && shape && satelliteId && asset) {
        event.stopImmediatePropagation();
        event.preventDefault();
        this.endOrbitNudge();
        this.controls.enabled = false;
        this.orbitDrag = { ...this.startOrbitGesture(asset, handle, shape), pointerId: event.pointerId };
        this.armedHandle = handle;
        this.renderer.domElement.setPointerCapture?.(event.pointerId);
        this.renderer.domElement.style.cursor = "grabbing";
        this.pointerDown = null;
        return;
      }
    }
    if (event.isPrimary && event.button === 0 && this.editHandlesActive() && this.setRayFromEvent(event)) {
      const tools = this.regionHandles.armedBody ? [this.regionHandles] : this.editTools();
      const tool = tools.find(item => item.begin(this.raycaster, event));
      if (tool) {
        event.stopImmediatePropagation();
        event.preventDefault();
        this.controls.enabled = false;
        this.editDrag = { tool, pointerId: event.pointerId };
        this.renderer.domElement.setPointerCapture?.(event.pointerId);
        this.renderer.domElement.style.cursor = this.regionHandles.armedBody ? "crosshair" : "grabbing";
        this.pointerDown = null;
        return;
      }
    }
    if (event.isPrimary && event.button === 0 && this.gizmoActive() && this.setRayFromEvent(event)) {
      const ring = this.spacecraft.pickRing(this.raycaster);
      const satelliteId = this.spacecraft.satelliteId!;
      const start = this.currentOffset(satelliteId);
      const angle = ring ? this.spacecraft.ringAngle(ring, this.raycaster.ray, start.azimuthRad) : null;
      if (ring && angle !== null) {
        // Runs before OrbitControls' own listener on the same element.
        event.stopImmediatePropagation();
        event.preventDefault();
        this.controls.enabled = false;
        this.endKeyNudge(true);
        this.ringDrag = { ring, pointerId: event.pointerId, satelliteId, lastAngle: angle, turnedRad: 0, start };
        this.renderer.domElement.setPointerCapture?.(event.pointerId);
        this.renderer.domElement.style.cursor = "grabbing";
        this.pointerDown = null;
        return;
      }
    }
    this.pointerDown = event.isPrimary && event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
    if (this.groundView && this.pointerDown && !this.cameraPlayback) {
      this.groundView.drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
      this.renderer.domElement.setPointerCapture?.(event.pointerId);
    }
  };

  private readonly handleGroundWheel = (event: WheelEvent): void => {
    const view = this.groundView;
    if (!view || this.cameraPlayback) return;
    event.preventDefault();
    view.fovDeg = Math.max(2, Math.min(100, view.fovDeg * Math.exp(event.deltaY * 0.001)));
  };

  private readonly handlePointerCancel = (): void => {
    if (this.groundView) this.groundView.drag = null;
    this.endEditDrag(false);
    this.endRingDrag(false);
    this.endOrbitDrag();
    this.pointerDown = null;
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.editDrag?.pointerId === event.pointerId) { this.endEditDrag(true); return; }
    if (this.orbitDrag?.pointerId === event.pointerId) { this.endOrbitDrag(); return; }
    if (this.ringDrag?.pointerId === event.pointerId) { this.endRingDrag(true); return; }
    if (this.groundView?.drag?.pointerId === event.pointerId) this.groundView.drag = null;
    const down = this.pointerDown;
    this.pointerDown = null;
    if (!this.onSelect || !down || down.id !== event.pointerId || this.disposed || this.contextLost || !this.satellites.visible || this.cameraPlayback) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return;
    const id = this.pickSatelliteAt(event.clientX, event.clientY);
    if (id !== null) this.onSelect(id);
  };

  /** The satellite marker under a viewport point (client pixels), or null; markers behind the Earth do not count. */
  pickSatelliteAt(clientX: number, clientY: number): string | null {
    if (this.disposed || this.contextLost || !this.satellites.visible || this.cameraPlayback) return null;
    const bounds = this.renderer.domElement.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return null;
    this.pointer.set((clientX - bounds.left) / bounds.width * 2 - 1, 1 - (clientY - bounds.top) / bounds.height * 2);
    this.scene.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.satellites.boundingSphere = null; // worked out for this pick; the next frame puts MARKER_BOUNDS back
    const hit = this.raycaster.intersectObject(this.satellites, false)[0];
    if (!hit || hit.instanceId === undefined) return null;
    const polarRatio = WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M;
    this.globePickingRay.copy(this.raycaster.ray);
    this.globePickingRay.origin.y /= polarRatio;
    this.globePickingRay.direction.y /= polarRatio;
    this.globePickingRay.direction.normalize();
    const globeHit = this.globePickingRay.intersectSphere(this.globePickingSphere, this.globeIntersection);
    if (globeHit) {
      globeHit.y *= polarRatio;
      if (this.raycaster.ray.origin.distanceTo(globeHit) < hit.distance) return null;
    }
    return this.markerSatelliteIds[hit.instanceId] ?? null;
  }

  /**
   * The body under a viewport point (client pixels) and where on it: geodetic on Earth,
   * selenographic on the Moon (only while the Moon is drawn). The nearer body wins.
   */
  pickBodyAt(clientX: number, clientY: number): { readonly body: "earth" | "moon"; readonly latitudeRad: number; readonly longitudeRad: number } | null {
    if (this.disposed || this.contextLost || this.cameraPlayback) return null;
    const bounds = this.renderer.domElement.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return null;
    this.pointer.set((clientX - bounds.left) / bounds.width * 2 - 1, 1 - (clientY - bounds.top) / bounds.height * 2);
    this.scene.updateMatrixWorld(true);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const ray = this.raycaster.ray;
    let best: { body: "earth" | "moon"; latitudeRad: number; longitudeRad: number } | null = null;
    let bestDistance = Infinity;
    // Earth: the WGS84 ellipsoid, as a unit sphere with y squashed to the polar ratio.
    const polarRatio = WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M;
    this.globePickingRay.copy(ray);
    this.globePickingRay.origin.y /= polarRatio;
    this.globePickingRay.direction.y /= polarRatio;
    this.globePickingRay.direction.normalize();
    const earthHit = this.globePickingRay.intersectSphere(this.globePickingSphere, this.globeIntersection);
    if (earthHit) {
      earthHit.y *= polarRatio;
      bestDistance = ray.origin.distanceTo(earthHit);
      const local = this.earth.worldToLocal(earthHit.clone());
      const geodetic = ecefToGeodetic(fromRenderCoordinates([local.x, local.y, local.z]));
      best = { body: "earth", latitudeRad: geodetic.latitudeRad, longitudeRad: geodetic.longitudeRad };
    }
    if (this.moonSurfaceShown) {
      const surface = this.moonOverlay.surface;
      const centre = surface.getWorldPosition(new ThreeVector3());
      const moonHit = ray.intersectSphere(new Sphere(centre, this.moonOverlay.moonRadiusRender), new ThreeVector3());
      if (moonHit && ray.origin.distanceTo(moonHit) < bestDistance) {
        const local = surface.worldToLocal(moonHit);
        const fixed = fromRenderCoordinates([local.x, local.y, local.z]);
        best = { body: "moon", latitudeRad: Math.asin(Math.max(-1, Math.min(1, fixed[2] / Math.hypot(...fixed)))), longitudeRad: Math.atan2(fixed[1], fixed[0]) };
      }
    }
    return best;
  }

  /** The time frames are drawn for, ms: the page's own, or a recording's. */
  private now(): number { return this.capture ? this.capture.nowMs() : performance.now(); }

  /**
   * Fixes the picture at `width` × `height` CSS pixels times `pixelRatio`, and takes animation
   * times from `nowMs`, so a recording comes out the same however long its frames take. Null
   * gives the view back to the page.
   */
  setCapture(capture: { readonly width: number; readonly height: number; readonly pixelRatio: number; readonly nowMs: () => number } | null): void {
    this.capture = capture;
    this.renderer.setPixelRatio(capture?.pixelRatio ?? this.renderScale.next(performance.now(), window.devicePixelRatio, this.width, this.height));
    this.resize();
  }
  get mapThemeName(): MapTheme { return this.mapTheme; }
  /** The canvas the view is drawn on. */
  get canvas(): HTMLCanvasElement { return this.renderer.domElement; }

  /** What the film renderer is doing, for the panel: its share of full resolution, and the lunar heights. */
  get filmState(): { readonly loaded: boolean; readonly resolution: number; readonly terrain: "none" | "working" | "ready" | "failed" } {
    return { loaded: this.film !== null, resolution: this.film?.resolution ?? 1, terrain: this.reliefState };
  }

  /** Loads what film light needs; false until it can draw. */
  private filmReady(options: ViewerOptions): boolean {
    if (options.filmLight !== true || this.mapTheme !== "natural" || !this.earthUniforms) return false;
    if (!this.filmRequested) {
      this.filmRequested = true;
      void import("../cinematic/film-light.ts").then(({ FilmLight }) => { if (!this.disposed) this.film = new FilmLight(); }, () => { /* the ordinary view stays */ });
    }
    if (options.lunarTerrain === true && this.film && this.reliefState === "none") this.buildRelief(this.film);
    return this.film !== null && this.skyDome.galaxy !== null && this.moonOverlay.maps !== null;
  }
  private buildRelief(film: FilmLight): void {
    this.reliefState = "working";
    const worker = this.reliefWorker = new Worker(new URL("../cinematic/lunar-relief-worker.ts", import.meta.url), { type: "module" });
    const finish = (state: "ready" | "failed"): void => { worker.terminate(); this.reliefWorker = null; this.reliefState = state; };
    worker.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
      const heights = event.data;
      if (typeof heights === "string") { finish("failed"); return; }
      void import("../cinematic/lunar-relief.ts").then(({ LunarRelief }) => { if (!this.disposed) film.setRelief(new LunarRelief(new Uint16Array(heights))); finish("ready"); }, () => finish("failed"));
    };
    worker.onerror = () => finish("failed");
    worker.postMessage(new URL("textures/moon-normal.jpg", document.baseURI).href);
  }
  /** Film light: the worlds and the sky traced behind, then this scene's own objects over them. */
  private renderFilm(film: FilmLight, snapshot: MissionSnapshot, options: ViewerOptions): void {
    this.scene.updateMatrixWorld();
    const moon = this.moonOverlay.maps!, earth = this.earthUniforms!;
    film.render({
      renderer: this.renderer, camera: this.camera, timeUnixS: snapshot.timeUnixS, nowMs: this.now(),
      earthMatrix: this.earth.matrixWorld, inertialMatrix: this.inertial.matrixWorld, moonMatrix: this.moonOverlay.surface.matrixWorld,
      moonShown: this.moonSurfaceShown, cloudsShown: options.showClouds !== false, terrain: options.lunarTerrain === true, fullQuality: this.capture !== null,
      maps: { day: earth.dayTexture.value!, night: earth.nightTexture.value!, clouds: this.cloudsUniforms?.cloudTexture.value ?? null, moon: moon.color, moonNormal: moon.normal, galaxy: this.skyDome.galaxy! },
    });
    // The globe and the Moon still fill the depth buffer, so they hide what is behind them.
    const hidden = [this.skyDome.object, this.atmosphereMesh, ...(this.cloudsMesh ? [this.cloudsMesh] : [])].filter(object => object.visible);
    const solid = [this.globe.material, this.moonOverlay.material];
    const background = this.scene.background, autoClear = this.renderer.autoClear;
    try {
      for (const object of hidden) object.visible = false;
      for (const material of solid) material.colorWrite = false;
      this.scene.background = null;
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.scene, this.camera);
    } finally {
      for (const object of hidden) object.visible = true;
      for (const material of solid) material.colorWrite = true;
      this.scene.background = background;
      this.renderer.autoClear = autoClear;
    }
  }

  private resize(): void {
    if (this.disposed) return;
    this.width = this.capture?.width ?? Math.max(1, this.container.clientWidth);
    this.height = this.capture?.height ?? Math.max(1, this.container.clientHeight);
    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(this.width, this.height, false);
  }

  setMission(mission: Mission): void {
    if (this.disposed) return;
    if (!this.ringDrag && !this.keyNudge) this.previewOffset = null;
    this.mission = mission;
    this.megaconstellations.setMission(mission);
    this.satelliteAssets.clear();
    this.satelliteColors.clear();
    this.sensorColors.clear();
    this.trailColors.clear();
    this.stationColors.clear();
    for (const label of this.nameLabels.values()) label.remove();
    this.nameLabels.clear();
    this.setTargetPasses(null);
    this.resetTrailArenas();
    this.lastSensorTimeUnixS = Number.NaN;
    for (const satellite of mission.satellites) {
      this.satelliteAssets.set(satellite.id, satellite);
      this.satelliteColors.set(satellite.id, new Color(satellite.tle ? TLE_SATELLITE_COLOR : satellite.color));
      const group = satellite.groupId === null ? undefined : mission.groups.find(item => item.id === satellite.groupId);
      // A constellation's sensor and trail colours apply to members that still wear its colour;
      // a satellite recoloured on its own takes its sensors and trail with it.
      const ownColor = !group || satellite.color.toLowerCase() !== group.color.toLowerCase();
      this.sensorColors.set(satellite.id, new Color(ownColor ? satellite.color : group.sensorColor ?? satellite.color));
      this.trailColors.set(satellite.id, new Color(satellite.tle ? TLE_SATELLITE_COLOR : ownColor ? satellite.color : group.trailColor ?? satellite.color));
    }
    for (const station of mission.stations) this.stationColors.set(station.id, stationColor(station.id));
    this.lunarSites.clear();
    for (const site of [...mission.stations, ...(mission.movers ?? [])]) if (site.body === "moon") this.lunarSites.add(site.id);
    this.moverColors.clear();
    for (const mover of mission.movers ?? []) this.moverColors.set(mover.id, new Color(mover.color));
    this.nodeInfo.clear();
    for (const satellite of mission.satellites) this.nodeInfo.set(satellite.id, { name: satellite.name, kind: "satellite" });
    for (const station of mission.stations) this.nodeInfo.set(station.id, { name: station.name, kind: "ground" });
    for (const mover of mission.movers ?? []) this.nodeInfo.set(mover.id, { name: mover.name, kind: "ground" });
    this.satellites = growMarkers(this.satellites, mission.satellites.length);
    if ((this.stationMarkers.geometry.getAttribute("position") as BufferAttribute).count < mission.stations.length) { this.stationMarkers.geometry.dispose(); this.stationMarkers.geometry = createGeometry(mission.stations.length, false, true); }
    this.movers = growMarkers(this.movers, (mission.movers ?? []).length);
    this.satellites.count = 0;
    this.stationMarkers.geometry.setDrawRange(0, 0);
    this.movers.count = 0;
    this.markerSatelliteIds.length = 0;
    this.lastFootprintSatelliteId = null;
    this.lastFootprintTimeUnixS = Number.NaN;
    this.footprints.geometry.setDrawRange(0, 0);
    this.links.geometry.setDrawRange(0, 0);
    if (!this.updateOrbits(mission)) this.rebuildOrbits(mission);
    this.orbitsDrawn = mission.satellites;
    let extent = 1.2;
    const moonDistanceM = magnitude(moonPositionEciM(mission.epochUnixS));
    for (const satellite of mission.satellites) {
      const apoapsisM = satellite.ephemeris ? ephemerisPath(satellite.ephemeris).reduce((most, point) => Math.max(most, magnitude(point)), 0)
        : satellite.orbit.semiMajorAxisM * (1 + satellite.orbit.eccentricity);
      extent = Math.max(extent, (satellite.centralBody === "moon" ? moonDistanceM + apoapsisM : apoapsisM) / WGS84_SEMI_MAJOR_AXIS_M);
    }
    for (const group of mission.groups) if (group.megaconstellation) extent = Math.max(extent, 1 + group.megaconstellation.altitudeM / WGS84_SEMI_MAJOR_AXIS_M);
    for (const station of mission.stations) extent = Math.max(extent, station.body === "moon" ? (moonDistanceM + MOON_RADIUS_M) / WGS84_SEMI_MAJOR_AXIS_M : renderPoint(geodeticToEcef(station.position)).length());
    const fitDistance = this.fitDistance(extent);
    if (this.frameNextMission || this.missionExtent === 0 || (extent > this.missionExtent * 1.2 && this.camera.position.length() < extent * 1.6)) {
      this.camera.position.normalize().multiplyScalar(fitDistance);
    }
    this.frameNextMission = false;
    this.missionExtent = extent;
    this.controls.maxDistance = Math.max(30, fitDistance * 5, this.camera.position.length() * 1.2, MOON_SCENE_RADIUS * 3);
    this.camera.far = Math.max(100, this.controls.maxDistance * 2);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  /** Redraws the orbits that changed in their places. False if satellites came, went or need another number of points. */
  private updateOrbits(mission: Mission): boolean {
    const curves = this.orbitCurves, drawn = this.orbitsDrawn, geometry = this.orbit.geometry;
    if (!curves || drawn.length !== mission.satellites.length) return false;
    const positions = geometry.getAttribute("position") as BufferAttribute, colors = geometry.getAttribute("color") as BufferAttribute, sags = geometry.getAttribute("smoothSag") as BufferAttribute;
    for (const [index, satellite] of mission.satellites.entries()) {
      if (satellite === drawn[index]) continue;
      const written = curves.replace(index, orbitCurve(satellite));
      if (!written) return false;
      const { from, count } = written, color = this.satelliteColors.get(satellite.id)!;
      positions.array.set(curves.positions.subarray(from * 3, (from + count) * 3), from * 3);
      sags.array.set(curves.sags.subarray(from, from + count), from);
      for (let vertex = from; vertex < from + count; vertex += 1) colors.setXYZ(vertex, color.r, color.g, color.b);
      for (const attribute of [positions, colors, sags]) {
        attribute.addUpdateRange(from * attribute.itemSize, count * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
    return true;
  }

  private rebuildOrbits(mission: Mission): void {
    // Keplerian orbits are the exact ellipse, sampled in eccentric anomaly; a table-driven
    // satellite draws the path it actually flies, end to end. Either way the stretch by the
    // camera is redrawn smooth (orbit-curves.ts).
    const curves = new OrbitCurves(mission.satellites.map(orbitCurve));
    const geometry = createGeometry(curves.vertices, true, false);
    (geometry.getAttribute("position") as BufferAttribute).array.set(curves.positions.subarray(0, curves.vertices * 3));
    geometry.setAttribute("smoothSag", new BufferAttribute(curves.sags.slice(0, Math.max(2, curves.vertices)), 1));
    const colors = geometry.getAttribute("color") as BufferAttribute;
    let vertex = 0;
    for (const satellite of mission.satellites) {
      const color = this.satelliteColors.get(satellite.id)!;
      const segments = satellite.ephemeris ? ephemerisRun(satellite.ephemeris).params.length - 1 : orbitSamples;
      for (let index = 0; index < segments * 2; index += 1) colors.setXYZ(vertex++, color.r, color.g, color.b);
    }
    geometry.setDrawRange(0, curves.vertices);
    this.orbit.geometry.dispose();
    this.orbit.geometry = geometry;
    this.orbitCurves = curves;
    this.orbit.material.opacity = mission.satellites.length > 200 ? 0.2 : mission.satellites.length > 50 ? 0.3 : 0.48;
  }

  setGroundTrack(pointsEcefM: readonly Vector3[]): void {
    if (this.disposed) return;
    const vertices = Math.max(0, pointsEcefM.length - 1) * 2;
    ensureGeometryCapacity(this.groundTrack, vertices);
    const positions = this.groundTrack.geometry.getAttribute("position") as BufferAttribute;
    let vertex = 0;
    for (let index = 1; index < pointsEcefM.length; index += 1) {
      writeRenderPoint(positions, vertex++, pointsEcefM[index - 1]!);
      writeRenderPoint(positions, vertex++, pointsEcefM[index]!);
    }
    uploadGeometry(this.groundTrack.geometry, vertex);
  }

  setCoverage(result: CoverageResult | null, metric: CoverageMetric, scale?: readonly CoverageScaleStop[]): void {
    if (this.disposed) return;
    this.coverageResult = result;
    this.coverageMetric = metric;
    this.coverageStops = scale && scale.length > 0 ? scale.map(stop => ({ thresholdS: stop.thresholdS, color: new Color(stop.color) })) : null;
    this.coverage.geometry.dispose();
    this.coverage.geometry = new BufferGeometry();
    this.coverageSurface = null;
    if (result === null || result.cells.length === 0) {
      this.coverage.visible = false;
      return;
    }
    const surface = buildCoverageSurface(result);
    // A lunar map rides the Moon's fixed frame; scaling about its centre lifts it off the ground.
    const parent = result.options.body === "moon" ? this.moonOverlay.surface : this.earth;
    if (this.coverage.parent !== parent) parent.add(this.coverage);
    const geometry = new BufferGeometry();
    const positions = new BufferAttribute(new Float32Array(surface.vertexCount * 3), 3);
    const colors = new BufferAttribute(new Float32Array(surface.vertexCount * 3), 3);
    colors.setUsage(DynamicDrawUsage);
    for (let index = 0; index < surface.vertexCount; index += 1) {
      writeRenderPoint(positions, index, [surface.positionsEcefM[index * 3]!, surface.positionsEcefM[index * 3 + 1]!, surface.positionsEcefM[index * 3 + 2]!]);
    }
    geometry.setAttribute("position", positions);
    geometry.setAttribute("color", colors);
    geometry.setIndex(new BufferAttribute(surface.indices, 1));
    geometry.computeBoundingSphere();
    this.coverage.geometry = geometry;
    this.coverageSurface = surface;
    this.coverage.visible = true;
    this.recolorCoverage(result.options.startUnixS + result.options.durationS);
  }

  // Legacy "Age of Data (Live)" recolors coverage as simulation time advances.
  updateCoverageAge(timeUnixS: number): void {
    if (this.disposed || this.coverageMetric !== "ageOfDataS" || this.coverageResult === null || !this.coverage.visible) return;
    this.recolorCoverage(timeUnixS);
  }

  private recolorCoverage(timeUnixS: number): void {
    const result = this.coverageResult;
    if (result === null) return;
    const metric = this.coverageMetric;
    const colors = this.coverage.geometry.getAttribute("color") as BufferAttribute;
    const low = new Color("#514965");
    const middle = new Color("#bd93b4");
    const high = new Color("#f2b79a");
    const unknown = new Color("rgb(80, 80, 80)");
    const color = new Color();
    const stops = this.coverageStops;
    const gapColor = (gapS: number): void => {
      if (!stops) return;
      color.copy(stops[0]!.color);
      for (let index = 1; index < stops.length; index += 1) {
        const previous = stops[index - 1]!;
        const next = stops[index]!;
        if (gapS <= next.thresholdS) {
          const span = next.thresholdS - previous.thresholdS;
          const fraction = span > 0 ? Math.max(0, Math.min(1, (gapS - previous.thresholdS) / span)) : 1;
          color.copy(previous.color).lerp(next.color, fraction);
          return;
        }
        color.copy(next.color);
      }
    };
    const valueOf = (cell: CoverageResult["cells"][number]): number | null => {
      if (metric === "ageOfDataS") return ageOfDataAt(cell, timeUnixS, result.options.stepS);
      // A point never seen has no gap to report: its zero would otherwise read as the best coverage.
      if ((metric === "maxGapS" || metric === "meanTimeToAccessS") && cell.accessCount === 0) return null;
      const value = cell[metric as "coverageFraction" | "maxGapS" | "meanTimeToAccessS" | "accessCount"];
      return typeof value === "number" ? value : null;
    };
    let maximum = metric === "coverageFraction" ? 1 : 0;
    if (metric !== "coverageFraction") {
      for (const cell of result.cells) {
        const value = valueOf(cell);
        if (value !== null && Number.isFinite(value)) maximum = Math.max(maximum, value);
      }
    }
    const surface = this.coverageSurface;
    if (!surface) return;
    const cellColors = new Float32Array(result.cells.length * 3);
    for (let index = 0; index < result.cells.length; index += 1) {
      const value = valueOf(result.cells[index]!);
      if (value === null || !Number.isFinite(value)) color.copy(unknown);
      else if (stops && (metric === "maxGapS" || metric === "meanTimeToAccessS" || metric === "ageOfDataS")) gapColor(value);
      else {
        const fraction = maximum > 0 ? Math.max(0, Math.min(1, value / maximum)) : 0;
        if (fraction <= 0.5) color.copy(low).lerp(middle, fraction * 2);
        else color.copy(middle).lerp(high, fraction * 2 - 1);
      }
      cellColors[index * 3] = color.r; cellColors[index * 3 + 1] = color.g; cellColors[index * 3 + 2] = color.b;
    }
    for (let vertex = 0; vertex < surface.vertexCount; vertex += 1) {
      const cell = surface.vertexCell[vertex]!;
      if (cell < 0) colors.setXYZ(vertex, unknown.r, unknown.g, unknown.b);
      else colors.setXYZ(vertex, cellColors[cell * 3]!, cellColors[cell * 3 + 1]!, cellColors[cell * 3 + 2]!);
    }
    colors.needsUpdate = true;
    this.coverage.userData = { metric, minimum: 0, maximum, samples: result.sampleCount };
  }

  // Live fold-of-coverage overlay: a triangulated lat/lon shell draped over the
  // globe, vertex-colored by how many satellites' sensors cover each point.
  setFoldEnabled(enabled: boolean, body: CentralBody = "earth"): number {
    if (this.disposed) return 0;
    this.foldEnabled = enabled;
    // A grid on the other body is rebuilt there.
    if (enabled && this.foldMesh !== null && this.foldGrid?.body !== body) {
      this.foldMesh.removeFromParent();
      this.foldMesh.geometry.dispose();
      (this.foldMesh.material as Material).dispose();
      this.foldMesh = null;
    }
    if (enabled && this.foldMesh === null) {
      this.foldGrid = buildFoldGrid(2, body);
      this.foldCounts = new Uint16Array(this.foldGrid.count);
      const grid = this.foldGrid;
      const geometry = new BufferGeometry();
      const positions = new BufferAttribute(new Float32Array(grid.count * 3), 3);
      const colors = new BufferAttribute(new Float32Array(grid.count * 3), 3);
      colors.setUsage(DynamicDrawUsage);
      for (let index = 0; index < grid.count; index += 1) {
        writeRenderPoint(positions, index, [grid.positionsEcefM[index * 3]!, grid.positionsEcefM[index * 3 + 1]!, grid.positionsEcefM[index * 3 + 2]!]);
      }
      const rowLength = grid.lonSegments + 1;
      const indices = new Uint32Array(grid.latSegments * grid.lonSegments * 6);
      let cursor = 0;
      for (let latIndex = 0; latIndex < grid.latSegments; latIndex += 1) {
        for (let lonIndex = 0; lonIndex < grid.lonSegments; lonIndex += 1) {
          const v00 = latIndex * rowLength + lonIndex;
          const v01 = v00 + 1;
          const v10 = v00 + rowLength;
          const v11 = v10 + 1;
          indices[cursor++] = v00; indices[cursor++] = v10; indices[cursor++] = v11;
          indices[cursor++] = v00; indices[cursor++] = v11; indices[cursor++] = v01;
        }
      }
      geometry.setAttribute("position", positions);
      geometry.setAttribute("color", colors);
      geometry.setIndex(new BufferAttribute(indices, 1));
      geometry.computeBoundingSphere();
      this.foldMesh = new Mesh(geometry, new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.65, side: DoubleSide, depthWrite: false }));
      this.foldMesh.scale.setScalar(surfaceOverlayScale);
      this.foldMesh.frustumCulled = false;
      // On the Moon the shell rides its fixed frame; the scale lifts it about the Moon's centre.
      (body === "moon" ? this.moonOverlay.surface : this.earth).add(this.foldMesh);
    }
    if (this.foldMesh) this.foldMesh.visible = enabled;
    return this.foldGrid?.count ?? 0;
  }

  updateFold(snapshot: MissionSnapshot, minimumElevationRad: number, useSensors: boolean): void {
    if (this.disposed || !this.foldEnabled || this.foldMesh === null || this.foldGrid === null || this.foldCounts === null) return;
    const satellites: FoldSatellite[] = [];
    for (const satellite of snapshot.satellites) {
      const asset = this.satelliteAssets.get(satellite.id);
      // Only satellites orbiting the body the folds lie on count, as in coverage analysis.
      if (!asset || satelliteBody(asset) !== this.foldGrid.body) continue;
      satellites.push({ eci: satellite.eci, ecef: satellite.ecef, sensors: this.sensorsOf(asset) });
    }
    const resolveTarget = snapshotTargetResolver(snapshot);
    computeFoldCounts(this.foldGrid, satellites, minimumElevationRad, useSensors, resolveTarget, snapshot.timeUnixS, this.foldCounts);
    const colors = this.foldMesh.geometry.getAttribute("color") as BufferAttribute;
    const lastColor = FOLD_COLORS.length - 1;
    for (let index = 0; index < this.foldGrid.count; index += 1) {
      const color = FOLD_COLORS[Math.min(this.foldCounts[index]!, lastColor)]!;
      colors.setXYZ(index, color[0], color[1], color[2]);
    }
    colors.needsUpdate = true;
  }

  setRfFootprint(result: RequiredEirpFootprint | null, colorScale: string, minDbm: number, maxDbm: number, steps = 0): void {
    if (this.disposed) return;
    if (result === null || result.points.length === 0) {
      this.rfFootprint.geometry.dispose();
      this.rfFootprint.geometry = new BufferGeometry();
      this.rfFootprint.visible = false;
      return;
    }
    const scale: FieldScale = { minValue: minDbm, maxValue: maxDbm, colorScale, steps, logarithmic: false };
    const sample = (point: RequiredEirpFootprint["points"][number]) => ({ latitudeRad: point.latitudeRad, longitudeRad: point.longitudeRad, unit: fieldUnit(point.requiredEirpDbm, scale) });
    const point = this.placeSurfaceLayer(this.rfFootprint, result.body ?? "earth");
    const geometry = result.mesh ? fieldMeshGeometry(result.mesh.vertices.map(sample), result.mesh.triangles, point) : fieldContourGeometry(result.points.map(sample), point);
    (this.rfFootprint.material as ShaderMaterial).uniforms.ramp!.value = fieldRampTexture(colorScale, steps);
    this.rfFootprint.geometry.dispose();
    this.rfFootprint.geometry = geometry;
    this.rfFootprint.visible = true;
    this.rfFootprint.userData = { minEirpDbm: result.minEirpDbm, maxEirpDbm: result.maxEirpDbm, samples: result.points.length, body: result.body ?? "earth" };
  }

  private setFieldFootprint(layer: Mesh, result: FootprintField | null, scale?: FieldScale): void {
    if (this.disposed) return;
    layer.geometry.dispose();
    if (result === null || result.points.length === 0 || !scale) {
      layer.geometry = new BufferGeometry();
      layer.visible = false;
      layer.userData = {};
      return;
    }
    const sample = (point: { latitudeRad: number; longitudeRad: number; value: number }) => ({ latitudeRad: point.latitudeRad, longitudeRad: point.longitudeRad, unit: fieldUnit(point.value, scale) });
    (layer.material as ShaderMaterial).uniforms.ramp!.value = fieldRampTexture(scale.colorScale, scale.steps);
    const point = this.placeSurfaceLayer(layer, result.body ?? "earth");
    layer.geometry = result.mesh ? fieldMeshGeometry(result.mesh.vertices.map(sample), result.mesh.triangles, point) : fieldContourGeometry(result.points.map(sample), point);
    layer.visible = true;
    layer.userData = { minValue: result.minValue, maxValue: result.maxValue, samples: result.points.length, body: result.body ?? "earth" };
  }

  /**
   * Puts a surface overlay on the body its data lies on: in the Earth-fixed group, scaled just
   * above the ground, or in the Moon's fixed frame, where its points are already lifted.
   * Returns where its field samples go.
   */
  private placeSurfaceLayer(layer: Mesh, body: "earth" | "moon"): FieldPoint {
    const parent = body === "moon" ? this.moonOverlay.surface : this.earth;
    if (layer.parent !== parent) parent.add(layer);
    layer.quaternion.identity();
    layer.scale.setScalar(body === "moon" ? 1 : surfaceOverlayScale);
    return body === "moon" ? moonFieldPoint : earthFieldPoint;
  }

  fieldFootprintStats(kind: "gsd" | "custom"): { minValue: number; maxValue: number; samples: number } | null {
    const layer = kind === "gsd" ? this.gsdFootprint : this.customFootprint;
    return layer.visible ? (layer.userData as { minValue: number; maxValue: number; samples: number }) : null;
  }

  rfFootprintStats(): { minEirpDbm: number; maxEirpDbm: number; samples: number } | null {
    return this.rfFootprint.visible ? (this.rfFootprint.userData as { minEirpDbm: number; maxEirpDbm: number; samples: number }) : null;
  }

  // Translucent reachable-domain surfaces: triangle soups in ECI metres (9 numbers per
  // triangle). Replaces any previous overlay; null clears it.
  setReachability(surfaces: readonly ReachabilitySurface[] | null): void {
    if (this.disposed) return;
    for (const child of [...this.reachability.children]) {
      if (child instanceof Mesh) { child.geometry.dispose(); (child.material as Material).dispose(); }
      child.removeFromParent();
    }
    for (const surface of surfaces ?? []) {
      if (surface.trianglesM.length < 9) continue;
      const positions = new Float32Array(surface.trianglesM.length);
      for (let index = 0; index < surface.trianglesM.length; index += 3) {
        positions.set(toRenderCoordinates([surface.trianglesM[index]!, surface.trianglesM[index + 1]!, surface.trianglesM[index + 2]!]), index);
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(positions, 3));
      const mesh = new Mesh(geometry, new MeshBasicMaterial({ color: surface.color, transparent: true, opacity: surface.opacity, side: DoubleSide, depthWrite: false }));
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
      this.reachability.add(mesh);
    }
  }

  // Burn arrows, transfer arcs and resulting orbits for one satellite's maneuver plan.
  setManeuverPlan(plan: ManeuverScenePlan | null): void {
    if (this.disposed) return;
    this.maneuverOverlay?.setPlan(plan);
  }

  setRpoTrail(points: readonly Vector3[] | null): void {
    if (this.disposed) return;
    if (points === null || points.length < 2) {
      this.rpoTrail.geometry.setDrawRange(0, 0);
      this.rpoTrail.visible = false;
      return;
    }
    ensureGeometryCapacity(this.rpoTrail, (points.length - 1) * 2, false);
    const positions = this.rpoTrail.geometry.getAttribute("position") as BufferAttribute;
    let vertex = 0;
    for (let index = 1; index < points.length; index += 1) {
      writeRenderPoint(positions, vertex, points[index - 1]!);
      writeRenderPoint(positions, vertex + 1, points[index]!);
      vertex += 2;
    }
    uploadGeometry(this.rpoTrail.geometry, vertex);
    this.rpoTrail.visible = true;
  }

  private updateMarkers(snapshot: MissionSnapshot, frame: Frame, options: ViewerOptions): SatelliteSnapshot | null {
    this.endpoints.clear();
    this.markerSatelliteIds.length = 0;
    let selected: SatelliteSnapshot | null = null;
    let satellites = 0;
    let stations = 0;
    // Written straight into the buffers: with 10,000 satellites each call per marker shows.
    // The rest of a marker's matrix stays that of the identity it starts as.
    const matrices = this.satellites.instanceMatrix.array as Float32Array, tints = this.satellites.instanceColor!.array as Float32Array;
    const { near, position: eye } = this.camera, forward = this.cameraForward, eyeDepth = eye.dot(forward), slope = Math.tan(this.camera.fov * Math.PI / 360);
    let recolored = false;
    for (const satellite of snapshot.satellites) {
      const color = this.satelliteColors.get(satellite.id);
      if (!color) continue;
      const position = frame === "ECI" ? satellite.eci.positionM : satellite.ecef.positionM;
      if (options.showLinks) this.endpoints.set(satellite.id, position);
      const isSelected = satellite.id === options.selectedSatelliteId;
      if (isSelected) selected = satellite;
      if (this.shapesShown.has(satellite.id)) continue;
      const x = position[0] / WGS84_SEMI_MAJOR_AXIS_M, y = position[2] / WGS84_SEMI_MAJOR_AXIS_M, z = -position[1] / WGS84_SEMI_MAJOR_AXIS_M;
      const depth = x * forward.x + y * forward.y + z * forward.z - eyeDepth;
      if (depth <= near) continue;
      const radius = Math.min(isSelected ? 0.014 : 0.01, (isSelected ? 4 : 2.5) * 2 * depth * slope / this.height), at = satellites * 16, tint = satellites * 3;
      matrices[at] = radius; matrices[at + 5] = radius; matrices[at + 10] = radius;
      matrices[at + 12] = x; matrices[at + 13] = y; matrices[at + 14] = z;
      if (tints[tint] !== Math.fround(color.r) || tints[tint + 1] !== Math.fround(color.g) || tints[tint + 2] !== Math.fround(color.b)) {
        tints[tint] = color.r; tints[tint + 1] = color.g; tints[tint + 2] = color.b;
        recolored = true;
      }
      this.markerSatelliteIds.push(satellite.id);
      satellites += 1;
    }
    const stationPositions = this.stationMarkers.geometry.getAttribute("position") as BufferAttribute;
    if (this.lunarSites.size > 0) {
      // Lunar sites stand up from the Moon: its centre and pole in the frame being drawn.
      const centre = moonPositionEciM(snapshot.timeUnixS);
      const pole = moonPoleEci(snapshot.timeUnixS);
      this.siteMoonCentre.set(...toRenderCoordinates(frame === "ECI" ? centre : eciToEcef({ frame: "ECI", timeUnixS: snapshot.timeUnixS, positionM: centre, velocityMps: [0, 0, 0] }).positionM));
      this.siteMoonPole.set(...toRenderCoordinates(frame === "ECI" ? pole : eciVectorToEcef(pole, snapshot.timeUnixS))).normalize();
    }
    for (const station of snapshot.stations) {
      if (!this.stationColors.has(station.id)) continue;
      const position = frame === "ECI" ? station.eciPositionM : station.ecefPositionM;
      if (options.showLinks) this.endpoints.set(station.id, position);
      const pin = this.stationPin(position, this.lunarSites.has(station.id) ? this.siteMoonCentre : null);
      stationPositions.setXYZ(stations, pin.x, pin.y, pin.z);
      stations += 1;
    }
    let movers = 0;
    for (const mover of snapshot.movers) {
      const color = this.moverColors.get(mover.id);
      if (!color) continue;
      const position = frame === "ECI" ? mover.eciPositionM : mover.ecefPositionM;
      if (options.showLinks) this.endpoints.set(mover.id, position);
      this.markerPosition.set(...toRenderCoordinates(position));
      const lunar = this.lunarSites.has(mover.id);
      const up = lunar ? this.moverUp.copy(this.markerPosition).sub(this.siteMoonCentre).normalize() : this.moverUp.copy(this.markerPosition).normalize();
      const north = lunar
        ? this.moverNorth.copy(this.siteMoonPole).addScaledVector(up, -up.dot(this.siteMoonPole)).normalize()
        : this.moverNorth.set(0, 1, 0).addScaledVector(up, -up.y).normalize();
      const east = this.moverEast.crossVectors(north, up).normalize();
      const heading = this.moverHeading.copy(north).multiplyScalar(Math.cos(mover.headingRad)).addScaledVector(east, Math.sin(mover.headingRad));
      const depth = this.markerPosition.dot(this.cameraForward) - this.camera.position.dot(this.cameraForward);
      if (depth <= this.camera.near) continue;
      const pixelScale = MOVER_MARKER_MAX_PIXELS * 2 * depth * Math.tan(this.camera.fov * Math.PI / 360) / this.height / 0.03;
      const scaleFactor = Math.min(mover.id === options.selectedMoverId ? 1.5 : 1, pixelScale);
      this.markerMatrix.makeBasis(this.moverSide.crossVectors(up, heading), up, heading).scale(this.moverScale.setScalar(scaleFactor)).setPosition(this.markerPosition);
      this.movers.setMatrixAt(movers, this.markerMatrix);
      this.movers.setColorAt(movers, color);
      movers += 1;
    }
    this.satellites.count = satellites;
    this.stationMarkers.geometry.setDrawRange(0, stations);
    stationPositions.needsUpdate = true;
    this.movers.count = movers;
    for (const mesh of [this.satellites, this.movers]) {
      mesh.instanceMatrix.clearUpdateRanges();
      mesh.instanceMatrix.addUpdateRange(0, mesh.count * 16);
      mesh.instanceMatrix.needsUpdate = mesh.count > 0;
      if (mesh.instanceColor && (mesh === this.movers || recolored)) mesh.instanceColor.needsUpdate = true;
      mesh.boundingSphere = MARKER_BOUNDS;
    }
    return selected;
  }
  private updateSpacecraft(selected: SatelliteSnapshot | null, frame: Frame, options: ViewerOptions): void {
    const bus = selected ? this.satelliteAssets.get(selected.id)?.bus : undefined;
    if (!selected || !bus || options.showSatellites === false || options.showModel !== true) {
      if (this.ringDrag) this.endRingDrag(false);
      this.spacecraft.hide();
      return;
    }
    const center = new ThreeVector3(...toRenderCoordinates(frame === "ECI" ? selected.eci.positionM : selected.ecef.positionM));
    const depth = Math.max(this.camera.near, center.clone().sub(this.camera.position).dot(this.cameraForward));
    const pixelWorld = 2 * depth * Math.tan(this.camera.fov * Math.PI / 360) / this.height;
    try {
      const asset = this.satelliteAssets.get(selected.id);
      this.spacecraft.update(selected.id, bus, selected.eci, this.currentOffset(selected.id), frame, center, pixelWorld, this.ringDrag?.ring ?? this.hoverRing, options.showAttitudeRings === true,
        asset ? attitudeCentre(asset, selected.eci.timeUnixS) : undefined);
    } catch {
      this.spacecraft.hide();
    }
  }
  private updateFootprints(selected: SatelliteSnapshot | null, snapshot: MissionSnapshot): void {
    if (!selected) {
      this.footprints.geometry.setDrawRange(0, 0);
      this.lastFootprintSatelliteId = null;
      if (this.lastRfKey) this.setRfFootprint(null, "rdylgn", 0, 1);
      if (this.lastGsdKey) this.clearField("gsd");
      if (this.lastCustomKey) this.clearField("custom");
      this.lastRfKey = this.lastGsdKey = this.lastCustomKey = "";
      return;
    }
    if (selected.id === this.lastFootprintSatelliteId && selected.eci.timeUnixS === this.lastFootprintTimeUnixS && !this.fieldsPending) return;
    const asset = this.satelliteAssets.get(selected.id)!;
    ensureGeometryCapacity(this.footprints, asset.sensors.length * footprintSamples * 2);
    const positions = this.footprints.geometry.getAttribute("position") as BufferAttribute;
    const resolveTarget = snapshotTargetResolver(snapshot);
    let vertex = 0;
    const surfaces = this.sensorSurfaces(asset, selected.eci.timeUnixS);
    const moonM = surfaces.moon?.positionM ?? null;
    // The outline is scaled about the Earth's centre to sit just above the ground; a point on
    // the Moon is placed so that the same scale lifts it off the Moon instead of flinging it
    // hundreds of kilometres outward.
    const outlinePoint = (point: Vector3): Vector3 => {
      if (!moonM || magnitude(subtract(point, moonM)) > MOON_RADIUS_M * 1.01) return point;
      return add(scale(moonM, 1 / surfaceOverlayScale), subtract(point, moonM));
    };
    for (const sensor of this.sensorsOf(asset)) {
      const boundary = sensorFootprint(sensor, selected.eci, footprintSamples, resolveTarget, surfaces).map(point => point && outlinePoint(point));
      // The outline arrives as runs of points separated by nulls: one run per closed loop
      // (an axe blade has one per lobe), or the visible part of a loop clipped by the limb.
      // A run that wraps the end of the array belongs to the run that starts it.
      const wraps = boundary[0] != null && boundary[boundary.length - 1] != null;
      let runStart = -1;
      for (let index = 0; index <= boundary.length; index += 1) {
        const point = index < boundary.length ? boundary[index] ?? null : null;
        if (point != null) {
          if (runStart < 0) runStart = index;
          const previous = boundary[index - 1];
          if (index > runStart && previous != null) {
            writeRenderPoint(positions, vertex++, previous);
            writeRenderPoint(positions, vertex++, point);
          }
          continue;
        }
        if (runStart < 0) continue;
        const first = boundary[runStart];
        const last = boundary[index - 1];
        // Close the run unless it is the tail of a wrapped loop, which the leading run closes.
        if (first != null && last != null && !(wraps && index === boundary.length)) {
          writeRenderPoint(positions, vertex++, last);
          writeRenderPoint(positions, vertex++, first);
        }
        runStart = -1;
      }
      if (wraps) {
        const first = boundary[0];
        const last = boundary[boundary.length - 1];
        if (first != null && last != null) {
          writeRenderPoint(positions, vertex++, last);
          writeRenderPoint(positions, vertex++, first);
        }
      }
    }
    inkColor(this.sensorColors.get(selected.id) ?? this.satelliteColors.get(selected.id)!, this.sensorStyle, this.footprints.material.color);
    uploadGeometry(this.footprints.geometry, vertex);
    this.lastFootprintSatelliteId = selected.id;
    this.lastFootprintTimeUnixS = selected.eci.timeUnixS;
    this.fieldsPending = false;
    this.fieldFrameOpen = this.now() - this.lastFieldComputeMs >= 80;
    this.fieldComputedThisFrame = false;
    this.updateRfFootprint(selected, asset, resolveTarget);
    this.updateFieldFootprints(selected, asset, resolveTarget);
    if (this.fieldComputedThisFrame) this.lastFieldComputeMs = this.now();
    this.carryFieldFootprints(selected);
  }

  // A coloured field is sampled only every few frames, but the outline is redrawn every frame.
  // Between samples, each field is turned about the Earth's centre so it moves with the
  // satellite instead of standing still on the ground and jumping at the next sample.
  private readonly fieldAnchors = new Map<Mesh, { geometry: BufferGeometry; satelliteId: string; inverse: Matrix4 }>();
  private readonly fieldBasis = new Matrix4();
  private readonly fieldMotion = new Matrix4();
  private carryFieldFootprints(selected: SatelliteSnapshot): void {
    const basis = groundTrackBasis(selected.ecef.positionM, selected.ecef.velocityMps, this.fieldBasis);
    for (const layer of [this.rfFootprint, this.gsdFootprint, this.customFootprint]) {
      // Fields on the Moon ride its fixed frame and are resampled as the satellite moves.
      if ((layer.userData as { body?: string }).body === "moon") continue;
      let anchor = this.fieldAnchors.get(layer);
      if (!anchor || anchor.geometry !== layer.geometry || anchor.satelliteId !== selected.id) {
        anchor = { geometry: layer.geometry, satelliteId: selected.id, inverse: basis.clone().transpose() };
        this.fieldAnchors.set(layer, anchor);
      }
      layer.quaternion.setFromRotationMatrix(this.fieldMotion.multiplyMatrices(basis, anchor.inverse));
    }
  }

  private lastGsdKey = "";
  private lastCustomKey = "";
  private fieldsPending = false;
  private lastFieldComputeMs = 0;
  // Cache key for a sampled footprint field: where the boresight meets the ground, quantised
  // to one grid cell, so a slew re-samples the field. Motion along the ground between samples
  // is handled by carryFieldFootprints, so a resample only refreshes the values. A slow 30 s
  // bucket still refreshes time-dependent variables (lighting, local time).
  private fieldKey(sensor: Sensor, selected: SatelliteSnapshot, resolveTarget: SensorTargetResolver, resolutionDeg: number): string {
    const cell = Math.max(0.05, resolutionDeg);
    let anchor: string;
    try {
      const boresight = sensorBasis(sensor, selected.eci, resolveTarget).z;
      const lunar = sensor.referenceBody === "moon";
      const hit = lunar ? null : intersectEarthRay(selected.eci.positionM, boresight);
      const moonHit = lunar ? sensorRayEnd(selected.eci.positionM, boresight, { moon: moonStateEci(selected.eci.timeUnixS), centralBody: "moon" }) : null;
      if (moonHit?.body === "moon") {
        const fixed = moonSurface(selected.eci.timeUnixS).toFixed(moonHit.pointM);
        const latitudeDeg = Math.asin(fixed[2] / magnitude(fixed)) / DEG_TO_RAD;
        const longitudeDeg = Math.atan2(fixed[1], fixed[0]) / DEG_TO_RAD;
        anchor = `m${Math.round(latitudeDeg / cell)},${Math.round(longitudeDeg / cell)}`;
      } else if (hit) {
        const ground = ecefToGeodetic(eciVectorToEcef(hit, selected.eci.timeUnixS));
        anchor = `${Math.round(ground.latitudeRad / DEG_TO_RAD / cell)},${Math.round(ground.longitudeRad / DEG_TO_RAD / cell)}`;
      } else {
        const step = cell * DEG_TO_RAD;
        anchor = `s${boresight.map(value => Math.round(value / step)).join(",")}`;
      }
    } catch { anchor = "x"; }
    return `${selected.id}:${anchor}:${Math.floor(selected.eci.timeUnixS / 30)}:${JSON.stringify(sensor)}`;
  }
  // Recomputing a field costs a few ms, so changes are applied at most every ~80 ms of
  // wall time; a skipped update stays pending so a paused scene still settles.
  private fieldFrameOpen = true;
  private fieldComputedThisFrame = false;
  private fieldThrottled(): boolean {
    if (!this.fieldFrameOpen) { this.fieldsPending = true; return true; }
    return false;
  }
  private markFieldComputed(): void { this.fieldComputedThisFrame = true; }
  private updateFieldFootprints(selected: SatelliteSnapshot, asset: SatelliteAsset, resolveTarget: SensorTargetResolver): void {
    const gsdSensor = this.sensorsOf(asset).find(item => item.advanced?.gsd.enabled);
    if (!gsdSensor?.advanced) { if (this.lastGsdKey) this.clearField("gsd"); this.lastGsdKey = ""; }
    else {
      const gsd = gsdSensor.advanced.gsd;
      const key = this.fieldKey(gsdSensor, selected, resolveTarget, gsd.resolutionDeg);
      if (key !== this.lastGsdKey) {
        this.requestField("gsd", gsdSensor, selected, resolveTarget, { minValue: gsd.minGsd, maxValue: gsd.maxGsd, colorScale: gsd.colorScale, steps: gsd.steps, logarithmic: true }, key);
      }
    }
    const customSensor = this.sensorsOf(asset).find(item => item.advanced?.custom.enabled && item.advanced.custom.expression.trim());
    if (!customSensor?.advanced) { if (this.lastCustomKey) this.clearField("custom"); this.lastCustomKey = ""; return; }
    const custom = customSensor.advanced.custom;
    const key = this.fieldKey(customSensor, selected, resolveTarget, custom.resolutionDeg);
    if (key === this.lastCustomKey) return;
    this.requestField("custom", customSensor, selected, resolveTarget, { minValue: custom.minValue, maxValue: custom.maxValue, colorScale: custom.colorScale, steps: custom.steps, logarithmic: false }, key);
  }

  // Coloured fields are sampled in a worker (field-worker.ts): at a fine grid under a high
  // satellite one takes tens of milliseconds, which would stall the frame. One job per kind is
  // in flight; a newer request waits behind it, replacing any older one still waiting. Where
  // workers are unavailable, fields are sampled here, at most every ~80 ms.
  private fieldWorker: Worker | null | undefined;
  private fieldJobId = 0;
  private readonly fieldSlots = new Map<"custom" | "gsd", { generation: number; inFlight: { id: number; generation: number; request: FieldRequest } | null; queued: FieldRequest | null }>();

  private fieldLayer(kind: "custom" | "gsd"): Mesh { return kind === "gsd" ? this.gsdFootprint : this.customFootprint; }

  private fieldSlot(kind: "custom" | "gsd") {
    let slot = this.fieldSlots.get(kind);
    if (!slot) this.fieldSlots.set(kind, slot = { generation: 0, inFlight: null, queued: null });
    return slot;
  }

  private getFieldWorker(): Worker | null {
    if (this.fieldWorker !== undefined) return this.fieldWorker;
    try {
      const worker = new Worker(new URL("./field-worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event: MessageEvent<FieldReply>) => this.receiveField(event.data);
      // A worker that fails to start leaves fields to the main thread.
      worker.onerror = () => { worker.terminate(); this.fieldWorker = null; for (const slot of this.fieldSlots.values()) { slot.inFlight = null; slot.queued = null; } this.lastGsdKey = this.lastCustomKey = ""; this.fieldsPending = true; };
      this.fieldWorker = worker;
    } catch { this.fieldWorker = null; }
    return this.fieldWorker;
  }

  private requestField(kind: "custom" | "gsd", sensor: Sensor, selected: SatelliteSnapshot, resolveTarget: SensorTargetResolver, scale: FieldScale, key: string): void {
    const worker = this.getFieldWorker();
    if (!worker) {
      if (this.fieldThrottled()) return;
      if (kind === "gsd") this.lastGsdKey = key; else this.lastCustomKey = key;
      this.markFieldComputed();
      let field: FootprintField | null = null;
      try { field = kind === "gsd" ? computeGsdFootprint(sensor, selected.eci, sensor.advanced!.gsd, resolveTarget) : computeCustomFootprint(sensor, selected.eci, sensor.advanced!.custom, resolveTarget); } catch { field = null; }
      this.setFieldFootprint(this.fieldLayer(kind), field, scale);
      return;
    }
    let basis: FieldJob["basis"];
    try { basis = sensorBasis(sensor, selected.eci, resolveTarget); } catch { return; }
    if (kind === "gsd") this.lastGsdKey = key; else this.lastCustomKey = key;
    const request: FieldRequest = { kind, sensor, state: selected.eci, basis, scale, satelliteId: selected.id, ecefPositionM: selected.ecef.positionM, ecefVelocityMps: selected.ecef.velocityMps };
    const slot = this.fieldSlot(kind);
    if (slot.inFlight) { slot.queued = request; return; }
    this.postField(worker, request);
  }

  private postField(worker: Worker, request: FieldRequest): void {
    const slot = this.fieldSlot(request.kind);
    const id = ++this.fieldJobId;
    slot.inFlight = { id, generation: slot.generation, request };
    worker.postMessage({ id, kind: request.kind, sensor: request.sensor, state: request.state, basis: request.basis } satisfies FieldJob);
  }

  private receiveField(reply: FieldReply): void {
    if (this.disposed) return;
    const entry = [...this.fieldSlots.values()].find(slot => slot.inFlight?.id === reply.id);
    if (!entry) return;
    const { request, generation } = entry.inFlight!;
    entry.inFlight = null;
    // Cleared (sensor switched off, satellite deselected) since it was asked for: drop it.
    if (generation === entry.generation) {
      const layer = this.fieldLayer(request.kind);
      this.setFieldFootprint(layer, reply.field, request.scale);
      // The field was sampled where the satellite was then: carry it from there.
      if (reply.field && (reply.field.body ?? "earth") === "earth") {
        const basis = groundTrackBasis(request.ecefPositionM, request.ecefVelocityMps, new Matrix4());
        this.fieldAnchors.set(layer, { geometry: layer.geometry, satelliteId: request.satelliteId, inverse: basis.transpose() });
      }
    }
    const next = entry.queued;
    entry.queued = null;
    if (next && this.fieldWorker) this.postField(this.fieldWorker, next);
  }

  private clearField(kind: "custom" | "gsd"): void {
    const slot = this.fieldSlot(kind);
    slot.generation += 1;
    slot.queued = null;
    this.setFieldFootprint(this.fieldLayer(kind), null);
  }


  private lastRfKey = "";
  private updateRfFootprint(selected: SatelliteSnapshot, asset: SatelliteAsset, resolveTarget: SensorTargetResolver): void {
    const sensor = this.sensorsOf(asset).find(item => item.advanced?.rf.enabled);
    if (!sensor?.advanced) { this.setRfFootprint(null, "rdylgn", 0, 1); this.lastRfKey = ""; return; }
    const rf = sensor.advanced.rf;
    // Recompute when the boresight's ground point moves ~half a grid cell (or sensor/params change).
    const key = this.fieldKey(sensor, selected, resolveTarget, rf.resolutionDeg);
    if (key === this.lastRfKey || this.fieldThrottled()) return;
    this.lastRfKey = key;
    this.markFieldComputed();
    const footprint = computeRequiredEirpFootprint(sensor, selected.eci, selected.ecef.positionM, rf, resolveTarget);
    const minDbm = rf.minEirpDbm < rf.maxEirpDbm ? rf.minEirpDbm : footprint.minEirpDbm;
    const maxDbm = rf.minEirpDbm < rf.maxEirpDbm ? rf.maxEirpDbm : footprint.maxEirpDbm;
    this.setRfFootprint(footprint, rf.colorScale, minDbm, maxDbm, rf.steps);
  }

  private updateChain(chain: readonly string[] | null | undefined): boolean {
    this.chainNodes.length = 0;
    const ids = chain ?? [];
    const positions: Vector3[] = [];
    for (const id of ids) {
      const position = this.endpoints.get(id);
      if (!position) { positions.length = 0; break; }
      positions.push(position);
    }
    if (positions.length > 1) {
      const hops = positions.length - 1;
      let totalM = 0;
      for (let index = 0; index < hops; index += 1) totalM += Math.hypot(...subtract(positions[index + 1]!, positions[index]!));
      positions.forEach((position, index) => {
        const id = ids[index]!;
        const info = this.nodeInfo.get(id);
        const role = index === 0 ? "Source" : index === hops ? "Destination" : `Relay ${index} of ${hops - 1}`;
        const lines = [role];
        if (index < hops) {
          const nextM = Math.hypot(...subtract(positions[index + 1]!, position));
          const next = this.nodeInfo.get(ids[index + 1]!)?.name ?? ids[index + 1]!;
          lines.push(`→ ${next}: ${formatKm(nextM)} · ${(nextM / SPEED_OF_LIGHT_M_S * 1000).toFixed(2)} ms`);
        }
        if (index === 0 || index === hops) lines.push(`Route: ${hops} hop${hops === 1 ? "" : "s"} · ${formatKm(totalM)} · ${(totalM / SPEED_OF_LIGHT_M_S * 1000).toFixed(1)} ms`);
        this.chainNodes.push({ position: toRenderCoordinates(position) as [number, number, number], kind: info?.kind ?? "satellite", label: info?.name ?? id, detail: lines.join("\n") });
      });
    }
    this.chain.update(this.chainNodes, this.now());
    if (this.chainNodes.length < 2) this.hideChainTooltip();
    return this.chainNodes.length > 1;
  }

  private hideChainTooltip(): void { if (this.chainTooltip) this.chainTooltip.hidden = true; }

  // Hover text for chain nodes: name, role in the route, and the next hop's range and light time.
  private updateChainHover(event: PointerEvent): void {
    const bounds = this.renderer.domElement.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const hit = this.chain.pick(x, y, bounds.width, bounds.height, this.camera);
    if (!hit) { this.hideChainTooltip(); return; }
    if (!this.chainTooltip) {
      this.chainTooltip = document.createElement("div");
      this.chainTooltip.className = "chain-tooltip";
      this.chainTooltip.setAttribute("role", "tooltip");
      this.container.append(this.chainTooltip);
    }
    const tooltip = this.chainTooltip;
    const title = document.createElement("strong");
    title.textContent = hit.node.label;
    const body = document.createElement("div");
    body.textContent = hit.node.detail;
    tooltip.replaceChildren(title, body);
    tooltip.hidden = false;
    const containerBounds = this.container.getBoundingClientRect();
    const left = event.clientX - containerBounds.left + 14;
    const top = event.clientY - containerBounds.top + 14;
    tooltip.style.left = `${Math.min(left, containerBounds.width - tooltip.offsetWidth - 4)}px`;
    tooltip.style.top = `${Math.min(top, containerBounds.height - tooltip.offsetHeight - 4)}px`;
  }

  private linkInk(edge: NetworkEdge): Color {
    const key = edge.color || edge.kind;
    let color = this.linkInks.get(key);
    if (!color) {
      color = inkColor(edge.color ? this.linkColor.clone().set(edge.color) : edge.kind === "space" ? this.spaceLinkColor : this.groundLinkColor, this.linkStyle, new Color());
      if (this.linkInks.size > 256) this.linkInks.clear();
      this.linkInks.set(key, color);
    }
    return color;
  }

  private updateLinks(edges: readonly NetworkEdge[], chainActive: boolean): void {
    // With a routed chain on screen, the rest of the mesh recedes so the route reads clearly.
    this.links.material.opacity = chainActive ? this.linkStyle.chainActiveOpacity : this.linkStyle.opacity;
    ensureGeometryCapacity(this.links, edges.length * 2, true);
    const positions = this.links.geometry.getAttribute("position") as BufferAttribute;
    const colors = this.links.geometry.getAttribute("color") as BufferAttribute;
    let vertex = 0;
    for (const edge of edges) {
      const from = this.endpoints.get(edge.fromId);
      const to = this.endpoints.get(edge.toId);
      if (!from || !to) continue;
      const color = this.linkInk(edge);
      writeRenderPoint(positions, vertex, from);
      writeRenderPoint(positions, vertex + 1, to);
      colors.setXYZ(vertex, color.r, color.g, color.b);
      colors.setXYZ(vertex + 1, color.r, color.g, color.b);
      vertex += 2;
    }
    uploadGeometry(this.links.geometry, vertex);
  }

  // The camera must never sit inside the Earth, however it got there: a scripted shot,
  // a blend between shots, follow mode tracking a low satellite, or a user drag.
  /**
   * Close in on a followed object, "up" turns from Earth's axis to the local vertical, so the
   * horizon is level and dragging orbits round the vehicle as a person on the ground would.
   * From further out it blends back, keeping the usual north-up globe.
   */
  private levelHorizon(): void {
    const distance = this.camera.position.distanceTo(this.controls.target);
    const local = this.follow && this.follow.kind !== "moon" && this.controls.target.lengthSq() > 0;
    // 1 inside about 30 km, 0 beyond about 130 km.
    const blend = local ? Math.min(1, Math.max(0, (0.02 - distance) / 0.015)) : 0;
    const up = this.levelUp.set(0, 1, 0);
    if (blend > 0) up.multiplyScalar(1 - blend).addScaledVector(this.shapePoint.copy(this.controls.target).normalize(), blend).normalize();
    if (up.distanceToSquared(this.camera.up) < 1e-12) return;
    this.camera.up.copy(up);
    // OrbitControls keeps the rotation into its "up" frame from construction; refresh it.
    const controls = this.controls as unknown as { _quat?: ThreeQuaternion; _quatInverse?: ThreeQuaternion };
    if (controls._quat && controls._quatInverse) {
      controls._quat.setFromUnitVectors(up, this.shapePoint.set(0, 1, 0));
      controls._quatInverse.copy(controls._quat).invert();
    }
  }

  /**
   * Where a ground site's pin is drawn, in world-group coordinates: raised by half its own height
   * on screen, so its tip touches the site at any zoom. From orbit that is tens of km, clear of the
   * globe's facets (up to 2 km inside the true surface); beside a rocket on its pad it is a metre.
   */
  private stationPin(positionM: Vector3, bodyCentre: ThreeVector3 | null = null): ThreeVector3 {
    const site = this.pinPoint.set(...toRenderCoordinates(positionM));
    const distance = this.pinWorld.copy(site).applyQuaternion(this.world.quaternion).distanceTo(this.camera.position);
    // Half the pin's height: its sprite is centred on the point, so this puts the tip on the site.
    const pixel = 2 * distance * Math.tan(this.camera.fov * Math.PI / 360) / Math.max(1, this.height);
    const lift = Math.min(TARGET_MARKER_MAX_LIFT, TARGET_MARKER_PIXELS / 2 * pixel);
    return site.addScaledVector(this.pinWorld.copy(site).sub(bodyCentre ?? ZERO_VECTOR).normalize(), lift);
  }

  /** A fine piece of the true surface under a low camera (see ground-patch.ts). */
  private updateGroundPatch(): void {
    this.groundPatch ??= new GroundPatch(this.globe.material);
    this.earth.updateMatrixWorld();
    this.groundPatch.update(this.earth.worldToLocal(this.shapePoint.copy(this.camera.position)), this.earth, this.globe.material);
  }

  private keepCameraAboveEarth(): void {
    const position = this.camera.position;
    // A couple of metres: low enough to stand beside a vehicle on its pad.
    const lifted = liftRenderPointAboveEarth([position.x, position.y, position.z], CAMERA_MIN_ALTITUDE_M);
    if (lifted[0] === position.x && lifted[1] === position.y && lifted[2] === position.z) return;
    position.set(...lifted);
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
  }

  // Opening a scenario re-frames the view: a mission that fits closer than the last one
  // should not be left at the old distance.
  frameNextScenario(): void {
    this.frameNextMission = true;
  }

  captureCamera(): CameraView | undefined {
    if (this.disposed || this.contextLost) return undefined;
    return {
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      target: [this.controls.target.x, this.controls.target.y, this.controls.target.z],
      up: [this.camera.up.x, this.camera.up.y, this.camera.up.z],
    };
  }

  setCameraPlayback(active: boolean): void {
    if (this.disposed) return;
    this.cameraPlayback = active;
    if (active) { this.follow = null; this.focusAnimation = null; this.leaveGroundView(); }
    this.controls.enabled = !active && !this.groundView;
    if (!active) { this.skyGrid.set(null); this.setFov(DEFAULT_FOV_DEG); }
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
  }

  /** The followed asset's id, "moon", or null. */
  followedId(): string | null {
    return this.follow ? this.follow.id ?? "moon" : null;
  }

  applyCamera(view: CameraView): void {
    if (this.disposed || this.contextLost) return;
    if (![...view.position, ...view.target, ...view.up].every(Number.isFinite)) return;
    this.camera.position.set(...liftRenderPointAboveEarth(view.position));
    this.controls.target.set(...view.target);
    this.camera.up.set(...view.up).normalize();
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
    if (view.fovDeg !== undefined) this.setFov(view.fovDeg);
  }

  private setFov(fovDeg: number): void {
    if (!Number.isFinite(fovDeg) || fovDeg <= 0 || fovDeg >= 180 || fovDeg === this.camera.fov) return;
    this.camera.fov = fovDeg;
    this.camera.updateProjectionMatrix();
  }

  /** Draws a ground observer's horizon, elevation rings and compass points (render coordinates); null hides them. */
  setSkyGrid(frame: SkyGridFrame | null): void {
    if (this.disposed) return;
    this.skyGrid.set(frame);
  }

  /**
   * Stands at a ground station or mover and looks up: drag to look round, scroll to zoom. With
   * a satellite id the view follows it (waiting on the horizon while it is below). Returns false
   * when the site is not in the scenario or a cinematic is playing.
   */
  enterGroundView(kind: "station" | "mover", id: string, trackId: string | null = null): boolean {
    if (this.disposed || this.contextLost || this.cameraPlayback) return false;
    const exists = kind === "station" ? this.mission?.stations.some(item => item.id === id) : this.mission?.movers?.some(item => item.id === id);
    if (exists === false) return false;
    this.follow = null;
    this.focusAnimation = null;
    this.groundView = { kind, id, azimuthRad: 0, elevationRad: Math.PI / 6, fovDeg: GROUND_VIEW_FOV_DEG, trackId, drag: null };
    this.controls.enabled = false;
    if (!this.groundHud) {
      const hud = document.createElement("div");
      hud.className = "ground-view-hud";
      hud.setAttribute("role", "status");
      hud.style.cssText = "position:absolute;left:50%;top:8px;transform:translateX(-50%);max-width:92%;pointer-events:none;font:11px monospace;color:#cfe8ff;background:rgba(0,0,0,.55);padding:3px 8px;border-radius:3px;text-align:center;white-space:pre-line;z-index:2;";
      this.container.append(hud);
      this.groundHud = hud;
    }
    return true;
  }

  /** Leaves the ground view for the usual orbit camera, looking down at the site it stood on. */
  exitGroundView(): void {
    const view = this.groundView;
    if (!view) return;
    this.leaveGroundView();
    if (this.cameraPlayback) return;
    this.focusAnimation = {
      kind: view.kind, id: view.id, startMs: this.now(),
      fromPosition: this.camera.position.clone(), fromTarget: this.controls.target.clone(), distance: 2,
    };
  }

  /** The ground view's site and pointing, or null when the orbit camera is in use. */
  groundViewState(): GroundViewState | null {
    const view = this.groundView;
    if (!view) return null;
    return { kind: view.kind, id: view.id, azimuthDeg: ((view.azimuthRad * 180 / Math.PI) % 360 + 360) % 360, elevationDeg: view.elevationRad * 180 / Math.PI, fovDeg: view.fovDeg, trackId: view.trackId };
  }

  /** How daylit the sky is in the last frame, 0 (stars) to 1 (full daylight). */
  skyDaylight(): number {
    return this.skyDome.daylight;
  }

  private leaveGroundView(): void {
    if (!this.groundView) return;
    this.groundView = null;
    this.skyGrid.set(null);
    this.setFov(DEFAULT_FOV_DEG);
    this.controls.enabled = !this.cameraPlayback;
    this.groundHud?.remove();
    this.groundHud = null;
  }

  private updateGroundView(snapshot: MissionSnapshot, frame: Frame): void {
    const view = this.groundView!;
    const site = view.kind === "station" ? snapshot.stations.find(item => item.id === view.id) : snapshot.movers.find(item => item.id === view.id);
    if (!site) { this.leaveGroundView(); return; }
    const lunar = this.lunarSites.has(view.id);
    let eye: ThreeVector3, east: ThreeVector3, north: ThreeVector3, up: ThreeVector3;
    if (lunar) {
      // On the Moon: its own up (from the Moon's centre) and north (toward its pole), worked in
      // ECI and carried into the scene by the inertial group, which follows the frame.
      this.inertial.updateMatrixWorld(true);
      const matrix = this.inertial.matrixWorld;
      const centre = moonPositionEciM(snapshot.timeUnixS);
      const pole = moonPoleEci(snapshot.timeUnixS);
      const site_ = site.eciPositionM;
      const radial: Vector3 = [site_[0] - centre[0], site_[1] - centre[1], site_[2] - centre[2]];
      const length = Math.hypot(...radial);
      const upEci: Vector3 = [radial[0] / length, radial[1] / length, radial[2] / length];
      const direction = (vector: Vector3): ThreeVector3 => new ThreeVector3(...toRenderCoordinates(vector)).transformDirection(matrix);
      up = direction(upEci);
      const poleScene = direction(pole);
      north = poleScene.addScaledVector(up, -poleScene.dot(up));
      // At a pole, any horizontal direction will do for north.
      if (north.lengthSq() < 1e-12) north = new ThreeVector3(1, 0, 0).addScaledVector(up, -up.x);
      north.normalize();
      east = new ThreeVector3().crossVectors(north, up).normalize();
      eye = new ThreeVector3(...toRenderCoordinates([
        site_[0] + upEci[0] * GROUND_VIEW_EYE_HEIGHT_M, site_[1] + upEci[1] * GROUND_VIEW_EYE_HEIGHT_M, site_[2] + upEci[2] * GROUND_VIEW_EYE_HEIGHT_M,
      ])).applyMatrix4(matrix);
    } else {
      const geodetic = ecefToGeodetic(site.ecefPositionM);
      const eyeEcef = geodeticToEcef({ ...geodetic, heightM: geodetic.heightM + GROUND_VIEW_EYE_HEIGHT_M });
      const earthMatrix = this.earth.matrixWorld;
      eye = new ThreeVector3(...toRenderCoordinates(eyeEcef)).applyMatrix4(earthMatrix);
      const axes = enuAxesEcef(geodetic.latitudeRad, geodetic.longitudeRad);
      const direction = (vector: Vector3): ThreeVector3 => new ThreeVector3(vector[0], vector[2], -vector[1]).transformDirection(earthMatrix);
      east = direction(axes.east); north = direction(axes.north); up = direction(axes.up);
    }
    if (view.trackId !== null) {
      const target = this.focusTarget(snapshot, frame, "satellite", view.trackId);
      if (!target) view.trackId = null;
      else {
        const toTarget = target.sub(eye);
        view.azimuthRad = Math.atan2(toTarget.dot(east), toTarget.dot(north));
        view.elevationRad = Math.max(GROUND_VIEW_MIN_TRACK_ELEVATION_RAD, Math.asin(Math.max(-1, Math.min(1, toTarget.normalize().dot(up)))));
      }
    }
    const cosEl = Math.cos(view.elevationRad);
    const look = new ThreeVector3()
      .addScaledVector(north, cosEl * Math.cos(view.azimuthRad))
      .addScaledVector(east, cosEl * Math.sin(view.azimuthRad))
      .addScaledVector(up, Math.sin(view.elevationRad));
    this.camera.position.copy(eye);
    this.controls.target.copy(eye).addScaledVector(look, 0.05);
    // Keep the horizon level; straight up, north is at the top of the frame.
    this.camera.up.copy(Math.abs(look.dot(up)) > 0.9999 ? north : up);
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
    this.setFov(view.fovDeg);
    this.skyGrid.set({ origin: [eye.x, eye.y, eye.z], east: [east.x, east.y, east.z], north: [north.x, north.y, north.z], up: [up.x, up.y, up.z] });
    if (this.groundHud) {
      const name = (view.kind === "station" ? this.mission?.stations.find(item => item.id === view.id)?.name : this.mission?.movers?.find(item => item.id === view.id)?.name) ?? view.id;
      const state = this.groundViewState()!;
      const tracking = view.trackId !== null ? ` · tracking ${this.satelliteAssets.get(view.trackId)?.name ?? view.trackId}` : "";
      this.groundHud.textContent = `Ground view${lunar ? " (Moon)" : ""} · ${name} · Az ${state.azimuthDeg.toFixed(1)}° El ${state.elevationDeg.toFixed(1)}° · FOV ${view.fovDeg.toFixed(0)}°${tracking}`;
    }
  }

  private updateSky(snapshot: MissionSnapshot, mode: SkyMode): void {
    const position = this.camera.position;
    const heightM = ecefToGeodetic(fromRenderCoordinates([position.x, position.y, position.z])).heightM;
    this.cameraHeightM = heightM;
    // The local vertical at the camera: geocentric is close enough for the sky's colours.
    this.skyUp.copy(position).normalize();
    if (this.skyUp.lengthSq() === 0) this.skyUp.set(0, 1, 0);
    const sun = sunDirectionEci(snapshot.timeUnixS);
    this.inertial.updateMatrixWorld();
    this.skySun.set(sun[0], sun[2], -sun[1]).transformDirection(this.inertial.matrixWorld);
    // What hides the Sun from the camera. Its light through the Earth's air is only the Earth's doing.
    const sunM = sunPositionEciM(snapshot.timeUnixS);
    const eyeM = fromRenderCoordinates(this.shapePoint.copy(position).applyMatrix4(this.inertialInverse.copy(this.inertial.matrixWorld).invert()).toArray());
    const behindEarth = 1 - solarIlluminationFraction(eyeM, sunM);
    if (this.atmosphereUniforms) this.atmosphereUniforms.eclipse.value = behindEarth;
    const hidden = this.moonSurfaceShown ? 1 - solarIlluminationFractionEarthMoon(eyeM, sunM, moonPositionEciM(snapshot.timeUnixS)) : behindEarth;
    this.skyDome.prepare(this.renderer);
    this.skyDome.update(this.camera, mode, this.skyUp, this.skySun, this.inertial.matrixWorld, heightM, this.renderer.getPixelRatio(), hidden);
  }

  resetView(): void {
    this.leaveGroundView();
    this.follow = null;
    this.focusAnimation = null;
    this.setCameraPlayback(false);
    this.applyCamera({ position: [3, 2, 3], target: [0, 0, 0], up: [0, 1, 0] });
  }

  private fitDistance(extent: number): number {
    const halfAngle = Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * Math.min(1, this.camera.aspect));
    return Math.max(4.4, extent * 1.12 / Math.sin(halfAngle));
  }

  fitScene(): void {
    this.focusEarth(this.missionExtent);
  }

  focusEarth(extent = 1.2): void {
    this.leaveGroundView();
    this.follow = null;
    this.focusAnimation = null;
    this.setCameraPlayback(false);
    const position = this.camera.position.clone().sub(this.controls.target);
    if (position.lengthSq() === 0) position.set(3, 2, 3);
    const distance = this.fitDistance(extent);
    this.controls.maxDistance = Math.max(this.controls.maxDistance, distance);
    this.camera.far = Math.max(this.camera.far, distance * 2);
    this.camera.updateProjectionMatrix();
    position.normalize().multiplyScalar(distance);
    this.applyCamera({ position: [position.x, position.y, position.z], target: [0, 0, 0], up: [0, 1, 0] });
  }

  focusOn(kind: "satellite" | "station" | "mover" | "earth" | "moon", id: string | null): void {
    if (this.disposed || this.contextLost || this.cameraPlayback) return;
    // From the ground, picking a satellite turns the view to follow it; anything else leaves.
    if (this.groundView && kind === "satellite" && id !== null) { this.groundView.trackId = id; return; }
    if (this.groundView) this.leaveGroundView();
    this.follow = (kind === "satellite" || kind === "mover") && id !== null ? { kind, id } : kind === "moon" ? { kind, id: null } : null;
    this.followPrevious.set(0, 0, 0);
    this.followResume = null;
    this.focusAnimation = {
      kind, id, startMs: this.now(),
      fromPosition: this.camera.position.clone(),
      fromTarget: this.controls.target.clone(),
      distance: kind === "satellite" ? 1.5 : kind === "earth" ? 4 : kind === "moon" ? this.moonOverlay.moonRadiusRender * 4 : 2,
    };
  }

  // Focus targets in scene coordinates: physics positions rotated by the world group.
  private focusTarget(snapshot: MissionSnapshot, frame: Frame, kind: "satellite" | "station" | "mover" | "earth" | "moon", id: string | null): ThreeVector3 | null {
    const target = this.focusTargetWorld(snapshot, frame, kind, id);
    return target ? target.applyQuaternion(this.world.quaternion) : null;
  }

  private focusTargetWorld(snapshot: MissionSnapshot, frame: Frame, kind: "satellite" | "station" | "mover" | "earth" | "moon", id: string | null): ThreeVector3 | null {
    if (kind === "earth") return new ThreeVector3();
    if (kind === "moon") return this.moonOverlay.moonRenderPosition(snapshot.timeUnixS).applyQuaternion(this.inertial.quaternion);
    if (kind === "satellite") {
      const satellite = snapshot.satellites.find(asset => asset.id === id);
      return satellite ? renderPoint(frame === "ECI" ? satellite.eci.positionM : satellite.ecef.positionM) : null;
    }
    if (kind === "station") {
      const station = snapshot.stations.find(asset => asset.id === id);
      return station ? renderPoint(frame === "ECI" ? station.eciPositionM : station.ecefPositionM) : null;
    }
    const mover = snapshot.movers.find(asset => asset.id === id);
    return mover ? renderPoint(frame === "ECI" ? mover.eciPositionM : mover.ecefPositionM) : null;
  }

  /** Forgets what the trail lines drew (a new scenario, or colours changed). */
  private resetTrailArenas(): void {
    for (const arena of Object.values(this.trailArenas)) arena.reset();
    this.lunarGroundArena.reset();
    this.lunarFixedArena.reset();
    this.moonTrailArena.reset();
    this.rotatingTrailArena?.reset();
  }

  /**
   * Trail cells are uploaded once, as they enter the window (see trail-arena.ts); the end pieces
   * every frame. Both are stored relative to a point near the selected vehicle and the line moved
   * there, so float32 keeps centimetres where a close-up camera is looking.
   */
  /** Redraws the stretch of every orbit line and trail by the camera as a smooth curve (smooth-lines.ts). */
  private updateSmoothLines(): void {
    const k = pixelsPerRadian(this.renderer, this.camera);
    smoothUniforms.smoothPixelK.value = k;
    this.camera.updateMatrixWorld();
    this.camera.getWorldPosition(this.cameraWorld);
    this.orbitDetail.update(this.cameraWorld, k, this.orbit.visible ? this.orbitCurves?.source ?? null : null);
    for (const arena of [this.trailArenas.eci, this.trailArenas.ecef, this.trailArenas.ground, this.lunarGroundArena, this.lunarFixedArena, this.moonTrailArena, this.rotatingTrailArena]) arena.updateFrame(this.cameraWorld, k);
    this.orbitHandles.conicDetail.update(this.cameraWorld, k, this.orbitHandles.visible ? this.orbitHandles.conicSource : null);
    this.orbitHandles.kinDetail.update(this.cameraWorld, k, this.orbitHandles.visible ? this.orbitHandles.kinSource : null);
    this.ringDetail.update(this.cameraWorld, k, this.footprintRings.visible && this.ringRuns.length + this.capEdgeCount > 0 ? this.ringSource : null);
    for (const [line, ends] of this.endDetails) {
      const runs = ends.runs;
      const source: CurveSource = (_camera, _kOverTolerance, emit) => { for (const run of runs) emit(run, 0, 1); };
      ends.detail.update(this.cameraWorld, k, line.visible && runs.length > 0 ? source : null);
    }
  }

  private updateTrails(trails: TrailSpans | undefined, ends: TrailEndSet | undefined, selectedId: string | null): void {
    // A lunar satellite's fixed trail and ground track are Moon-fixed, drawn on the Moon.
    const split = (spans: readonly TrailSpan[]): { readonly earth: readonly TrailSpan[]; readonly moon: readonly TrailSpan[] } => {
      let parts = this.spansByBody.get(spans);
      if (!parts) {
        parts = { earth: spans.filter(span => span.body !== "moon"), moon: spans.filter(span => span.body === "moon") };
        this.spansByBody.set(spans, parts);
      }
      return parts;
    };
    const ground = split(trails?.ground ?? []);
    const fixed = split(trails?.ecef ?? []);
    const groundEnds = ends?.ground ?? [];
    const fixedEnds = ends?.ecef ?? [];
    this.lunarGroundTrack.visible = this.trailGroundTrack.visible;
    this.lunarFixedTrail.visible = this.ecefTrail.visible;
    const kinds = [
      [this.eciTrail, this.eciTrailEnds, "eci", true, this.trailArenas.eci, trails?.eci ?? [], ends?.eci ?? []],
      [this.ecefTrail, this.ecefTrailEnds, "ecef", false, this.trailArenas.ecef, fixed.earth, fixedEnds.filter(item => item.body !== "moon")],
      [this.lunarFixedTrail, this.lunarFixedTrailEnds, "ecef", false, this.lunarFixedArena, fixed.moon, fixedEnds.filter(item => item.body === "moon")],
      [this.trailGroundTrack, this.groundTrailEnds, "ground", false, this.trailArenas.ground, ground.earth, groundEnds.filter(item => item.body !== "moon")],
      [this.lunarGroundTrack, this.lunarGroundTrailEnds, "ground", false, this.lunarGroundArena, ground.moon, groundEnds.filter(item => item.body === "moon")],
      [this.moonTrail, this.moonTrailEnds, "moon", true, this.moonTrailArena, trails?.moon ?? [], ends?.moon ?? []],
    ] as const;
    this.camera.getWorldPosition(this.cameraWorld);
    for (const [line, endLine, endField, colored, arena, spans, kindPieces] of kinds) {
      const place = (point: TrailPoint): Vector3 => endField === "moon" ? fromMoon(point).position : toRenderCoordinates(point[endField]);
      const pieces: readonly TrailEnds[] = kindPieces;
      endLine.visible = line.visible;
      if (!line.visible) continue;
      const anchorSpan = spans.find(span => span.satelliteId === selectedId) ?? spans[0];
      const head = anchorSpan?.cache.end;
      arena.sync(spans, this.trailSpanColor, head ? place(head) : null, this.cameraWorld);
      // End pieces, relative to the first piece's far end (the selected vehicle, usually).
      const anchorEnds = pieces.find(item => item.satelliteId === selectedId && item.pairs.length > 0) ?? pieces.find(item => item.pairs.length > 0);
      const origin: Vector3 = anchorEnds ? place(anchorEnds.pairs.at(-1)![1]) : [0, 0, 0];
      const vertices = pieces.reduce((count, item) => count + item.pairs.length * 2, 0);
      ensureGeometryCapacity(endLine, vertices, colored);
      const positions = endLine.geometry.getAttribute("position") as BufferAttribute;
      const colors = endLine.geometry.getAttribute("color") as BufferAttribute | undefined;
      // Earth pieces are smooth curves too, with tangents from each end's velocity.
      const tangentOf = arena === this.lunarFixedArena || arena === this.lunarGroundArena ? null : endField === "moon" ? (point: TrailPoint) => fromMoon(point).velocity : endTangent(endField);
      const sags = tangentOf ? sagAttribute(endLine.geometry) : null;
      let ends = this.endDetails.get(endLine);
      if (tangentOf && !ends) { ends = { detail: new SmoothDetail(endLine), runs: [] }; this.endDetails.set(endLine, ends); }
      if (ends) ends.runs = [];
      let vertex = 0;
      for (const item of pieces) {
        const trailColor = colored ? this.trailSpanColor({ satelliteId: item.satelliteId, color: item.color } as TrailSpan) : null;
        for (const pair of item.pairs) {
          const color = typeof trailColor === "function" ? trailColor((pair[0].t + pair[1].t) / 2) : trailColor;
          const first = vertex;
          for (const point of pair) {
            const at = place(point);
            positions.setXYZ(vertex, at[0] - origin[0], at[1] - origin[1], at[2] - origin[2]);
            if (color) colors?.setXYZ(vertex, color.r, color.g, color.b);
            vertex += 1;
          }
          if (tangentOf && sags && ends) {
            const points = new Float64Array(6), tangents = new Float64Array(6);
            pair.forEach((point, j) => {
              const at = place(point);
              points.set([at[0] - origin[0], at[1] - origin[1], at[2] - origin[2]], 3 * j);
              tangents.set(tangentOf(point), 3 * j);
            });
            const h = pair[1].t - pair[0].t;
            const sag = Math.hypot(tangents[0]! - tangents[3]!, tangents[1]! - tangents[4]!, tangents[2]! - tangents[5]!) * Math.abs(h) / 8;
            sags.setX(first, sag); sags.setX(first + 1, sag);
            if (h !== 0) ends.runs.push({ points, params: new Float64Array([pair[0].t, pair[1].t]), tangents, colorVertex: colored ? first : -1 });
          }
        }
      }
      endLine.position.set(...origin).multiplyScalar(endLine.scale.x);
      uploadGeometry(endLine.geometry, vertex);
      if (sags && vertex > 0) { sags.clearUpdateRanges(); sags.addUpdateRange(0, vertex); sags.needsUpdate = true; }
    }
  }

  /**
   * What one satellite's sensor rays can land on: the Earth, and the Moon while it is drawn.
   * A satellite orbiting the Moon always has the Moon, since its nadir points there.
   */
  private sensorSurfaces(asset: SatelliteAsset | undefined, timeUnixS: number): SensorSurfaces {
    const lunar = asset !== undefined && satelliteBody(asset) === "moon";
    if (!lunar && !this.moonSurfaceShown) return {};
    if (timeUnixS !== this.sensorMoonTimeUnixS) { this.sensorMoon = moonStateEci(timeUnixS); this.sensorMoonTimeUnixS = timeUnixS; }
    return { moon: lunar || this.moonSurfaceShown ? this.sensorMoon : null, centralBody: lunar ? "moon" : "earth" };
  }

  private readonly trailSpanColor = (span: TrailSpan): TrailColor => {
    const base = this.trailColors.get(span.satelliteId) ?? new Color(span.color);
    const asset = this.satelliteAssets.get(span.satelliteId);
    const arcs = asset ? thrustArcs(asset) : null;
    if (!arcs) return base;
    // Thrusting stretches are drawn bright and coasts dimmed, in the satellite's own hue.
    const thrusting = base.clone().lerp(WHITE, 0.4);
    const coasting = base.clone().multiplyScalar(0.4);
    return timeUnixS => insideArc(arcs, timeUnixS) ? thrusting : coasting;
  };

  // One cap's ray ends and what each is on (castCapRays), used over for every sensor.
  private readonly capPoints = new Float64Array((MOST_CAP_RINGS + 1) * sensorSamples * 3);
  private readonly capBodies = new Uint8Array((MOST_CAP_RINGS + 1) * sensorSamples);
  private readonly capLayout = new CapLayout(sensorSamples);
  /** What the near plane needs of each cone, while `conesOf` stays the moment shown. */
  private readonly cones = new Map<Sensor, { readonly basis: ReturnType<typeof sensorBasis>; readonly surfaces: SensorSurfaces; readonly halfAngle: number; reachM: number | null }>();
  private conesOf: MissionSnapshot | null = null;
  private conesMoon = false;

  private updateSensors(snapshot: MissionSnapshot): void {
    if (snapshot.timeUnixS === this.lastSensorTimeUnixS) return;
    const samples = sensorSamples;
    const sensorCount = snapshot.satellites.reduce((count, satellite) => count + (this.satelliteAssets.get(satellite.id)?.sensors.length ?? 0), 0);
    this.capLayout.begin(ensureSensorGeometryCapacity(this.sensorVolumes, sensorCount, samples));
    const positions = this.sensorVolumes.geometry.getAttribute("position") as BufferAttribute;
    const colors = this.sensorVolumes.geometry.getAttribute("color") as BufferAttribute;
    const resolveTarget = snapshotTargetResolver(snapshot);
    // Up to two edges per sensor: the boundary and a central hole.
    ensureGeometryCapacity(this.footprintRings, sensorCount * samples * 4, true);
    const ringPositions = this.footprintRings.geometry.getAttribute("position") as BufferAttribute;
    const ringColors = this.footprintRings.geometry.getAttribute("color") as BufferAttribute;
    const ringSags = sagAttribute(this.footprintRings.geometry);
    this.ringRuns = [];
    const cellRad = widestCellRad(this.capEdgeCount);
    this.capEdgeCount = 0;
    const moonAt: [number, number, number] = [0, 0, 0];
    let ringVertex = 0;
    let colorsChanged = false;
    for (const satellite of snapshot.satellites) {
      const asset = this.satelliteAssets.get(satellite.id);
      const rawColor = this.sensorColors.get(satellite.id);
      if (!asset || !rawColor) continue;
      const color = inkColor(rawColor, this.sensorStyle, this.sensorInkColor);
      const surfaces = this.sensorSurfaces(asset, snapshot.timeUnixS);
      const moonM = surfaces.moon?.positionM ?? null;
      for (const sensor of this.sensorsOf(asset)) {
        const basis = sensorBasis(sensor, satellite.eci, resolveTarget, surfaces);
        const apex = satellite.eci.positionM;
        const ringColor = this.ringColor.copy(color).lerp(this.ringHighlight, this.sensorStyle.edgeHighlight);
        // A central hole (an axe blade's cutout, or a SAR's near-range exclusion) makes the
        // cap an annulus: the rings run from the hole's edge out to the boundary instead of
        // from the boresight, and the centre is left open (CapLayout) so nothing is
        // drawn over the hole. Each inner point shares its boundary point's azimuth.
        //
        // An azimuth whose boundary has collapsed onto the hole covers nothing at all — the
        // gaps between an axe blade's two lobes. Legacy built its blade geometry only across
        // each lobe's own angular width, so nothing existed there; here the whole sector
        // collapses onto the apex instead, which keeps the shared index buffer intact while
        // drawing neither a cap cell nor the wall that would otherwise cross the hole.
        const holeRad = sensorCutoutHalfAngleRad(sensor);
        // A ray that misses the Earth (a sensor turned off the limb, or out to space) is drawn
        // as a beam into space, so the volume follows the sensor past the limb instead of
        // staying pinned to it.
        const points = this.capPoints, bodies = this.capBodies;
        const mx = moonM?.[0] ?? 0, my = moonM?.[1] ?? 0, mz = moonM?.[2] ?? 0;
        moonAt[0] = mx; moonAt[1] = my; moonAt[2] = mz;
        // Cut as finely as can be: a cap open in the middle, and one the Moon may stand in front of.
        const finest = holeRad > 0 || (moonM !== null && magnitude(apex) > 0.9 * magnitude(moonM));
        let rings = finest ? MOST_CAP_RINGS : this.capLayout.last, empty: Uint8Array, widest: number;
        // Finer until it will do, but coarser only at the first try: the two may not take turns.
        for (let tries = 0; ; tries += 1) {
          const grid = capGrid(sensor.geometry, holeRad, samples, rings);
          empty = grid.empty;
          castCapRays(apex, basis, grid.directions, (rings + 1) * samples, surfaces, points, bodies, holeRad > 0 ? 0 : samples);
          // The middle of a cap that is not open there is one point.
          if (holeRad <= 0) castCapRays(apex, basis, grid.directions, 1, surfaces, points, bodies);
          // The widest angles a drawn cell spans at the centre of its body, as cosines. Only
          // cells on the ground are lifted (cells out in space need no clearance), and empty
          // sectors are not drawn, so neither widens the lift. Each ring is measured along itself
          // and against the one inside it; ring 0 is the hole's edge, or the boresight.
          let widestCos = 1, widestOutCos = 1, whole = true;
          for (let ring = 1; ring <= rings; ring += 1) {
            for (let index = 0; index < samples; index += 1) {
              if (empty[index] === 1) continue;
              const here = ring * samples + index, body = bodies[here]!, next = ring * samples + (index + 1) % samples, inner = ring === 1 && holeRad <= 0 ? 0 : here - samples;
              if (bodies[inner] !== body || body === RAY_SPACE) whole = false;
              if (body === RAY_SPACE || bodies[next] !== body) continue;
              const lunar = body === RAY_MOON, ox = lunar ? mx : 0, oy = lunar ? my : 0, oz = lunar ? mz : 0;
              const hx = points[here * 3]! - ox, hy = points[here * 3 + 1]! - oy, hz = points[here * 3 + 2]! - oz, size = hx * hx + hy * hy + hz * hz;
              const nx = points[next * 3]! - ox, ny = points[next * 3 + 1]! - oy, nz = points[next * 3 + 2]! - oz;
              widestCos = Math.min(widestCos, (hx * nx + hy * ny + hz * nz) / Math.sqrt(size * (nx * nx + ny * ny + nz * nz)));
              if (bodies[inner] !== body) continue;
              const ix = points[inner * 3]! - ox, iy = points[inner * 3 + 1]! - oy, iz = points[inner * 3 + 2]! - oz;
              widestOutCos = Math.min(widestOutCos, (hx * ix + hy * iy + hz * iz) / Math.sqrt(size * (ix * ix + iy * iy + iz * iz)));
            }
          }
          // Otherwise as the ground under it curves, unless it lies over an edge.
          const widestOut = Math.acos(Math.max(-1, widestOutCos));
          // The height is that of a cap cut finely, so that it stays put when the number of rings changes.
          widest = Math.max(Math.acos(Math.max(-1, widestCos)), widestOut * rings / MOST_CAP_RINGS);
          const wanted = finest || !whole ? MOST_CAP_RINGS : ringsFor(rings, widestOut, cellRad);
          if (wanted === rings || wanted < rings && tries > 0) break;
          rings = wanted;
        }
        const lift = sensorSurfaceOffset / Math.cos(Math.min(widest, 1.5) / 2);
        const base = this.capLayout.vertices, moved = this.capLayout.add(rings, holeRad <= 0), endVertex = this.capLayout.vertices;
        // Vertices: the apex, the cap's centre, then the rings outwards. Ground points are raised
        // by `lift` about the centre of their own body.
        const raw = positions.array as Float32Array, rawColors = colors.array as Float32Array, unit = 1 / WGS84_SEMI_MAJOR_AXIS_M;
        const write = (vertexIndex: number, point: number): void => {
          const body = bodies[point]!, to = vertexIndex * 3;
          let x = points[point * 3]!, y = points[point * 3 + 1]!, z = points[point * 3 + 2]!;
          if (body === RAY_EARTH) { x *= lift; y *= lift; z *= lift; }
          else if (body === RAY_MOON) { x = mx + (x - mx) * lift; y = my + (y - my) * lift; z = mz + (z - mz) * lift; }
          raw[to] = x * unit; raw[to + 1] = z * unit; raw[to + 2] = -y * unit;
        };
        writeRenderPoint(positions, base, apex);
        if (holeRad > 0) writeRenderPoint(positions, base + 1, apex); else write(base + 1, 0);
        for (let ring = 1; ring <= rings; ring += 1) {
          for (let index = 0; index < samples; index += 1) {
            const vertexIndex = base + 2 + (ring - 1) * samples + index;
            if (empty[index] === 1) writeRenderPoint(positions, vertexIndex, apex); else write(vertexIndex, ring * samples + index);
          }
        }
        // A sensor's vertices share one colour, which seldom changes: only then is it written.
        if (moved || rawColors[base * 3] !== Math.fround(color.r) || rawColors[base * 3 + 1] !== Math.fround(color.g) || rawColors[base * 3 + 2] !== Math.fround(color.b)) {
          for (let k = base; k < endVertex; k += 1) { rawColors[k * 3] = color.r; rawColors[k * 3 + 1] = color.g; rawColors[k * 3 + 2] = color.b; }
          colorsChanged = true;
        }
        // The light ring traces the outer edge and, when there is one, the hole's edge.
        const edges = holeRad > 0 ? [rings, 0] : [rings];
        for (const edgeRing of edges) {
          const edge = edgeRing * samples, whole = this.capEdges[this.capEdgeCount] ??= newCapEdge(samples);
          if (closedCapEdge(whole, points, bodies, empty, edge, samples, lift, moonAt, WGS84_SEMI_MAJOR_AXIS_M, RAY_SPACE, RAY_MOON, Math.cos(RING_CORNER_RAD))) {
            const place = ringPositions.array as Float32Array, tint = ringColors.array as Float32Array, sags = ringSags.array as Float32Array, from = whole.points;
            this.capEdgeVertices[this.capEdgeCount++] = ringVertex;
            for (let k = 0; k < samples; k += 1) {
              for (const at of [k * 3, k * 3 + 3]) {
                const to = ringVertex * 3;
                place[to] = from[at]!; place[to + 1] = from[at + 1]!; place[to + 2] = from[at + 2]!;
                tint[to] = ringColor.r; tint[to + 1] = ringColor.g; tint[to + 2] = ringColor.b;
                sags[ringVertex++] = whole.sags[k]!;
              }
            }
            continue;
          }
          // Drawn segments in runs of consecutive ones, each a smooth curve (one closed run when
          // the whole edge is drawn), with tangents fitted through the neighbours.
          const drawn = Array.from({ length: samples }, (_, index) => {
            const next = (index + 1) % samples;
            if (empty[index] === 1 || empty[next] === 1) return false;
            const from = edge + index, to = edge + next;
            // Neighbours that have collapsed onto one point draw nothing.
            return bodies[from] !== RAY_SPACE && bodies[from] === bodies[to] && (points[from * 3] !== points[to * 3] || points[from * 3 + 1] !== points[to * 3 + 1] || points[from * 3 + 2] !== points[to * 3 + 2]);
          });
          // Real corners (a rectangular field's) stay corners: runs break where the edge turns
          // sharply, much more than a sampled curve turns between neighbours.
          const at = Array.from({ length: samples }, (_, index): Vector3 | null => {
            const point = edge + index, body = bodies[point]!;
            if (body === RAY_SPACE) return null;
            const ox = body === RAY_MOON ? mx : 0, oy = body === RAY_MOON ? my : 0, oz = body === RAY_MOON ? mz : 0;
            return toRenderCoordinates([ox + (points[point * 3]! - ox) * lift, oy + (points[point * 3 + 1]! - oy) * lift, oz + (points[point * 3 + 2]! - oz) * lift]);
          });
          const corner = at.map((here, index) => {
            const before = at[(index + samples - 1) % samples], after = at[(index + 1) % samples];
            if (!here || !before || !after || !drawn[index] || !drawn[(index + samples - 1) % samples]) return false;
            const u = subtract(here, before), w = subtract(after, here);
            const lengths = magnitude(u) * magnitude(w);
            return lengths > 0 && (u[0] * w[0] + u[1] * w[1] + u[2] * w[2]) / lengths < Math.cos(RING_CORNER_RAD);
          });
          const closed = drawn.every(Boolean) && !corner.some(Boolean);
          for (let start = 0; start < samples; start += 1) {
            if (!drawn[start] || (!closed && drawn[(start + samples - 1) % samples] && !corner[start])) continue;
            if (closed && start > 0) break;
            let count = 0;
            while (count < samples && drawn[(start + count) % samples] && (count === 0 || !corner[(start + count) % samples])) count += 1;
            const points = new Float64Array((count + 1) * 3), params = new Float64Array(count + 1);
            for (let j = 0; j <= count; j += 1) { points.set(at[(start + j) % samples]!, 3 * j); params[j] = j; }
            const tangents = finiteTangents(points, params, closed);
            this.ringRuns.push({ points, params, tangents, colorVertex: ringVertex });
            for (let j = 0; j < count; j += 1) {
              const a = 3 * j, b = a + 3;
              const sag = hermiteSag([tangents[a]!, tangents[a + 1]!, tangents[a + 2]!], [tangents[b]!, tangents[b + 1]!, tangents[b + 2]!], 1);
              ringPositions.setXYZ(ringVertex, points[a]!, points[a + 1]!, points[a + 2]!);
              ringSags.setX(ringVertex, sag);
              ringColors.setXYZ(ringVertex++, ringColor.r, ringColor.g, ringColor.b);
              ringPositions.setXYZ(ringVertex, points[b]!, points[b + 1]!, points[b + 2]!);
              ringSags.setX(ringVertex, sag);
              ringColors.setXYZ(ringVertex++, ringColor.r, ringColor.g, ringColor.b);
            }
          }
        }
      }
    }
    uploadSensorGeometry(this.sensorVolumes.geometry, this.capLayout.vertices, this.capLayout.finish(this.sensorVolumes.geometry), colorsChanged);
    uploadGeometry(this.footprintRings.geometry, ringVertex);
    if (ringVertex > 0) { ringSags.clearUpdateRanges(); ringSags.addUpdateRange(0, ringVertex); ringSags.needsUpdate = true; }
    this.lastSensorTimeUnixS = snapshot.timeUnixS;
  }

  // Pass overlay: every pass over one ground target drawn dim, the passes happening at the
  // displayed instant drawn bright and annotated. Ground tracks and Earth-fixed trails ride
  // the rotating Earth; inertial trails stay in the inertial group.
  setTargetPasses(overlay: PassOverlay | null): void {
    if (this.disposed) return;
    this.passOverlay = overlay;
    this.activePassKey = "";
    this.shownPassKey = "";
    for (const label of this.passLabels.values()) label.remove();
    this.passLabels.clear();
    for (const [kind, lines] of Object.entries(this.passTrails) as [PassTrailKind, { dim: SegmentLine; active: SegmentLine }][]) {
      const drawn = overlay?.kinds.includes(kind) === true;
      for (const line of [lines.dim, lines.active]) {
        line.removeFromParent();
        if (!drawn) {
          line.visible = false;
          line.geometry.setDrawRange(0, 0);
          continue;
        }
        // Every pass trail belongs to a ground target, so all of them ride the rotating Earth.
        this.earth.add(line);
        line.scale.setScalar(kind === "groundTrack" ? surfaceOverlayScale : 1);
        line.visible = true;
        line.geometry.setDrawRange(0, 0);
      }
    }
    this.passFootprint.geometry.setDrawRange(0, 0);
    if (!overlay) return;
    const ring = overlay.footprintEcefM;
    if (ring.length > 1) {
      ensureGeometryCapacity(this.passFootprint, ring.length * 2);
      const positions = this.passFootprint.geometry.getAttribute("position") as BufferAttribute;
      ring.forEach((point, index) => {
        writeRenderPoint(positions, index * 2, point);
        writeRenderPoint(positions, index * 2 + 1, ring[(index + 1) % ring.length]!);
      });
      uploadGeometry(this.passFootprint.geometry, ring.length * 2);
    }
  }

  private writePassTracks(line: SegmentLine, kind: PassTrailKind, passes: readonly PassOverlayPass[], highlight = false): void {
    const vertices = passes.reduce((total, pass) => total + Math.max(0, (pass.tracks[kind]?.length ?? 0) - 1) * 2, 0);
    if (vertices === 0) {
      line.geometry.setDrawRange(0, 0);
      return;
    }
    ensureGeometryCapacity(line, vertices, true);
    const positions = line.geometry.getAttribute("position") as BufferAttribute;
    const colors = line.geometry.getAttribute("color") as BufferAttribute;
    let vertex = 0;
    for (const pass of passes) {
      const track = pass.tracks[kind] ?? [];
      const color = this.passColor.copy(this.satelliteColors.get(pass.satelliteId) ?? this.ringHighlight);
      if (highlight) color.lerp(this.ringHighlight, 0.45);
      for (let index = 1; index < track.length; index += 1) {
        writeRenderPoint(positions, vertex, track[index - 1]!);
        colors.setXYZ(vertex++, color.r, color.g, color.b);
        writeRenderPoint(positions, vertex, track[index]!);
        colors.setXYZ(vertex++, color.r, color.g, color.b);
      }
    }
    uploadGeometry(line.geometry, vertex);
  }

  private updatePassOverlay(snapshot: MissionSnapshot): void {
    const overlay = this.passOverlay;
    if (!overlay) return;
    const active = overlay.passes.filter(pass => snapshot.timeUnixS >= pass.startUnixS && snapshot.timeUnixS <= pass.endUnixS);
    const window = overlay.windowS;
    const shown = window === null ? overlay.passes
      : overlay.passes.filter(pass => pass.endUnixS >= snapshot.timeUnixS - window && pass.startUnixS <= snapshot.timeUnixS + window);
    const shownKey = window === null ? "all" : shown.map(pass => `${pass.satelliteId}@${pass.startUnixS}`).join("|");
    if (shownKey !== this.shownPassKey) {
      this.shownPassKey = shownKey;
      for (const kind of overlay.kinds) this.writePassTracks(this.passTrails[kind].dim, kind, shown);
    }
    const key = active.map(pass => `${pass.satelliteId}@${pass.startUnixS}`).join("|");
    if (key !== this.activePassKey) {
      this.activePassKey = key;
      for (const kind of overlay.kinds) this.writePassTracks(this.passTrails[kind].active, kind, active, true);
      for (const [id, label] of this.passLabels) {
        if (!active.some(pass => `${pass.satelliteId}@${pass.startUnixS}` === id)) {
          label.remove();
          this.passLabels.delete(id);
        }
      }
    }
    const anchorKind = overlay.kinds.includes("groundTrack") ? "groundTrack" : overlay.kinds[0]!;
    const parent = this.earth;
    for (const pass of active) {
      const anchor = pass.apex[anchorKind];
      if (!anchor) continue;
      const id = `${pass.satelliteId}@${pass.startUnixS}`;
      let label = this.passLabels.get(id);
      if (!label) {
        label = document.createElement("span");
        label.className = "pass-annotation";
        label.style.cssText = "position:absolute;pointer-events:none;font:bold 11px monospace;white-space:pre;transform:translate(8px,-50%);padding:1px 4px;background:rgba(0,0,0,.55);border-left:2px solid currentColor;";
        label.setAttribute("aria-hidden", "true");
        this.container.append(label);
        this.passLabels.set(id, label);
      }
      label.style.color = `#${(this.satelliteColors.get(pass.satelliteId) ?? new Color("#ffffff")).getHexString()}`;
      label.textContent = pass.label;
      this.projected.copy(renderPoint(anchor)).applyMatrix4(parent.matrixWorld).project(this.camera);
      label.hidden = !(this.projected.z >= -1 && this.projected.z <= 1 && Math.abs(this.projected.x) < 0.98 && Math.abs(this.projected.y) < 0.98);
      label.style.left = `${(this.projected.x + 1) * this.width / 2}px`;
      label.style.top = `${(1 - this.projected.y) * this.height / 2}px`;
    }
  }

  private nameLabel(id: string, name: string, color: string, kind: "satellite" | "ground"): HTMLSpanElement {
    let label = this.nameLabels.get(id);
    if (!label) {
      label = document.createElement("span");
      label.className = kind === "ground" ? "satellite-name-label station-name-label" : "satellite-name-label";
      label.style.cssText = "position:absolute;pointer-events:none;font:10px monospace;transform:translate(6px,-50%);text-shadow:0 1px 2px black;white-space:nowrap;";
      label.style.color = color;
      label.textContent = kind === "ground" ? `▾ ${name}` : name;
      label.setAttribute("aria-hidden", "true");
      this.container.append(label);
      this.nameLabels.set(id, label);
    }
    return label;
  }

  private occludedByGlobe(position: ThreeVector3): boolean {
    this.globePickingRay.origin.copy(this.camera.position);
    this.globePickingRay.direction.copy(position).sub(this.camera.position).normalize();
    const polarRatio = WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M;
    this.globePickingRay.origin.y /= polarRatio;
    this.globePickingRay.direction.y /= polarRatio;
    this.globePickingRay.direction.normalize();
    const hit = this.globePickingRay.intersectSphere(this.globePickingSphere, this.globeIntersection);
    if (hit) hit.y *= polarRatio;
    return hit !== null && this.camera.position.distanceTo(hit) < this.camera.position.distanceTo(position) - 0.001;
  }

  // Names declutter: the selected satellite, the live route's nodes and ground stations always
  // draw; every other satellite name draws only where it doesn't overlap a label already placed.
  private updateNames(snapshot: MissionSnapshot, frame: Frame, options: ViewerOptions): void {
    const before = new Map(this.labelsShown);
    this.labelsShown.clear();
    if (options.showNames === true) this.placeNames(snapshot, frame, options, before);
    for (const label of before.keys()) if (!this.labelsShown.has(label)) label.hidden = true;
  }

  private placeNames(snapshot: MissionSnapshot, frame: Frame, options: ViewerOptions, before: ReadonlyMap<HTMLSpanElement, readonly [string, string, string, string]>): void {
    const route = new Set(options.showLinks ? options.networkChain ?? [] : []);
    type Candidate = { id: string; name: string; color: string; kind: "satellite" | "ground"; position: ThreeVector3; priority: number };
    const candidates: Candidate[] = [];
    const candidateOf = (satellite: SatelliteSnapshot, priority: number): Candidate | null => {
      const asset = this.satelliteAssets.get(satellite.id);
      return asset ? { id: satellite.id, name: asset.name, color: asset.color, kind: "satellite", priority,
        position: renderPoint(frame === "ECI" ? satellite.eci.positionM : satellite.ecef.positionM) } : null;
    };
    const urgent = (id: string): boolean => id === options.selectedSatelliteId || route.has(id);
    for (const satellite of snapshot.satellites) {
      if (!urgent(satellite.id)) continue;
      const candidate = candidateOf(satellite, satellite.id === options.selectedSatelliteId ? 0 : 1);
      if (candidate) candidates.push(candidate);
    }
    for (const station of snapshot.stations) {
      const color = this.stationColors.get(station.id);
      if (!color) continue;
      candidates.push({ id: station.id, name: this.nodeInfo.get(station.id)?.name ?? station.id, color: `#${color.getHexString()}`, kind: "ground",
        priority: station.id === options.selectedStationId || route.has(station.id) ? 1 : 2, position: this.stationPin(frame === "ECI" ? station.eciPositionM : station.ecefPositionM).clone() });
    }
    candidates.sort((a, b) => a.priority - b.priority);
    // Spatial hash of placed label boxes, 48 px cells.
    const CELL = 48;
    const grid = new Map<number, number[]>();
    const boxes: number[] = [];
    const keyOf = (cx: number, cy: number) => cx * 100003 + cy;
    // The other satellites come last and one at a time: once the screen holds this many ordinary
    // names the rest could not find a free slot anyway, and testing 10,000 every frame stalls.
    let next = 0;
    const ordinary = (): Candidate | null => {
      while (boxes.length < 4 * MAX_ORDINARY_NAMES && next < snapshot.satellites.length) {
        const satellite = snapshot.satellites[next++]!, candidate = urgent(satellite.id) ? null : candidateOf(satellite, 3);
        if (candidate) return candidate;
      }
      return null;
    };
    for (let turn = 0; ; turn += 1) {
      const candidate = candidates[turn] ?? ordinary();
      if (!candidate) break;
      candidate.position.applyQuaternion(this.world.quaternion);
      this.projected.copy(candidate.position).project(this.camera);
      if (!(this.projected.z >= -1 && this.projected.z <= 1 && Math.abs(this.projected.x) < 0.96 && Math.abs(this.projected.y) < 0.96)) continue;
      if (this.occludedByGlobe(candidate.position)) continue;
      const left = (this.projected.x + 1) * this.width / 2;
      const top = (1 - this.projected.y) * this.height / 2;
      const widthPx = 4 + (candidate.name.length + (candidate.kind === "ground" ? 2 : 0)) * 6.1;
      // Right, left, above, below the marker; the first free slot wins.
      const slots = [
        { x0: left + 4, y0: top - 7, transform: "translate(6px,-50%)" },
        { x0: left - 6 - widthPx, y0: top - 7, transform: "translate(calc(-100% - 6px),-50%)" },
        { x0: left + 2, y0: top - 20, transform: "translate(4px,-140%)" },
        { x0: left + 2, y0: top + 6, transform: "translate(4px,40%)" },
        { x0: left - 6 - widthPx, y0: top - 20, transform: "translate(calc(-100% - 6px),-140%)" },
        { x0: left - 6 - widthPx, y0: top + 6, transform: "translate(calc(-100% - 6px),40%)" },
        { x0: left + 2, y0: top - 34, transform: "translate(4px,-240%)" },
        { x0: left + 2, y0: top + 20, transform: "translate(4px,140%)" },
      ];
      const free = (x0: number, y0: number): boolean => {
        // Pad ordinary names so survivors keep breathing room.
        const pad = candidate.priority >= 3 ? 6 : 0;
        x0 -= pad; y0 -= pad;
        const x1 = x0 + widthPx + 2 * pad, y1 = y0 + 14 + 2 * pad;
        for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx += 1) for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy += 1) {
          for (const index of grid.get(keyOf(cx, cy)) ?? []) {
            if (x0 < boxes[index + 2]! && x1 > boxes[index]! && y0 < boxes[index + 3]! && y1 > boxes[index + 1]!) return false;
          }
        }
        return true;
      };
      // Ordinary satellites only take the default slot; priority labels may move aside.
      let slot = (candidate.priority >= 3 ? slots.slice(0, 1) : slots).find((option) => free(option.x0, option.y0));
      if (!slot) {
        if (candidate.priority >= 3) continue;
        slot = slots[0]!;
      }
      const x0 = slot.x0, y0 = slot.y0, x1 = x0 + widthPx, y1 = y0 + 14;
      const index = boxes.length;
      boxes.push(x0, y0, x1, y1);
      for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx += 1) for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy += 1) {
        const key = keyOf(cx, cy);
        const cell = grid.get(key);
        if (cell) cell.push(index); else grid.set(key, [index]);
      }
      const label = this.nameLabel(candidate.id, candidate.name, candidate.color, candidate.kind);
      const was = before.get(label), now = [candidate.priority === 0 ? "bold" : "", slot.transform, `${left}px`, `${top}px`] as const;
      this.labelsShown.set(label, now);
      if (!was) label.hidden = false;
      if (was?.[0] !== now[0]) label.style.fontWeight = now[0];
      if (was?.[1] !== now[1]) label.style.transform = now[1];
      if (was?.[2] !== now[2]) label.style.left = now[2];
      if (was?.[3] !== now[3]) label.style.top = now[3];
    }
  }

  render(snapshot: MissionSnapshot, frame: Frame, options: ViewerOptions): void {
    if (this.disposed || this.contextLost) return;
    this.stepKeyNudge();
    if (isSimplifiedFrames()) {
      this.earth.rotation.set(0, frame === "ECI" ? snapshot.earthAngleRad : 0, 0);
      this.inertial.rotation.set(0, frame === "ECEF" ? -snapshot.earthAngleRad : 0, 0);
    } else {
      // Full ECEF→ECI rotation (precession, nutation, sidereal time, polar motion),
      // mapped into render axes (x, y, z) → (x, z, −y).
      const m = eciToEcefMatrix(snapshot.timeUnixS);
      const axis = [0, 2, 1] as const;
      const sign = [1, 1, -1] as const;
      const a = (row: 0 | 1 | 2, column: 0 | 1 | 2): number => sign[row] * sign[column] * m[axis[column] * 3 + axis[row]]!;
      this.frameRotation.set(a(0, 0), a(0, 1), a(0, 2), 0, a(1, 0), a(1, 1), a(1, 2), 0, a(2, 0), a(2, 1), a(2, 2), 0, 0, 0, 0, 1);
      if (frame === "ECI") { this.earth.quaternion.setFromRotationMatrix(this.frameRotation); this.inertial.rotation.set(0, 0, 0); }
      else { this.inertial.quaternion.setFromRotationMatrix(this.frameRotation.transpose()); this.earth.rotation.set(0, 0, 0); }
    }
    // Earth–Moon rotating view: rotate every physical object about Earth's centre so the
    // Earth–Moon line stays fixed. Only meaningful with ECI positions.
    const rotating = options.earthMoonRotating === true && frame === "ECI";
    if (rotating) this.world.quaternion.setFromRotationMatrix(this.moonOverlay.rotatingViewMatrix(snapshot.timeUnixS, this.worldRotation));
    else this.world.quaternion.identity();
    if (rotating !== this.earthMoonRotating) {
      this.earthMoonRotating = rotating;
      this.rotatingTrailArena.reset();
      this.follow = null;
    }
    this.world.updateMatrixWorld(true);
    // Standing on the Moon, it is drawn whatever the Moon layer says.
    const moonShown = options.showMoon !== false || (this.groundView !== null && this.lunarSites.has(this.groundView.id));
    const moonScene = moonShown || options.showLagrangePoints === true || rotating;
    this.megaconstellations.update(snapshot.timeUnixS, this.renderer.getPixelRatio());
    this.moonOverlay.update(snapshot.timeUnixS, { showMoon: moonShown, showLagrangePoints: options.showLagrangePoints === true });
    if (moonShown !== this.moonSurfaceShown) {
      // Sensors land on the Moon only while it is drawn: redraw them when it comes or goes.
      this.moonSurfaceShown = moonShown;
      this.lastSensorTimeUnixS = Number.NaN;
      this.lastFootprintTimeUnixS = Number.NaN;
    }
    const cameraRadius = this.camera.position.length();
    this.setMapTheme(options.mapTheme ?? "natural");
    const natural = this.mapTheme === "natural";
    this.atmosphereMesh.visible = natural && cameraRadius > atmosphereMinCameraRadius;
    if (this.cloudsMesh) this.cloudsMesh.visible = natural && options.showClouds !== false && cameraRadius > cloudShellRadius;
    else if (natural && options.showClouds !== false && !this.cloudsRequested) { this.cloudsRequested = true; void this.loadClouds(); }
    if (natural && this.earthUniforms && !this.earthDetailRequested && cameraRadius - 1 < EARTH_DETAIL_HEIGHT) { this.earthDetailRequested = true; void this.loadEarthDetail(); }
    for (const line of this.graticule) line.visible = options.showGrid === true;
    const subsolar = subsolarPoint(snapshot.timeUnixS);
    const sunLng = subsolar.longitudeRad / DEG_TO_RAD;
    const sunLat = subsolar.latitudeRad / DEG_TO_RAD;
    if (this.earthUniforms) {
      this.earthUniforms.sunPosition.value.set(sunLng, sunLat);
      this.earthUniforms.earthRotation.value = 0.0;
      // City lights fade out below about 60 km, to a tenth at ground level.
      const heightM = (cameraRadius - 1) * WGS84_SEMI_MAJOR_AXIS_M;
      const fade = Math.min(1, Math.max(0, (heightM - 2_000) / 58_000));
      this.earthUniforms.nightLights.value = 0.1 + 0.9 * fade * fade * (3 - 2 * fade);
    }
    if (this.atmosphereUniforms) {
      this.atmosphereUniforms.sunPosition.value.set(sunLng, sunLat);
      this.atmosphereUniforms.earthRotation.value = 0.0;
    }
    if (this.cloudsUniforms) {
      this.cloudsUniforms.sunPosition.value.set(sunLng, sunLat);
      this.cloudsUniforms.earthRotation.value = 0.0;
    }
    this.orbit.visible = options.showOrbits;
    this.groundTrack.visible = options.showGroundTrack;
    this.footprints.visible = options.showFootprints;
    this.links.visible = options.showLinks;
    this.satellites.visible = options.showSatellites !== false;
    this.eciAxes.visible = options.showEciAxes === true;
    this.ecefAxes.visible = options.showEcefAxes === true;
    this.eciTrail.visible = options.showEciTrail === true && !rotating;
    this.moonOverlay.rotatingTrail.visible = options.showEciTrail === true && rotating;
    this.moonOverlay.rotatingTrailEnds.visible = this.moonOverlay.rotatingTrail.visible;
    if (this.moonOverlay.rotatingTrail.visible) {
      const colorOf = (trail: { satelliteId: string; color: string }) => this.trailColors.get(trail.satelliteId) ?? new Color(trail.color);
      this.camera.getWorldPosition(this.cameraWorld);
      this.rotatingTrailArena.sync(options.trails?.eci ?? [], this.trailSpanColor, null, this.cameraWorld);
      this.moonOverlay.updateRotatingTrailEnds(options.trailEnds?.eci, colorOf);
    }
    this.ecefTrail.visible = options.showEcefTrail === true;
    // In the rotating view the ECI trail is already drawn as the Moon sees it turn.
    this.moonTrail.visible = options.showMoonTrail === true && !rotating;
    if (this.moonTrail.visible) this.moonCentred.position.set(...toRenderCoordinates(moonPositionEciM(snapshot.timeUnixS)));
    this.trailGroundTrack.visible = options.showTrailGroundTrack === true;
    const sensorsVisible = options.showSensors === true;
    this.sensorVolumes.visible = sensorsVisible;
    this.footprintRings.visible = sensorsVisible;
    this.setRpoTrail(options.rpoTrail ?? null);
    this.updateTrails(options.trails, options.trailEnds, options.selectedSatelliteId ?? null);
    if (this.groundView && !this.cameraPlayback) this.updateGroundView(snapshot, frame);
    else if (!this.cameraPlayback) {
      const animation = this.focusAnimation;
      if (animation) {
        const target = this.focusTarget(snapshot, frame, animation.kind, animation.id);
        if (!target) this.focusAnimation = null;
        else {
          const t = Math.min(1, (this.now() - animation.startMs) / 500);
          const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          let destination: ThreeVector3;
          if (animation.kind === "earth") {
            destination = new ThreeVector3(this.camera.position.x, 0, this.camera.position.z);
            if (destination.lengthSq() < 1e-12) destination.set(1, 0, 0);
            destination.normalize().multiplyScalar(animation.distance);
          } else if (animation.kind === "moon") {
            // Look at the Moon from the Earth side, so its near side and the Earth line up.
            destination = target.clone().addScaledVector(target.clone().normalize(), -animation.distance);
          } else {
            destination = target.clone().addScaledVector(target.clone().normalize(), animation.distance);
          }
          this.camera.position.lerpVectors(animation.fromPosition, destination, ease);
          this.controls.target.lerpVectors(animation.fromTarget, target, ease);
          if (t >= 1) { this.focusAnimation = null; this.followPrevious.copy(target); }
        }
      } else if (this.follow && !this.orbitDrag) {
        // Held still while an orbit handle is dragged: following the satellite as each live
        // edit moves it would move the pointer's ray too, and the drag would run away.
        const target = this.focusTarget(snapshot, frame, this.follow.kind, this.follow.id);
        if (!target) this.follow = null;
        else {
          const resume = this.followResume;
          if (resume && !resume.lag) {
            resume.lag = this.controls.target.clone().sub(target);
            this.followPrevious.copy(target);
          }
          if (this.followPrevious.lengthSq() > 0) {
            // Carry the camera offset round with the satellite's radial direction, so a view
            // set up "on top" of a LEO satellite stays on top instead of swinging inertially
            // round to the far side and ending up under the Earth's surface.
            const offset = this.camera.position.clone().sub(this.controls.target);
            if (this.follow.kind !== "moon" && target.lengthSq() > 0) {
              offset.applyQuaternion(new ThreeQuaternion().setFromUnitVectors(this.followPrevious.clone().normalize(), target.clone().normalize()));
            }
            this.controls.target.copy(target);
            if (resume?.lag) {
              const t = Math.min(1, (this.now() - resume.startMs) / FOLLOW_RESUME_MS);
              this.controls.target.addScaledVector(resume.lag, (1 - t) ** 2 * (1 + 2 * t));
              if (t >= 1) this.followResume = null;
            }
            this.camera.position.copy(this.controls.target).add(offset);
          }
          this.followPrevious.copy(target);
        }
      }
      // Following a satellite or mover, zoom in to a few kilometres; otherwise stay outside the globe.
      // A satellite with a true-scale shape: no closer than most of its own length.
      const followShape = this.follow?.kind === "satellite" ? this.satelliteAssets.get(this.follow.id)?.shape : undefined;
      this.controls.minDistance = this.follow && this.follow.kind !== "moon"
        ? Math.max(FOLLOW_MIN_DISTANCE, followShape ? 0.75 * vehicleShapeSpanM(followShape) / WGS84_SEMI_MAJOR_AXIS_M : 0)
        : 1.01;
      this.levelHorizon();
      this.controls.update();
    }
    this.keepCameraAboveEarth();
    this.updateGroundPatch();
    this.moonOverlay.updateGroundPatch(this.camera.position);
    this.cameraForward.copy(this.controls.target).sub(this.camera.position).normalize();
    const sceneRadius = Math.max(2.5, this.missionExtent * 2, moonScene ? MOON_SCENE_RADIUS : 0);
    const originDistance = Math.max(1e-4, this.camera.position.length());
    // The near plane must sit just inside the nearest geometry, not the far edge of the
    // bounding sphere — otherwise it collapses to a tiny value and depth precision at the
    // surface is too coarse to separate a sensor cap from the ground (z-fighting/shimmer).
    // The ground: the camera's height above the ellipsoid (the globe's facets lie just inside it).
    let nearest = Math.max(0, ecefToGeodetic(fromRenderCoordinates([this.camera.position.x, this.camera.position.y, this.camera.position.z])).heightM) / WGS84_SEMI_MAJOR_AXIS_M;
    const frameRotation = this.inertial.rotation.y;
    const cosR = Math.cos(frameRotation);
    const sinR = Math.sin(frameRotation);
    const orbitPositions = this.orbit.geometry.getAttribute("position") as BufferAttribute;
    const orbitCount = this.orbit.visible ? Math.min(orbitPositions.count, this.orbit.geometry.drawRange.count) : 0;
    for (let index = 0; index < orbitCount; index += 1) {
      const x = orbitPositions.getX(index);
      const y = orbitPositions.getY(index);
      const z = orbitPositions.getZ(index);
      const dx = x * cosR + z * sinR - this.camera.position.x;
      const dy = y - this.camera.position.y;
      const dz = -x * sinR + z * cosR - this.camera.position.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (distance < nearest) nearest = distance;
    }
    if (moonShown) {
      const moonCenter = this.moonOverlay.moonRenderPosition(snapshot.timeUnixS).applyQuaternion(this.inertial.quaternion).applyQuaternion(this.world.quaternion);
      nearest = Math.min(nearest, this.camera.position.distanceTo(moonCenter) - this.moonOverlay.moonRadiusRender);
    }
    const worldQuaternion = this.world.quaternion;
    const nearResolveTarget = sensorsVisible ? snapshotTargetResolver(snapshot) : undefined;
    // With the clock stopped the cones stand still, so each is worked out once.
    const still = this.conesOf === snapshot && this.conesMoon === this.moonSurfaceShown;
    if (!still) { this.cones.clear(); this.conesOf = snapshot; this.conesMoon = this.moonSurfaceShown; }
    for (const satellite of snapshot.satellites) {
      const apex = nearApex.set(...toRenderCoordinates(satellite.eci.positionM)).applyAxisAngle(nearAxis, frameRotation).applyQuaternion(worldQuaternion);
      const asset = this.satelliteAssets.get(satellite.id);
      const shapeRadius = asset?.shape ? vehicleShapeSpanM(asset.shape) / 2 / WGS84_SEMI_MAJOR_AXIS_M : 0;
      nearest = Math.min(nearest, this.camera.position.distanceTo(apex) - Math.max(shapeRadius, satellite.id === this.spacecraft.satelliteId ? this.spacecraft.worldRadius : 0));
      for (const sensor of sensorsVisible && asset ? this.sensorsOf(asset) : []) {
        let cone = this.cones.get(sensor);
        if (!cone) {
          const surfaces = this.sensorSurfaces(asset, snapshot.timeUnixS);
          // A rectangular sensor's widest reach is its corner, wider than either half-angle.
          const geometry = sensor.geometry;
          const halfAngle = geometry.shape === "rectangular" ? Math.atan(Math.hypot(Math.tan(geometry.alongTrackHalfAngleRad), Math.tan(geometry.crossTrackHalfAngleRad))) : sensorHalfAngle(geometry);
          cone = { basis: sensorBasis(sensor, satellite.eci, nearResolveTarget, surfaces), surfaces, halfAngle, reachM: null };
          if (still) this.cones.set(sensor, cone);
        }
        const { basis, surfaces, halfAngle } = cone;
        // Most cones are further off than something else already is, however far they reach.
        const axis = nearBase.set(...toRenderCoordinates(basis.z)).applyAxisAngle(nearAxis, frameRotation).applyQuaternion(worldQuaternion);
        if (leastConeWallDistance([this.camera.position.x, this.camera.position.y, this.camera.position.z], [apex.x, apex.y, apex.z], [axis.x, axis.y, axis.z], halfAngle) >= nearest) continue;
        const reachM = cone.reachM ??= coneReachM(satellite.eci.positionM, basis, sensor.geometry, surfaces);
        const centerM = add(satellite.eci.positionM, scale(basis.z, reachM));
        const center = nearBase.set(...toRenderCoordinates(centerM)).applyAxisAngle(nearAxis, frameRotation).applyQuaternion(worldQuaternion);
        const camera = this.camera.position;
        nearest = Math.min(nearest, coneWallDistance([camera.x, camera.y, camera.z], [apex.x, apex.y, apex.z], [center.x, center.y, center.z], halfAngle));
      }
    }
    // Ground sites and movers: their markers are drawn a little above or around their position.
    for (const site of [...snapshot.stations, ...snapshot.movers]) {
      const position = nearBase.set(...toRenderCoordinates(frame === "ECI" ? site.eciPositionM : site.ecefPositionM)).applyQuaternion(worldQuaternion);
      nearest = Math.min(nearest, this.camera.position.distanceTo(position));
    }
    // Half the distance to the nearest object: close-ups keep their foreground, and the depth
    // buffer keeps its precision for everything further out.
    const near = Math.max(NEAR_FLOOR, Math.max(0, nearest) * 0.5);
    const far = originDistance + sceneRadius;
    if (near !== this.camera.near || far !== this.camera.far) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
    this.updateSky(snapshot, options.skyMode ?? "auto");
    // Stylized maps sit on their own flat background, without stars or a daylight sky.
    this.skyDome.object.visible = this.mapTheme === "natural";
    const pixelSize = (position: ThreeVector3): number => {
      const depth = Math.max(this.camera.near, this.shapePoint.copy(position).applyQuaternion(this.world.quaternion).sub(this.camera.position).dot(this.cameraForward));
      return 2 * depth * Math.tan(this.camera.fov * Math.PI / 360) / this.height;
    };
    this.shapesShown = this.vehicleShapes.update(snapshot.satellites, this.satelliteAssets, frame, this.camera, this.controls.target, pixelSize, options.showSatellites !== false);
    const selected = this.updateMarkers(snapshot, frame, options);
    this.updateSpacecraft(selected, frame, options);
    this.updateOrbitHandles(selected, snapshot, options);
    this.updateEditHandles(selected, snapshot, options);
    if (options.showFootprints) this.updateFootprints(selected, snapshot);
    if (sensorsVisible) this.updateSensors(snapshot);
    if (options.showLinks) this.updateLinks(options.networkEdges, this.updateChain(options.networkChain));
    else { this.chain.hide(); this.hideChainTooltip(); }
    this.chain.placeLabels(this.camera, this.width, this.height, options.showLinkLengths !== false);
    this.maneuverOverlay?.update(snapshot.timeUnixS, this.now(), this.camera, this.width, this.height, options.showSatellites !== false);
    const atmosphere = this.mapTheme === "natural" && options.atmosphereEffects !== false ? atmosphereStrength(this.cameraHeightM) : 0;
    this.updateSmoothLines();
    const pixels = this.capture?.pixelRatio ?? this.renderScale.next(performance.now(), window.devicePixelRatio, this.width, this.height);
    if (pixels !== this.renderer.getPixelRatio()) this.renderer.setPixelRatio(pixels);
    try {
      const film = this.filmReady(options) ? this.film : null;
      if (film) this.renderFilm(film, snapshot, options);
      else if (atmosphere > 0) {
        // The sky grid is a guide, not part of the sky: draw it after the haze, unblurred.
        const gridShown = this.skyGrid.object.visible;
        this.skyGrid.object.visible = false;
        this.renderer.render(this.scene, this.camera);
        this.atmospherePass.render(this.renderer, this.camera, { up: this.skyUp, sun: this.skySun, daylight: this.skyDome.daylight, strength: atmosphere });
        this.skyGrid.object.visible = gridShown;
        if (gridShown) {
          this.renderer.autoClear = false;
          this.renderer.render(this.skyGrid.object, this.camera);
          this.renderer.autoClear = true;
        }
      } else this.renderer.render(this.scene, this.camera);
      // Near the ground the haze has the frame, and a city's lights are the ground itself.
      if (!film && options.glow === true && atmosphere < 1 && this.earthUniforms && this.globe.material === this.naturalMaterial) {
        this.earthUniforms.glowOnly.value = 1;
        try { this.glowPass.render(this.renderer, this.scene, this.camera, this.width, this.height, GLOW_STRENGTH * (1 - atmosphere)); }
        finally { this.earthUniforms.glowOnly.value = 0; }
      }
    } catch {
      this.contextLost = true;
      this.onFailure("The 3D view could not render. Mission calculations and telemetry remain available. Reload to restore the view.");
      return;
    }
    this.updateNames(snapshot, frame, options);
    this.updatePassOverlay(snapshot);
    this.moonOverlay.placeLabels(this.camera, this.width, this.height);
    this.skyGrid.placeLabels(this.camera, this.width, this.height);
    for (const label of this.axisLabels) {
      this.projected.copy(label.position).applyMatrix4(label.parent.matrixWorld).project(this.camera);
      label.element.hidden = !label.parent.visible || !(this.projected.z >= -1 && this.projected.z <= 1 && Math.abs(this.projected.x) < 0.94 && Math.abs(this.projected.y) < 0.9);
      label.element.style.left = `${(this.projected.x + 1) * this.width / 2}px`;
      label.element.style.top = `${(1 - this.projected.y) * this.height / 2}px`;
    }
  }

  dispose(): void {
    this.fieldWorker?.terminate();
    this.fieldWorker = null;
    if (this.disposed) return;
    this.disposed = true;
    activeViewers.delete(this);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.chain.dispose();
    this.maneuverOverlay?.dispose();
    this.moonOverlay.dispose();
    this.glowPass.dispose();
    this.vehicleShapes.dispose();
    this.megaconstellations.dispose();
    this.groundPatch?.dispose();
    this.skyGrid.dispose();
    this.skyDome.dispose();
    this.atmospherePass.dispose();
    this.film?.dispose();
    this.reliefWorker?.terminate();
    this.disposeMapThemes();
    this.groundHud?.remove();
    this.renderer.domElement.removeEventListener("wheel", this.handleGroundWheel);
    this.pointerDown = null;
    const geometries = new Set<BufferGeometry>();
    const materials = new Set<Material>();
    this.scene.traverse((object) => {
      if (object instanceof InstancedMesh) object.dispose();
      if (object instanceof Mesh || object instanceof Line || object instanceof Points) {
        geometries.add(object.geometry);
        const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of objectMaterials) materials.add(material);
      }
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    const textures = new Set<Texture>();
    if (this.earthUniforms) for (const uniform of Object.values(this.earthUniforms)) if (uniform.value instanceof Texture) textures.add(uniform.value);
    if (this.cloudsUniforms) for (const uniform of Object.values(this.cloudsUniforms)) if (uniform.value instanceof Texture) textures.add(uniform.value);
    for (const texture of textures) texture.dispose();
    this.scene.clear();
    this.satelliteAssets.clear();
    this.satelliteColors.clear();
    this.sensorColors.clear();
    this.trailColors.clear();
    this.stationColors.clear();
    this.moverColors.clear();
    this.endpoints.clear();
    this.markerSatelliteIds.length = 0;
    for (const label of this.axisLabels) label.element.remove();
    this.axisLabels.length = 0;
    for (const label of this.nameLabels.values()) label.remove();
    this.nameLabels.clear();
    for (const label of this.passLabels.values()) label.remove();
    this.passLabels.clear();
    this.passOverlay = null;
    this.resetTrailArenas();
    this.renderer.domElement.removeEventListener("webglcontextlost", this.handleContextLost);
    this.renderer.domElement.removeEventListener("pointerdown", this.handlePointerDown);
    this.renderer.domElement.removeEventListener("pointerup", this.handlePointerUp);
    document.removeEventListener("keydown", this.handleKeyDown);
    document.removeEventListener("keyup", this.handleKeyUp);
    window.removeEventListener("blur", this.handleWindowBlur);
    this.endKeyNudge(false);
    this.orbitHandles.dispose();
    this.renderer.domElement.removeEventListener("dblclick", this.handleDoubleClick);
    this.endEditDrag(false);
    for (const tool of [this.sensorHandles, this.waypointHandles, this.regionHandles, this.constellationHandles]) tool.dispose();
    this.orbitLabel?.remove();
    for (const symbol of this.orbitSymbols.values()) symbol.remove();
    this.renderer.domElement.removeEventListener("pointercancel", this.handlePointerCancel);
    this.renderer.domElement.removeEventListener("pointermove", this.handlePointerMove);
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const viewer of activeViewers) viewer.dispose();
  });
}
