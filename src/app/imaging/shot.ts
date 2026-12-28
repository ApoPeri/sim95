// What to image and how, taken from the imaging window's fields once, so that a clip or a live
// view goes on as it began whatever the fields say next.
import { DEG_TO_RAD } from "../../core/constants.ts";
import type { NeiModel, NeiRenderOptions } from "../../core/imaging/nei.ts";
import { groundElevation } from "../../core/imaging/ground-map.ts";
import { groundAnchor } from "../../core/imaging/ground-tile.ts";
import { type OpticalFrame, type OpticalRenderOptions, opticalViewFromMission, sceneSideFor, sceneSideOver } from "../../core/imaging/optical.ts";
import { sarSceneSide } from "../../core/imaging/sar.ts";
import { MAX_SCENE_CELLS, type SceneKind, SCRUB, TINT, YARDS } from "../../core/imaging/scene.ts";
import { radarLooksAside, radarSideView, sensorGroundView } from "../../core/imaging/sensor-view.ts";
import { type SpaceLook, spaceLook } from "../../core/imaging/space-view.ts";
import { type HeatEventKind, placeHeatEvents } from "../../core/imaging/heat-events.ts";
import { atSolarHour, DEFAULT_THERMAL_SENSORS, type ThermalPalette, type ThermalRange, type ThermalRenderOptions, type ThermalSensor } from "../../core/imaging/thermal.ts";
import type { GeodeticPosition, GroundAsset, Mission, Vector3 } from "../../core/types.ts";
import { format } from "../dom.ts";
import type { SarJob, SceneSource } from "./imaging-protocol.ts";
import { fetchGround, MAP_ATTRIBUTION, PHOTO_NOTE } from "./map-source.ts";
import { parsePlace } from "./place.ts";

export type Mode = "optical" | "ir" | "sar" | "nei";

/** The target list's entry for a typed latitude and longitude, and the id its stand-in station carries. */
export const ANY_PLACE = "imaging:any-place";
/** Target entries that follow a sensor of the imaging satellite: this and the sensor's id, or nothing for straight down. */
export const BORESIGHT = "imaging:boresight:";
/** Lowest a satellite may stand over the target: a camera, and a radar. */
export const MIN_CAMERA_ELEVATION_RAD = 5 * DEG_TO_RAD;
const MIN_ELEVATION_RAD = { optical: MIN_CAMERA_ELEVATION_RAD, sar: 10 * DEG_TO_RAD };

/** Nothing to image at this time. `brief` fits on a small picture. */
export class NoPicture extends Error {
  readonly brief: string;
  constructor(message: string, brief: string) { super(message); this.brief = brief; }
}
/** The satellite is below the target's horizon, or too near it: another time will do. */
export class NotInView extends NoPicture {}

export interface Aim {
  readonly mode: Mode;
  /** The camera or radar satellite; for NEI the observer. */
  readonly satelliteId: string;
  readonly satelliteName: string;
  readonly targetId: string;
  readonly targetName: string;
  readonly place: string;
  readonly sizeM: number;
  /** The picture takes in what the sensor sees, whatever sizeM says. */
  readonly sensorFov?: boolean;
}
export interface Ground { readonly kind: SceneKind | "map"; readonly seed: number; /** MapSceneOptions.yards. */ readonly yards?: number; /** MapSceneOptions.scrub. */ readonly scrub?: number; /** MapSceneOptions.snowM. */ readonly snowM?: number; /** MapSceneOptions.tint. */ readonly tint?: number; /** MapSceneOptions.greenness. */ readonly greenness?: number }
export interface OpticalShot {
  readonly settings: Pick<OpticalRenderOptions, "sensor" | "atmosphere" | "shadows">;
  readonly sun: { readonly elevationRad: number; readonly azimuthRad: number } | undefined;
  readonly stretch: boolean;
  /** The daytime exposure gives way to an automatic one as the Sun goes down. */
  readonly nightGain: boolean;
  /** The camera grows with the range. */
  readonly fit: boolean;
  /** Always a north-up map, however low the satellite stands. */
  readonly northUp: boolean;
  /** Hills on slanted satellite photos, for which the browser fetches heights. */
  readonly terrain?: boolean;
}
export interface ThermalShot {
  readonly settings: Pick<ThermalRenderOptions, "weather" | "ground" | "shadows"> & { readonly sensor: Partial<ThermalSensor> & Pick<ThermalSensor, "band"> };
  /** The ground as at this solar time instead of the clock's, hours. */
  readonly hour: number | undefined;
  readonly palette: ThermalPalette;
  /** Fires and the like in the picture, and their area beside the usual. */
  readonly event: HeatEventKind | "all" | null;
  readonly eventSize: number;
  /** Null for a scale that fits each picture. */
  readonly range: ThermalRange | null;
  readonly fit: boolean;
  readonly northUp: boolean;
}
export interface SarShot extends Pick<SarJob, "receiverIds" | "systems" | "options"> { readonly minDb: number; readonly maxDb: number }
export interface NeiShot { readonly model: NeiModel; readonly settings: Omit<NeiRenderOptions, "scene" | "model" | "noiseSeed"> & { readonly seed: number } }
export interface Shot extends Aim {
  readonly ground: Ground;
  readonly optical: OpticalShot | null;
  readonly thermal: ThermalShot | null;
  readonly sar: SarShot | null;
  readonly nei: NeiShot | null;
}

export interface Place { readonly id: string; readonly position: GeodeticPosition; /** A sensor's footprint. */ readonly widthM?: number | null; /** What it sees, square to its line of sight. */ readonly viewM?: ViewM | null }
export interface ViewM { readonly widthM: number; readonly heightM: number }
/** Widest ground that can be built, and widest that is shown at all, as a satellite photo, m. */
export const WIDEST_BUILT_M = 20_000, WIDEST_PHOTO_M = 2_000_000;

export function placeOf(mission: Mission, aim: Aim, timeUnixS: number): Place {
  if (aim.targetId.startsWith(BORESIGHT)) {
    if (!aim.satelliteId) throw new Error("Add a satellite first.");
    const sensorId = aim.targetId.slice(BORESIGHT.length) || null, aside = aim.mode === "sar" && radarLooksAside(mission, aim.satelliteId, sensorId, timeUnixS);
    const view = aside ? radarSideView(mission, aim.satelliteId, timeUnixS) : sensorGroundView(mission, aim.satelliteId, sensorId, timeUnixS);
    if (!view) throw new NoPicture("The sensor points off the Earth at this time.", "Off Earth");
    return { id: aim.targetId, position: view.center, widthM: view.widthM, viewM: view.viewM };
  }
  if (aim.targetId === ANY_PLACE) return { id: ANY_PLACE, position: parsePlace(aim.place) };
  const station: GroundAsset | undefined = mission.stations.find(item => item.id === aim.targetId && item.body !== "moon");
  if (!station) throw new Error("Pick a target.");
  return station;
}

/** The sky a camera's sensor sees when it points off the Earth; null when it points at it. */
export function spaceOf(mission: Mission, aim: Aim, timeUnixS: number): SpaceLook | null {
  const sensorId = aim.mode === "optical" && aim.targetId.startsWith(BORESIGHT) ? aim.targetId.slice(BORESIGHT.length) : "";
  if (!sensorId || !aim.satelliteId || sensorGroundView(mission, aim.satelliteId, sensorId, timeUnixS)) return null;
  return spaceLook(mission, aim.satelliteId, sensorId, timeUnixS);
}

/** Satellites higher than this get a longer lens and a wider mirror to match, m. */
const CAMERA_RANGE_M = 1_000_000;
/** The longest lens and the widest mirror a picture is worked out for: from as far as the Moon it sees coarser. */
const FINEST_IFOV_RAD = 1e-8, WIDEST_MIRROR_M = 50;
/** With the Sun lower than this a camera left to itself sets its own exposure, up to so much gain. */
const NIGHT_GAIN_BELOW_RAD = 10 * DEG_TO_RAD;
export const NIGHT_GAIN = 5000;
/** The camera for a view: as set, or grown with the range so that a high satellite sees as fine as a low one, and with an exposure for the light. */
export function cameraAt({ settings: given, fit, nightGain }: OpticalShot, { sensorLocalM, illumination }: Pick<OpticalView, "sensorLocalM" | "illumination">): OpticalShot["settings"] {
  const { sunLocal } = illumination, low = sunLocal[2] < Math.hypot(...sunLocal) * Math.sin(NIGHT_GAIN_BELOW_RAD);
  const settings = nightGain && low ? { ...given, sensor: { ...given.sensor, exposure: "auto" as const, maxExposureGain: NIGHT_GAIN } } : given;
  const { sensor } = settings, growth = fit ? Math.max(1, Math.min(Math.hypot(...sensorLocalM) / CAMERA_RANGE_M, (sensor?.ifovRad ?? Infinity) / FINEST_IFOV_RAD, WIDEST_MIRROR_M / (sensor?.apertureDiameterM ?? 0.01))) : 1;
  return growth === 1 || !sensor ? settings : { ...settings, sensor: { ...sensor, ...(sensor.ifovRad ? { ifovRad: sensor.ifovRad / growth } : {}), ...(sensor.apertureDiameterM ? { apertureDiameterM: sensor.apertureDiameterM * growth } : {}) } };
}

/** How the camera of a picture differs from the one set, for its caption: nobody should take it for theirs. Empty if it is theirs. */
export function enlargedNote({ settings: { sensor: set } }: OpticalShot | ThermalShot, { sensor: used }: OpticalShot["settings"] | Pick<ThermalRenderOptions, "sensor">, brief = false): string {
  const growth = set?.apertureDiameterM && used?.apertureDiameterM ? used.apertureDiameterM / set.apertureDiameterM : set?.ifovRad && used?.ifovRad ? set.ifovRad / used.ifovRad : 1;
  if (growth < 1.005) return "";
  return brief ? `Camera ×${format(growth, 1)}` : `Camera enlarged ×${format(growth, 1)} for the range (Scale with altitude): ${[used?.ifovRad ? `${format(used.ifovRad * 1e6, 2)} µrad` : "", used?.apertureDiameterM ? `${format(used.apertureDiameterM, 1)} m mirror` : ""].filter(Boolean).join(", ")}`;
}

/** What a thermal camera's render needs besides the scene: grown with the range like `cameraAt`, and the ground at the hour asked for. */
export function thermalAt({ settings, fit, hour, event, eventSize }: ThermalShot, { sensorLocalM }: Pick<OpticalView, "sensorLocalM">, { position }: Place, timeUnixS: number, widthM: number): ThermalRenderOptions {
  const sensor = { ...DEFAULT_THERMAL_SENSORS[settings.sensor.band], ...settings.sensor }, growth = fit ? Math.max(1, Math.min(Math.hypot(...sensorLocalM) / CAMERA_RANGE_M, sensor.ifovRad / FINEST_IFOV_RAD, WIDEST_MIRROR_M / sensor.apertureDiameterM)) : 1;
  return { ...settings, sensor: { ...sensor, ifovRad: sensor.ifovRad / growth, apertureDiameterM: sensor.apertureDiameterM * growth }, sensorLocalM, ...(event ? { events: placeHeatEvents(event, widthM, eventSize) } : {}), timeUnixS: hour === undefined ? timeUnixS : atSolarHour(position, timeUnixS, hour) };
}
/** The ground cells a thermal camera can use: a few to each of its pixels, m. */
export const thermalCellM = ({ sensor, sensorLocalM }: ThermalRenderOptions): number => Math.max(0.8, Math.min(8, Math.hypot(...sensorLocalM) * sensor!.ifovRad! / 2.5));

/** Side of the square to image: a sensor's whole footprint if it is to be matched, or else the Size field, or the footprint if that is smaller. */
export const sceneSizeM = (aim: Aim, place: Place, mostM = WIDEST_BUILT_M): number => aim.sensorFov && place.widthM ? Math.min(mostM, Math.max(200, place.widthM)) : place.widthM ? Math.min(aim.sizeM, Math.max(200, Math.round(place.widthM / 100) * 100)) : aim.sizeM;

/** Below this elevation a picture is what the camera sees; above it, a north-up map. */
export const FRAMED_BELOW_RAD = 60 * DEG_TO_RAD;
/** Deepest strip of ground a framed picture may take in: this many picture widths, and never more than this, m. */
const DEPTH_WIDTHS = 1.6, MOST_DEPTH_M = 14_000;

/** Whether all of a sensor's own view can be built. */
export function holds(own: ViewM, sensorLocalM: Vector3): boolean {
  return sceneSideFor(sensorLocalM, own) <= 0.999 * WIDEST_BUILT_M && own.heightM <= MOST_DEPTH_M * sensorLocalM[2] / Math.hypot(...sensorLocalM);
}

/** The camera's frame for a picture this wide, or for a whole clip of them; undefined for a north-up map. Low pictures are wide rather than square, so the ground behind them stays sharp. */
export function frameOf({ northUp }: Pick<OpticalShot, "northUp">, looks: readonly OpticalView[], widthM: number, own?: ViewM | null): { frame: OpticalFrame; sideM: number } | undefined {
  const lowest = Math.min(...looks.map(({ sensorLocalM }) => sensorLocalM[2] / Math.hypot(...sensorLocalM)));
  if (northUp || lowest >= Math.sin(FRAMED_BELOW_RAD)) return undefined;
  if (own) {
    // The sensor's own shape, made smaller if it takes in more ground than can be built.
    const side = (share: number) => Math.max(...looks.map(({ sensorLocalM }) => sceneSideFor(sensorLocalM, { widthM: own.widthM * share, heightM: own.heightM * share })));
    const share = Math.min(1, 0.999 * WIDEST_BUILT_M / side(1), MOST_DEPTH_M * lowest / own.heightM), frame = { widthM: own.widthM * share, heightM: own.heightM * share };
    return { frame, sideM: Math.max(100, side(share)) };
  }
  const heightM = Math.min(widthM, Math.max(0.4 * widthM, DEPTH_WIDTHS * widthM * lowest), MOST_DEPTH_M * lowest);
  // Smaller, if slanted ground this wide is more than can be built.
  const asked = Math.max(...looks.map(({ sensorLocalM }) => sceneSideFor(sensorLocalM, { widthM, heightM }))), share = Math.min(1, 0.999 * WIDEST_BUILT_M / asked);
  return { frame: { widthM: widthM * share, heightM: heightM * share }, sideM: asked * share };
}

/** Pixels across a framed picture: one much taller than it is wide keeps to twice `most` upright. */
export const framedAcross = (most: number, { widthM, heightM }: OpticalFrame): number => Math.max(32, Math.round(Math.min(most, 2 * most * widthM / heightM)));

/** Cells a side for a scene seen in a frame: as fine as the same picture laid flat, as far as the grid goes. */
export const framedCells = (cells: number, sideM: number, widthM: number): number => Math.min(MAX_SCENE_CELLS, Math.round(cells * sideM / widthM));

/** What the picture is to match, for frameOf: the widest of a clip's places. */
export function ownView(aim: Aim, places: readonly Place[]): ViewM | null {
  const views = aim.sensorFov ? places.flatMap(({ viewM }) => viewM ? [viewM] : []) : [];
  return views.length > 0 ? { widthM: Math.max(...views.map(view => view.widthM)), heightM: Math.max(...views.map(view => view.heightM)) } : null;
}

export type OpticalView = ReturnType<typeof opticalViewFromMission>;

/** The satellite, Sun and Moon from the target; refuses a satellite too low to image it. */
export function viewOf(mission: Mission, aim: Aim, place: Place, timeUnixS: number, sun?: OpticalShot["sun"]): OpticalView {
  const view = opticalViewFromMission(mission, { center: place.position }, aim.satelliteId, timeUnixS, sun);
  const elevation = Math.asin(view.sensorLocalM[2] / Math.hypot(...view.sensorLocalM)), least = MIN_ELEVATION_RAD[aim.mode === "sar" ? "sar" : "optical"];
  if (elevation < least) {
    if (place.id.startsWith(BORESIGHT)) throw new NoPicture(`${aim.satelliteName} looks too close to the horizon to image.`, "Too low");
    throw new NotInView(`${aim.satelliteName} is at ${format(elevation / DEG_TO_RAD, 1)}° elevation from the target at this time (it needs ${format(least / DEG_TO_RAD, 0)}°). Press Next Pass.`, "Not in view");
  }
  return view;
}

export interface SceneRequest {
  readonly sizeM: number;
  /** The cell size the sensor can use, and the most cells a side. */
  readonly cellM: number;
  readonly mostCells: number;
  readonly signal: AbortSignal;
  /** For moving pictures: the time, and the centre's place from where the ground's patterns are fixed. */
  readonly motion?: { readonly timeS: number; readonly anchorM: readonly [number, number]; readonly from: GeodeticPosition };
  readonly mostTiles?: number;
  /** How a photo of it looks: over hills the ground is built wider, for what leans in at the photo's edges. */
  readonly view?: { readonly sensorLocalM: Vector3; readonly frame?: OpticalFrame | undefined; /** For a radar: at most this many times as wide. */ readonly radarWidest?: number };
}

/** What stands on the ground may lean into a photo from outside it too, m. */
const TALL_M = 30;

/** How a radar looks at the ground, for sceneOf, unless its focus allows for the hills already. */
export const radarView = ({ sensorLocalM }: Pick<OpticalView, "sensorLocalM">, { focus }: SarJob["options"], radarWidest: number): { view: NonNullable<SceneRequest["view"]> } | undefined =>
  focus === "terrain" ? undefined : { view: { sensorLocalM, radarWidest } };

/** `marginCells`: for a picture laid out on the ground, what of the scene lies outside it. */
export async function sceneOf(ground: Ground, place: Place, request: SceneRequest): Promise<{ source: SceneSource; note: string; marginCells: number }> {
  const { sizeM: askedM, motion, view } = request, { kind, seed, yards = YARDS, scrub = SCRUB, greenness = 1, snowM = 0, tint = TINT } = ground, { latitudeRad, longitudeRad, heightM } = place.position, center = { latitudeRad, longitudeRad, heightM };
  let sizeM = askedM, cells = Math.min(request.mostCells, Math.max(64, Math.round(sizeM / request.cellM))), marginCells = 0;
  const wide = place.widthM && place.widthM > sizeM + 100 ? `Footprint ${format(place.widthM / 1000, 1)} km  scene ${format(sizeM / 1000, 1)} km` : "";
  // Synthetic scenes are the same wherever they stand, and nothing in them moves but the sea.
  if (kind !== "map") return { source: { key: [latitudeRad, longitudeRad, heightM, kind, sizeM, seed, cells].join("|"), kind, center, sizeM, cells, seed }, note: wide, marginCells };
  const groundM = groundAnchor(motion?.from ?? center);
  const groundOver = (sideM: number) => fetchGround(center, sideM, request.signal, request.mostTiles, tint > 0);
  let fetched = await groundOver(sizeM);
  /** What a radar needs: looks farther out for as long as ground at the edge of what it knows still falls in the picture. */
  const radarNeedM = async (toRadar: Vector3, widest: number): Promise<number> => {
    for (let knownM = askedM, known = fetched; ; known = await groundOver(knownM)) {
      const heights = groundElevation(known.ground.elevation, center, knownM);
      if (!heights) return askedM;
      const needM = sarSceneSide(toRadar, askedM, heights);
      if (needM < 0.97 * heights.spanM || knownM >= widest) return Math.min(widest, needM);
      knownM = Math.min(widest, 1.5 * knownM);
    }
  };
  // Wider ground may be higher or lower again: a second look settles it.
  for (let look = 0; view && look < 2; look += 1) {
    const heights = groundElevation(fetched.ground.elevation, center, sizeM);
    if (!heights) break;
    const { sensorLocalM: [east, north, up], frame, radarWidest } = view;
    if (frame) {
      const needM = Math.min(WIDEST_BUILT_M, 1.02 * sceneSideOver(view.sensorLocalM, frame, heights));
      if (needM <= sizeM) break;
      // In steps, so that a moving picture's ground is not cut into other cells every frame.
      sizeM = Math.min(WIDEST_BUILT_M, askedM * 1.05 ** Math.ceil(Math.log(needM / askedM) / Math.log(1.05)));
    } else {
      const needM = radarWidest ? await radarNeedM(view.sensorLocalM, Math.min(WIDEST_BUILT_M, radarWidest * askedM))
        : 1.01 * sceneSideOver(view.sensorLocalM, askedM, heights) + 2 * TALL_M * Math.hypot(east, north) / up;
      if (needM <= sizeM) break;
      // The picture's own cells stay as they are, unless there would be too many in all.
      const within = Math.min(cells, 2 * Math.floor(MAX_SCENE_CELLS * askedM / needM / 2));
      marginCells = Math.min(Math.floor((MAX_SCENE_CELLS - within) / 2), Math.ceil((needM / askedM - 1) * within / 2));
      cells = within;
      sizeM = askedM * (1 + 2 * marginCells / within);
    }
    fetched = await groundOver(sizeM);
    if (radarWidest) break;
  }
  cells = view?.frame ? Math.min(MAX_SCENE_CELLS, Math.round(cells * sizeM / askedM)) : cells + 2 * marginCells;
  const { ground: tiles, key: groundKey, note } = fetched;
  const key = [latitudeRad, longitudeRad, heightM, groundKey, sizeM, seed, yards, scrub, greenness, snowM, tint, cells, motion?.timeS ?? 0, motion?.anchorM.join() ?? "", groundM.join()].join("|");
  return { source: { key, kind, center, sizeM, cells, seed, yards, scrub, greenness, snowM, tint, ground: tiles, groundKey, groundM, ...(motion ? { timeS: motion.timeS, anchorM: motion.anchorM } : {}) }, note: [wide, note, `Map: ${MAP_ATTRIBUTION}`, tiles.photos?.length ? PHOTO_NOTE : ""].filter(Boolean).join("\n"), marginCells };
}
