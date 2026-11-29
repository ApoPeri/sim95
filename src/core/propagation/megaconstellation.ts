// Megaconstellations: a constellation's members as up to millions of points, flown in bulk.
//
// A constellation with a `megaconstellation` block is one circular Walker shell. Nothing per
// member is stored in the scenario; `buildMegaconstellation` lays the members out in typed
// arrays, and every member moves under the secular J2 model: the node regresses and the
// argument of latitude advances at constant rates. For a circular orbit that is exactly what
// `propagateJ2` does, so a member and the equivalent ordinary satellite fly the same path.
//
// Every member of a shell shares its radius, inclination and rates, so per member there are only
// two angles: Ω(t) = Ω₀ + Ω̇·Δt and u(t) = u₀ + u̇·Δt. The viewer does the same sum on the GPU
// (src/app/viewer/megaconstellation-points.ts); only `megaconstellationAnglesAt` runs on the
// CPU, now and then.
import { EARTH_J2, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { CartesianState, ConstellationGroup, Megaconstellation, Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";

/** Members across every megaconstellation in a scenario. */
export const MAX_MEGACONSTELLATION_MEMBERS = 2_000_000;

/** The members of one constellation's shell: shared orbit, one entry per member for the angles. */
export interface MegaconstellationPopulation {
  /** The constellation's id. */
  readonly id: string;
  readonly count: number;
  /** Reference time of `raanRad` and `argumentOfLatitudeRad`. */
  readonly epochUnixS: number;
  readonly radiusM: number;
  readonly inclinationRad: number;
  /** Secular J2 node rate (negative for prograde orbits). */
  readonly raanRateRadS: number;
  /** Secular J2 rate of the argument of latitude (mean motion plus apsidal drift). */
  readonly latitudeRateRadS: number;
  readonly raanRad: Float64Array;
  readonly argumentOfLatitudeRad: Float64Array;
}

/** Secular J2 rates of a circular orbit, matching `propagateJ2` with e = 0. */
export function circularJ2Rates(radiusM: number, inclinationRad: number, mu = EARTH_MU_M3_S2): { readonly raanRateRadS: number; readonly latitudeRateRadS: number } {
  const n0 = Math.sqrt(mu / radiusM ** 3);
  const j2s = n0 * WGS84_SEMI_MAJOR_AXIS_M ** 2 * EARTH_J2 / (radiusM * radiusM);
  const sin2 = Math.sin(inclinationRad) ** 2;
  return {
    raanRateRadS: -1.5 * j2s * Math.cos(inclinationRad),
    // Argument of perigee drift plus the J2-corrected mean motion.
    latitudeRateRadS: n0 + 0.75 * j2s * (4 - 5 * sin2) + 0.75 * j2s * (2 - 3 * sin2),
  };
}

export function megaconstellationCount(spec: Megaconstellation): number {
  return spec.planes * spec.perPlane;
}

/** Members across every constellation drawn as points. */
export function megaconstellationTotal(mission: Pick<Mission, "groups">, exceptGroupId?: string): number {
  return mission.groups.reduce((sum, group) => sum + (group.megaconstellation && group.id !== exceptGroupId ? megaconstellationCount(group.megaconstellation) : 0), 0);
}

const wrap = (angle: number): number => {
  const wrapped = angle % TAU;
  return wrapped < 0 ? wrapped + TAU : wrapped;
};

/**
 * Checks one constellation's `megaconstellation` block. Cheap: it never touches members, so the
 * per-frame `validateMission` can run it.
 */
export function validateMegaconstellation(spec: Megaconstellation, where: string): void {
  if (typeof spec !== "object" || spec === null) throw new TypeError(`${where} must be an object`);
  if (spec.pattern !== undefined && spec.pattern !== "delta" && spec.pattern !== "star") throw new RangeError(`${where} pattern must be delta or star`);
  for (const [value, name] of [[spec.planes, "planes"], [spec.perPlane, "perPlane"]] as const) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_MEGACONSTELLATION_MEMBERS) throw new RangeError(`${where} ${name} must be a whole number from 1 to ${MAX_MEGACONSTELLATION_MEMBERS.toLocaleString("en-US")}`);
  }
  if (spec.phasing !== undefined && (!Number.isInteger(spec.phasing) || spec.phasing < 0 || spec.phasing > spec.planes - 1)) throw new RangeError(`${where} phasing must be a whole number from 0 to planes − 1`);
  positive(spec.altitudeM, `${where} altitudeM`);
  inRange(spec.inclinationRad, 0, Math.PI, `${where} inclinationRad`);
  if (spec.raanRad !== undefined) finite(spec.raanRad, `${where} raanRad`);
  if (spec.epochUnixS !== undefined) finite(spec.epochUnixS, `${where} epochUnixS`);
}

/** Checks the total across the scenario; each block is checked with its constellation. */
export function validateMegaconstellationTotal(mission: Pick<Mission, "groups">): void {
  const total = megaconstellationTotal(mission);
  if (total > MAX_MEGACONSTELLATION_MEMBERS) {
    throw new RangeError(`Constellations drawn as points hold ${total.toLocaleString("en-US")} members; the limit is ${MAX_MEGACONSTELLATION_MEMBERS.toLocaleString("en-US")} across the scenario`);
  }
}

/** Lays out every member of `group`'s (already validated) megaconstellation at its epoch. */
export function buildMegaconstellation(group: Pick<ConstellationGroup, "id"> & { readonly megaconstellation: Megaconstellation }, missionEpochUnixS: number): MegaconstellationPopulation {
  const spec = group.megaconstellation;
  const count = megaconstellationCount(spec);
  const radiusM = WGS84_SEMI_MAJOR_AXIS_M + spec.altitudeM;
  const raanRad = new Float64Array(count);
  const argumentOfLatitudeRad = new Float64Array(count);
  const spread = (spec.pattern ?? "delta") === "delta" ? TAU : Math.PI;
  const phasing = spec.phasing ?? 0;
  let index = 0;
  for (let plane = 0; plane < spec.planes; plane += 1) {
    const raan = wrap((spec.raanRad ?? 0) + plane * spread / spec.planes);
    for (let slot = 0; slot < spec.perPlane; slot += 1) {
      raanRad[index] = raan;
      // The same slot phasing as walkerElements, so a shell matches a Walker group.
      argumentOfLatitudeRad[index] = wrap(TAU * (slot / spec.perPlane + phasing * plane / count));
      index += 1;
    }
  }
  return {
    id: group.id, count, epochUnixS: spec.epochUnixS ?? missionEpochUnixS, radiusM, inclinationRad: spec.inclinationRad,
    ...circularJ2Rates(radiusM, spec.inclinationRad), raanRad, argumentOfLatitudeRad,
  };
}

/** Each member's node and argument of latitude at `timeUnixS`, wrapped to [0, 2π). */
export function megaconstellationAnglesAt(population: MegaconstellationPopulation, timeUnixS: number, raanOut: Float32Array | Float64Array, latitudeOut: Float32Array | Float64Array): void {
  finite(timeUnixS, "timeUnixS");
  const dt = timeUnixS - population.epochUnixS;
  const dRaan = population.raanRateRadS * dt, dLatitude = population.latitudeRateRadS * dt;
  const { raanRad, argumentOfLatitudeRad } = population;
  for (let index = 0; index < population.count; index += 1) {
    raanOut[index] = wrap(raanRad[index]! + dRaan);
    latitudeOut[index] = wrap(argumentOfLatitudeRad[index]! + dLatitude);
  }
}

/**
 * Every member's ECI position at `timeUnixS`, written as x, y, z triples into `out`
 * (length ≥ 3 × count). `scale` multiplies metres, e.g. 1 / Earth radius for render units.
 */
export function megaconstellationPositionsEci(population: MegaconstellationPopulation, timeUnixS: number, out: Float32Array | Float64Array, scale = 1): void {
  finite(timeUnixS, "timeUnixS");
  if (out.length < population.count * 3) throw new RangeError("Output array is shorter than 3 × member count");
  const dt = timeUnixS - population.epochUnixS;
  const dRaan = population.raanRateRadS * dt, dLatitude = population.latitudeRateRadS * dt;
  const r = population.radiusM * scale;
  const cosI = Math.cos(population.inclinationRad), sinI = Math.sin(population.inclinationRad);
  const { raanRad, argumentOfLatitudeRad } = population;
  for (let index = 0; index < population.count; index += 1) {
    const raan = raanRad[index]! + dRaan;
    const u = (argumentOfLatitudeRad[index]! + dLatitude) % TAU;
    const cosO = Math.cos(raan), sinO = Math.sin(raan), cosU = Math.cos(u), sinU = Math.sin(u);
    out[3 * index] = r * (cosO * cosU - sinO * sinU * cosI);
    out[3 * index + 1] = r * (sinO * cosU + cosO * sinU * cosI);
    out[3 * index + 2] = r * sinU * sinI;
  }
}

/** One member's ECI state, velocity included (the time derivative of the secular motion). */
export function megaconstellationMemberState(population: MegaconstellationPopulation, index: number, timeUnixS: number): CartesianState<"ECI"> {
  if (!Number.isInteger(index) || index < 0 || index >= population.count) throw new RangeError(`Member index must be from 0 to ${population.count - 1}`);
  finite(timeUnixS, "timeUnixS");
  const dt = timeUnixS - population.epochUnixS;
  const dRaan = population.raanRateRadS, dU = population.latitudeRateRadS;
  const raan = population.raanRad[index]! + dRaan * dt;
  const u = (population.argumentOfLatitudeRad[index]! + dU * dt) % TAU;
  const r = population.radiusM;
  const cosO = Math.cos(raan), sinO = Math.sin(raan), cosU = Math.cos(u), sinU = Math.sin(u);
  const cosI = Math.cos(population.inclinationRad), sinI = Math.sin(population.inclinationRad);
  const positionM: Vector3 = [r * (cosO * cosU - sinO * sinU * cosI), r * (sinO * cosU + cosO * sinU * cosI), r * sinU * sinI];
  const velocityMps: Vector3 = [
    r * (-sinO * dRaan * cosU - cosO * sinU * dU - cosO * dRaan * sinU * cosI - sinO * cosU * dU * cosI),
    r * (cosO * dRaan * cosU - sinO * sinU * dU - sinO * dRaan * sinU * cosI + cosO * cosU * dU * cosI),
    r * cosU * dU * sinI,
  ];
  return { frame: "ECI", timeUnixS, positionM, velocityMps };
}
