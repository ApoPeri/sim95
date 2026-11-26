import { DEG_TO_RAD } from "../constants.ts";
import type { Vector3 } from "../types.ts";

/**
 * Harris-Priester atmospheric density (Montenbruck & Gill, Satellite Orbits,
 * 2000, sec. 3.5.2 and Table 3.8: mean solar activity). Heights in km, minimum
 * and maximum densities in g/km³ (= 1e-12 kg/m³). The model has a diurnal
 * bulge whose apex lags the subsolar point by 30° in right ascension.
 */
const HP_TABLE: readonly (readonly [number, number, number])[] = [
  [100, 497400, 497400], [120, 24900, 24900], [130, 8377, 8710], [140, 3899, 4059],
  [150, 2122, 2215], [160, 1263, 1344], [170, 800.8, 875.8], [180, 528.3, 601.0],
  [190, 361.7, 429.7], [200, 255.7, 316.2], [210, 183.9, 239.6], [220, 134.1, 185.3],
  [230, 99.49, 145.5], [240, 74.88, 115.7], [250, 57.09, 93.08], [260, 44.03, 75.55],
  [270, 34.30, 61.82], [280, 26.97, 50.95], [290, 21.39, 42.26], [300, 17.08, 35.26],
  [320, 10.99, 25.11], [340, 7.214, 18.19], [360, 4.824, 13.37], [380, 3.274, 9.955],
  [400, 2.249, 7.492], [420, 1.558, 5.684], [440, 1.091, 4.355], [460, 0.7701, 3.362],
  [480, 0.5474, 2.612], [500, 0.3916, 2.042], [520, 0.2819, 1.605], [540, 0.2042, 1.267],
  [560, 0.1488, 1.005], [580, 0.1092, 0.7997], [600, 0.08070, 0.6390], [620, 0.06012, 0.5123],
  [640, 0.04519, 0.4121], [660, 0.03430, 0.3325], [680, 0.02632, 0.2691], [700, 0.02043, 0.2185],
  [720, 0.01607, 0.1779], [740, 0.01281, 0.1452], [760, 0.01036, 0.1190], [780, 0.008496, 0.09776],
  [800, 0.007069, 0.08059], [840, 0.004680, 0.05741], [880, 0.003200, 0.04210], [920, 0.002210, 0.03130],
  [960, 0.001560, 0.02360], [1000, 0.001150, 0.01810],
];

export const HARRIS_PRIESTER_MIN_HEIGHT_M = HP_TABLE[0]![0] * 1000;
export const HARRIS_PRIESTER_MAX_HEIGHT_M = HP_TABLE[HP_TABLE.length - 1]![0] * 1000;
const bulgeLagRad = 30 * DEG_TO_RAD;

export function harrisPriesterTable(): readonly (readonly [number, number, number])[] {
  return HP_TABLE;
}

/**
 * Density in kg/m³ at a geodetic height, given the satellite's ECI unit vector
 * and the Sun's ECI unit vector. `cosineExponent` is n in cos^n(ψ/2): 2 for
 * low-inclination orbits, 6 for polar orbits. Zero above 1000 km; below 100 km
 * the 100 km value is extrapolated with the lowest-layer scale height.
 */
export function harrisPriesterDensity(heightM: number, satelliteUnitEci: Vector3, sunUnitEci: Vector3, cosineExponent: number): number {
  const heightKm = heightM / 1000;
  if (heightKm >= HP_TABLE[HP_TABLE.length - 1]![0]) return 0;
  let index = 0;
  while (index < HP_TABLE.length - 2 && HP_TABLE[index + 1]![0] <= heightKm) index++;
  const [h0, min0, max0] = HP_TABLE[index]!;
  const [h1, min1, max1] = HP_TABLE[index + 1]!;
  const scaleMin = (h0 - h1) / Math.log(min1 / min0);
  const scaleMax = (h0 - h1) / Math.log(max1 / max0);
  const rhoMin = min0 * Math.exp((h0 - heightKm) / scaleMin);
  const rhoMax = max0 * Math.exp((h0 - heightKm) / scaleMax);

  const sinDec = sunUnitEci[2];
  const cosDec = Math.sqrt(Math.max(0, 1 - sinDec * sinDec));
  const ra = Math.atan2(sunUnitEci[1], sunUnitEci[0]) + bulgeLagRad;
  const cosPsi = satelliteUnitEci[0] * cosDec * Math.cos(ra) + satelliteUnitEci[1] * cosDec * Math.sin(ra) + satelliteUnitEci[2] * sinDec;
  const halfCos = Math.max(0, 0.5 + 0.5 * cosPsi);
  const weight = halfCos ** (cosineExponent / 2);
  return (rhoMin + (rhoMax - rhoMin) * weight) * 1e-12;
}
