import { DEG_TO_RAD, EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { observeGroundStation } from "../environment/observation.ts";
import { COLOR_SCALES, type RgbColor } from "../network/rf.ts";
import { sensorBasis, sensorCoversTarget, type SensorTargetResolver } from "./sensors.ts";

type SensorBasis = ReturnType<typeof sensorBasis>;
import { sampleGridField, type GridFieldMesh } from "./footprint-grid.ts";
import { sunDirectionEcef, sunPositionEciM, subsolarPoint } from "../environment/sun.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";
import { compileSensorExpression, evaluateSensorExpression, SENSOR_EXPRESSION_VARIABLE_NAMES } from "./sensor-expression.ts";
import { moonSurface } from "../frames/body-surface.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import { MOON_ROTATION_RATE_RAD_S, moonPoleEci } from "../environment/moon-orientation.ts";
import type { CartesianState, CentralBody, Sensor, SensorCustomAdvanced, SensorGeometry, SensorGsdAdvanced, Vector3 } from "../types.ts";

export interface FootprintFieldPoint {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly value: number;
}

export interface FootprintField {
  /** Grid nodes inside the footprint (the statistics come from these). */
  readonly points: readonly FootprintFieldPoint[];
  /** The field meshed up to the footprint's true edge, for drawing. */
  readonly mesh?: GridFieldMesh<number>;
  readonly minValue: number;
  readonly maxValue: number;
  /**
   * The body the latitudes and longitudes are on: "moon" (selenographic, Moon-fixed) for a
   * sensor on a satellite orbiting the Moon, Earth (geodetic) otherwise.
   */
  readonly body?: CentralBody;
}

/** The body a sensor's footprint fields are sampled on: the Moon for a sensor tagged lunar by mountedSensors. */
export function footprintBody(sensor: Sensor): CentralBody {
  return sensor.referenceBody === "moon" ? "moon" : "earth";
}

export interface FootprintSample {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  /** The ground point in the body-fixed frame: ECEF on the Earth, Moon-fixed on the Moon. */
  readonly groundEcefM: Vector3;
  readonly groundEci: CartesianState<"ECI">;
  readonly elevationRad: number;
  readonly rangeM: number;
}

function maxHalfAngleRad(geometry: SensorGeometry): number {
  if (geometry.shape === "rectangular") return Math.atan(Math.hypot(Math.tan(geometry.alongTrackHalfAngleRad), Math.tan(geometry.crossTrackHalfAngleRad)));
  if (geometry.shape === "axeBlade") return Math.max(geometry.halfAngleRad, geometry.bladeAngleRad / 2);
  return geometry.halfAngleRad;
}

/**
 * `knownBasis`, when given, is sensorBasis(sensor, stateECI, resolveTarget) worked out by the
 * caller, so the sampling needs no target resolver (a worker has no mission to resolve from).
 */
export function sampleSensorFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, resolutionDeg: number, valueAt: (sample: FootprintSample) => number, resolveTarget?: SensorTargetResolver, knownBasis?: SensorBasis): FootprintField {
  if (footprintBody(sensor) === "moon") return sampleLunarFootprint(sensor, stateECI, resolutionDeg, valueAt, resolveTarget, knownBasis);
  const satEcefM = eciToEcef(stateECI).positionM;
  const satRadius = magnitude(satEcefM);
  const nadirLatitudeRad = Math.asin(satEcefM[2] / satRadius);
  const nadirLongitudeRad = Math.atan2(satEcefM[1], satEcefM[0]);
  const earthAngularRadius = Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / satRadius));
  const basis = knownBasis ?? sensorBasis(sensor, stateECI, resolveTarget);
  const nadir = scale(stateECI.positionM, -1 / magnitude(stateECI.positionM));
  const boresightOffNadir = Math.acos(Math.max(-1, Math.min(1, dot(basis.z, nadir))));
  const alphaMax = Math.min(maxHalfAngleRad(sensor.geometry) + boresightOffNadir, earthAngularRadius);
  const radiusDeg = (Math.asin(Math.min(1, satRadius * Math.sin(alphaMax) / WGS84_SEMI_MAJOR_AXIS_M)) - alphaMax) / DEG_TO_RAD;
  const step = resolutionDeg > 0 ? resolutionDeg : 0.4;
  const nadirLatDeg = nadirLatitudeRad / DEG_TO_RAD;
  const nadirLonDeg = nadirLongitudeRad / DEG_TO_RAD;
  const latMin = Math.max(-90, nadirLatDeg - radiusDeg);
  const latMax = Math.min(90, nadirLatDeg + radiusDeg);
  // The footprint is widest in longitude at its poleward edge; past a pole it wraps all the way round.
  const polewardDeg = Math.abs(nadirLatDeg) + radiusDeg;
  const lonSpread = polewardDeg >= 89 ? 180 : Math.min(180, radiusDeg / Math.cos(polewardDeg * DEG_TO_RAD));
  const { constraints: _constraints, ...fovSensor } = sensor;
  const satellite = { frame: "ECEF" as const, timeUnixS: stateECI.timeUnixS, positionM: satEcefM, velocityMps: [0, 0, 0] as Vector3 };
  // The grid asks `inside` and then `value` at the same node: the ground point and the look
  // from it are kept from the one to the other rather than worked out twice.
  let lastLat = Number.NaN, lastLon = Number.NaN;
  let lastGround: { groundEcefM: Vector3; groundEci: CartesianState<"ECI">; observation: ReturnType<typeof observeGroundStation> | null } | null = null;
  const ground = (latitudeRad: number, longitudeRad: number) => {
    if (lastGround && latitudeRad === lastLat && longitudeRad === lastLon) return lastGround;
    const groundEcefM = geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
    const groundEci = ecefToEci({ frame: "ECEF", timeUnixS: stateECI.timeUnixS, positionM: groundEcefM, velocityMps: [0, 0, 0] });
    lastLat = latitudeRad; lastLon = longitudeRad;
    return (lastGround = { groundEcefM, groundEci, observation: null });
  };
  const observe = (latitudeRad: number, longitudeRad: number) => {
    const point = ground(latitudeRad, longitudeRad);
    return (point.observation ??= observeGroundStation({ latitudeRad, longitudeRad, heightM: 0, minimumElevationRad: 0 }, satellite));
  };
  const grid = sampleGridField<number>({
    latMinDeg: latMin, latMaxDeg: latMax, lonMinDeg: nadirLonDeg - lonSpread, lonMaxDeg: nadirLonDeg + lonSpread, stepDeg: step,
    inside: (latitudeRad, longitudeRad) => sensorCoversTarget(fovSensor, stateECI, ground(latitudeRad, longitudeRad).groundEci.positionM, resolveTarget, undefined, basis)
      && observe(latitudeRad, longitudeRad).visible,
    value: (latitudeRad, longitudeRad) => {
      const { groundEcefM, groundEci } = ground(latitudeRad, longitudeRad);
      const observation = observe(latitudeRad, longitudeRad);
      const value = valueAt({ latitudeRad, longitudeRad, groundEcefM, groundEci, elevationRad: observation.elevationRad, rangeM: observation.rangeM });
      return Number.isFinite(value) ? value : null;
    },
  });
  const points: FootprintFieldPoint[] = grid.nodes.map(node => ({ latitudeRad: node.latitudeRad, longitudeRad: node.longitudeRad, value: node.value }));
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const point of points) {
    if (point.value < minValue) minValue = point.value;
    if (point.value > maxValue) maxValue = point.value;
  }
  return { points, minValue, maxValue, mesh: grid.mesh };
}

/** The latitude/longitude window around the sub-satellite point that can hold a footprint. */
function footprintWindow(satFixedM: Vector3, bodyRadiusM: number, alphaMaxRad: number, resolutionDeg: number) {
  const satRadius = magnitude(satFixedM);
  const nadirLatDeg = Math.asin(satFixedM[2] / satRadius) / DEG_TO_RAD;
  const nadirLonDeg = Math.atan2(satFixedM[1], satFixedM[0]) / DEG_TO_RAD;
  const radiusDeg = (Math.asin(Math.min(1, satRadius * Math.sin(alphaMaxRad) / bodyRadiusM)) - alphaMaxRad) / DEG_TO_RAD;
  const polewardDeg = Math.abs(nadirLatDeg) + radiusDeg;
  const lonSpread = polewardDeg >= 89 ? 180 : Math.min(180, radiusDeg / Math.cos(polewardDeg * DEG_TO_RAD));
  return {
    latMinDeg: Math.max(-90, nadirLatDeg - radiusDeg), latMaxDeg: Math.min(90, nadirLatDeg + radiusDeg),
    lonMinDeg: nadirLonDeg - lonSpread, lonMaxDeg: nadirLonDeg + lonSpread, stepDeg: resolutionDeg > 0 ? resolutionDeg : 0.4,
  };
}

/**
 * sampleSensorFootprint on the Moon: a selenographic grid on the Moon's mean sphere, the
 * horizon and elevations taken from the sphere's normal.
 */
function sampleLunarFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, resolutionDeg: number, valueAt: (sample: FootprintSample) => number, resolveTarget?: SensorTargetResolver, knownBasis?: SensorBasis): FootprintField {
  const surface = moonSurface(stateECI.timeUnixS);
  const satFixedM = surface.toFixed(stateECI.positionM);
  const satRadius = magnitude(satFixedM);
  const basis = knownBasis ?? sensorBasis(sensor, stateECI, resolveTarget);
  const toCentre = subtract(surface.toEci([0, 0, 0]), stateECI.positionM);
  const nadir = scale(toCentre, 1 / magnitude(toCentre));
  const boresightOffNadir = Math.acos(Math.max(-1, Math.min(1, dot(basis.z, nadir))));
  const alphaMax = Math.min(maxHalfAngleRad(sensor.geometry) + boresightOffNadir, Math.asin(Math.min(1, MOON_RADIUS_M / satRadius)));
  const { constraints: _constraints, ...fovSensor } = sensor;
  const observe = (latitudeRad: number, longitudeRad: number) => {
    const groundEcefM = surface.surfacePoint(latitudeRad, longitudeRad, 0);
    const lineOfSight = subtract(satFixedM, groundEcefM);
    const rangeM = magnitude(lineOfSight);
    const elevationRad = Math.asin(Math.max(-1, Math.min(1, dot(surface.up(latitudeRad, longitudeRad), lineOfSight) / rangeM)));
    return { groundEcefM, rangeM, elevationRad };
  };
  const grid = sampleGridField<number>({
    ...footprintWindow(satFixedM, MOON_RADIUS_M, alphaMax, resolutionDeg),
    inside: (latitudeRad, longitudeRad) => {
      const { groundEcefM, elevationRad } = observe(latitudeRad, longitudeRad);
      return elevationRad >= 0 && sensorCoversTarget(fovSensor, stateECI, surface.toEci(groundEcefM), resolveTarget, undefined, basis);
    },
    value: (latitudeRad, longitudeRad) => {
      const { groundEcefM, rangeM, elevationRad } = observe(latitudeRad, longitudeRad);
      const value = valueAt({ latitudeRad, longitudeRad, groundEcefM, groundEci: surface.fixedPointEci(groundEcefM), elevationRad, rangeM });
      return Number.isFinite(value) ? value : null;
    },
  });
  const points: FootprintFieldPoint[] = grid.nodes.map(node => ({ latitudeRad: node.latitudeRad, longitudeRad: node.longitudeRad, value: node.value }));
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const point of points) {
    if (point.value < minValue) minValue = point.value;
    if (point.value > maxValue) maxValue = point.value;
  }
  return { points, minValue, maxValue, mesh: grid.mesh, body: "moon" };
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

export function computeGsdFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, gsd: SensorGsdAdvanced, resolveTarget?: SensorTargetResolver, knownBasis?: SensorBasis): FootprintField {
  const theta = gsdAngularResolutionRad(gsd);
  return sampleSensorFootprint(sensor, stateECI, gsd.resolutionDeg, sample => groundSampleDistanceM(sample.rangeM, sample.elevationRad, theta), resolveTarget, knownBasis);
}

export const FOOTPRINT_EXPRESSION_VARIABLES = [
  "rangeKm", "rangeM", "elevationDeg", "offNadirDeg", "offBoresightDeg", "azimuthDeg", "latDeg", "lonDeg", "satAltKm", "lookAngleDeg",
  "localX", "localY", "localZ", "rangeRateMps", "closingVelocityMps", "transverseVelocityMps", "angularRateDegSec",
  "crossTrackVelocityMps", "radialAccelMps2", "sunLatDeg", "sunLonDeg", "sunElevationDeg", "isDaylight", "magneticFieldNT", "sensor",
] as const;

export type FootprintExpressionVariables = { readonly [K in (typeof FOOTPRINT_EXPRESSION_VARIABLES)[number]]: K extends "sensor" ? Sensor : number };

// Safe replacement for the old `new Function` compiler: parses with the sandboxed
// expression language. Unknown names and syntax errors now throw at compile time.
export function compileFootprintExpression(expression: string): (vars: FootprintExpressionVariables) => number {
  if (!expression.trim()) throw new RangeError("Custom contour expression is empty");
  const compiled = compileSensorExpression(expression);
  return vars => compiled.evaluate(SENSOR_EXPRESSION_VARIABLE_NAMES.map(name => { const value = (vars as unknown as Record<string, unknown>)[name]; return typeof value === "number" ? value : NaN; }));
}

export function dipoleFieldMagnitudeNt(latitudeRad: number, longitudeRad: number): number {
  const poleLat = 80.65 * DEG_TO_RAD;
  const poleLon = -72.68 * DEG_TO_RAD;
  const sinMagLat = Math.cos(latitudeRad) * Math.cos(poleLat) * Math.cos(longitudeRad - poleLon) + Math.sin(latitudeRad) * Math.sin(poleLat);
  return 30000 * Math.sqrt(1 + 3 * sinMagLat * sinMagLat);
}

export function footprintExpressionVariables(sensor: Sensor, stateECI: CartesianState<"ECI">, sample: FootprintSample, resolveTarget?: SensorTargetResolver): FootprintExpressionVariables {
  if (footprintBody(sensor) === "moon") return lunarExpressionVariables(sensor, stateECI, sample, resolveTarget);
  const satR = stateECI.positionM;
  const satRadius = magnitude(satR);
  const up = scale(satR, 1 / satRadius);
  const horizontal = subtract(stateECI.velocityMps, scale(up, dot(stateECI.velocityMps, up)));
  const forward = scale(horizontal, 1 / magnitude(horizontal));
  const right = cross(forward, up);
  const lineOfSight = subtract(sample.groundEci.positionM, satR);
  const range = magnitude(lineOfSight);
  const localX = dot(lineOfSight, right) / 1000;
  const localY = dot(lineOfSight, up) / 1000;
  const localZ = dot(lineOfSight, forward) / 1000;
  const offNadirDeg = Math.acos(Math.max(-1, Math.min(1, -dot(lineOfSight, up) / range))) / DEG_TO_RAD;
  const boresight = sensorBasis(sensor, stateECI, resolveTarget).z;
  const offBoresightDeg = Math.acos(Math.max(-1, Math.min(1, dot(lineOfSight, boresight) / range))) / DEG_TO_RAD;

  const relativePosition = scale(lineOfSight, -1);
  const relativeVelocity = subtract(stateECI.velocityMps, sample.groundEci.velocityMps);
  const rangeRateMps = dot(relativeVelocity, relativePosition) / range;
  const speedSquared = dot(relativeVelocity, relativeVelocity);
  const transverseVelocityMps = Math.sqrt(Math.max(0, speedSquared - rangeRateMps * rangeRateMps));
  const transverse = subtract(relativeVelocity, scale(relativePosition, rangeRateMps / range));
  const satAcceleration = scale(satR, -EARTH_MU_M3_S2 / satRadius ** 3);
  const g = sample.groundEci.positionM;
  const omegaSquared = EARTH_ROTATION_RAD_S * EARTH_ROTATION_RAD_S;
  const groundAcceleration: Vector3 = [-omegaSquared * g[0], -omegaSquared * g[1], 0];
  const radialAccelMps2 = (speedSquared + dot(relativePosition, subtract(satAcceleration, groundAcceleration)) - rangeRateMps * rangeRateMps) / range;

  const subsolar = subsolarPoint(stateECI.timeUnixS);
  const groundNormal: Vector3 = [Math.cos(sample.latitudeRad) * Math.cos(sample.longitudeRad), Math.cos(sample.latitudeRad) * Math.sin(sample.longitudeRad), Math.sin(sample.latitudeRad)];
  const sunElevationDeg = Math.asin(Math.max(-1, Math.min(1, dot(groundNormal, sunDirectionEcef(stateECI.timeUnixS))))) / DEG_TO_RAD;

  return {
    rangeKm: range / 1000,
    rangeM: range,
    elevationDeg: sample.elevationRad / DEG_TO_RAD,
    offNadirDeg,
    offBoresightDeg,
    lookAngleDeg: offNadirDeg,
    azimuthDeg: Math.atan2(localX, localZ) / DEG_TO_RAD,
    latDeg: sample.latitudeRad / DEG_TO_RAD,
    lonDeg: sample.longitudeRad / DEG_TO_RAD,
    satAltKm: (satRadius - WGS84_SEMI_MAJOR_AXIS_M) / 1000,
    localX,
    localY,
    localZ,
    rangeRateMps,
    closingVelocityMps: -rangeRateMps,
    transverseVelocityMps,
    angularRateDegSec: transverseVelocityMps / range / DEG_TO_RAD,
    crossTrackVelocityMps: Math.abs(dot(transverse, right)),
    radialAccelMps2,
    sunLatDeg: subsolar.latitudeRad / DEG_TO_RAD,
    sunLonDeg: subsolar.longitudeRad / DEG_TO_RAD,
    sunElevationDeg,
    isDaylight: sunElevationDeg > 0 ? 1 : 0,
    magneticFieldNT: dipoleFieldMagnitudeNt(sample.latitudeRad, sample.longitudeRad),
    sensor,
  };
}

// footprintExpressionVariables about the Moon: heights, look angles and dynamics relative to the
// Moon's centre, its spin for the ground's motion, sun elevation from the Moon's surface normal.
// The Moon has no global magnetic field, so magneticFieldNT is 0.
function lunarExpressionVariables(sensor: Sensor, stateECI: CartesianState<"ECI">, sample: FootprintSample, resolveTarget?: SensorTargetResolver): FootprintExpressionVariables {
  const moon = moonStateEci(stateECI.timeUnixS);
  const satR = subtract(stateECI.positionM, moon.positionM);
  const satV = subtract(stateECI.velocityMps, moon.velocityMps);
  const groundR = subtract(sample.groundEci.positionM, moon.positionM);
  const groundV = subtract(sample.groundEci.velocityMps, moon.velocityMps);
  const satRadius = magnitude(satR);
  const up = scale(satR, 1 / satRadius);
  const horizontal = subtract(satV, scale(up, dot(satV, up)));
  const forward = scale(horizontal, 1 / magnitude(horizontal));
  const right = cross(forward, up);
  const lineOfSight = subtract(groundR, satR);
  const range = magnitude(lineOfSight);
  const localX = dot(lineOfSight, right) / 1000;
  const localY = dot(lineOfSight, up) / 1000;
  const localZ = dot(lineOfSight, forward) / 1000;
  const offNadirDeg = Math.acos(Math.max(-1, Math.min(1, -dot(lineOfSight, up) / range))) / DEG_TO_RAD;
  const boresight = sensorBasis(sensor, stateECI, resolveTarget).z;
  const offBoresightDeg = Math.acos(Math.max(-1, Math.min(1, dot(lineOfSight, boresight) / range))) / DEG_TO_RAD;
  const relativePosition = scale(lineOfSight, -1);
  const relativeVelocity = subtract(satV, groundV);
  const rangeRateMps = dot(relativeVelocity, relativePosition) / range;
  const speedSquared = dot(relativeVelocity, relativeVelocity);
  const transverseVelocityMps = Math.sqrt(Math.max(0, speedSquared - rangeRateMps * rangeRateMps));
  const transverse = subtract(relativeVelocity, scale(relativePosition, rangeRateMps / range));
  const satAcceleration = scale(satR, -MOON_GM_M3_S2 / satRadius ** 3);
  const spin = scale(moonPoleEci(stateECI.timeUnixS), MOON_ROTATION_RATE_RAD_S);
  const groundAcceleration = cross(spin, cross(spin, groundR));
  const radialAccelMps2 = (speedSquared + dot(relativePosition, subtract(satAcceleration, groundAcceleration)) - rangeRateMps * rangeRateMps) / range;
  const sunM = sunPositionEciM(stateECI.timeUnixS);
  const normal = scale(groundR, 1 / magnitude(groundR));
  const toSun = subtract(sunM, sample.groundEci.positionM);
  const sunElevationDeg = Math.asin(Math.max(-1, Math.min(1, dot(normal, toSun) / magnitude(toSun)))) / DEG_TO_RAD;
  // The subsolar point on the Moon, in selenographic coordinates.
  const sunFixed = moonSurface(stateECI.timeUnixS).toFixed(sunM);
  const sunDistance = magnitude(sunFixed);
  return {
    rangeKm: range / 1000,
    rangeM: range,
    elevationDeg: sample.elevationRad / DEG_TO_RAD,
    offNadirDeg,
    offBoresightDeg,
    lookAngleDeg: offNadirDeg,
    azimuthDeg: Math.atan2(localX, localZ) / DEG_TO_RAD,
    latDeg: sample.latitudeRad / DEG_TO_RAD,
    lonDeg: sample.longitudeRad / DEG_TO_RAD,
    satAltKm: (satRadius - MOON_RADIUS_M) / 1000,
    localX,
    localY,
    localZ,
    rangeRateMps,
    closingVelocityMps: -rangeRateMps,
    transverseVelocityMps,
    angularRateDegSec: transverseVelocityMps / range / DEG_TO_RAD,
    crossTrackVelocityMps: Math.abs(dot(transverse, right)),
    radialAccelMps2,
    sunLatDeg: Math.asin(sunFixed[2] / sunDistance) / DEG_TO_RAD,
    sunLonDeg: Math.atan2(sunFixed[1], sunFixed[0]) / DEG_TO_RAD,
    sunElevationDeg,
    isDaylight: sunElevationDeg > 0 ? 1 : 0,
    magneticFieldNT: 0,
    sensor,
  };
}

export function computeCustomFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, custom: SensorCustomAdvanced, resolveTarget?: SensorTargetResolver, knownBasis?: SensorBasis): FootprintField {
  if (!custom.expression.trim()) throw new RangeError("Custom contour expression is empty");
  const compiled = compileSensorExpression(custom.expression);
  const basis = knownBasis ?? sensorBasis(sensor, stateECI, resolveTarget);
  return sampleSensorFootprint(sensor, stateECI, custom.resolutionDeg, sample => evaluateSensorExpression(compiled, sensor, stateECI, basis, {
    positionEciM: sample.groundEci.positionM, velocityEciMps: sample.groundEci.velocityMps, latitudeRad: sample.latitudeRad, longitudeRad: sample.longitudeRad, heightM: 0,
  }), resolveTarget, basis);
}

export function quantizeUnit(t: number, steps: number): number {
  if (!(steps >= 1)) return t;
  const index = Math.min(steps - 1, Math.floor(t * steps));
  return (index + 0.5) / steps;
}

export function scalarToColor(value: number, minValue: number, maxValue: number, scaleName: string, steps = 0, logarithmic = false): RgbColor {
  if (!Number.isFinite(value) || (logarithmic && value <= 0)) return { r: 0.3, g: 0.3, b: 0.3 };
  const map = (v: number): number => logarithmic ? Math.log10(Math.max(v, 1e-12)) : v;
  const low = map(minValue);
  const span = Math.max(map(maxValue) - low, 1e-6);
  const t = Math.min(Math.max((map(value) - low) / span, 0), 1);
  return (COLOR_SCALES[scaleName] ?? COLOR_SCALES.rdylgn!)(quantizeUnit(t, steps));
}
