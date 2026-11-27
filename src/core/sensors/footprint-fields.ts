import { DEG_TO_RAD, EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { ecefToEci, eciToEcef } from "../frames/frames.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { observeGroundStation } from "../environment/observation.ts";
import { COLOR_SCALES, type RgbColor } from "../network/rf.ts";
import { sensorBasis, sensorCoversTarget, type SensorTargetResolver } from "./sensors.ts";
import { sampleGridField, type GridFieldMesh } from "./footprint-grid.ts";
import { sunDirectionEcef, subsolarPoint } from "../environment/sun.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";
import { compileSensorExpression, evaluateSensorExpression, SENSOR_EXPRESSION_VARIABLE_NAMES } from "./sensor-expression.ts";
import type { CartesianState, Sensor, SensorCustomAdvanced, SensorGeometry, SensorGsdAdvanced, Vector3 } from "../types.ts";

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
}

export interface FootprintSample {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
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

export function sampleSensorFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, resolutionDeg: number, valueAt: (sample: FootprintSample) => number, resolveTarget?: SensorTargetResolver): FootprintField {
  const satEcefM = eciToEcef(stateECI).positionM;
  const satRadius = magnitude(satEcefM);
  const nadirLatitudeRad = Math.asin(satEcefM[2] / satRadius);
  const nadirLongitudeRad = Math.atan2(satEcefM[1], satEcefM[0]);
  const earthAngularRadius = Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / satRadius));
  const basis = sensorBasis(sensor, stateECI, resolveTarget);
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
  const ground = (latitudeRad: number, longitudeRad: number) => {
    const groundEcefM = geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
    const groundEci = ecefToEci({ frame: "ECEF", timeUnixS: stateECI.timeUnixS, positionM: groundEcefM, velocityMps: [0, 0, 0] });
    return { groundEcefM, groundEci };
  };
  const grid = sampleGridField<number>({
    latMinDeg: latMin, latMaxDeg: latMax, lonMinDeg: nadirLonDeg - lonSpread, lonMaxDeg: nadirLonDeg + lonSpread, stepDeg: step,
    inside: (latitudeRad, longitudeRad) => sensorCoversTarget(fovSensor, stateECI, ground(latitudeRad, longitudeRad).groundEci.positionM, resolveTarget)
      && observeGroundStation({ latitudeRad, longitudeRad, heightM: 0, minimumElevationRad: 0 }, satellite).visible,
    value: (latitudeRad, longitudeRad) => {
      const { groundEcefM, groundEci } = ground(latitudeRad, longitudeRad);
      const observation = observeGroundStation({ latitudeRad, longitudeRad, heightM: 0, minimumElevationRad: 0 }, satellite);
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

export function computeGsdFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, gsd: SensorGsdAdvanced, resolveTarget?: SensorTargetResolver): FootprintField {
  const theta = gsdAngularResolutionRad(gsd);
  return sampleSensorFootprint(sensor, stateECI, gsd.resolutionDeg, sample => groundSampleDistanceM(sample.rangeM, sample.elevationRad, theta), resolveTarget);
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

export function computeCustomFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, custom: SensorCustomAdvanced, resolveTarget?: SensorTargetResolver): FootprintField {
  if (!custom.expression.trim()) throw new RangeError("Custom contour expression is empty");
  const compiled = compileSensorExpression(custom.expression);
  const basis = sensorBasis(sensor, stateECI, resolveTarget);
  return sampleSensorFootprint(sensor, stateECI, custom.resolutionDeg, sample => evaluateSensorExpression(compiled, sensor, stateECI, basis, {
    positionEciM: sample.groundEci.positionM, velocityEciMps: sample.groundEci.velocityMps, latitudeRad: sample.latitudeRad, longitudeRad: sample.longitudeRad, heightM: 0,
  }), resolveTarget);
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
