// Variables a custom sensor expression can read, and their evaluation for one
// satellite/sensor looking at one target point (a ground grid cell or an asset).
import { harrisPriesterDensity } from "../environment/atmosphere.ts";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { solarIlluminationFraction, solarIlluminationFractionEarthMoon } from "../environment/eclipse.ts";
import { compileExpression, type CompiledExpression } from "./expression.ts";
import { ecefVectorToEci, earthAngularVelocityRadS } from "../frames/frames.ts";
import { moonPositionEciM } from "../environment/moon.ts";
import { lookupGainPattern } from "../network/rf.ts";
import { subsolarPoint, sunPositionEciM } from "../environment/sun.ts";
import type { CartesianState, Sensor, SensorGeometry, SensorGsdAdvanced, Vector3 } from "../types.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";

export interface SensorExpressionVariable {
  readonly name: string;
  readonly unit: string;
  readonly group: "Geometry" | "Sensor frame" | "Motion" | "Lighting" | "Environment" | "Payload" | "Time";
  readonly description: string;
}

export const SENSOR_EXPRESSION_VARIABLES: readonly SensorExpressionVariable[] = [
  { name: "rangeKm", unit: "km", group: "Geometry", description: "Slant range from satellite to point" },
  { name: "rangeM", unit: "m", group: "Geometry", description: "Slant range from satellite to point" },
  { name: "elevationDeg", unit: "deg", group: "Geometry", description: "Elevation of the satellite seen from the point" },
  { name: "incidenceDeg", unit: "deg", group: "Geometry", description: "Incidence angle at the point (90 − elevation)" },
  { name: "offNadirDeg", unit: "deg", group: "Geometry", description: "Off-nadir angle from the satellite (0 at nadir)" },
  { name: "lookAngleDeg", unit: "deg", group: "Geometry", description: "Same as offNadirDeg" },
  { name: "limbClearanceDeg", unit: "deg", group: "Geometry", description: "Angle of the line of sight above Earth's limb (negative when it hits Earth)" },
  { name: "azimuthDeg", unit: "deg", group: "Geometry", description: "Azimuth of the point in the satellite's local frame (0 = along-track)" },
  { name: "latDeg", unit: "deg", group: "Geometry", description: "Point latitude" },
  { name: "lonDeg", unit: "deg", group: "Geometry", description: "Point longitude" },
  { name: "targetAltKm", unit: "km", group: "Geometry", description: "Point height above the ellipsoid (0 for ground grid cells)" },
  { name: "satAltKm", unit: "km", group: "Geometry", description: "Satellite altitude" },
  { name: "localX", unit: "km", group: "Geometry", description: "Line of sight, cross-track component" },
  { name: "localY", unit: "km", group: "Geometry", description: "Line of sight, radial (up) component" },
  { name: "localZ", unit: "km", group: "Geometry", description: "Line of sight, along-track component" },
  { name: "offBoresightDeg", unit: "deg", group: "Sensor frame", description: "Angle between boresight and the point" },
  { name: "boresightAzDeg", unit: "deg", group: "Sensor frame", description: "Azimuth of the point around the boresight (0 = sensor +X)" },
  { name: "fovXDeg", unit: "deg", group: "Sensor frame", description: "Angle from boresight along sensor X (along-track half-angle axis)" },
  { name: "fovYDeg", unit: "deg", group: "Sensor frame", description: "Angle from boresight along sensor Y (cross-track half-angle axis)" },
  { name: "fovHalfAngleDeg", unit: "deg", group: "Sensor frame", description: "Largest half-angle of the sensor's field of view" },
  { name: "rangeRateMps", unit: "m/s", group: "Motion", description: "Range rate (positive = opening)" },
  { name: "closingVelocityMps", unit: "m/s", group: "Motion", description: "Closing velocity (−rangeRate)" },
  { name: "transverseVelocityMps", unit: "m/s", group: "Motion", description: "Relative velocity perpendicular to the line of sight" },
  { name: "angularRateDegSec", unit: "deg/s", group: "Motion", description: "Line-of-sight angular rate (inertial)" },
  { name: "crossTrackVelocityMps", unit: "m/s", group: "Motion", description: "Transverse velocity, cross-track component" },
  { name: "radialAccelMps2", unit: "m/s²", group: "Motion", description: "Second derivative of range" },
  { name: "sunLatDeg", unit: "deg", group: "Lighting", description: "Sub-solar latitude" },
  { name: "sunLonDeg", unit: "deg", group: "Lighting", description: "Sub-solar longitude" },
  { name: "sunElevationDeg", unit: "deg", group: "Lighting", description: "Sun elevation at the point" },
  { name: "isDaylight", unit: "0/1", group: "Lighting", description: "1 when the Sun is above the point's horizon" },
  { name: "phaseAngleDeg", unit: "deg", group: "Lighting", description: "Sun–point–satellite angle (0 = Sun behind the satellite)" },
  { name: "glintAngleDeg", unit: "deg", group: "Lighting", description: "Angle from the specular (mirror) reflection of the Sun (0 = glint)" },
  { name: "sunLosDeg", unit: "deg", group: "Lighting", description: "Angle between the line of sight and the Sun, seen from the satellite" },
  { name: "sunBoresightDeg", unit: "deg", group: "Lighting", description: "Angle between the boresight and the Sun" },
  { name: "satIllumination", unit: "0–1", group: "Lighting", description: "Fraction of the solar disc visible from the satellite (0 = umbra)" },
  { name: "targetIllumination", unit: "0–1", group: "Lighting", description: "Fraction of the solar disc visible from the point" },
  { name: "moonElevationDeg", unit: "deg", group: "Lighting", description: "Moon elevation at the point" },
  { name: "moonIllumination", unit: "0–1", group: "Lighting", description: "Illuminated fraction of the Moon's disc" },
  { name: "moonLosDeg", unit: "deg", group: "Lighting", description: "Angle between the line of sight and the Moon, seen from the satellite" },
  { name: "magneticFieldNT", unit: "nT", group: "Environment", description: "Dipole geomagnetic field intensity at the point" },
  { name: "atmDensityKgM3", unit: "kg/m³", group: "Environment", description: "Harris–Priester density at the satellite" },
  { name: "gsdM", unit: "m", group: "Payload", description: "Ground sample distance from this sensor's GSD optics settings (NaN if unset)" },
  { name: "gainDbi", unit: "dBi", group: "Payload", description: "RF gain toward the point (pattern lookup, else Rx gain; NaN without RF settings)" },
  { name: "fsplDb", unit: "dB", group: "Payload", description: "Free-space path loss at the RF frequency (NaN without RF settings)" },
  { name: "localSolarTimeH", unit: "h", group: "Time", description: "Local apparent solar time at the point" },
  { name: "utcHour", unit: "h", group: "Time", description: "UTC hour of day" },
  { name: "dayOfYear", unit: "day", group: "Time", description: "UTC day of year (1 = 1 January)" },
];

export const SENSOR_EXPRESSION_VARIABLE_NAMES: readonly string[] = SENSOR_EXPRESSION_VARIABLES.map(variable => variable.name);
const slot = new Map(SENSOR_EXPRESSION_VARIABLE_NAMES.map((name, index) => [name, index]));
const VARIABLE_COUNT = SENSOR_EXPRESSION_VARIABLE_NAMES.length;

export interface SensorBasisVectors { readonly x: Vector3; readonly y: Vector3; readonly z: Vector3 }

// A point the sensor looks at. Positions are geocentric; velocity is inertial.
export interface SensorExpressionTarget {
  readonly positionEciM: Vector3;
  readonly velocityEciMps: Vector3;
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly heightM: number;
}

const compiled = new Map<string, CompiledExpression>();
const maximumCached = 64;

// Compiles (and caches) an expression against the sensor variable set. Throws
// ExpressionError with a line/column for syntax errors and unknown names.
export function compileSensorExpression(source: string): CompiledExpression {
  const hit = compiled.get(source);
  if (hit) return hit;
  const expression = compileExpression(source, SENSOR_EXPRESSION_VARIABLE_NAMES);
  if (compiled.size >= maximumCached) compiled.delete(compiled.keys().next().value!);
  compiled.set(source, expression);
  return expression;
}

export function maxHalfAngleRad(geometry: SensorGeometry): number {
  if (geometry.shape === "rectangular") return Math.atan(Math.hypot(Math.tan(geometry.alongTrackHalfAngleRad), Math.tan(geometry.crossTrackHalfAngleRad)));
  if (geometry.shape === "axeBlade") return Math.max(geometry.halfAngleRad, geometry.bladeAngleRad / 2);
  return geometry.halfAngleRad;
}

export function gsdAngularResolutionRad(gsd: SensorGsdAdvanced): number {
  if (gsd.usePixelParams) {
    if (!(gsd.focalLengthMm > 0) || !(gsd.pixelCountX > 0) || !(gsd.sensorWidthMm > 0)) return Infinity;
    return gsd.sensorWidthMm / gsd.pixelCountX / gsd.focalLengthMm;
  }
  if (!(gsd.wavelengthNm > 0) || !(gsd.mirrorDiameterMm > 0)) return Infinity;
  return (1.22 * gsd.wavelengthNm * 1e-9) / (gsd.mirrorDiameterMm / 1000);
}

export function groundSampleDistanceM(rangeM: number, elevationRad: number, angularResolutionRad: number): number {
  const sine = Math.sin(elevationRad);
  if (!(rangeM > 0) || !(sine > 1e-9) || !Number.isFinite(angularResolutionRad)) return Infinity;
  const cross = rangeM * angularResolutionRad;
  return Math.sqrt(cross * (cross / sine));
}

export function dipoleFieldMagnitudeNt(latitudeRad: number, longitudeRad: number): number {
  const poleLat = 80.65 * DEG_TO_RAD;
  const poleLon = -72.68 * DEG_TO_RAD;
  const sinMagLat = Math.cos(latitudeRad) * Math.cos(poleLat) * Math.cos(longitudeRad - poleLon) + Math.sin(latitudeRad) * Math.sin(poleLat);
  return 30000 * Math.sqrt(1 + 3 * sinMagLat * sinMagLat);
}

const clampUnit = (value: number): number => Math.max(-1, Math.min(1, value));
const angleDeg = (first: Vector3, second: Vector3): number => Math.acos(clampUnit(dot(first, second) / (magnitude(first) * magnitude(second)))) / DEG_TO_RAD;

// Per-time quantities shared by every point of a footprint grid.
let epochCache: { readonly timeUnixS: number; readonly sunM: Vector3; readonly moonM: Vector3; readonly subsolarLatDeg: number; readonly subsolarLonDeg: number; readonly moonIllumination: number; readonly utcHour: number; readonly dayOfYear: number } | null = null;
function epochContext(timeUnixS: number): NonNullable<typeof epochCache> {
  if (epochCache?.timeUnixS === timeUnixS) return epochCache;
  const sunM = sunPositionEciM(timeUnixS);
  const moonM = moonPositionEciM(timeUnixS);
  const subsolar = subsolarPoint(timeUnixS);
  // Phase angle at the Moon between the Sun and the Earth; illuminated fraction (1 + cos i) / 2.
  const phase = Math.acos(clampUnit(dot(subtract(sunM, moonM), scale(moonM, -1)) / (magnitude(subtract(sunM, moonM)) * magnitude(moonM))));
  const date = new Date(timeUnixS * 1000);
  const utcHour = date.getUTCHours() + date.getUTCMinutes() / 60 + (date.getUTCSeconds() + date.getUTCMilliseconds() / 1000) / 3600;
  const dayOfYear = Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  epochCache = { timeUnixS, sunM, moonM, subsolarLatDeg: subsolar.latitudeRad / DEG_TO_RAD, subsolarLonDeg: subsolar.longitudeRad / DEG_TO_RAD, moonIllumination: (1 + Math.cos(phase)) / 2, utcHour, dayOfYear };
  return epochCache;
}

// Geodetic "up" at a latitude/longitude, rotated into ECI at the given time.
export function geodeticUpEci(latitudeRad: number, longitudeRad: number, timeUnixS: number): Vector3 {
  const cosLat = Math.cos(latitudeRad);
  return ecefVectorToEci([cosLat * Math.cos(longitudeRad), cosLat * Math.sin(longitudeRad), Math.sin(latitudeRad)], timeUnixS);
}

// Fills `out` (or a new array) with every variable in SENSOR_EXPRESSION_VARIABLE_NAMES order.
/**
 * Every variable for one target point. With `needs`, only those variables are certain to be
 * filled (the costlier ones are skipped when not needed); the rest of `out` is left as it was.
 */
export function sensorExpressionValues(sensor: Sensor, stateECI: CartesianState<"ECI">, basis: SensorBasisVectors, target: SensorExpressionTarget, out = new Float64Array(VARIABLE_COUNT), needs?: ReadonlySet<string>): Float64Array {
  const set = (name: string, value: number): void => { out[slot.get(name)!] = value; };
  const wants = (name: string): boolean => !needs || needs.has(name);
  const timeUnixS = stateECI.timeUnixS;
  const epoch = epochContext(timeUnixS);
  const satR = stateECI.positionM;
  const satRadius = magnitude(satR);
  const up = scale(satR, 1 / satRadius);
  const horizontal = subtract(stateECI.velocityMps, scale(up, dot(stateECI.velocityMps, up)));
  const forward = scale(horizontal, 1 / magnitude(horizontal));
  const right = cross(forward, up);
  const lineOfSight = subtract(target.positionEciM, satR);
  const range = magnitude(lineOfSight);
  const losUnit = scale(lineOfSight, 1 / range);
  const targetUp = geodeticUpEci(target.latitudeRad, target.longitudeRad, timeUnixS);
  const elevationDeg = Math.asin(clampUnit(-dot(losUnit, targetUp))) / DEG_TO_RAD;
  const offNadirDeg = Math.acos(clampUnit(-dot(losUnit, up))) / DEG_TO_RAD;
  const earthAngularRadiusDeg = Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / satRadius)) / DEG_TO_RAD;
  const localX = dot(lineOfSight, right) / 1000;
  const localZ = dot(lineOfSight, forward) / 1000;

  set("rangeKm", range / 1000);
  set("rangeM", range);
  set("elevationDeg", elevationDeg);
  set("incidenceDeg", 90 - elevationDeg);
  set("offNadirDeg", offNadirDeg);
  set("lookAngleDeg", offNadirDeg);
  set("limbClearanceDeg", offNadirDeg - earthAngularRadiusDeg);
  set("azimuthDeg", Math.atan2(localX, localZ) / DEG_TO_RAD);
  set("latDeg", target.latitudeRad / DEG_TO_RAD);
  set("lonDeg", target.longitudeRad / DEG_TO_RAD);
  set("targetAltKm", target.heightM / 1000);
  set("satAltKm", (satRadius - WGS84_SEMI_MAJOR_AXIS_M) / 1000);
  set("localX", localX);
  set("localY", dot(lineOfSight, up) / 1000);
  set("localZ", localZ);

  const bx = dot(losUnit, basis.x);
  const by = dot(losUnit, basis.y);
  const bz = dot(losUnit, basis.z);
  set("offBoresightDeg", Math.acos(clampUnit(bz)) / DEG_TO_RAD);
  set("boresightAzDeg", Math.atan2(by, bx) / DEG_TO_RAD);
  set("fovXDeg", Math.atan2(bx, bz) / DEG_TO_RAD);
  set("fovYDeg", Math.atan2(by, bz) / DEG_TO_RAD);
  set("fovHalfAngleDeg", maxHalfAngleRad(sensor.geometry) / DEG_TO_RAD);

  const relativePosition = scale(lineOfSight, -1);
  const relativeVelocity = subtract(stateECI.velocityMps, target.velocityEciMps);
  const rangeRateMps = dot(relativeVelocity, relativePosition) / range;
  const speedSquared = dot(relativeVelocity, relativeVelocity);
  const transverseVelocityMps = Math.sqrt(Math.max(0, speedSquared - rangeRateMps * rangeRateMps));
  const transverse = subtract(relativeVelocity, scale(relativePosition, rangeRateMps / range));
  const satAcceleration = scale(satR, -EARTH_MU_M3_S2 / satRadius ** 3);
  // The target is treated as Earth-fixed for acceleration (centripetal term only).
  const omega = earthAngularVelocityRadS(timeUnixS);
  const g = target.positionEciM;
  const groundAcceleration: Vector3 = [-omega * omega * g[0], -omega * omega * g[1], 0];
  set("rangeRateMps", rangeRateMps);
  set("closingVelocityMps", -rangeRateMps);
  set("transverseVelocityMps", transverseVelocityMps);
  set("angularRateDegSec", transverseVelocityMps / range / DEG_TO_RAD);
  set("crossTrackVelocityMps", Math.abs(dot(transverse, right)));
  set("radialAccelMps2", (speedSquared + dot(relativePosition, subtract(satAcceleration, groundAcceleration)) - rangeRateMps * rangeRateMps) / range);

  const targetToSun = subtract(epoch.sunM, target.positionEciM);
  const targetToSat = relativePosition;
  const sunElevationDeg = Math.asin(clampUnit(dot(targetToSun, targetUp) / magnitude(targetToSun))) / DEG_TO_RAD;
  const sunUnit = scale(targetToSun, 1 / magnitude(targetToSun));
  const mirror = subtract(scale(targetUp, 2 * dot(sunUnit, targetUp)), sunUnit);
  const satToSun = subtract(epoch.sunM, satR);
  // Within 10 km of the ellipsoid the conical shadow model is ill-posed (the point sits on
  // the occulting body), so ground points use the Sun's elevation with its ~0.27° disc.
  const sunDiscDeg = 0.267;
  const targetIllumination = target.heightM < 10_000
    ? Math.max(0, Math.min(1, (sunElevationDeg + sunDiscDeg) / (2 * sunDiscDeg)))
    : wants("targetIllumination") ? solarIlluminationFraction(target.positionEciM, epoch.sunM) : NaN;
  const targetToMoon = subtract(epoch.moonM, target.positionEciM);
  set("sunLatDeg", epoch.subsolarLatDeg);
  set("sunLonDeg", epoch.subsolarLonDeg);
  set("sunElevationDeg", sunElevationDeg);
  set("isDaylight", sunElevationDeg > 0 ? 1 : 0);
  if (wants("phaseAngleDeg")) set("phaseAngleDeg", angleDeg(targetToSun, targetToSat));
  if (wants("glintAngleDeg")) set("glintAngleDeg", angleDeg(mirror, targetToSat));
  if (wants("sunLosDeg")) set("sunLosDeg", angleDeg(lineOfSight, satToSun));
  if (wants("sunBoresightDeg")) set("sunBoresightDeg", angleDeg(basis.z, satToSun));
  if (wants("satIllumination")) set("satIllumination", satelliteContext(stateECI, epoch).illumination);
  set("targetIllumination", targetIllumination);
  if (wants("moonElevationDeg")) set("moonElevationDeg", Math.asin(clampUnit(dot(targetToMoon, targetUp) / magnitude(targetToMoon))) / DEG_TO_RAD);
  set("moonIllumination", epoch.moonIllumination);
  if (wants("moonLosDeg")) set("moonLosDeg", angleDeg(lineOfSight, subtract(epoch.moonM, satR)));

  if (wants("magneticFieldNT")) set("magneticFieldNT", dipoleFieldMagnitudeNt(target.latitudeRad, target.longitudeRad));
  if (wants("atmDensityKgM3")) set("atmDensityKgM3", satelliteContext(stateECI, epoch).densityKgM3);

  const advanced = sensor.advanced;
  const gsd = advanced ? groundSampleDistanceM(range, elevationDeg * DEG_TO_RAD, gsdAngularResolutionRad(advanced.gsd)) : Infinity;
  set("gsdM", Number.isFinite(gsd) ? gsd : NaN);
  const rf = advanced?.rf;
  const offBoresightDeg = out[slot.get("offBoresightDeg")!]!;
  const boresightAzDeg = out[slot.get("boresightAzDeg")!]!;
  if (wants("gainDbi")) set("gainDbi", !rf ? NaN : rf.gainPattern ? lookupGainPattern(rf.gainPattern, (boresightAzDeg + 360) % 360, offBoresightDeg) : rf.rxGainDbi);
  set("fsplDb", rf && rf.frequencyMHz > 0 ? 20 * Math.log10(range / 1000) + 20 * Math.log10(rf.frequencyMHz) + 32.45 : NaN);

  set("localSolarTimeH", (((12 + (target.longitudeRad / DEG_TO_RAD - epoch.subsolarLonDeg) / 15) % 24) + 24) % 24);
  set("utcHour", epoch.utcHour);
  set("dayOfYear", epoch.dayOfYear);
  return out;
}

// Per-satellite quantities (the same at every point of a footprint): kept for the last state.
let satelliteCache: { readonly state: CartesianState<"ECI">; readonly illumination: number; readonly densityKgM3: number } | null = null;
function satelliteContext(stateECI: CartesianState<"ECI">, epoch: ReturnType<typeof epochContext>): NonNullable<typeof satelliteCache> {
  if (satelliteCache?.state === stateECI) return satelliteCache;
  const satR = stateECI.positionM;
  const satRadius = magnitude(satR);
  satelliteCache = {
    state: stateECI,
    illumination: solarIlluminationFractionEarthMoon(satR, epoch.sunM, epoch.moonM),
    densityKgM3: harrisPriesterDensity(satRadius - WGS84_SEMI_MAJOR_AXIS_M, scale(satR, 1 / satRadius), scale(epoch.sunM, 1 / magnitude(epoch.sunM)), 4),
  };
  return satelliteCache;
}

const scratch = new Float64Array(VARIABLE_COUNT);

// Evaluates a compiled sensor expression for one target point.
const usedVariables = new WeakMap<CompiledExpression, ReadonlySet<string>>();
export function evaluateSensorExpression(expression: CompiledExpression, sensor: Sensor, stateECI: CartesianState<"ECI">, basis: SensorBasisVectors, target: SensorExpressionTarget): number {
  let needs = usedVariables.get(expression);
  if (!needs) usedVariables.set(expression, needs = new Set(expression.variables));
  return expression.evaluate(sensorExpressionValues(sensor, stateECI, basis, target, scratch, needs));
}

// Starter expressions offered in the sensor panel, with a sensible colour-scale range.
export const SENSOR_EXPRESSION_EXAMPLES: Readonly<Record<string, { readonly label: string; readonly source: string; readonly minValue: number; readonly maxValue: number }>> = {
  solar: { label: "Solar lighting quality", source: "// 1 = high Sun, near nadir; 0 = night\nisDaylight * sind(max(0, sunElevationDeg)) * cosd(offNadirDeg)", minValue: 0, maxValue: 1 },
  magnetic: { label: "Geomagnetic intensity", source: "// µT, weighted by nadir quality\nmagneticFieldNT / 1000 * cosd(offNadirDeg)", minValue: 20, maxValue: 60 },
  radialVelocity: { label: "Range rate", source: "rangeRateMps", minValue: -7000, maxValue: 7000 },
  angularRate: { label: "Angular rate", source: "angularRateDegSec", minValue: 0, maxValue: 2 },
  glint: { label: "Sun-glint avoidance", source: "// 1 outside 20° of the specular point\nsmoothstep(10, 20, glintAngleDeg)", minValue: 0, maxValue: 1 },
  incidenceWindow: { label: "SAR incidence window", source: "// 1 between 20° and 45° incidence\nbetween(incidenceDeg, 20, 45)", minValue: 0, maxValue: 1 },
};
