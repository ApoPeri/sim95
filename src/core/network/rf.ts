import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { observeGroundStation } from "../environment/observation.ts";
import { sensorBasis, sensorCoversTarget, type SensorTargetResolver } from "../sensors/sensors.ts";
import { sampleGridField } from "../sensors/footprint-grid.ts";
import { ecefToEci } from "../frames/frames.ts";
import { dot, magnitude, subtract } from "../vector.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { selenographicToMoonFixed } from "../environment/moon-orientation.ts";
import { moonSurface } from "../frames/body-surface.ts";
import type { CartesianState, CentralBody, GainPattern, Sensor, SensorGeometry, SensorRfAdvanced, Vector3 } from "../types.ts";

const BOLTZMANN_DBW = -228.6;
const DEFAULT_SYSTEM_NOISE_TEMP_K = 290;
const DEFAULT_RAIN_RATE_MM_HR = 25;
const DEFAULT_REQUIRED_EB_N0_DB = 0;

export function freeSpacePathLossDb(distanceKm: number, frequencyMHz: number): number {
  return 20 * Math.log10(distanceKm) + 20 * Math.log10(frequencyMHz) + 32.45;
}

export function atmosphericLossDb(elevationDeg: number, frequencyMHz: number): number {
  if (elevationDeg <= 0) return Infinity;
  let zenithDb: number;
  if (frequencyMHz < 1000) zenithDb = 0.01;
  else if (frequencyMHz < 4000) zenithDb = 0.04;
  else if (frequencyMHz < 8000) zenithDb = 0.06;
  else if (frequencyMHz < 12500) zenithDb = 0.08;
  else if (frequencyMHz < 18000) zenithDb = 0.15;
  else if (frequencyMHz < 26500) zenithDb = 0.3;
  else if (frequencyMHz < 40000) zenithDb = 0.5;
  else zenithDb = 1.0;
  const airMass = 1 / Math.sin(elevationDeg * DEG_TO_RAD);
  return zenithDb * Math.min(airMass, 40);
}

// ITU-R P.838-3 regression coefficients: Gaussians [height, centre, width] in log10 of the frequency
// in GHz, plus a straight line [slope, intercept].
interface RainFit { readonly gaussians: readonly (readonly [number, number, number])[]; readonly line: readonly [number, number] }
const RAIN_LOG_K_H: RainFit = { gaussians: [[-5.33980, -0.10008, 1.13098], [-0.35351, 1.26970, 0.45400], [-0.23789, 0.86036, 0.15354], [-0.94158, 0.64552, 0.16817]], line: [-0.18961, 0.71147] };
const RAIN_LOG_K_V: RainFit = { gaussians: [[-3.80595, 0.56934, 0.81061], [-3.44965, -0.22911, 0.51059], [-0.39902, 0.73042, 0.11899], [0.50167, 1.07319, 0.27195]], line: [-0.16398, 0.63297] };
const RAIN_ALPHA_H: RainFit = { gaussians: [[-0.14318, 1.82442, -0.55187], [0.29591, 0.77564, 0.19822], [0.32177, 0.63773, 0.13164], [-5.37610, -0.96230, 1.47828], [16.1721, -3.29980, 3.43990]], line: [0.67849, -1.95537] };
const RAIN_ALPHA_V: RainFit = { gaussians: [[-0.07771, 2.33840, -0.76284], [0.56727, 0.95545, 0.54039], [-0.20238, 1.14520, 0.26809], [-48.2991, 0.791669, 0.116226], [48.5833, 0.791459, 0.116479]], line: [-0.053739, 0.83433] };

function rainFit(fit: RainFit, logGHz: number): number {
  return fit.gaussians.reduce((sum, [height, centre, width]) => sum + height * Math.exp(-(((logGHz - centre) / width) ** 2)), fit.line[0] * logGHz + fit.line[1]);
}

/** Specific attenuation of rain (dB/km) for circular polarization, ITU-R P.838-3 (1–1000 GHz). */
export function rainSpecificAttenuationDbKm(frequencyGHz: number, rainRateMmHr: number): number {
  const logGHz = Math.log10(frequencyGHz);
  const kH = 10 ** rainFit(RAIN_LOG_K_H, logGHz), kV = 10 ** rainFit(RAIN_LOG_K_V, logGHz);
  const k = (kH + kV) / 2;
  const alpha = (kH * rainFit(RAIN_ALPHA_H, logGHz) + kV * rainFit(RAIN_ALPHA_V, logGHz)) / (2 * k);
  return k * rainRateMmHr ** alpha;
}

/** Rain loss (dB): uniform rain up to 4 km along the slant path, which is capped at 30 km. */
export function rainLossDb(elevationDeg: number, frequencyMHz: number, rainRateMmHr: number): number {
  if (elevationDeg <= 0 || frequencyMHz < 1000) return 0;
  const rainHeightKm = 4;
  const effectivePathKm = rainHeightKm / Math.sin(elevationDeg * DEG_TO_RAD);
  return rainSpecificAttenuationDbKm(frequencyMHz / 1000, rainRateMmHr) * Math.min(effectivePathKm, 30);
}

export function ionosphericLossDb(elevationDeg: number, frequencyMHz: number): number {
  if (elevationDeg <= 0) return Infinity;
  if (frequencyMHz > 3000) return 0.05;
  const refFreqMHz = 400;
  const refLossDb = 0.5;
  const freqFactor = Math.pow(refFreqMHz / frequencyMHz, 2);
  const elevFactor = 1 / Math.sin(elevationDeg * DEG_TO_RAD);
  return refLossDb * freqFactor * Math.min(elevFactor, 10);
}

export function troposphericScintillationDb(elevationDeg: number): number {
  if (elevationDeg <= 5) return 2.0;
  if (elevationDeg > 45) return 0.1;
  const t = (elevationDeg - 5) / 40;
  return 2.0 - 1.9 * t;
}

export interface RequiredEirpResult {
  readonly visible: boolean;
  readonly elevationDeg: number;
  readonly distanceKm: number;
  readonly offNadirAngleDeg: number;
  readonly requiredEirpDbm: number;
  readonly pathLossDb: number;
}

function offNadirAngleDeg(satEcefM: Vector3, groundEcefM: Vector3): number {
  const satRadius = magnitude(satEcefM);
  const nadir: Vector3 = [-satEcefM[0] / satRadius, -satEcefM[1] / satRadius, -satEcefM[2] / satRadius];
  const displacement = subtract(groundEcefM, satEcefM);
  const range = magnitude(displacement);
  const toGround: Vector3 = [displacement[0] / range, displacement[1] / range, displacement[2] / range];
  return Math.acos(Math.max(-1, Math.min(1, dot(nadir, toGround)))) / DEG_TO_RAD;
}

/**
 * The EIRP a satellite needs to close the link to a ground point. `satEcefM` is in the fixed
 * frame of `body`: ECEF for the Earth (geodetic latitude), Moon-fixed for the Moon
 * (selenographic latitude on its mean sphere), where there is no atmosphere, rain or ionosphere.
 */
export function requiredEirp(satEcefM: Vector3, latitudeRad: number, longitudeRad: number, rf: SensorRfAdvanced, minimumElevationRad: number, body: CentralBody = "earth"): RequiredEirpResult {
  const lunar = body === "moon";
  let groundEcefM: Vector3;
  let elevationRad: number;
  let rangeM: number;
  let visible: boolean;
  if (lunar) {
    groundEcefM = selenographicToMoonFixed(latitudeRad, longitudeRad, 0, MOON_RADIUS_M);
    const lineOfSight = subtract(satEcefM, groundEcefM);
    rangeM = magnitude(lineOfSight);
    elevationRad = Math.asin(Math.max(-1, Math.min(1, dot(lineOfSight, groundEcefM) / (rangeM * MOON_RADIUS_M))));
    visible = elevationRad >= minimumElevationRad;
  } else {
    groundEcefM = geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
    const target: CartesianState<"ECEF"> = { frame: "ECEF", timeUnixS: 0, positionM: satEcefM, velocityMps: [0, 0, 0] };
    const observation = observeGroundStation({ latitudeRad, longitudeRad, heightM: 0, minimumElevationRad }, target);
    elevationRad = observation.elevationRad;
    rangeM = observation.rangeM;
    visible = observation.visible;
  }
  const elevationDeg = elevationRad / DEG_TO_RAD;
  const distanceKm = rangeM / 1000;
  const offNadirDeg = offNadirAngleDeg(satEcefM, groundEcefM);
  if (!visible) return { visible: false, elevationDeg, distanceKm, offNadirAngleDeg: offNadirDeg, requiredEirpDbm: NaN, pathLossDb: NaN };

  const rxGainDbi = rf.gainPattern ? lookupGainPattern(rf.gainPattern, 0, offNadirDeg) : rf.rxGainDbi;
  let lossDb = freeSpacePathLossDb(distanceKm, rf.frequencyMHz);
  if (rf.atmospheric && !lunar) lossDb += atmosphericLossDb(elevationDeg, rf.frequencyMHz);
  if (rf.rain && !lunar) lossDb += rainLossDb(elevationDeg, rf.frequencyMHz, DEFAULT_RAIN_RATE_MM_HR);
  if (rf.ionospheric && !lunar) lossDb += ionosphericLossDb(elevationDeg, rf.frequencyMHz);

  const bandwidthHz = rf.bandwidthMHz * 1e6;
  const noisePowerDbw = BOLTZMANN_DBW + 10 * Math.log10(DEFAULT_SYSTEM_NOISE_TEMP_K) + 10 * Math.log10(bandwidthHz) + rf.noiseFigureDb;
  const rateOverBw = 10 * Math.log10((rf.dataRateMbps * 1e6) / bandwidthHz);
  const requiredEirpDbw = rf.targetSnrDb + DEFAULT_REQUIRED_EB_N0_DB + rateOverBw + noisePowerDbw - rxGainDbi + lossDb + rf.totalLossesDb;

  return { visible: true, elevationDeg, distanceKm, offNadirAngleDeg: offNadirDeg, requiredEirpDbm: requiredEirpDbw + 30, pathLossDb: lossDb };
}

export function parseGainPatternCsv(text: string): GainPattern {
  const rows: { az: number; el: number; g: number }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line) || /azimuth|elevation|gain/i.test(line)) continue;
    const parts = line.split(/[,\s]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) rows.push({ az: parts[0]!, el: parts[1]!, g: parts[2]! });
  }
  if (rows.length === 0) throw new RangeError("No valid rows in gain pattern CSV");
  const azimuthDeg = [...new Set(rows.map(row => row.az))].sort((a, b) => a - b);
  const offBoresightDeg = [...new Set(rows.map(row => row.el))].sort((a, b) => a - b);
  const grid = offBoresightDeg.map(() => azimuthDeg.map(() => NaN));
  for (const row of rows) grid[offBoresightDeg.indexOf(row.el)]![azimuthDeg.indexOf(row.az)] = row.g;
  const filled = grid.map(line => [...line]);
  for (let i = 0; i < grid.length; i += 1) {
    for (let j = 0; j < azimuthDeg.length; j += 1) {
      if (Number.isFinite(grid[i]![j]!)) continue;
      const neighbours = [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]].map(([a, b]) => grid[a!]?.[b!]).filter((v): v is number => v !== undefined && Number.isFinite(v));
      filled[i]![j] = neighbours.length ? neighbours.reduce((a, b) => a + b, 0) / neighbours.length : rows[0]!.g;
    }
  }
  return { azimuthDeg, offBoresightDeg, gainDbi: filled, rowCount: rows.length };
}

export function lookupGainPattern(pattern: GainPattern, azimuthDeg: number, offBoresightDeg: number): number {
  const span = (list: readonly number[], v: number): [number, number, number] => {
    const clamped = Math.min(Math.max(v, list[0]!), list[list.length - 1]!);
    let lo = 0;
    let hi = list.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (list[mid]! <= clamped) lo = mid; else hi = mid; }
    return [lo, hi, list[hi] === list[lo] ? 0 : (clamped - list[lo]!) / (list[hi]! - list[lo]!)];
  };
  const [i0, i1, te] = span(pattern.offBoresightDeg, offBoresightDeg);
  const [j0, j1, ta] = span(pattern.azimuthDeg, azimuthDeg);
  const g = pattern.gainDbi;
  return g[i0]![j0]! * (1 - te) * (1 - ta) + g[i0]![j1]! * (1 - te) * ta + g[i1]![j0]! * te * (1 - ta) + g[i1]![j1]! * te * ta;
}

export function gainPatternCsvTemplate(): string {
  const rows = ["# Gain pattern CSV — azimuth (deg), off-boresight angle (deg), gain (dBi)", "# Azimuth is measured about the antenna boresight (0..360).", "# Off-boresight: 0 = boresight, 90 = side. Receive antenna boresight is taken as nadir.", "azimuth_deg,elevation_deg,gain_dbi"];
  for (const [el, g] of [[0, 30], [5, 28], [10, 24], [20, 12], [30, 0], [45, -8], [60, -12], [90, -20]] as const) {
    for (let az = 0; az <= 330; az += 30) rows.push(`${az},${el},${g}`);
  }
  return `${rows.join("\n")}\n`;
}

export interface RequiredEirpFootprintPoint {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly requiredEirpDbm: number;
  readonly elevationDeg: number;
  readonly offNadirDeg: number;
  readonly rangeKm: number;
}

export interface RequiredEirpFootprint {
  readonly points: readonly RequiredEirpFootprintPoint[];
  /** The field meshed up to the footprint's true edge, for drawing (vertices index `triangles`). */
  readonly mesh?: { readonly vertices: readonly RequiredEirpFootprintPoint[]; readonly triangles: readonly number[] };
  readonly nadirLatitudeRad: number;
  readonly nadirLongitudeRad: number;
  readonly altitudeKm: number;
  readonly minEirpDbm: number;
  readonly maxEirpDbm: number;
  readonly footprintRadiusDeg: number;
  readonly fovHalfDeg: number;
  /** The body the grid lies on: "moon" (selenographic) for a sensor on a lunar satellite. */
  readonly body?: CentralBody;
}

export interface RgbColor { readonly r: number; readonly g: number; readonly b: number }

function interpStops(stops: readonly (readonly [number, number, number])[], t: number): RgbColor {
  const n = stops.length - 1;
  const x = Math.min(Math.max(t, 0), 1) * n;
  const i = Math.min(Math.floor(x), n - 1);
  const f = x - i;
  const a = stops[i]!;
  const b = stops[i + 1]!;
  return { r: a[0] + (b[0] - a[0]) * f, g: a[1] + (b[1] - a[1]) * f, b: a[2] + (b[2] - a[2]) * f };
}

const VIRIDIS: readonly (readonly [number, number, number])[] = [[0.267, 0.004, 0.329], [0.282, 0.14, 0.457], [0.253, 0.265, 0.53], [0.206, 0.371, 0.553], [0.163, 0.471, 0.558], [0.128, 0.567, 0.551], [0.135, 0.659, 0.518], [0.266, 0.748, 0.44], [0.477, 0.821, 0.318], [0.741, 0.873, 0.15], [0.993, 0.906, 0.144]];
const PLASMA: readonly (readonly [number, number, number])[] = [[0.05, 0.029, 0.528], [0.258, 0.011, 0.615], [0.424, 0.007, 0.63], [0.573, 0.112, 0.604], [0.71, 0.215, 0.548], [0.831, 0.318, 0.469], [0.923, 0.43, 0.378], [0.976, 0.557, 0.281], [0.99, 0.696, 0.185], [0.966, 0.835, 0.128], [0.94, 0.975, 0.131]];

export const COLOR_SCALES: Record<string, (t: number) => RgbColor> = {
  viridis: t => interpStops(VIRIDIS, t),
  plasma: t => interpStops(PLASMA, t),
  rdylgn: t => {
    if (t < 0.5) { const s = t * 2; return { r: s, g: 0.7 + s * 0.3, b: 0 }; }
    const s = (t - 0.5) * 2;
    return { r: 1.0, g: 1.0 - s, b: 0 };
  },
  grayscale: t => ({ r: t, g: t, b: t }),
};

export function eirpToColor(dBm: number, minDbm: number, maxDbm: number, scaleName = "rdylgn"): RgbColor {
  if (!Number.isFinite(dBm)) return { r: 0.2, g: 0.2, b: 0.2 };
  const fn = COLOR_SCALES[scaleName] ?? COLOR_SCALES.rdylgn!;
  const span = Math.max(maxDbm - minDbm, 1e-6);
  const t = Math.min(Math.max((dBm - minDbm) / span, 0), 1);
  return fn(t);
}

function maxHalfAngleRad(geometry: SensorGeometry): number {
  if (geometry.shape === "rectangular") return Math.max(geometry.alongTrackHalfAngleRad, geometry.crossTrackHalfAngleRad);
  if (geometry.shape === "axeBlade") return geometry.halfAngleRad;
  return geometry.halfAngleRad;
}

export function computeRequiredEirpFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, earthFixedM: Vector3, rf: SensorRfAdvanced, resolveTarget?: SensorTargetResolver, knownBasis?: ReturnType<typeof sensorBasis>): RequiredEirpFootprint {
  // A sensor on a satellite orbiting the Moon maps the Moon: the grid is selenographic and the
  // satellite is placed in Moon-fixed coordinates.
  const body: CentralBody = sensor.referenceBody === "moon" ? "moon" : "earth";
  const moon = body === "moon" ? moonSurface(stateECI.timeUnixS) : null;
  const satEcefM = moon ? moon.toFixed(stateECI.positionM) : earthFixedM;
  const bodyRadiusM = moon ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M;
  const satRadius = magnitude(satEcefM);
  const altitudeKm = (satRadius - bodyRadiusM) / 1000;
  const nadirLatitudeRad = Math.asin(satEcefM[2] / satRadius);
  const nadirLongitudeRad = Math.atan2(satEcefM[1], satEcefM[0]);
  const fovHalfRad = maxHalfAngleRad(sensor.geometry);
  const fovHalfDeg = fovHalfRad / DEG_TO_RAD;

  // Geocentric radius of the footprint on the ellipsoid: the angle at Earth centre from the
  // sub-satellite point to the farthest covered point (FOV edge or horizon, whichever is nearer).
  const earthAngularRadius = Math.asin(Math.min(1, bodyRadiusM / satRadius));
  const alphaMax = Math.min(fovHalfRad, earthAngularRadius);
  const footprintRadiusDeg = (Math.asin(Math.min(1, satRadius * Math.sin(alphaMax) / bodyRadiusM)) - alphaMax) / DEG_TO_RAD;

  const gridResDeg = rf.resolutionDeg > 0 ? rf.resolutionDeg : 0.4;
  const nadirLatDeg = nadirLatitudeRad / DEG_TO_RAD;
  const nadirLonDeg = nadirLongitudeRad / DEG_TO_RAD;
  const latMin = Math.max(-90, nadirLatDeg - footprintRadiusDeg);
  const latMax = Math.min(90, nadirLatDeg + footprintRadiusDeg);
  // The footprint is widest in longitude at its poleward edge; past a pole it wraps all the way round.
  const polewardDeg = Math.abs(nadirLatDeg) + footprintRadiusDeg;
  const lonSpread = polewardDeg >= 89 ? 180 : Math.min(180, footprintRadiusDeg / Math.cos(polewardDeg * DEG_TO_RAD));
  const lonMin = nadirLonDeg - lonSpread;
  const lonMax = nadirLonDeg + lonSpread;

  // Test the geometric FOV + line-of-sight only (matching the drawn footprint boundary);
  // operational constraints are left out so the grid fills the same area as the outline.
  const { constraints: _constraints, ...fovSensor } = sensor;
  const basis = knownBasis ?? sensorBasis(sensor, stateECI, resolveTarget);
  const grid = sampleGridField<RequiredEirpFootprintPoint>({
    latMinDeg: latMin, latMaxDeg: latMax, lonMinDeg: lonMin, lonMaxDeg: lonMax, stepDeg: gridResDeg,
    inside: (latitudeRad, longitudeRad) => {
      const groundEciM = moon ? moon.toEci(selenographicToMoonFixed(latitudeRad, longitudeRad, 0, MOON_RADIUS_M))
        : ecefToEci({ frame: "ECEF", timeUnixS: stateECI.timeUnixS, positionM: geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 }), velocityMps: [0, 0, 0] }).positionM;
      return requiredEirp(satEcefM, latitudeRad, longitudeRad, rf, 0, body).visible && sensorCoversTarget(fovSensor, stateECI, groundEciM, resolveTarget, undefined, basis);
    },
    value: (latitudeRad, longitudeRad) => {
      const link = requiredEirp(satEcefM, latitudeRad, longitudeRad, rf, 0, body);
      return link.visible ? { latitudeRad, longitudeRad, requiredEirpDbm: link.requiredEirpDbm, elevationDeg: link.elevationDeg, offNadirDeg: link.offNadirAngleDeg, rangeKm: link.distanceKm } : null;
    },
  });
  const points = grid.nodes.map(node => node.value);
  let minEirpDbm = Infinity;
  let maxEirpDbm = -Infinity;
  for (const point of points) {
    if (point.requiredEirpDbm < minEirpDbm) minEirpDbm = point.requiredEirpDbm;
    if (point.requiredEirpDbm > maxEirpDbm) maxEirpDbm = point.requiredEirpDbm;
  }
  const mesh = { vertices: grid.mesh.vertices.map(vertex => vertex.value), triangles: grid.mesh.triangles };
  return { points, mesh, nadirLatitudeRad, nadirLongitudeRad, altitudeKm, minEirpDbm, maxEirpDbm, footprintRadiusDeg, fovHalfDeg, body };
}
