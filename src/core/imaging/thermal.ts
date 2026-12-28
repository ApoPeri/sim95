import type { GeodeticPosition, Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { ecefToLocal, elevationAzimuth, illuminatorsAt, localFrame, missionPlatform, naturalGround, normalize3, shadowTracer, viewTracer } from "./geometry.ts";
import { FLAME_EMISSIVITY, HEAT_EVENTS, type HeatEvent, heatEventExtent, heatEventPowerW } from "./heat-events.ts";
import { waterField } from "./ocean.ts";
import { airMass, cloudDensity, cloudThreshold, framedGround, gaussianTable, normalsOf, type OpticalFrame, opticalDepths, type OpticalPatch, opticalRaster, pixelsOver, sampled, skyViewAt, skyViewStore } from "./optical.ts";
import { fbm, lattice, MATERIAL, MATERIAL_NAMES, type MaterialName, seededRandom, type SyntheticScene } from "./scene.ts";

/**
 * Synthetic thermal infrared imagery of a scene: longwave (8–12 µm) or midwave (3.7–4.8 µm).
 *
 * First every surface gets a temperature. A surface is driven by its sol-air temperature, that is the air's
 * plus what absorbed sunlight adds and what the cold sky and evaporation take away, each over the surface's
 * heat loss h (W m⁻² K⁻¹: convection, radiation and evaporation, made linear about the air's temperature).
 * It follows that drive with its material's step response:
 *
 *   ground (thermal inertia P):    R(t) = 1 − exp(x²) erfc(x),  x = h √t / P
 *   thin skins (heat capacity C):  R(t) = 1 − exp(−h t / C)
 *
 * The last 24 hours are cut into steps, each weighted by what R gained in it; what is left over is the
 * day's mean. The equations are linear, so each step's sunlight can be weighed by whether that point was
 * in the sun *then*: a shadow that has moved on leaves a cool patch, and one just cast is still warm.
 *
 * Then the radiance at the sensor in the band is
 *
 *   L = τ · [ε B(T) + (1 − ε) L_around + sunlight reflected] + (1 − τ) B(T_air column)
 *
 * with B the Planck radiance in the band and τ from the air's water vapour and aerosol. Clouds are opaque and as
 * cold as the air at their height. The detector blurs by diffraction, which at 10 µm is some twenty times
 * the visible's, and adds noise given as a temperature difference (NETD).
 *
 * Air and water temperatures are climatology by latitude and season unless given. Left out: lateral heat
 * flow, rain and dew, snow melt, sea ice, inversions, wind sheltering, and the spectral shape of
 * emissivity and of the air's absorption within a band.
 */

export type ThermalBand = "lwir" | "mwir";
/** Band edges, µm. */
export const THERMAL_BANDS_UM: Readonly<Record<ThermalBand, readonly [number, number]>> = { lwir: [8, 12], mwir: [3.7, 4.8] };

export interface ThermalSensor {
  readonly band: ThermalBand;
  /** Angle one detector sees, rad. */
  readonly ifovRad: number;
  readonly apertureDiameterM: number;
  /** Noise-equivalent temperature difference against a 300 K scene, K. */
  readonly netdK: number;
  /** The hottest scene the detector can tell from a hotter one, K. */
  readonly saturationK: number;
}
export const DEFAULT_THERMAL_SENSORS: Readonly<Record<ThermalBand, ThermalSensor>> = {
  lwir: { band: "lwir", ifovRad: 10e-6, apertureDiameterM: 0.7, netdK: 0.05, saturationK: 400.15 },
  mwir: { band: "mwir", ifovRad: 7e-6, apertureDiameterM: 0.5, netdK: 0.03, saturationK: 450.15 },
};

export interface ThermalWeather {
  readonly visibilityKm: number;
  /** Fraction of the sky under cloud, now and over the day before. */
  readonly cloudCover: number;
  readonly cloudHeightM: number;
  readonly windSpeedMS: number;
  /** The air's temperature at the picture's time, K; null for the usual one of the latitude, season, height and hour. */
  readonly airTemperatureK: number | null;
  /** Half the difference between the air's warmest and coldest hour, K. */
  readonly daySwingK: number;
  /** Relative humidity at the day's mean temperature, 0–1. */
  readonly humidity: number;
  /** Water's surface temperature, K; null for the usual one. */
  readonly waterTemperatureK: number | null;
}
export const DEFAULT_THERMAL_WEATHER: ThermalWeather = { visibilityKm: 23, cloudCover: 0, cloudHeightM: 1500, windSpeedMS: 5, airTemperatureK: null, daySwingK: 5, humidity: 0.55, waterTemperatureK: null };

/** How the ground is tuned: each is a factor on the usual value but for `indoorK`. */
export interface ThermalGround {
  /** Hot engines, funnels, machinery on roofs, and heat through walls and roofs. 0 for none. */
  readonly heatSources: number;
  /** Thermal inertia of ground and skins: more holds the day's heat longer. */
  readonly inertia: number;
  /** Water that plants and soil give off, which cools them by day. */
  readonly evaporation: number;
  /** Temperature inside buildings, K. */
  readonly indoorK: number;
}
export const DEFAULT_THERMAL_GROUND: ThermalGround = { heatSources: 1, inertia: 1, evaporation: 1, indoorK: 293.15 };

export interface ThermalRenderOptions {
  /** Sensor position in the scene's local east-north-up frame, m. */
  readonly sensorLocalM: Vector3;
  /** Time of the ground's state: the Sun's path over the 24 hours before it is worked out from here. */
  readonly timeUnixS: number;
  readonly sensor?: Partial<ThermalSensor>;
  readonly weather?: Partial<ThermalWeather>;
  readonly ground?: Partial<ThermalGround>;
  /** Fires and the like on the ground. */
  readonly events?: readonly HeatEvent[];
  readonly shadows?: boolean;
  readonly seed?: number;
  /** Detector noise alone. Default: seed. */
  readonly noiseSeed?: number;
  readonly maxPixels?: number;
  /** See OpticalRenderOptions.frame and marginCells. */
  readonly frame?: OpticalFrame;
  readonly marginCells?: number;
}

/** The air, sky and water a render worked with. */
export interface ThermalConditions {
  readonly airK: number;
  readonly waterK: number;
  /** Mean solar time at the scene, hours. */
  readonly solarHour: number;
  readonly sunElevationRad: number;
  /** Precipitable water over the scene, cm. */
  readonly precipitableWaterCm: number;
  /** In the band, along the line of sight. */
  readonly transmittance: number;
  /** Temperature of the air that adds its own radiance to the path, K. */
  readonly pathK: number;
}

/** Rows of a picture before the detector: per pixel, radiance (W m⁻² sr⁻¹), surface temperature (K) and share under cloud. */
export interface ThermalRows { readonly data: Float32Array; readonly conditions: ThermalConditions; readonly places?: readonly EventPlace[] | undefined }
/** Where an event falls on a picture, from its left and top edge, m. */
export interface EventPlace { readonly event: HeatEvent; readonly rightM: number; readonly downM: number }

/** An event as the picture shows it, by the picture's own pixels. */
export interface HeatDetection {
  readonly event: HeatEvent;
  readonly name: string;
  readonly powerW: number;
  /** Its middle in the picture, pixels. */
  readonly x: number;
  readonly y: number;
  readonly inPicture: boolean;
  /** Brightest pixel, less what is usual about it, K. */
  readonly contrastK: number;
  /** The same in radiance, over the detector's noise and the unevenness of the ground about it. */
  readonly snr: number;
  /** An SNR of 5 or more. */
  readonly detected: boolean;
  readonly saturated: boolean;
}
/** What it takes to call an event seen. */
export const DETECTION_SNR = 5;

export interface ThermalImage {
  readonly width: number;
  readonly height: number;
  readonly pixelM: number;
  readonly band: ThermalBand;
  /** What the sensor reads, as the temperature of a black body as bright, K. Row 0 is north or the far edge. */
  readonly brightnessK: Float32Array;
  /** The true temperature of what each pixel sees, K, blurred as the picture is. */
  readonly surfaceK: Float32Array;
  readonly events: readonly HeatDetection[];
  readonly conditions: ThermalConditions;
  readonly geometry: {
    readonly rangeM: number;
    readonly viewZenithRad: number;
    readonly viewAzimuthRad: number;
    readonly gsdM: number;
    /** Rayleigh limit of the aperture at this range, m. */
    readonly diffractionM: number;
  };
  readonly radiometry: { readonly minK: number; readonly meanK: number; readonly maxK: number; readonly saturatedFraction: number; readonly cloudFraction: number };
}

// --- Black bodies ----------------------------------------------------------------------------

const C1 = 1.191042972e8, C2 = 14387.7688, SIGMA = 5.670374419e-8;
/** The Sun as a black body: its temperature, K, and the solid angle of its disc from 1 AU, sr. */
const SUN_K = 5772, SUN_SR = 6.794e-5;

/** Radiance of a black body in a band, W m⁻² sr⁻¹. */
export function bandRadiance(band: ThermalBand, temperatureK: number): number {
  const [from, to] = THERMAL_BANDS_UM[band], steps = 24, h = (to - from) / steps;
  let sum = 0;
  // Simpson's rule on Planck's law, W m⁻² sr⁻¹ µm⁻¹.
  for (let k = 0; k <= steps; k += 1) { const um = from + k * h; sum += (k === 0 || k === steps ? 1 : k % 2 === 1 ? 4 : 2) * C1 / (um ** 5 * Math.expm1(C2 / (um * temperatureK))); }
  return sum * h / 3;
}

const TABLE_FROM_K = 120, TABLE_TO_K = 2500, PER_K = 4;
const tables = new Map<ThermalBand, Float64Array>();
function table(band: ThermalBand): Float64Array {
  let known = tables.get(band);
  if (!known) { known = Float64Array.from({ length: (TABLE_TO_K - TABLE_FROM_K) * PER_K + 1 }, (_, k) => bandRadiance(band, TABLE_FROM_K + k / PER_K)); tables.set(band, known); }
  return known;
}
function radianceOf(values: Float64Array, temperatureK: number): number {
  const at = Math.max(0, Math.min(values.length - 1.001, (temperatureK - TABLE_FROM_K) * PER_K)), k = Math.floor(at);
  return values[k]! + (values[k + 1]! - values[k]!) * (at - k);
}
function temperatureOf(values: Float64Array, radiance: number): number {
  let low = 0, high = values.length - 1;
  if (!(radiance > values[0]!)) return TABLE_FROM_K;
  if (radiance >= values[high]!) return TABLE_TO_K;
  while (high - low > 1) { const middle = (low + high) >> 1; if (values[middle]! <= radiance) low = middle; else high = middle; }
  return TABLE_FROM_K + (low + (radiance - values[low]!) / (values[high]! - values[low]!)) / PER_K;
}
/** Temperature of a black body with this radiance in the band, K. */
export const brightnessTemperature = (band: ThermalBand, radiance: number): number => temperatureOf(table(band), radiance);

// --- Surfaces --------------------------------------------------------------------------------

type SurfaceName = MaterialName | "wall" | "snow" | "tank";
export interface ThermalMaterial {
  /** Share of a black body's radiance in each band. */
  readonly emissivity: Readonly<Record<ThermalBand, number>>;
  /** Thermal inertia √(kρc) of deep ground, J m⁻² K⁻¹ s^-½, or heat capacity of a thin skin with little behind it, J m⁻² K⁻¹. */
  readonly inertia: number | null;
  readonly skin?: number;
  /** Convection beside that over a level, fairly smooth surface: tall plants trade more heat with the air. */
  readonly roughness: number;
  /** Reflectance in the near infrared less that in the visible: leaves are bright there. */
  readonly nirLift: number;
  /** Evaporation, as a share of what open water would lose, where it is green. */
  readonly wetness: number;
}
/** Typical textbook values, not measurements of any one place. */
export const THERMAL_MATERIALS: Readonly<Record<SurfaceName, ThermalMaterial>> = {
  water: { emissivity: { lwir: 0.985, mwir: 0.975 }, inertia: 1600, roughness: 1, nirLift: 0, wetness: 1 },
  grass: { emissivity: { lwir: 0.97, mwir: 0.95 }, inertia: 500, roughness: 1, nirLift: 0.3, wetness: 0.8 },
  forest: { emissivity: { lwir: 0.98, mwir: 0.97 }, inertia: null, skin: 25_000, roughness: 2.5, nirLift: 0.2, wetness: 0.5 },
  soil: { emissivity: { lwir: 0.955, mwir: 0.86 }, inertia: 1000, roughness: 0.9, nirLift: 0.08, wetness: 0.08 },
  sand: { emissivity: { lwir: 0.93, mwir: 0.74 }, inertia: 650, roughness: 0.8, nirLift: 0.08, wetness: 0 },
  asphalt: { emissivity: { lwir: 0.96, mwir: 0.93 }, inertia: 1250, roughness: 1, nirLift: 0.02, wetness: 0 },
  concrete: { emissivity: { lwir: 0.95, mwir: 0.88 }, inertia: 1700, roughness: 1, nirLift: 0.03, wetness: 0 },
  roof: { emissivity: { lwir: 0.93, mwir: 0.88 }, inertia: null, skin: 25_000, roughness: 1, nirLift: 0.03, wetness: 0 },
  metal: { emissivity: { lwir: 0.89, mwir: 0.82 }, inertia: null, skin: 18_000, roughness: 1, nirLift: 0.02, wetness: 0 },
  rock: { emissivity: { lwir: 0.94, mwir: 0.86 }, inertia: 2000, roughness: 1, nirLift: 0.04, wetness: 0 },
  runway: { emissivity: { lwir: 0.955, mwir: 0.91 }, inertia: 1500, roughness: 1, nirLift: 0.02, wetness: 0 },
  wall: { emissivity: { lwir: 0.93, mwir: 0.89 }, inertia: 1200, roughness: 0.8, nirLift: 0.03, wetness: 0 },
  snow: { emissivity: { lwir: 0.985, mwir: 0.98 }, inertia: 450, roughness: 0.7, nirLift: -0.2, wetness: 0 },
  // Steel with oil behind it.
  tank: { emissivity: { lwir: 0.89, mwir: 0.82 }, inertia: 1300, roughness: 1, nirLift: 0.02, wetness: 0 },
};
const SURFACES = [...MATERIAL_NAMES, "wall", "snow", "tank"] as const satisfies readonly SurfaceName[];
const WALL = SURFACES.indexOf("wall"), SNOW = SURFACES.indexOf("snow"), TANK = SURFACES.indexOf("tank");
const FREEZING_K = 273.15;

/** exp(x²) erfc(x) for x ≥ 0 (Numerical Recipes' rational fit; relative error under 1.2 × 10⁻⁷). */
function scaledErfc(x: number): number {
  const t = 1 / (1 + 0.5 * x);
  return t * Math.exp(-1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
}

/** How far a surface has come, 0–1, a time after its sol-air temperature changed. */
export function stepResponse({ inertia, skin }: Pick<ThermalMaterial, "inertia" | "skin">, lossWm2K: number, seconds: number): number {
  return inertia === null ? 1 - Math.exp(-lossWm2K * seconds / skin!) : 1 - scaledErfc(lossWm2K * Math.sqrt(seconds) / inertia);
}

// --- Climate ---------------------------------------------------------------------------------

/** Latitude, degrees; the year's mean air temperature near sea level, °C; half its yearly range, K; and the same two of the sea's surface. Zonal means, rounded. */
const CLIMATE: readonly (readonly [number, number, number, number, number])[] = [
  [-90, -30, 15, -1.8, 0], [-75, -18, 12, -1.6, 0.4], [-60, -2, 4, 0, 1.2], [-45, 10, 4, 10.5, 2], [-30, 18, 5.5, 20, 3], [-15, 25, 2.5, 26, 1.5],
  [0, 26.5, 0.8, 27.5, 0.6], [15, 26.5, 2.5, 27, 1.5], [30, 20.5, 8, 22.5, 4], [45, 10, 10.5, 13, 5], [60, 0.5, 13, 6, 4], [75, -12, 15, 0, 2], [90, -18, 15, -1.8, 0],
];
function climate(latitudeRad: number): readonly number[] {
  const latitude = Math.max(-90, Math.min(90, latitudeRad * 180 / Math.PI)), k = Math.max(1, CLIMATE.findIndex(([at]) => at >= latitude)), low = CLIMATE[k - 1]!, high = CLIMATE[k]!, t = (latitude - low[0]) / (high[0] - low[0]);
  return low.map((value, column) => value + (high[column]! - value) * t);
}
const LAPSE_K_PER_M = 0.0062, DAY_S = 86400, YEAR_S = 365.2425 * DAY_S;
/** 1 at the warmest of the northern year, −1 at the coldest; `lagDays` after the solstice. */
const season = (timeUnixS: number, lagDays: number): number => Math.cos(2 * Math.PI * (timeUnixS / YEAR_S - (171 + lagDays) / 365.2425));

/** Mean solar time, hours. */
export const solarHour = ({ longitudeRad }: Pick<GeodeticPosition, "longitudeRad">, timeUnixS: number): number => (((timeUnixS / 3600 + longitudeRad * 12 / Math.PI) % 24) + 24) % 24;
/** The moment nearest a time at which the scene's mean solar time is this hour. */
export function atSolarHour(center: Pick<GeodeticPosition, "longitudeRad">, timeUnixS: number, hour: number): number {
  const ahead = (((hour - solarHour(center, timeUnixS)) % 24) + 24) % 24;
  return timeUnixS + (ahead > 12 ? ahead - 24 : ahead) * 3600;
}

/** Usual air temperature near the ground, K. */
export function usualAirK(center: GeodeticPosition, heightM: number, timeUnixS: number, daySwingK: number): number {
  const [, mean, range] = climate(center.latitudeRad), side = center.latitudeRad >= 0 ? 1 : -1;
  // Warmest about 15:00, a month after the solstice.
  return FREEZING_K + mean! + side * range! * season(timeUnixS, 30) - LAPSE_K_PER_M * heightM + daySwingK * Math.cos(2 * Math.PI * (solarHour(center, timeUnixS) - 15) / 24);
}
/** Usual temperature of a sea's or a lake's surface, K. */
export function usualWaterK(center: GeodeticPosition, heightM: number, timeUnixS: number): number {
  const [, , , mean, range] = climate(center.latitudeRad), side = center.latitudeRad >= 0 ? 1 : -1;
  return Math.max(FREEZING_K - 1.8, FREEZING_K + mean! + side * range! * season(timeUnixS, 65) - LAPSE_K_PER_M * Math.max(0, heightM));
}
/** Saturation vapour pressure over water, hPa (Magnus). */
const saturationHPa = (kelvin: number): number => { const c = kelvin - FREEZING_K; return 6.112 * Math.exp(17.62 * c / (243.12 + c)); };

/** The share of a band's radiance that gets through the air straight up: water vapour (cm), and aerosol. Rough fits to standard atmospheres. */
export function bandOpticalDepth(band: ThermalBand, waterCm: number, visibilityKm: number): number {
  const haze = opticalDepths(visibilityKm).aerosol[1]!;
  return band === "lwir" ? 0.08 + 0.09 * waterCm + 0.012 * waterCm ** 2 + 0.08 * haze : 0.25 + 0.07 * waterCm + 0.12 * haze;
}

// --- The day before the picture ----------------------------------------------------------------

/** Steps back from the picture's time, hours: short ones first, as thin surfaces forget soon. */
const STEP_HOURS = [0, 0.25, 0.75, 1.5, 2.5, 3.5, 5, 6.5, 8, 10, 12, 14, 16, 18, 20, 22, 24] as const;
const STEPS = STEP_HOURS.length - 1;

/** A surface's temperature as a sum: for a cell of absorptance A, seeing a share s of the sky, wet w. */
interface Response {
  /** The air's part, K. */
  readonly air: number;
  /** K per unit of A · s, and of A for light off the ground about. */
  readonly sky: number;
  readonly around: number;
  /** K lost to the cold sky per unit of s, and to evaporation per unit of w. */
  readonly cold: number;
  readonly dry: number;
  /** K per unit of A · cos i in each step the point was in the sun. */
  readonly sun: Float64Array;
  readonly lossWm2K: number;
}

export interface ThermalDay {
  readonly conditions: ThermalConditions;
  readonly responses: readonly Response[];
  /** Directions of the Sun in the steps when it was up and counted; null for the others. */
  readonly suns: readonly (Vector3 | null)[];
  readonly sunDistanceAu: number;
  readonly meanAirK: number;
}

function prepareWeather(given: Partial<ThermalWeather> | undefined): ThermalWeather {
  const weather = { ...DEFAULT_THERMAL_WEATHER, ...given };
  positive(weather.visibilityKm, "visibilityKm");
  inRange(weather.cloudCover, 0, 1, "cloudCover");
  positive(weather.cloudHeightM, "cloudHeightM");
  inRange(weather.windSpeedMS, 0, 60, "windSpeedMS");
  if (weather.airTemperatureK !== null) inRange(weather.airTemperatureK, 180, 340, "airTemperatureK");
  if (weather.waterTemperatureK !== null) inRange(weather.waterTemperatureK, 268, 320, "waterTemperatureK");
  inRange(weather.daySwingK, 0, 25, "daySwingK");
  inRange(weather.humidity, 0.01, 1, "humidity");
  return weather;
}
function prepareGround(given: Partial<ThermalGround> | undefined): ThermalGround {
  const ground = { ...DEFAULT_THERMAL_GROUND, ...given };
  inRange(ground.heatSources, 0, 10, "heatSources");
  inRange(ground.inertia, 0.1, 10, "inertia");
  inRange(ground.evaporation, 0, 3, "evaporation");
  inRange(ground.indoorK, 250, 330, "indoorK");
  return ground;
}
function prepareSensor(given: Partial<ThermalSensor> | undefined): ThermalSensor {
  const band = given?.band ?? "lwir";
  if (band !== "lwir" && band !== "mwir") throw new RangeError("band must be lwir or mwir");
  const sensor = { ...DEFAULT_THERMAL_SENSORS[band], ...given };
  inRange(sensor.ifovRad, 1e-8, 1e-3, "ifovRad");
  inRange(sensor.apertureDiameterM, 0.01, 50, "apertureDiameterM");
  inRange(sensor.netdK, 0, 10, "netdK");
  inRange(sensor.saturationK, 250, TABLE_TO_K, "saturationK");
  return sensor;
}
function prepareView(sensorLocalM: Vector3): { view: Vector3; rangeM: number } {
  for (const value of sensorLocalM) finite(value, "sensorLocalM");
  const view = normalize3(sensorLocalM);
  if (view[2] < Math.sin(5 * Math.PI / 180)) throw new RangeError("The sensor is below 5° elevation from the scene; it cannot image it");
  return { view, rangeM: Math.hypot(...sensorLocalM) };
}

/** Height of a scene above the sea, m. */
const seaHeight = (scene: Pick<SyntheticScene, "center" | "datumM">): number => scene.datumM ?? scene.center.heightM;

/** The air, the Sun and every material's response to them over the 24 hours before a time. */
export function thermalDay(scene: Pick<SyntheticScene, "center" | "datumM">, options: ThermalRenderOptions): ThermalDay {
  const { center } = scene, { timeUnixS } = options, weather = prepareWeather(options.weather), ground = prepareGround(options.ground), { band } = prepareSensor(options.sensor), { view } = prepareView(options.sensorLocalM);
  finite(timeUnixS, "timeUnixS");
  const heightM = seaHeight(scene), frame = localFrame(center), swing = weather.daySwingK * (1 - 0.6 * weather.cloudCover);
  const usual = (at: number) => usualAirK(center, heightM, at, swing), offset = weather.airTemperatureK === null ? 0 : weather.airTemperatureK - usual(timeUnixS);
  const steps = Array.from({ length: STEPS }, (_, k) => {
    const fromS = STEP_HOURS[k]! * 3600, toS = STEP_HOURS[k + 1]! * 3600, at = timeUnixS - (fromS + toS) / 2, { sunLocal, sunDistanceM } = illuminatorsAt(frame, at), up = Math.max(0, sunLocal[2]);
    // Clear-sky sunlight over the whole spectrum (Meinel), and a tenth of it again from the sky. Cloud stops most of the beam.
    const top = 1361 * (149_597_870_700 / sunDistanceM) ** 2, beam = up > 0 ? top * 0.72 ** (airMass(Math.asin(up)) ** 0.678) * (1 - 0.8 * weather.cloudCover) : 0;
    return { fromS, toS, airK: usual(at) + offset, sun: sunLocal, beam, diffuse: top * up * (0.1 + 0.2 * weather.cloudCover) };
  });
  const dayMean = (of: (step: typeof steps[number]) => number) => steps.reduce((sum, step) => sum + of(step) * (step.toS - step.fromS), 0) / DAY_S;
  const meanAirK = dayMean(step => step.airK), airK = usual(timeUnixS) + offset;
  // The day's air holds the same water throughout.
  const vapourHPa = Math.min(saturationHPa(meanAirK), weather.humidity * saturationHPa(meanAirK)), waterCm = Math.max(0.05, 0.17 * vapourHPa);
  // The sky's own warmth over the whole spectrum (Brutsaert), more under cloud.
  const clearSky = Math.min(1, 1.24 * (vapourHPa / meanAirK) ** (1 / 7)), skyEmissivity = clearSky + (0.98 - clearSky) * 0.9 * weather.cloudCover;
  const responses = SURFACES.map((name): Response => {
    const material = THERMAL_MATERIALS[name], scaled = { inertia: material.inertia === null ? null : material.inertia * ground.inertia, ...(material.skin ? { skin: material.skin * ground.inertia } : {}) };
    const convection = (4 + 2.5 * weather.windSpeedMS) * material.roughness, radiation = 4 * 0.95 * SIGMA * meanAirK ** 3;
    // Bowen's ratio turned about: K of drying power per hPa, and what a warmer leaf loses more.
    const slope = 17.62 * 243.12 * saturationHPa(meanAirK) / (243.12 + meanAirK - FREEZING_K) ** 2, wet = 0.5 * material.wetness * ground.evaporation;
    const loss = convection + radiation + wet * convection * slope / 0.66, sun = new Float64Array(STEPS);
    let air = 0, sky = 0, around = 0, cold = 0, dry = 0;
    const left = 1 - stepResponse(scaled, loss, DAY_S);
    steps.forEach((step, k) => {
      const weight = stepResponse(scaled, loss, step.toS) - stepResponse(scaled, loss, step.fromS) + left * (step.toS - step.fromS) / DAY_S, level = step.beam * Math.max(0, step.sun[2]) + step.diffuse;
      air += weight * step.airK;
      sky += weight * step.diffuse / loss;
      around += weight * 0.2 * level / loss;
      cold += weight * 0.95 * (1 - skyEmissivity) * SIGMA * step.airK ** 4 / loss;
      // Leaves shut at night.
      dry += weight * ground.evaporation * convection * Math.max(0, saturationHPa(step.airK) - vapourHPa) / 0.66 * Math.min(1, level / 600) / loss;
      sun[k] = weight * step.beam / loss;
    });
    return { air, sky, around, cold, dry, sun, lossWm2K: loss };
  });
  // A step that warms nothing by as much as a tenth of a kelvin is not worth its shadows.
  const suns = steps.map((step, k) => step.sun[2] > 0.01 && (k === 0 || responses.some(({ sun }) => sun[k]! > 0.1)) ? step.sun : null);
  const { sunLocal, sunDistanceM } = illuminatorsAt(frame, timeUnixS);
  return {
    responses, suns, sunDistanceAu: sunDistanceM / 149_597_870_700, meanAirK,
    conditions: {
      airK, waterK: weather.waterTemperatureK ?? usualWaterK(center, heightM, timeUnixS), solarHour: solarHour(center, timeUnixS), sunElevationRad: Math.asin(Math.max(-1, Math.min(1, sunLocal[2]))),
      precipitableWaterCm: waterCm, transmittance: Math.exp(-bandOpticalDepth(band, waterCm, weather.visibilityKm) * airMass(Math.asin(view[2]))), pathK: airK - 10,
    },
  };
}

/** Hot things too small for a cell: what share of it they fill, and how hot they are. */
function hotCells(scene: SyntheticScene, airK: number, strength: number): Map<number, { readonly cover: number; readonly temperatureK: number }> {
  const cells = new Map<number, { cover: number; temperatureK: number }>(), n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2;
  if (strength <= 0) return cells;
  for (const { kind, eastM, northM, radiusM } of scene.heat ?? []) {
    const temperatureK = airK + strength * (kind === "engine" ? 30 : kind === "funnel" ? 260 : 90), reach = Math.max(0, Math.ceil(radiusM / cell - 0.5)), ix = Math.floor((eastM + half) / cell), iy = Math.floor((northM + half) / cell);
    const within: number[] = [];
    for (let y = iy - reach; y <= iy + reach; y += 1) for (let x = ix - reach; x <= ix + reach; x += 1) {
      if (x < 0 || y < 0 || x >= n || y >= n || (x !== ix || y !== iy) && Math.hypot((x + 0.5) * cell - half - eastM, (y + 0.5) * cell - half - northM) > radiusM) continue;
      within.push(y * n + x);
    }
    const cover = Math.min(1, Math.PI * radiusM ** 2 / (Math.max(1, within.length) * cell * cell));
    for (const index of within) if ((cells.get(index)?.temperatureK ?? 0) < temperatureK) cells.set(index, { cover, temperatureK });
  }
  return cells;
}

const clearings = new WeakMap<SyntheticScene, { readonly key: string; readonly scene: SyntheticScene }>();
/** How far from an event no tree stands, m: enough for a slanted look to reach it. */
const CLEARING_M = 12;
/** The scene without the trees about its events, for whether the sensor sees them: the picture keeps its trees, as a warm clearing would pass for a fire. Kept, as a picture is made in many bands. */
function cleared(scene: SyntheticScene, { events }: ThermalRenderOptions): SyntheticScene {
  if (!events?.length) return scene;
  for (const event of events) {
    finite(event.eastM, "eastM"); finite(event.northM, "northM"); inRange(event.size ?? 1, 1e-9, 1e6, "size");
    if (!Object.hasOwn(HEAT_EVENTS, event.kind)) throw new RangeError(`Unknown heat event ${String(event.kind)}`);
  }
  const key = JSON.stringify(events), known = clearings.get(scene);
  if (known?.key === key) return known.scene;
  const surfaceM = scene.surfaceM.slice(), material = scene.material.slice(), { cells: n, cellM, sizeM } = scene, [anchorE, anchorN] = scene.anchorM ?? [0, 0], span = (at: number, reach: number) => [Math.max(0, Math.floor((at - reach + sizeM / 2) / cellM)), Math.min(n - 1, Math.floor((at + reach + sizeM / 2) / cellM))] as const;
  for (const event of events) {
    const { lengthM, widthM } = heatEventExtent(event), [x0, x1] = span(event.eastM - anchorE, widthM / 2 + CLEARING_M), [y0, y1] = span(event.northM - anchorN, lengthM / 2 + CLEARING_M);
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) { const index = y * n + x; if (material[index] === MATERIAL.forest && !scene.built?.[index]) { surfaceM[index] = scene.terrainM[index]!; material[index] = MATERIAL.grass; } }
  }
  const clear = { ...scene, surfaceM, material };
  clearings.set(scene, { key, scene: clear });
  return clear;
}

/** Turns places on the scene's ground into places on the raster, in steps from its left and lower edge: what stands high leans away from the sensor. */
function onRaster(scene: SyntheticScene, options: ThermalRenderOptions): (eastM: number, northM: number, heightM: number) => [number, number] {
  const { columns, rows, stepM } = opticalRaster(scene, rasterOptions(options)), { view } = prepareView(options.sensorLocalM), half = scene.sizeM / 2 - (options.marginCells ?? 0) * scene.cellM;
  const [rightE, rightN] = framedGround(options.sensorLocalM, 1, 0), [upE, upN] = framedGround(options.sensorLocalM, 0, 1), across = rightE * upN - rightN * upE;
  return (eastM, northM, heightM) => {
    const lift = heightM - scene.meanTerrainM, e = eastM - view[0] / view[2] * lift, n = northM - view[1] / view[2] * lift;
    return options.frame ? [(e * upN - n * upE) / across / stepM + columns / 2, (rightE * n - rightN * e) / across / stepM + rows / 2] : [(e + half) / stepM, (n + half) / stepM];
  };
}
const groundAt = (scene: SyntheticScene, eastM: number, northM: number): number => {
  const at = (value: number) => Math.max(0, Math.min(scene.cells - 1, Math.floor((value + scene.sizeM / 2) / scene.cellM)));
  return scene.surfaceM[at(northM) * scene.cells + at(eastM)]!;
};

/**
 * The share of each sample of the raster that burns, in rows `rowStart` up to `rowEnd`, and how hot. Samples stand
 * further apart than a small fire is wide, so its area is dealt out among them and none of its power is lost or counted twice.
 */
function burningSamples(scene: SyntheticScene, options: ThermalRenderOptions, rowStart: number, rowEnd: number): Map<number, { cover: number; temperatureK: number }> {
  const samples = new Map<number, { cover: number; temperatureK: number }>(), { columns, stepM } = opticalRaster(scene, rasterOptions(options)), { view } = prepareView(options.sensorLocalM), [anchorE, anchorN] = scene.anchorM ?? [0, 0];
  const place = onRaster(scene, options), hidden = shadowTracer(scene, view), sampleM2 = stepM * stepM / (options.frame ? view[2] : 1);
  for (const event of options.events ?? []) {
    const { lengthM, widthM } = heatEventExtent(event), { temperatureK } = HEAT_EVENTS[event.kind], parts = (sideM: number) => Math.max(3, Math.min(160, Math.ceil(sideM / stepM * 4))), wide = parts(widthM), long = parts(lengthM), share = lengthM * widthM / (wide * long) / sampleM2;
    for (let j = 0; j < long; j += 1) for (let i = 0; i < wide; i += 1) {
      const east = event.eastM - anchorE + ((i + 0.5) / wide - 0.5) * widthM, north = event.northM - anchorN + ((j + 0.5) / long - 0.5) * lengthM;
      if (Math.max(Math.abs(east), Math.abs(north)) > scene.sizeM / 2) continue;
      const heightM = groundAt(scene, east, north), [right, up] = place(east, north, heightM), column = Math.floor(right), row = Math.floor(up);
      if (row < rowStart || row >= rowEnd || column < 0 || column >= columns || hidden(east, north, heightM, 0.5)) continue;
      const index = row * columns + column, known = samples.get(index);
      if (known) { known.cover = Math.min(1, known.cover + share); known.temperatureK = Math.max(known.temperatureK, temperatureK); } else samples.set(index, { cover: Math.min(1, share), temperatureK });
    }
  }
  return samples;
}

/** Where the events fall on the picture. */
function eventPlaces(scene: SyntheticScene, options: ThermalRenderOptions): EventPlace[] {
  const { rows, stepM } = opticalRaster(scene, rasterOptions(options)), place = onRaster(scene, options), [anchorE, anchorN] = scene.anchorM ?? [0, 0];
  return (options.events ?? []).map(event => {
    const east = event.eastM - anchorE, north = event.northM - anchorN, [right, up] = place(east, north, groundAt(scene, east, north));
    return { event, rightM: right * stepM, downM: (rows - up) * stepM };
  });
}

const middle = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
/** Looks for the events in a finished picture. */
function detect(places: readonly EventPlace[], { brightnessK, width, height, pixelM, blurM, noise, saturationK, planck }: { readonly brightnessK: Float32Array; readonly width: number; readonly height: number; readonly pixelM: number; readonly blurM: number; readonly noise: number; readonly saturationK: number; readonly planck: Float64Array }): HeatDetection[] {
  return places.map(({ event, rightM, downM }) => {
    const x = rightM / pixelM, y = downM / pixelM, inPicture = x >= 0 && y >= 0 && x < width && y < height, { lengthM, widthM } = heatEventExtent(event), about = { event, name: HEAT_EVENTS[event.kind].name, powerW: heatEventPowerW(event), x, y, inPicture };
    if (!inPicture) return { ...about, contrastK: 0, snr: 0, detected: false, saturated: false };
    // It shows within a pixel of its place; the ground about it starts where its blurred edge ends.
    const own = 1 + Math.min(widthM, lengthM) / 2 / pixelM, clear = 2 + Math.hypot(widthM, lengthM) / 2 / pixelM + 2 * blurM / pixelM, reach = Math.ceil(clear + 5);
    let peakK = -Infinity;
    const ground: number[] = [], stride = Math.max(1, Math.floor(reach / 24));
    for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) {
      const px = Math.floor(x) + dx, py = Math.floor(y) + dy, away = Math.hypot(px + 0.5 - x, py + 0.5 - y);
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      const kelvin = brightnessK[py * width + px]!;
      if (away <= own + 0.5) peakK = Math.max(peakK, kelvin);
      else if (away >= clear && away <= reach && (dx + dy * 7) % stride === 0) ground.push(kelvin);
    }
    // Middles, not means: another fire near by should not pass for ground.
    const usualK = ground.length > 0 ? middle(ground) : peakK, usual = radianceOf(planck, usualK), uneven = 1.4826 * middle(ground.map(kelvin => Math.abs(radianceOf(planck, kelvin) - usual)));
    const snr = Math.max(0, radianceOf(planck, peakK) - usual) / Math.max(1e-12, Math.hypot(noise, uneven));
    return { ...about, contrastK: peakK - usualK, snr, detected: snr >= DETECTION_SNR, saturated: peakK >= saturationK - 0.5 };
  });
}

/**
 * Radiance, surface temperature and cloud on the picture's raster (opticalRaster) for rows `rowStart`
 * up to `rowEnd`, from the south or the near edge. Rows are independent.
 */
export function renderThermalRows(scene: SyntheticScene, options: ThermalRenderOptions, rowStart = 0, rowEnd = opticalRaster(scene, rasterOptions(options)).rows): ThermalRows {
  const framed = options.frame !== undefined, { columns, rows, stepM } = opticalRaster(scene, rasterOptions(options));
  const { view } = prepareView(options.sensorLocalM), sensor = prepareSensor(options.sensor), weather = prepareWeather(options.weather), ground = prepareGround(options.ground), day = thermalDay(scene, options);
  const { conditions, responses, suns } = day, { band } = sensor, planck = table(band), seed = options.seed ?? scene.seed;
  const n = scene.cells, cell = scene.cellM, half = scene.sizeM / 2, margin = options.marginCells ?? 0, [anchorE, anchorN] = scene.anchorM ?? [0, 0];
  const normals = normalsOf(scene), skyStore = skyViewStore(scene), trace = viewTracer(scene, view, framed);
  const blocked = suns.map(sun => sun && (options.shadows ?? true) ? shadowTracer(scene, sun) : null);
  const threshold = cloudThreshold(weather.cloudCover, seed + 50), cloudSeed = seed + 50;
  const water = scene.material.includes(MATERIAL.water) ? waterField(scene, { windSpeedMS: weather.windSpeedMS, timeS: ((options.timeUnixS % DAY_S) + DAY_S) % DAY_S }) : null;
  const tanks = scene.objects.filter(({ kind }) => kind === "tank"), inTank = (e: number, nn: number) => tanks.some(({ eastM, northM, lengthM }) => Math.hypot(e - eastM, nn - northM) <= lengthM / 2 + cell);
  const hot = hotCells(scene, conditions.airK, ground.heatSources);
  const burning = options.events?.length ? burningSamples(cleared(scene, options), options, rowStart, rowEnd) : null;
  const { transmittance } = conditions, path = (1 - transmittance) * radianceOf(planck, conditions.pathK);
  // The sky in the band, seen the way it lights a level surface: as deep as at 53° from straight up.
  const upward = bandOpticalDepth(band, conditions.precipitableWaterCm, weather.visibilityKm), skyBand = (1 - Math.exp(-1.66 * upward)) * radianceOf(planck, conditions.pathK) * (1 - weather.cloudCover) + weather.cloudCover * radianceOf(planck, conditions.airK - 0.0065 * weather.cloudHeightM);
  const airBand = radianceOf(planck, conditions.airK), cloudBand = radianceOf(planck, Math.max(TABLE_FROM_K, conditions.airK - 0.0065 * weather.cloudHeightM));
  const sunNow = suns[0] ?? null, sunBand = sunNow ? bandRadiance(band, SUN_K) * SUN_SR / day.sunDistanceAu ** 2 * Math.exp(-upward * airMass(Math.asin(sunNow[2]))) : 0;
  const halfway = sunNow ? normalize3([sunNow[0] + view[0], sunNow[1] + view[1], sunNow[2] + view[2]]) : null, waterSlope = 0.003 + 0.00512 * weather.windSpeedMS;
  const out = new Float32Array((rowEnd - rowStart) * columns * 3), kx = view[0] / view[2], ky = view[1] / view[2];
  const [rightE, rightN] = framedGround(options.sensorLocalM, stepM, 0), [upE, upN] = framedGround(options.sensorLocalM, 0, stepM);
  const clamp = (value: number) => value < 0 ? 0 : value >= n ? n - 1 : Math.floor(value);

  for (let iy = rowStart; iy < rowEnd; iy += 1) for (let ix = 0; ix < columns; ix += 1) {
    const right = ix + 0.5 - columns / 2, above = iy + 0.5 - rows / 2;
    const x = framed ? right * rightE + above * upE : (ix + margin + 0.5) * cell - half, y = framed ? right * rightN + above * upN : (iy + margin + 0.5) * cell - half;
    const u = framed ? (x + half) / cell : ix + margin + 0.5, v = framed ? (y + half) / cell : iy + margin + 0.5;
    const { index, eastM, northM, heightM, wallEast, wallNorth } = trace(u, v, x, y, clamp(v) * n + clamp(u));
    const code = scene.material[index]!, name = MATERIAL_NAMES[code]!, wall = wallEast !== 0 || wallNorth !== 0, red = scene.albedo[index * 3]!, green = scene.albedo[index * 3 + 1]!, blue = scene.albedo[index * 3 + 2]!, visible = (red + green + blue) / 3;
    const building = scene.built?.[index] ? scene.objects[scene.built[index]! - 1] : undefined, isWater = code === MATERIAL.water && !wall, natural = !wall && naturalGround(scene, index);
    const snow = (name === "rock" || name === "sand") && visible > 0.6 && blue > red, forest = code === MATERIAL.forest;
    const surface = snow ? SNOW : wall && building ? WALL : code === MATERIAL.metal && tanks.length > 0 && inTank(eastM, northM) ? TANK : code;
    let nx = 0, ny = 0, nz = 1;
    if (wall) { const lean = forest ? 0.75 : 1; nx = wallEast * lean; ny = wallNorth * lean; nz = forest ? 0.66 : 0; }
    else if (isWater && water) { const sE = water.slopeE[index]!, sN = water.slopeN[index]!, length = Math.sqrt(sE * sE + sN * sN + 1); nx = -sE / length; ny = -sN / length; nz = 1 / length; }
    else if (!isWater) { nx = normals[index * 3]!; ny = normals[index * 3 + 1]!; nz = normals[index * 3 + 2]!; }
    const skyView = wall ? 0.45 : skyViewAt(scene, skyStore, index), { emissivity, nirLift, wetness } = THERMAL_MATERIALS[SURFACES[surface]!];
    let temperatureK: number, sunLit = 0;
    if (isWater) {
      if (sunNow && blocked[0] && blocked[0](eastM, northM, heightM, 0.3)) sunLit = 0; else if (sunNow) sunLit = Math.max(0, nx * sunNow[0] + ny * sunNow[1] + nz * sunNow[2]);
      // Eddies, and the film at the top that the air cools.
      temperatureK = conditions.waterK - 0.2 + 0.5 * (fbm(eastM + anchorE, northM + anchorN, 600, seed + 301, 3) - 0.5);
    } else {
      const { air, sky, around, cold, dry, sun, lossWm2K } = responses[surface]!, absorbed = Math.max(0.05, Math.min(0.97, 1 - visible - nirLift * 0.5 * (nirLift > 0 && wetness > 0 ? Math.max(0, Math.min(1, green / Math.max(1e-3, red) - 0.7)) : 1)));
      const startE = eastM + nx * 0.3, startN = northM + ny * 0.3;
      let beam = 0;
      for (let k = 0; k < STEPS; k += 1) {
        const from = suns[k];
        if (!from) continue;
        const cos = nx * from[0] + ny * from[1] + nz * from[2];
        // Slopes are stairs of flat cells: start clear of the next one.
        if (cos <= 0 || blocked[k]?.(startE, startN, heightM, natural ? 0.3 + 0.75 * cell * Math.max(0, -(nx * from[0] + ny * from[1]) / (nz * Math.max(1e-6, Math.hypot(from[0], from[1])))) : 0.3)) continue;
        beam += sun[k]! * cos;
        if (k === 0) sunLit = cos;
      }
      // What is green is watered: straw and bare soil dry out.
      const damp = natural ? 0.7 + 0.6 * fbm(eastM + anchorE, northM + anchorN, 120, seed + 302, 3) : 1, wet = wetness * damp * (name === "grass" || forest ? Math.max(0, Math.min(1, green / Math.max(1e-3, red) - 0.9)) : 1);
      temperatureK = air + absorbed * (beam + sky * skyView + (wall ? around : around * (1 - skyView))) - cold * skyView - dry * wet;
      if (!wall) temperatureK -= LAPSE_K_PER_M * (scene.terrainM[index]! - scene.meanTerrainM);
      if (building && ground.heatSources > 0) {
        // Some houses are insulated better than others, and big roofs carry machines.
        const leak = (wall ? 1.4 : 0.35 + 1.3 * (building.key ?? 0.5) ** 2) * ground.heatSources;
        temperatureK += Math.max(0, ground.indoorK - day.meanAirK) * leak / lossWm2K;
        if (!wall && Math.min(building.lengthM, building.widthM) > 18 && lattice(Math.floor((eastM + anchorE) / 3), Math.floor((northM + anchorN) / 3), seed + 303) < 0.012) temperatureK += 9 * ground.heatSources;
      }
      if (snow) temperatureK = Math.min(FREEZING_K, temperatureK);
    }
    let emitted = emissivity[band];
    // Water is a mirror to a low look, and shows the cold sky.
    if (isWater) { const cosView = Math.max(0.05, nx * view[0] + ny * view[1] + nz * view[2]); emitted = Math.max(0.4, 1 - (1 - emitted) - 0.98 * (1 - cosView) ** 5); }
    let leaving = emitted * radianceOf(planck, temperatureK) + (1 - emitted) * (skyView * skyBand + (1 - skyView) * airBand);
    const source = burning?.get(iy * columns + ix) ?? (hot.size > 0 && !wall ? hot.get(index) : undefined);
    if (source) leaving = leaving * (1 - source.cover) + source.cover * FLAME_EMISSIVITY * radianceOf(planck, source.temperatureK);
    if (sunLit > 0) {
      if (isWater) {
        const cos2 = Math.max(0.01, (nx * halfway![0] + ny * halfway![1] + nz * halfway![2]) ** 2);
        leaving += sunBand * 0.022 * Math.exp(-(1 - cos2) / (cos2 * waterSlope)) / (Math.PI * waterSlope * cos2 * cos2) / (4 * Math.max(0.05, view[2]));
      } else leaving += (1 - emitted) / Math.PI * sunBand * sunLit;
    }
    let cloud = 0;
    if (threshold !== Infinity) { const lift = weather.cloudHeightM - heightM; cloud = cloudDensity(eastM + kx * lift + anchorE, northM + ky * lift + anchorN, threshold, cloudSeed); }
    const target = ((iy - rowStart) * columns + ix) * 3;
    out[target] = (leaving * transmittance + path) * (1 - cloud) + cloud * cloudBand;
    out[target + 1] = source ? temperatureK + (source.temperatureK - temperatureK) * source.cover : temperatureK;
    out[target + 2] = cloud;
  }
  return { data: out, conditions };
}

/** The parts of the options that lay out the raster. */
function rasterOptions(options: ThermalRenderOptions) {
  const { ifovRad, apertureDiameterM } = prepareSensor(options.sensor), { sensorLocalM, maxPixels, frame, marginCells } = options;
  return { sensorLocalM, illumination: { sunLocal: [0, 0, 1] as Vector3 }, sensor: { ifovRad, apertureDiameterM }, ...(maxPixels ? { maxPixels } : {}), ...(frame ? { frame } : {}), ...(marginCells ? { marginCells } : {}) };
}
function pixelsOf(patch: OpticalPatch, options: ThermalRenderOptions) {
  const sensor = prepareSensor(options.sensor), middleUm = (THERMAL_BANDS_UM[sensor.band][0] + THERMAL_BANDS_UM[sensor.band][1]) / 2;
  return pixelsOver(patch, rasterOptions(options), { sensor, ...prepareView(options.sensorLocalM) }, [middleUm, middleUm, middleUm]);
}

/** Rows of `thermalPart` in a picture. */
export const thermalHeight = (patch: OpticalPatch, options: ThermalRenderOptions): number => pixelsOf(patch, options).high;

/** What falls on the detector in rows `from` up to `to` of a picture, resampled and blurred: the same as in the whole, so bands can be made in parallel and joined for `exposeThermal`. */
export function thermalPart(scene: SyntheticScene, options: ThermalRenderOptions, from: number, to: number): ThermalRows {
  const pixels = pixelsOf(scene, options), { sub, down, side, high, beside } = pixels, first = Math.max(0, from - beside), last = Math.min(high, to + beside);
  const low = down.low[last * sub - 1]!, top = down.high[first * sub]! + 1, { data, conditions } = renderThermalRows(scene, options, low, top);
  return { data: sampled(pixels, data, low, first, last).slice((from - first) * side * 3, (to - first) * side * 3), conditions, places: eventPlaces(cleared(scene, options), options) };
}

/** A picture from what falls on the detector in all its rows: noise, saturation and 14-bit steps, read as brightness temperatures. */
export function exposeThermal(patch: OpticalPatch, options: ThermalRenderOptions, { data, conditions, places = [] }: ThermalRows): ThermalImage {
  const sensor = prepareSensor(options.sensor), { view, rangeM } = prepareView(options.sensorLocalM), { side, high, pixelM, gsdM } = pixelsOf(patch, options), count = side * high, planck = table(sensor.band);
  if (data.length !== count * 3) throw new RangeError("data must cover the whole picture");
  const noise = sensor.netdK * (radianceOf(planck, 300.5) - radianceOf(planck, 299.5)), full = radianceOf(planck, sensor.saturationK), step = full / 16383;
  const gaussian = gaussianTable(), random = seededRandom((options.noiseSeed ?? options.seed ?? patch.seed) + 199), brightnessK = new Float32Array(count), surfaceK = new Float32Array(count);
  let minK = Infinity, maxK = -Infinity, sum = 0, saturated = 0, cloud = 0;
  for (let index = 0; index < count; index += 1) {
    const level = Math.round((data[index * 3]! + noise * gaussian[(random() * 65536) | 0]!) / step);
    if (level >= 16383) saturated += 1;
    const kelvin = temperatureOf(planck, Math.max(0, Math.min(16383, level)) * step);
    brightnessK[index] = kelvin; surfaceK[index] = data[index * 3 + 1]!; cloud += data[index * 3 + 2]!;
    minK = Math.min(minK, kelvin); maxK = Math.max(maxK, kelvin); sum += kelvin;
  }
  const { elevationRad, azimuthRad } = elevationAzimuth(view), [fromUm, toUm] = THERMAL_BANDS_UM[sensor.band];
  const diffractionM = 1.22 * (fromUm + toUm) / 2 * 1e-6 / sensor.apertureDiameterM * rangeM;
  return {
    width: side, height: high, pixelM, band: sensor.band, brightnessK, surfaceK, conditions,
    events: detect(places, { brightnessK, width: side, height: high, pixelM, blurM: diffractionM + patch.cellM / 2, noise: Math.max(noise, step / Math.sqrt(12)), saturationK: sensor.saturationK, planck }),
    geometry: { rangeM, viewZenithRad: Math.PI / 2 - elevationRad, viewAzimuthRad: azimuthRad, gsdM, diffractionM },
    radiometry: { minK, meanK: sum / count, maxK, saturatedFraction: saturated / count, cloudFraction: cloud / count },
  };
}

/** Renders a thermal image of a scene seen from a sensor position. */
export function renderThermal(scene: SyntheticScene, options: ThermalRenderOptions): ThermalImage {
  return exposeThermal(scene, options, thermalPart(scene, options, 0, thermalHeight(scene, options)));
}

/** The view of a mission satellite (or station) at a time. With `hour`, the ground is as at that solar time instead, seen from the same place. */
export function thermalViewFromMission(mission: Mission, scene: Pick<SyntheticScene, "center">, platformId: string, timeUnixS: number, hour?: number): Pick<ThermalRenderOptions, "sensorLocalM" | "timeUnixS"> {
  return { sensorLocalM: ecefToLocal(localFrame(scene.center), missionPlatform(mission, platformId).positionEcefM(timeUnixS)), timeUnixS: hour === undefined ? timeUnixS : atSolarHour(scene.center, timeUnixS, hour) };
}

// --- Display -----------------------------------------------------------------------------------

export const THERMAL_PALETTES = ["white", "black", "iron"] as const;
export type ThermalPalette = typeof THERMAL_PALETTES[number];
export interface ThermalRange { readonly minK: number; readonly maxK: number }
/** Black through violet, red and orange to white, 0–255. */
const IRON: readonly (readonly [number, number, number])[] = [[0, 0, 10], [40, 0, 110], [130, 0, 150], [200, 30, 100], [235, 90, 20], [250, 160, 10], [255, 225, 90], [255, 255, 245]];
/** Least span of an automatic scale, K: less would show the detector's noise. */
const LEAST_SPAN_K = 4;

/** A scale that shows most of a picture: all but the coldest and hottest half percent. */
export function thermalRange({ brightnessK }: Pick<ThermalImage, "brightnessK">): ThermalRange {
  const stride = Math.max(1, Math.floor(brightnessK.length / 60_000)), values = Float32Array.from({ length: Math.ceil(brightnessK.length / stride) }, (_, k) => brightnessK[k * stride]!).sort();
  const low = values[Math.floor(0.005 * (values.length - 1))]!, high = values[Math.ceil(0.995 * (values.length - 1))]!, short = Math.max(0, LEAST_SPAN_K - (high - low)) / 2;
  return { minK: low - short, maxK: high + short };
}

/** The colour of a place on the scale, 0 cold to 1 hot. */
export function thermalColour(palette: ThermalPalette, share: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, share));
  if (palette !== "iron") { const grey = Math.round(255 * (palette === "white" ? t : 1 - t)); return [grey, grey, grey]; }
  const at = t * (IRON.length - 1), k = Math.min(IRON.length - 2, Math.floor(at));
  return [0, 1, 2].map(band => Math.round(IRON[k]![band]! + (IRON[k + 1]![band]! - IRON[k]![band]!) * (at - k))) as [number, number, number];
}

export function thermalToRgba({ brightnessK, width, height }: Pick<ThermalImage, "brightnessK" | "width" | "height">, palette: ThermalPalette, { minK, maxK }: ThermalRange): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4), colours = Array.from({ length: 256 }, (_, k) => thermalColour(palette, k / 255)), scale = 255 / Math.max(1e-6, maxK - minK);
  for (let index = 0; index < width * height; index += 1) {
    const colour = colours[Math.max(0, Math.min(255, Math.round((brightnessK[index]! - minK) * scale)))]!;
    out[index * 4] = colour[0]; out[index * 4 + 1] = colour[1]; out[index * 4 + 2] = colour[2]; out[index * 4 + 3] = 255;
  }
  return out;
}
