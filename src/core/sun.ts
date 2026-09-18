import { DEG_TO_RAD, ROTATION_REFERENCE_UNIX_S, TAU } from "./constants.ts";
import { earthRotationAngle } from "./frames.ts";
import type { GeodeticPosition, Vector3 } from "./types.ts";
import { finite } from "./validation.ts";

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
  return direction;
}

export function subsolarPoint(timeUnixS: number): GeodeticPosition {
  const [x, y, z] = sunDirectionEci(timeUnixS);
  const latitudeRad = Math.asin(Math.min(1, Math.max(-1, z)));
  const rightAscensionRad = Math.atan2(y, x);
  const longitudeRad = normalizeLongitudeRad(rightAscensionRad - earthRotationAngle(timeUnixS));
  return { latitudeRad, longitudeRad, heightM: 0 };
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
