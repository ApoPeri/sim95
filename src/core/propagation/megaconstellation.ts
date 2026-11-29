// Megaconstellations: up to millions of satellites flown in bulk.
//
// A megaconstellation is a list of circular Walker shells. Nothing per satellite is stored in
// the scenario; `buildMegaconstellation` lays the members out in typed arrays (structure of
// arrays, one entry per member), and every member moves under the secular J2 model: the node
// regresses and the argument of latitude advances at constant rates. For a circular orbit
// that is exactly what `propagateJ2` does, so a member and the equivalent ordinary satellite
// fly the same path.
//
// With constant rates a member's state at any time is two angles, Ω(t) = Ω₀ + Ω̇·Δt and
// u(t) = u₀ + u̇·Δt, so the viewer can do the same sum on the GPU (src/app/viewer/
// megaconstellation-points.ts) and only `anglesAt` runs on the CPU, now and then.
import { EARTH_J2, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { CartesianState, Megaconstellation, MegaconstellationShell, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";

/** Members across every megaconstellation in a scenario. */
export const MAX_MEGACONSTELLATION_MEMBERS = 2_000_000;
export const MAX_MEGACONSTELLATIONS = 16;
export const MAX_MEGACONSTELLATION_SHELLS = 64;

/** The members of one megaconstellation, one array entry per member. */
export interface MegaconstellationPopulation {
  readonly id: string;
  readonly count: number;
  /** Reference time of `raanRad` and `argumentOfLatitudeRad`. */
  readonly epochUnixS: number;
  readonly radiusM: Float64Array;
  readonly inclinationRad: Float64Array;
  readonly raanRad: Float64Array;
  readonly argumentOfLatitudeRad: Float64Array;
  /** Secular J2 node rate (negative for prograde orbits). */
  readonly raanRateRadS: Float64Array;
  /** Secular J2 rate of the argument of latitude (mean motion plus apsidal drift). */
  readonly latitudeRateRadS: Float64Array;
  /** Index into the spec's `shells` for each member. */
  readonly shell: Uint16Array;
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

export function megaconstellationShellCount(shell: MegaconstellationShell): number {
  return shell.planes * shell.perPlane;
}

export function megaconstellationCount(spec: Megaconstellation): number {
  return spec.shells.reduce((sum, shell) => sum + megaconstellationShellCount(shell), 0);
}

const wrap = (angle: number): number => {
  const wrapped = angle % TAU;
  return wrapped < 0 ? wrapped + TAU : wrapped;
};

function validateShell(shell: MegaconstellationShell, where: string): void {
  if (typeof shell !== "object" || shell === null) throw new TypeError(`${where} must be an object`);
  if (shell.name !== undefined && (typeof shell.name !== "string" || shell.name.length > 120)) throw new RangeError(`${where} name must be text of at most 120 characters`);
  if (shell.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(shell.color)) throw new RangeError(`${where} color must be a #rrggbb colour`);
  if (shell.pattern !== undefined && shell.pattern !== "delta" && shell.pattern !== "star") throw new RangeError(`${where} pattern must be delta or star`);
  for (const [value, name] of [[shell.planes, "planes"], [shell.perPlane, "perPlane"]] as const) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_MEGACONSTELLATION_MEMBERS) throw new RangeError(`${where} ${name} must be a whole number from 1 to ${MAX_MEGACONSTELLATION_MEMBERS}`);
  }
  if (shell.phasing !== undefined && (!Number.isInteger(shell.phasing) || shell.phasing < 0 || shell.phasing > shell.planes - 1)) throw new RangeError(`${where} phasing must be a whole number from 0 to planes − 1`);
  positive(shell.altitudeM, `${where} altitudeM`);
  inRange(shell.inclinationRad, 0, Math.PI, `${where} inclinationRad`);
  if (shell.raanRad !== undefined) finite(shell.raanRad, `${where} raanRad`);
}

/**
 * Checks every megaconstellation and its shells. Cheap: it never touches members, so the
 * per-frame `validateMission` can run it. Ids must differ from every id in `assetIds` and from
 * each other.
 */
export function validateMegaconstellations(list: readonly Megaconstellation[] | undefined, assetIds: ReadonlySet<string>, groupIds: ReadonlySet<string> = new Set()): void {
  if (list === undefined) return;
  if (!Array.isArray(list) || list.length > MAX_MEGACONSTELLATIONS) throw new RangeError(`Mission megaconstellations must be an array with at most ${MAX_MEGACONSTELLATIONS} entries`);
  let total = 0;
  const seen = new Set<string>();
  const owners = new Set<string>();
  for (const spec of list) {
    if (typeof spec !== "object" || spec === null) throw new TypeError("Megaconstellation must be an object");
    if (typeof spec.id !== "string" || spec.id.trim() === "" || spec.id.length > 128) throw new RangeError("Megaconstellation id must be non-empty text of at most 128 characters");
    if (typeof spec.name !== "string" || spec.name.trim() === "" || spec.name.length > 120) throw new RangeError(`Megaconstellation ${spec.id} name must be non-empty text of at most 120 characters`);
    if (assetIds.has(spec.id) || seen.has(spec.id)) throw new RangeError(`Duplicate asset id: ${spec.id}`);
    seen.add(spec.id);
    if (typeof spec.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(spec.color)) throw new RangeError(`Megaconstellation ${spec.id} color must be a #rrggbb colour`);
    if (spec.groupId !== undefined) {
      if (typeof spec.groupId !== "string" || !groupIds.has(spec.groupId)) throw new RangeError(`Megaconstellation ${spec.id} groupId does not reference a constellation`);
      if (owners.has(spec.groupId)) throw new RangeError(`Constellation ${spec.groupId} has more than one megaconstellation`);
      owners.add(spec.groupId);
    }
    if (spec.epochUnixS !== undefined) finite(spec.epochUnixS, `Megaconstellation ${spec.id} epochUnixS`);
    if (!Array.isArray(spec.shells) || spec.shells.length < 1 || spec.shells.length > MAX_MEGACONSTELLATION_SHELLS) {
      throw new RangeError(`Megaconstellation ${spec.id} shells must be an array of 1 to ${MAX_MEGACONSTELLATION_SHELLS} shells`);
    }
    spec.shells.forEach((shell: MegaconstellationShell, index: number) => validateShell(shell, `Megaconstellation ${spec.id} shell ${index + 1}`));
    total += megaconstellationCount(spec);
  }
  if (total > MAX_MEGACONSTELLATION_MEMBERS) throw new RangeError(`Megaconstellations hold ${total.toLocaleString("en-US")} members; the limit is ${MAX_MEGACONSTELLATION_MEMBERS.toLocaleString("en-US")}`);
}

/** Lays out every member of `spec` (already validated) at its epoch. */
export function buildMegaconstellation(spec: Megaconstellation, missionEpochUnixS: number): MegaconstellationPopulation {
  const count = megaconstellationCount(spec);
  const population: MegaconstellationPopulation = {
    id: spec.id, count, epochUnixS: spec.epochUnixS ?? missionEpochUnixS,
    radiusM: new Float64Array(count), inclinationRad: new Float64Array(count), raanRad: new Float64Array(count),
    argumentOfLatitudeRad: new Float64Array(count), raanRateRadS: new Float64Array(count), latitudeRateRadS: new Float64Array(count),
    shell: new Uint16Array(count),
  };
  let index = 0;
  spec.shells.forEach((shell, shellIndex) => {
    const radiusM = WGS84_SEMI_MAJOR_AXIS_M + shell.altitudeM;
    const { raanRateRadS, latitudeRateRadS } = circularJ2Rates(radiusM, shell.inclinationRad);
    const spread = (shell.pattern ?? "delta") === "delta" ? TAU : Math.PI;
    const total = megaconstellationShellCount(shell);
    const phasing = shell.phasing ?? 0;
    for (let plane = 0; plane < shell.planes; plane += 1) {
      const raan = wrap((shell.raanRad ?? 0) + plane * spread / shell.planes);
      for (let slot = 0; slot < shell.perPlane; slot += 1) {
        population.radiusM[index] = radiusM;
        population.inclinationRad[index] = shell.inclinationRad;
        population.raanRad[index] = raan;
        // The same slot phasing as walkerElements, so a shell matches a Walker group.
        population.argumentOfLatitudeRad[index] = wrap(TAU * (slot / shell.perPlane + phasing * plane / total));
        population.raanRateRadS[index] = raanRateRadS;
        population.latitudeRateRadS[index] = latitudeRateRadS;
        population.shell[index] = shellIndex;
        index += 1;
      }
    }
  });
  return population;
}

/** Each member's node and argument of latitude at `timeUnixS`, wrapped to [0, 2π). */
export function megaconstellationAnglesAt(population: MegaconstellationPopulation, timeUnixS: number, raanOut: Float32Array | Float64Array, latitudeOut: Float32Array | Float64Array): void {
  finite(timeUnixS, "timeUnixS");
  const dt = timeUnixS - population.epochUnixS;
  const { raanRad, argumentOfLatitudeRad, raanRateRadS, latitudeRateRadS } = population;
  for (let index = 0; index < population.count; index += 1) {
    raanOut[index] = wrap(raanRad[index]! + raanRateRadS[index]! * dt);
    latitudeOut[index] = wrap(argumentOfLatitudeRad[index]! + latitudeRateRadS[index]! * dt);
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
  const { radiusM, inclinationRad, raanRad, argumentOfLatitudeRad, raanRateRadS, latitudeRateRadS } = population;
  for (let index = 0; index < population.count; index += 1) {
    const raan = raanRad[index]! + raanRateRadS[index]! * dt;
    const u = (argumentOfLatitudeRad[index]! + latitudeRateRadS[index]! * dt) % TAU;
    const inclination = inclinationRad[index]!;
    const r = radiusM[index]! * scale;
    const cosO = Math.cos(raan), sinO = Math.sin(raan), cosU = Math.cos(u), sinU = Math.sin(u), cosI = Math.cos(inclination);
    out[3 * index] = r * (cosO * cosU - sinO * sinU * cosI);
    out[3 * index + 1] = r * (sinO * cosU + cosO * sinU * cosI);
    out[3 * index + 2] = r * sinU * Math.sin(inclination);
  }
}

/** One member's ECI state, velocity included (the time derivative of the secular motion). */
export function megaconstellationMemberState(population: MegaconstellationPopulation, index: number, timeUnixS: number): CartesianState<"ECI"> {
  if (!Number.isInteger(index) || index < 0 || index >= population.count) throw new RangeError(`Member index must be from 0 to ${population.count - 1}`);
  finite(timeUnixS, "timeUnixS");
  const dt = timeUnixS - population.epochUnixS;
  const raan = population.raanRad[index]! + population.raanRateRadS[index]! * dt;
  const u = (population.argumentOfLatitudeRad[index]! + population.latitudeRateRadS[index]! * dt) % TAU;
  const i = population.inclinationRad[index]!;
  const r = population.radiusM[index]!;
  const dRaan = population.raanRateRadS[index]!, dU = population.latitudeRateRadS[index]!;
  const cosO = Math.cos(raan), sinO = Math.sin(raan), cosU = Math.cos(u), sinU = Math.sin(u), cosI = Math.cos(i), sinI = Math.sin(i);
  const positionM: Vector3 = [r * (cosO * cosU - sinO * sinU * cosI), r * (sinO * cosU + cosO * sinU * cosI), r * sinU * sinI];
  const velocityMps: Vector3 = [
    r * (-sinO * dRaan * cosU - cosO * sinU * dU - cosO * dRaan * sinU * cosI - sinO * cosU * dU * cosI),
    r * (cosO * dRaan * cosU - sinO * sinU * dU - sinO * dRaan * sinU * cosI + cosO * cosU * dU * cosI),
    r * cosU * dU * sinI,
  ];
  return { frame: "ECI", timeUnixS, positionM, velocityMps };
}

export function cloneMegaconstellation(spec: Megaconstellation): Megaconstellation {
  return JSON.parse(JSON.stringify(spec)) as Megaconstellation;
}
