import { DEG_TO_RAD, ROTATION_REFERENCE_UNIX_S, TAU } from "../constants.ts";
import { earthRotationAngle as earthRotationAngleCompat, eciVectorToEcef, isSimplifiedFrames, meanOfDateVectorToEci } from "../frames/frames.ts";
import type { GeodeticPosition, Vector3 } from "../types.ts";
import { finite } from "../validation.ts";

const secondsPerDay = 86400;
const meanLongitudeCoefficientDeg = 0.9856474;
const meanAnomalyCoefficientDeg = 0.9856003;
const obliquityCoefficientDeg = 0.0000004;

function normalizeLongitudeRad(longitudeRad: number): number {
  const wrapped = ((longitudeRad + Math.PI) % TAU + TAU) % TAU - Math.PI;
  return wrapped === -Math.PI ? Math.PI : wrapped;
}

export function sunDirectionEci(timeUnixS: number): Vector3 {
  finite(timeUnixS, "timeUnixS");
  const days = (timeUnixS - ROTATION_REFERENCE_UNIX_S) / secondsPerDay;
  const meanLongitudeRad = (280.460 + meanLongitudeCoefficientDeg * days) * DEG_TO_RAD;
  const meanAnomalyRad = (357.528 + meanAnomalyCoefficientDeg * days) * DEG_TO_RAD;
  const eclipticLongitudeRad = meanLongitudeRad + (1.915 * Math.sin(meanAnomalyRad) + 0.020 * Math.sin(2 * meanAnomalyRad)) * DEG_TO_RAD;
  const obliquityRad = (23.439 - obliquityCoefficientDeg * days) * DEG_TO_RAD;
  const direction: Vector3 = [
    Math.cos(eclipticLongitudeRad),
    Math.cos(obliquityRad) * Math.sin(eclipticLongitudeRad),
    Math.sin(obliquityRad) * Math.sin(eclipticLongitudeRad),
  ];
  // The series is referred to the mean equator and equinox of date.
  return meanOfDateVectorToEci(direction, timeUnixS);
}

export const ASTRONOMICAL_UNIT_M = 149597870700;

/**
 * Geocentric Sun position (m) in the core ECI frame from the same low-precision
 * series as sunDirectionEci, with distance from the mean-anomaly expansion
 * R = 1.00014 − 0.01671 cos g − 0.00014 cos 2g AU. Adequate for third-body and
 * radiation-pressure forces, not for precise solar geometry.
 */
export function sunPositionEciM(timeUnixS: number): Vector3 {
  const direction = sunDirectionEci(timeUnixS);
  const days = (timeUnixS - ROTATION_REFERENCE_UNIX_S) / secondsPerDay;
  const meanAnomalyRad = (357.528 + meanAnomalyCoefficientDeg * days) * DEG_TO_RAD;
  const distanceM = (1.00014 - 0.01671 * Math.cos(meanAnomalyRad) - 0.00014 * Math.cos(2 * meanAnomalyRad)) * ASTRONOMICAL_UNIT_M;
  return [direction[0] * distanceM, direction[1] * distanceM, direction[2] * distanceM];
}

export function subsolarPoint(timeUnixS: number): GeodeticPosition {
  if (isSimplifiedFrames()) {
    const [x, y, z] = sunDirectionEci(timeUnixS);
    const latitudeRad = Math.asin(Math.min(1, Math.max(-1, z)));
    const rightAscensionRad = Math.atan2(y, x);
    const longitudeRad = normalizeLongitudeRad(rightAscensionRad - earthRotationAngleCompat(timeUnixS));
    return { latitudeRad, longitudeRad, heightM: 0 };
  }
  const [x, y, z] = eciVectorToEcef(sunDirectionEci(timeUnixS), timeUnixS);
  const length = Math.hypot(x, y, z);
  return { latitudeRad: Math.asin(Math.min(1, Math.max(-1, z / length))), longitudeRad: normalizeLongitudeRad(Math.atan2(y, x)), heightM: 0 };
}

export function sunDirectionEcef(timeUnixS: number): Vector3 {
  const subsolar = subsolarPoint(timeUnixS);
  const cosineLatitude = Math.cos(subsolar.latitudeRad);
  return [
    cosineLatitude * Math.cos(subsolar.longitudeRad),
    cosineLatitude * Math.sin(subsolar.longitudeRad),
    Math.sin(subsolar.latitudeRad),
  ];
}
