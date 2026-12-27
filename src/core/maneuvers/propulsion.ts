// Propulsion and maneuver plans: resolves a satellite's maneuver goals, in time order,
// into a piecewise trajectory, a propellant/mass history and the electric-thruster
// power drawn from the bus.
//
// - Impulsive goals (deltaV, coplanarTransfer, planeChange, lambert) use the chemical
//   thruster. Propellant follows the rocket equation per burn.
// - lowThrust goals use the closed-form J2 low-thrust solver with the acceleration the
//   electric thruster can give the departure mass (thrust / mass). Constant acceleration
//   with falling mass means the thruster is throttled, m(t) f / F. The schedule is
//   flown numerically (Gauss equations + secular J2) and sampled every 60 s.
// - Each goal is solved against the orbit left by the previous one. A goal that overlaps
//   the previous maneuver, has no feasible solution, or needs more propellant than is
//   left is skipped and reported; the plan continues without it.
// - Transfer arcs of impulsive maneuvers are two-body; coasts use the satellite's
//   propagator (j2 or twoBody, mean elements).
import { EARTH_MU_M3_S2, TAU } from "../constants.ts";
import { coplanarApsisTransfer, eciToRtn, lambertTransfer, planeChangeManeuver, rtnBasis, rtnToEci } from "./maneuvers-impulsive.ts";
import {
  estimateLowThrustTransfer, findFeasibleLowThrustTransfer, j2SecularRates, propagateLowThrustTransfer,
  propagateMeanElementsJ2, solveLowThrustTransfer, type LowThrustLaw, type LowThrustTransfer,
} from "./maneuvers-lowthrust.ts";
import { earthOrientationVersion } from "../frames/frames.ts";
import { elementsFromState, propagateJ2, propagateTwoBody, validateOrbitalElements } from "../propagation/orbit.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonStateEci } from "../environment/moon.ts";
import type { CartesianState, Maneuver, OrbitalElements, PropulsionSystem, QLawTarget, QLawTolerances, QLawWeights, Vector3 } from "../types.ts";
import { EARTH_QLAW_BODY, qLawElementsAt, qLawThrustIntervals, solveQLaw, type QLawResult } from "./maneuvers-qlaw.ts";
import type { QLawSteeringLaw } from "./qlaw-averages.ts";
import { MOON_SOI_RADIUS_M, solveLunarArrival, type LunarArrivalResult } from "./qlaw-lunar.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

export const STANDARD_GRAVITY_MPS2 = 9.80665;
const GRID_STEP_S = 60;
const INTEGRATION_STEP_S = 30;
const MAX_GRID_POINTS = 400000;
const MAX_MANEUVERS = 64;

type Propagator = "j2" | "twoBody";

export function createDefaultPropulsion(): PropulsionSystem {
  // Small-satellite scale: hydrazine monoprop for impulsive burns and a 20 mN Hall
  // thruster for low-thrust transfers, sharing one tank (a simplification).
  return { dryMassKg: 150, propellantMassKg: 30, chemicalIspS: 220, electricThrustN: 0.02, electricIspS: 1500, electricPowerW: 400 };
}

export function validatePropulsion(propulsion: PropulsionSystem): void {
  if (!propulsion || typeof propulsion !== "object") throw new RangeError("propulsion must be an object");
  positive(propulsion.dryMassKg, "propulsion.dryMassKg");
  inRange(propulsion.propellantMassKg, 0, 1e9, "propulsion.propellantMassKg");
  inRange(propulsion.chemicalIspS, 1, 1e5, "propulsion.chemicalIspS");
  inRange(propulsion.electricThrustN, 0, 1e6, "propulsion.electricThrustN");
  inRange(propulsion.electricIspS, 1, 1e6, "propulsion.electricIspS");
  inRange(propulsion.electricPowerW, 0, 1e9, "propulsion.electricPowerW");
}

export function maneuverStartUnixS(maneuver: Maneuver): number {
  switch (maneuver.kind) {
    case "deltaV": return maneuver.timeUnixS;
    case "coplanarTransfer": case "planeChange": return maneuver.earliestUnixS;
    case "lambert": case "lowThrust": return maneuver.departureUnixS;
    case "qLaw": case "lunarTransfer": return maneuver.startUnixS;
  }
}

const QLAW_ELEMENT_KEYS = ["semiMajorAxisM", "eccentricity", "inclinationRad", "raanRad", "argumentOfPeriapsisRad"] as const;
const QLAW_WEIGHT_KEYS = ["semiMajorAxis", "eccentricity", "inclination", "raan", "argumentOfPeriapsis"] as const;
const MAX_QLAW_DURATION_S = 5 * 365.25 * 86400;

function validateQLawGoal(m: { startUnixS: number; maxDurationS: number; target: QLawTarget; weights?: QLawWeights; tolerances?: QLawTolerances; effectivity?: number; eclipses?: boolean }): void {
  finite(m.startUnixS, "maneuver.startUnixS");
  inRange(m.maxDurationS, 1, MAX_QLAW_DURATION_S, "maneuver.maxDurationS");
  if (!m.target || typeof m.target !== "object") throw new RangeError("maneuver target must be an object of orbital elements");
  const t = m.target;
  if (t.semiMajorAxisM !== undefined) positive(t.semiMajorAxisM, "maneuver.target.semiMajorAxisM");
  if (t.eccentricity !== undefined) inRange(t.eccentricity, 0, 0.95, "maneuver.target.eccentricity");
  if (t.inclinationRad !== undefined) inRange(t.inclinationRad, 0, Math.PI, "maneuver.target.inclinationRad");
  if (t.raanRad !== undefined) finite(t.raanRad, "maneuver.target.raanRad");
  if (t.argumentOfPeriapsisRad !== undefined) finite(t.argumentOfPeriapsisRad, "maneuver.target.argumentOfPeriapsisRad");
  if (!QLAW_ELEMENT_KEYS.some(key => t[key] !== undefined)) throw new RangeError("maneuver target must set at least one element");
  if (m.weights !== undefined) {
    if (typeof m.weights !== "object" || m.weights === null) throw new RangeError("maneuver weights must be an object");
    QLAW_WEIGHT_KEYS.forEach((key, j) => {
      const w = m.weights![key];
      if (w === undefined) return;
      inRange(w, 0, 1e6, `maneuver.weights.${key}`);
      if (w > 0 && t[QLAW_ELEMENT_KEYS[j]!] === undefined) throw new RangeError(`maneuver.weights.${key} is set but the target has no ${QLAW_ELEMENT_KEYS[j]}`);
    });
  }
  if (m.tolerances !== undefined) {
    if (typeof m.tolerances !== "object" || m.tolerances === null) throw new RangeError("maneuver tolerances must be an object");
    for (const key of QLAW_ELEMENT_KEYS) if (m.tolerances[key] !== undefined) positive(m.tolerances[key], `maneuver.tolerances.${key}`);
  }
  if (m.effectivity !== undefined) inRange(m.effectivity, 0, 0.99, "maneuver.effectivity");
  if (m.eclipses !== undefined && typeof m.eclipses !== "boolean") throw new RangeError("maneuver.eclipses must be true or false");
}

export function validateManeuvers(satellite: { maneuvers?: readonly Maneuver[]; propulsion?: PropulsionSystem; tle?: unknown; propagator?: string }): void {
  const list = satellite.maneuvers;
  if (list === undefined) return;
  if (!Array.isArray(list) || list.length > MAX_MANEUVERS) throw new RangeError(`maneuvers must be an array with at most ${MAX_MANEUVERS} entries`);
  if (list.length && satellite.propulsion === undefined) throw new RangeError("Maneuvers need a propulsion system");
  if (list.length && (satellite.tle !== undefined || satellite.propagator === "numerical")) throw new RangeError("Maneuvers are supported only with the two-body or J2 propagator");
  const ids = new Set<string>();
  for (const m of list) {
    if (!m || typeof m !== "object") throw new RangeError("maneuver must be an object");
    if (typeof m.id !== "string" || !m.id || m.id.length > 128) throw new RangeError("maneuver id must contain 1–128 characters");
    if (ids.has(m.id)) throw new RangeError(`Duplicate maneuver id: ${m.id}`);
    ids.add(m.id);
    if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 120) throw new RangeError("maneuver name must contain 1–120 characters");
    switch (m.kind) {
      case "deltaV":
        finite(m.timeUnixS, "maneuver.timeUnixS");
        finiteVector(m.deltaVRtnMps, "maneuver.deltaVRtnMps");
        break;
      case "coplanarTransfer":
        finite(m.earliestUnixS, "maneuver.earliestUnixS");
        positive(m.semiMajorAxisM, "maneuver.semiMajorAxisM");
        inRange(m.eccentricity, 0, 0.99, "maneuver.eccentricity");
        finite(m.argumentOfPeriapsisRad, "maneuver.argumentOfPeriapsisRad");
        break;
      case "planeChange":
        finite(m.earliestUnixS, "maneuver.earliestUnixS");
        inRange(m.inclinationRad, 0, Math.PI, "maneuver.inclinationRad");
        finite(m.raanRad, "maneuver.raanRad");
        break;
      case "lambert":
      case "lowThrust":
        finite(m.departureUnixS, "maneuver.departureUnixS");
        finite(m.arrivalUnixS, "maneuver.arrivalUnixS");
        if (!(m.arrivalUnixS > m.departureUnixS)) throw new RangeError("maneuver arrival must be after departure");
        if (!m.target || typeof m.target !== "object") throw new RangeError("maneuver target must be orbital elements");
        validateOrbitalElements(m.target);
        break;
      case "qLaw":
        validateQLawGoal(m);
        break;
      case "lunarTransfer": {
        validateQLawGoal(m);
        const a = m.target.semiMajorAxisM;
        if (a === undefined) throw new RangeError("lunarTransfer target needs semiMajorAxisM");
        const e = m.target.eccentricity ?? 0;
        if (a * (1 - e) <= MOON_RADIUS_M + 30e3) throw new RangeError("lunarTransfer target periapsis must be at least 30 km above the Moon");
        if (a * (1 + e) >= 0.5 * MOON_SOI_RADIUS_M) throw new RangeError(`lunarTransfer target apoapsis must be below ${(0.5 * MOON_SOI_RADIUS_M / 1000).toFixed(0)} km`);
        if (m !== list[list.length - 1] && list.some(other => maneuverStartUnixS(other) > m.startUnixS)) throw new RangeError("lunarTransfer must be the last maneuver");
        break;
      }
      default:
        throw new RangeError("maneuver kind must be deltaV, coplanarTransfer, planeChange, lambert, lowThrust, qLaw or lunarTransfer");
    }
  }
}

export function cloneManeuver(m: Maneuver): Maneuver {
  switch (m.kind) {
    case "deltaV": return { ...m, deltaVRtnMps: [...m.deltaVRtnMps] as unknown as Vector3 };
    case "lambert": case "lowThrust": return { ...m, target: { ...m.target } };
    case "qLaw": case "lunarTransfer": {
      const copy = { ...m, target: { ...m.target } };
      if (m.weights) copy.weights = { ...m.weights };
      if (m.tolerances) copy.tolerances = { ...m.tolerances };
      return copy;
    }
    default: return { ...m };
  }
}

// ---------------------------------------------------------------- timeline types
export interface ResolvedBurn {
  readonly timeUnixS: number;
  readonly deltaVRtnMps: Vector3;
  readonly magnitudeMps: number;
}

/**
 * A concrete change that should let a skipped electric maneuver fly: more propellant, a
 * different electric thrust, a longer allowed duration (qLaw, lunarTransfer) or a later arrival
 * (lowThrust). Apply it with applyManeuverFix, or let resolveWithFixes iterate.
 */
export interface ManeuverFix {
  /** Propellant to add to the tank, kg. */
  readonly extraPropellantKg?: number;
  /** New electric thrust, N. */
  readonly electricThrustN?: number;
  /** New maximum duration for a qLaw or lunarTransfer maneuver, s. */
  readonly maxDurationS?: number;
  /** New arrival time for a lowThrust (or Lambert) rendezvous, Unix s. */
  readonly arrivalUnixS?: number;
  /** Short human-readable description, e.g. "+20 kg propellant, 52 mN thrust". */
  readonly summary: string;
}

export interface ResolvedManeuver {
  readonly id: string;
  readonly name: string;
  readonly kind: Maneuver["kind"];
  readonly status: "planned" | "skipped";
  /** Why a maneuver was skipped, or a note about how it was flown. */
  readonly message: string;
  /** For a skipped electric maneuver: a suggested change that should let it fly. */
  readonly fix?: ManeuverFix;
  readonly startUnixS: number;
  readonly endUnixS: number;
  readonly deltaVMps: number;
  readonly propellantKg: number;
  readonly massAfterKg: number;
  readonly burns: readonly ResolvedBurn[];
  readonly lowThrust?: LowThrustTransfer;
  /** Averaged Q-law result (qLaw maneuvers, and the Earth spiral of a lunarTransfer). */
  readonly qLaw?: QLawResult;
}

/** Steering law in use: the closed-form laws A-E, or powered lunar capture (thrust against the Moon-relative velocity). */
export type ThrustLaw = LowThrustLaw | QLawSteeringLaw | "capture";

export interface ThrustState {
  readonly maneuverId: string;
  readonly law: ThrustLaw;
  readonly accelerationMps2: number;
  /** Fraction of the electric thruster's rated thrust in use. */
  readonly throttle: number;
  readonly powerW: number;
}

interface Phase {
  readonly startUnixS: number;
  readonly propagator: Propagator;
  readonly elements: OrbitalElements;
  /** Sampled mean elements during a low-thrust transfer: [a, e, i, O, w, M] per point. */
  readonly grid?: { readonly stepS: number; readonly values: Float64Array; readonly count: number };
  /** Geocentric ECI states at increasing times (numerically flown lunar-transfer phases). */
  readonly cartesian?: { readonly timesUnixS: Float64Array; readonly states: Float64Array; readonly count: number };
  /** `elements` are Moon-centred (two-body about the Moon), after a lunar transfer. */
  readonly moonCentred?: boolean;
}

/** Mass between start and end: exponential decay at decayPerS, or linear when `linear` (constant thrust). */
interface MassKnot { readonly startUnixS: number; readonly endUnixS: number; readonly massStartKg: number; readonly massEndKg: number; readonly decayPerS: number; readonly linear?: boolean }
/** A thrust arc. `fullThrust` arcs run the electric thruster at full rating (acceleration = thrust / mass). */
interface ThrustArc { readonly maneuverId: string; readonly startUnixS: number; readonly endUnixS: number; readonly law: ThrustLaw; readonly accelerationMps2: number; readonly fullThrust?: boolean }

const mod = (x: number, m: number): number => ((x % m) + m) % m;

function stateOf(el: OrbitalElements, propagator: Propagator, timeUnixS: number, mu: number): CartesianState<"ECI"> {
  return propagator === "twoBody" ? propagateTwoBody(el, timeUnixS, mu) : propagateJ2(el, timeUnixS, mu);
}

function meanMotion(el: OrbitalElements, propagator: Propagator, mu: number): number {
  return propagator === "j2" ? j2SecularRates(el.semiMajorAxisM, el.eccentricity, el.inclinationRad)[2] : Math.sqrt(mu / el.semiMajorAxisM ** 3);
}

function meanAt(el: OrbitalElements, propagator: Propagator, timeUnixS: number, mu: number): OrbitalElements {
  if (propagator === "j2") return propagateMeanElementsJ2(el, timeUnixS);
  return { ...el, meanAnomalyRad: el.meanAnomalyRad + meanMotion(el, propagator, mu) * (timeUnixS - el.epochUnixS), epochUnixS: timeUnixS };
}

function meanFromTrue(nu: number, e: number): number {
  const E = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2));
  return E - e * Math.sin(E);
}

/** Next time at or after `afterUnixS` at which the (mean-element) orbit reaches true anomaly nu. */
function timeAtTrueAnomaly(el: OrbitalElements, propagator: Propagator, nu: number, afterUnixS: number, mu: number): number {
  const snap = meanAt(el, propagator, afterUnixS, mu);
  return afterUnixS + mod(meanFromTrue(nu, el.eccentricity) - snap.meanAnomalyRad, TAU) / meanMotion(el, propagator, mu);
}

function burnAt(el: OrbitalElements, propagator: Propagator, timeUnixS: number, dvRtn: Vector3, mu: number): { after: OrbitalElements; state: CartesianState<"ECI"> } {
  const state = stateOf(el, propagator, timeUnixS, mu);
  const dv = rtnToEci(rtnBasis(state), dvRtn);
  return { after: elementsFromState({ ...state, velocityMps: add(state.velocityMps, dv) }, mu), state };
}

class Skip extends Error {
  readonly fix: ManeuverFix | undefined;
  constructor(message: string, fix?: ManeuverFix) { super(message); this.fix = fix; }
}

interface Diagnosis { readonly message: string; readonly fix?: ManeuverFix | undefined }

function fixSummary(fix: Omit<ManeuverFix, "summary">, startUnixS?: number): string {
  const parts: string[] = [];
  if (fix.extraPropellantKg !== undefined) parts.push(`+${fix.extraPropellantKg} kg propellant`);
  if (fix.electricThrustN !== undefined) parts.push(`${roundUp2(fix.electricThrustN * 1000)} mN thrust`);
  if (fix.maxDurationS !== undefined) parts.push(`${Math.ceil(fix.maxDurationS / 86400)} days allowed`);
  if (fix.arrivalUnixS !== undefined && startUnixS !== undefined) {
    const h = (fix.arrivalUnixS - startUnixS) / 3600;
    parts.push(h < 48 ? `${Math.ceil(h)} h transfer` : `${(h / 24).toFixed(1)} d transfer`);
  }
  return parts.join(", ");
}

function makeFix(fix: Omit<ManeuverFix, "summary">, startUnixS?: number): ManeuverFix | undefined {
  const clean = Object.fromEntries(Object.entries(fix).filter(([, v]) => v !== undefined && Number.isFinite(v))) as Omit<ManeuverFix, "summary">;
  if (!Object.keys(clean).length) return undefined;
  return { ...clean, summary: fixSummary(clean, startUnixS) };
}

/**
 * Departure thrust/mass, m/s², at which the lunar encounter and capture are flown successfully.
 * Below it the spiral is too slow to be steered into the Moon's sphere of influence; above it the
 * spacecraft meets the Moon too fast to capture and hits it or is thrown out of Earth orbit.
 * Measured with solveLunarArrival from GTO and LEO (examples/lowthrust-moon-spiral.json flies 1).
 */
export const LUNAR_TRANSFER_ACCELERATION_MPS2 = { min: 0.5e-3, max: 1.5e-3 } as const;

/**
 * Typical low-thrust Δv, m/s, from a geocentric start orbit to a lunar orbit of the given
 * semi-major axis: the circular speed at the start orbit's semi-major axis (the spiral out), the
 * circular speed of the lunar orbit (the spiral down) and 1.9 km/s for phasing, encounter and
 * capture. Fits solveLunarArrival runs from LEO, GTO and GEO at 0.5-1.5 mm/s² to about 30%; single
 * runs scatter that much because the flight through the encounter is chaotic.
 */
export function typicalLunarTransferDeltaV(startSemiMajorAxisM: number, lunarSemiMajorAxisM: number): number {
  return Math.sqrt(EARTH_MU_M3_S2 / startSemiMajorAxisM) + Math.sqrt(MOON_GM_M3_S2 / lunarSemiMajorAxisM) + 1900;
}

/** Rounds up to two significant figures, for suggested settings. */
function roundUp2(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return x;
  const step = 10 ** (Math.floor(Math.log10(x)) - 1);
  return Number((Math.ceil(x / step - 1e-9) * step).toPrecision(3));
}

/**
 * Rough Δv estimate, m/s, for a fixed-law Q-law transfer from `from` to `target` (Edelbaum
 * circular/plane bound combined with the law-B eccentricity cost, scaled for fixed-law overhead).
 */
export function estimateQLawDeltaV(from: OrbitalElements, target: QLawTarget, mu = EARTH_MU_M3_S2): number {
  const a0 = from.semiMajorAxisM;
  const a1 = target.semiMajorAxisM ?? a0;
  const v0 = Math.sqrt(mu / a0);
  const v1 = Math.sqrt(mu / a1);
  const di = target.inclinationRad !== undefined ? Math.abs(target.inclinationRad - from.inclinationRad) : 0;
  const edelbaum = Math.sqrt(Math.max(0, v0 * v0 - 2 * v0 * v1 * Math.cos(Math.PI * di / 2) + v1 * v1));
  const e0 = Math.min(0.99, Math.max(0, from.eccentricity));
  const e1 = target.eccentricity !== undefined ? Math.min(0.99, Math.max(0, target.eccentricity)) : e0;
  const dvE = (2 / 3) * Math.min(v0, v1) * Math.abs(Math.asin(e1) - Math.asin(e0));
  return 1.35 * Math.hypot(edelbaum, dvE);
}

function qLawFailure(
  result: QLawResult,
  flight: { target: QLawTarget; maxDurationS: number; massKg: number; dryMassKg: number; thrustN: number; ispS: number; mu: number },
): Diagnosis {
  const c = flight.ispS * STANDARD_GRAVITY_MPS2;
  const tank = flight.massKg - flight.dryMassKg;
  const holds = c * Math.log(flight.massKg / flight.dryMassKg);
  const remDv = estimateQLawDeltaV(result.final, flight.target, flight.mu);
  const totalDv = result.deltaVMps + remDv;
  const gaps: string[] = [];
  if (flight.target.semiMajorAxisM !== undefined && Math.abs(result.final.semiMajorAxisM - flight.target.semiMajorAxisM) > 1000) {
    gaps.push(`a ${(result.final.semiMajorAxisM / 1000).toFixed(0)} vs ${(flight.target.semiMajorAxisM / 1000).toFixed(0)} km`);
  }
  if (flight.target.eccentricity !== undefined && Math.abs(result.final.eccentricity - flight.target.eccentricity) > 1e-3) {
    gaps.push(`e ${result.final.eccentricity.toFixed(3)} vs ${flight.target.eccentricity.toFixed(3)}`);
  }
  if (flight.target.inclinationRad !== undefined && Math.abs(result.final.inclinationRad - flight.target.inclinationRad) > 1e-3) {
    gaps.push(`i ${(result.final.inclinationRad * 180 / Math.PI).toFixed(1)}° vs ${(flight.target.inclinationRad * 180 / Math.PI).toFixed(1)}°`);
  }
  const reached = gaps.length ? ` (reached ${gaps.join(", ")})` : "";
  if (result.status === "invalidOrbit") {
    const tRp = flight.target.semiMajorAxisM !== undefined ? flight.target.semiMajorAxisM * (1 - (flight.target.eccentricity ?? 0)) : Infinity;
    if (tRp <= 6378137) return { message: "Target periapsis is below the Earth's surface; raise target a or reduce e." };
    return { message: `Orbit left the valid range (periapsis below the surface or e >= 1)${reached}. Try a gentler target or smaller eccentricity change.` };
  }
  if (result.status === "propellant") {
    const needProp = roundUp2(flight.dryMassKg * Math.expm1((totalDv * 1.15) / c));
    const extra = roundUp2(Math.max(needProp - tank, 0.1 * tank, 1));
    // More propellant means more mass and a slower spiral: keep the thrust/mass of today.
    const thrust = flight.thrustN * (flight.dryMassKg + tank + extra) / flight.massKg;
    return {
      message: `Runs out of propellant after ${(result.deltaVMps / 1000).toFixed(2)} km/s (all ${tank.toFixed(1)} kg)${reached}. Transfer needs roughly ${(totalDv / 1000).toFixed(1)} km/s (tank holds ${(holds / 1000).toFixed(1)} km/s): try about ${needProp} kg of propellant.`,
      fix: makeFix({ extraPropellantKg: extra, electricThrustN: roundUp2(thrust * 1000) / 1000 }),
    };
  }
  const elapsedDays = (result.endUnixS - result.startUnixS) / 86400;
  const duty = Math.max(0.25, result.thrustTimeS / Math.max(1, result.endUnixS - result.startUnixS));
  const avgAccel = flight.thrustN / Math.max(flight.dryMassKg, (flight.massKg + result.finalMassKg) / 2);
  const estDays = roundUp2(Math.max(elapsedDays + 1, result.deltaVMps > 10 ? elapsedDays * (totalDv / result.deltaVMps) * 1.1 : totalDv / (avgAccel * duty * 86400)));
  const maxDays = flight.maxDurationS / 86400;
  const needThrustMn = roundUp2(flight.thrustN * 1000 * (estDays / Math.max(1, maxDays)));
  const needProp = totalDv > holds ? roundUp2(flight.dryMassKg * Math.expm1((totalDv * 1.15) / c)) : null;
  const tankNote = needProp !== null ? ` Also needs about ${needProp} kg of propellant.` : "";
  // The fix keeps the allowed duration and raises thrust, with 20% margin (a fixed-law spiral
  // slows as it nears the target, so the extrapolated duration runs short).
  return {
    message: `Target not reached within ${maxDays.toFixed(0)} days${reached}. Try allowing about ${estDays} days, or raising electric thrust to ~${needThrustMn} mN.${tankNote}`,
    fix: makeFix({
      electricThrustN: roundUp2(needThrustMn * 1.2) / 1000,
      ...(needProp !== null ? { extraPropellantKg: roundUp2(needProp - tank) } : {}),
    }),
  };
}

function lowThrustFailure(
  current: OrbitalElements,
  target: OrbitalElements,
  departureUnixS: number,
  arrivalUnixS: number,
  accelMps2: number,
  massKg: number,
  propellantLeftKg: number,
  ispS: number,
): Diagnosis {
  const est = estimateLowThrustTransfer(current, target, accelMps2);
  if (est.domainError) return { message: `Closed-form low-thrust unavailable: ${est.domainError}.` };
  const spanH = (arrivalUnixS - departureUnixS) / 3600;
  const alt = findFeasibleLowThrustTransfer(current, target, { departureUnixS, maxAccelerationMps2: accelMps2 });
  if (alt) {
    const altDays = (alt.arrivalUnixS - departureUnixS) / 86400;
    const altHours = Math.ceil((alt.arrivalUnixS - departureUnixS) / 3600);
    const usedKg = massKg * (1 - Math.exp(-alt.deltaVMps / (ispS * STANDARD_GRAVITY_MPS2)));
    const short = usedKg > propellantLeftKg;
    const propNote = short ? ` (needs ${usedKg.toFixed(1)} kg propellant, ${propellantLeftKg.toFixed(1)} kg left)` : "";
    return {
      message: `No feasible low-thrust schedule in ${spanH < 48 ? `${spanH.toFixed(1)} h` : `${(spanH / 24).toFixed(1)} d`} at ${(accelMps2 * 1000).toFixed(2)} mm/s²; try ~${altHours} h (${altDays.toFixed(1)} d, Δv ≈ ${alt.deltaVMps.toFixed(0)} m/s)${propNote}.`,
      fix: makeFix({
        arrivalUnixS: departureUnixS + altHours * 3600,
        ...(short ? { extraPropellantKg: roundUp2(1.1 * (usedKg - propellantLeftKg)) } : {}),
      }, departureUnixS),
    };
  }
  const minDays = est.minDurationS / 86400;
  // Nothing within a year: double the thrust (the fix is re-checked when applied).
  return {
    message: `No feasible closed-form low-thrust schedule within a year at ${(accelMps2 * 1000).toFixed(2)} mm/s² (rough Δv ${(est.deltaVMps / 1000).toFixed(2)} km/s, ≥${minDays.toFixed(0)} d). Increase electric thrust, or use Q-law transfer for large orbit changes.`,
    fix: makeFix({ electricThrustN: roundUp2(2 * accelMps2 * massKg * 1000) / 1000 }),
  };
}

/**
 * Why a lunar transfer did not arrive, and what to change: thrust outside
 * LUNAR_TRANSFER_ACCELERATION_MPS2, and a tank short of typicalLunarTransferDeltaV plus 30% (the
 * scatter between runs). Settings are suggested, not promised: the outcome turns on changes far
 * smaller than any setting can be typed, so a near miss is best rescued by nudging thrust or date.
 */
function lunarTransferFailure(
  result: LunarArrivalResult,
  flight: { startUnixS: number; maxDurationS: number; massKg: number; dryMassKg: number; thrustN: number; ispS: number; startSemiMajorAxisM: number; lunarSemiMajorAxisM: number },
): Diagnosis {
  const { min, max } = LUNAR_TRANSFER_ACCELERATION_MPS2;
  const mmps2 = (a: number): string => `${(a * 1000).toFixed(2)} mm/s²`;
  const kmps = (v: number): string => `${(v / 1000).toFixed(1)} km/s`;
  const day = Math.max(0, (result.endUnixS - flight.startUnixS) / 86400).toFixed(0);
  const where = `the ${result.mode} phase on day ${day}`;
  const tank = flight.massKg - flight.dryMassKg;
  const lead = {
    propellant: `Runs out of propellant in ${where}, after ${(result.deltaVMps / 1000).toFixed(2)} km/s (all ${tank.toFixed(1)} kg)`,
    timeLimit: `Lunar orbit not reached within ${(flight.maxDurationS / 86400).toFixed(0)} days (still in the ${result.mode} phase)`,
    impact: `Hits the Moon or the Earth in ${where}`,
    escaped: `A lunar flyby throws the spacecraft out of Earth orbit in ${where}`,
    invalidOrbit: `The spiral leaves the valid orbit range on day ${day}`,
    arrived: "Arrived",
  }[result.status];
  const accel = flight.thrustN / flight.massKg;
  const thrustOff = accel < min || accel > max;
  const parts = [thrustOff ? `${lead}; thrust/mass ${mmps2(accel)} is ${accel < min ? "below" : "above"} the ${(min * 1000).toFixed(1)}–${(max * 1000).toFixed(1)} mm/s² the lunar encounter and capture work at.` : `${lead}.`];

  const c = flight.ispS * STANDARD_GRAVITY_MPS2;
  const holds = c * Math.log(flight.massKg / flight.dryMassKg);
  const typical = typicalLunarTransferDeltaV(flight.startSemiMajorAxisM, flight.lunarSemiMajorAxisM);
  const propellant = holds < 1.3 * typical ? roundUp2(flight.dryMassKg * Math.expm1(1.3 * typical / c)) : null;
  const departure = flight.dryMassKg + (propellant ?? tank);
  const newAccel = flight.thrustN / departure;
  // 1 mm/s² is the middle of the window: thrust in mN equals the departure mass in kg.
  const thrust = propellant !== null || newAccel < min || newAccel > max ? `${roundUp2(departure)} mN of thrust (1 mm/s² at departure)` : null;
  const suggest = [...(propellant !== null ? [`${propellant} kg of propellant`] : []), ...(thrust !== null ? [thrust] : [])];
  if (propellant !== null) parts.push(`From this orbit a transfer takes about ${kmps(typical)} (up to ${kmps(1.3 * typical)} as runs scatter) and the tank holds ${kmps(holds)}: try about ${suggest.join(" and ")}.`);
  else if (thrust !== null) parts.push(`Try about ${thrust}.`);
  const nudge = `nudge the thrust by 10–20% or start a few days later${result.status === "timeLimit" ? ", or allow more days" : ""}`;
  parts.push(suggest.length
    ? `The encounter is sensitive to small changes: if it still misses, ${nudge}.`
    : `The encounter is sensitive to small changes, so ${nudge}.`);
  // Fix: the sizing above, or else a 15% thrust nudge (down when near the top of the window).
  const thrustN = thrust !== null ? roundUp2(departure) / 1000
    : propellant === null ? flight.thrustN * (newAccel * 1.15 > max ? 0.85 : 1.15) : undefined;
  const fix = makeFix({
    ...(propellant !== null ? { extraPropellantKg: roundUp2(propellant - tank) } : {}),
    ...(thrustN !== undefined ? { electricThrustN: roundUp2(thrustN * 1000) / 1000 } : {}),
    ...(result.status === "timeLimit" ? { maxDurationS: Math.max(flight.maxDurationS * 1.5, 365 * 86400) } : {}),
  });
  return { message: parts.join(" "), ...(fix ? { fix } : {}) };
}

/** Cubic Hermite interpolation of sampled ECI states (positions with their velocities). */
function hermiteState(c: { readonly timesUnixS: Float64Array; readonly states: Float64Array; readonly count: number }, t: number): CartesianState<"ECI"> {
  const times = c.timesUnixS;
  let lo = 0;
  let hi = c.count - 1;
  if (t <= times[0]!) hi = 0;
  else if (t >= times[hi]!) lo = hi;
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid]! <= t) lo = mid; else hi = mid;
    }
  }
  const s = c.states;
  if (lo === hi) {
    const o = lo * 6;
    return { frame: "ECI", timeUnixS: t, positionM: [s[o]!, s[o + 1]!, s[o + 2]!], velocityMps: [s[o + 3]!, s[o + 4]!, s[o + 5]!] };
  }
  const h = times[hi]! - times[lo]!;
  const u = (t - times[lo]!) / h;
  const h00 = 2 * u ** 3 - 3 * u * u + 1, h10 = u ** 3 - 2 * u * u + u, h01 = -2 * u ** 3 + 3 * u * u, h11 = u ** 3 - u * u;
  const d00 = (6 * u * u - 6 * u) / h, d10 = 3 * u * u - 4 * u + 1, d01 = (-6 * u * u + 6 * u) / h, d11 = 3 * u * u - 2 * u;
  const a = lo * 6;
  const b = hi * 6;
  const p: number[] = [];
  const v: number[] = [];
  for (let j = 0; j < 3; j++) {
    p.push(h00 * s[a + j]! + h10 * h * s[a + 3 + j]! + h01 * s[b + j]! + h11 * h * s[b + 3 + j]!);
    v.push(d00 * s[a + j]! + d10 * s[a + 3 + j]! + d01 * s[b + j]! + d11 * s[b + 3 + j]!);
  }
  return { frame: "ECI", timeUnixS: t, positionM: p as unknown as Vector3, velocityMps: v as unknown as Vector3 };
}

// ---------------------------------------------------------------- timeline
/** The last of a list in time order that has started by `timeUnixS`, or −1. */
function lastStarted(list: readonly { readonly startUnixS: number }[], timeUnixS: number): number {
  let lo = -1, hi = list.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.startUnixS <= timeUnixS) lo = mid; else hi = mid;
  }
  return lo;
}

export class ManeuverTimeline {
  readonly maneuvers: readonly ResolvedManeuver[];
  readonly dryMassKg: number;
  readonly initialPropellantKg: number;
  readonly propulsion: PropulsionSystem | null;
  private readonly phases: Phase[];
  private readonly massKnots: MassKnot[];
  private readonly arcs: ThrustArc[];
  private readonly mu: number;

  constructor(satellite: { orbit: OrbitalElements; propagator?: string; propulsion?: PropulsionSystem; maneuvers?: readonly Maneuver[] }, mu = EARTH_MU_M3_S2) {
    this.mu = mu;
    const propagator: Propagator = satellite.propagator === "twoBody" ? "twoBody" : "j2";
    const propulsion = satellite.propulsion ?? null;
    this.propulsion = propulsion;
    this.dryMassKg = propulsion?.dryMassKg ?? 0;
    this.initialPropellantKg = propulsion?.propellantMassKg ?? 0;
    this.phases = [{ startUnixS: -Infinity, propagator, elements: satellite.orbit }];
    this.massKnots = [];
    this.arcs = [];
    const resolved: ResolvedManeuver[] = [];
    let current: OrbitalElements = satellite.orbit;
    let currentProp: Propagator = propagator;
    let mass = this.dryMassKg + this.initialPropellantKg;
    let lastEnd = -Infinity;
    let afterLunar = false;
    const sorted = [...(satellite.maneuvers ?? [])].sort((p, q) => maneuverStartUnixS(p) - maneuverStartUnixS(q));
    const g0 = STANDARD_GRAVITY_MPS2;

    for (const m of sorted) {
      const start = maneuverStartUnixS(m);
      const base = { id: m.id, name: m.name, kind: m.kind };
      const skip = (message: string, fix?: ManeuverFix | undefined): void => {
        resolved.push({ ...base, status: "skipped", message, ...(fix ? { fix } : {}), startUnixS: start, endUnixS: start, deltaVMps: 0, propellantKg: 0, massAfterKg: mass, burns: [] });
      };
      if (!propulsion) { skip("No propulsion system"); continue; }
      if (afterLunar) { skip("Follows a lunar transfer; maneuvers about the Moon are not supported"); continue; }
      if (start < lastEnd) { skip("Starts before the previous maneuver ends"); continue; }
      const propellantLeft = mass - this.dryMassKg;
      const chemicalUse = (dv: number, m0: number): number => m0 * (1 - Math.exp(-dv / (propulsion.chemicalIspS * g0)));
      try {
        if (m.kind === "qLaw" || m.kind === "lunarTransfer") {
          if (!(propulsion.electricThrustN > 0)) throw new Skip("No electric thrust available");
          const startEl = meanAt(current, currentProp, m.startUnixS, mu);
          const common = {
            startUnixS: m.startUnixS, maxDurationS: m.maxDurationS, thrustN: propulsion.electricThrustN, ispS: propulsion.electricIspS,
            initialMassKg: mass, dryMassKg: this.dryMassKg, eclipses: m.eclipses ?? true, effectivity: m.effectivity ?? 0.2,
          };
          const addSpiral = (result: QLawResult, propagatorUsed: Propagator): void => {
            const span = result.endUnixS - result.startUnixS;
            if (span > 0) {
              const stepS = Math.max(GRID_STEP_S, span / MAX_GRID_POINTS);
              const count = Math.ceil(span / stepS) + 1;
              const values = new Float64Array(count * 6);
              for (let k = 0; k < count; k++) {
                const el = qLawElementsAt(result, Math.min(result.endUnixS, result.startUnixS + k * stepS));
                values.set([el.semiMajorAxisM, el.eccentricity, el.inclinationRad, el.raanRad, el.argumentOfPeriapsisRad, el.meanAnomalyRad], k * 6);
              }
              this.phases.push({ startUnixS: result.startUnixS, propagator: propagatorUsed, elements: startEl, grid: { stepS, values, count } });
            }
            for (const seg of result.segments) {
              if (seg.law === null) continue;
              const next = result.segments[result.segments.indexOf(seg) + 1];
              const massEnd = next ? next.massStartKg : result.finalMassKg;
              this.massKnots.push({ startUnixS: seg.startUnixS, endUnixS: seg.startUnixS + seg.durationS, massStartKg: seg.massStartKg, massEndKg: massEnd, decayPerS: 0, linear: true });
            }
            for (const arc of qLawThrustIntervals(result)) {
              this.arcs.push({ maneuverId: m.id, startUnixS: arc.startUnixS, endUnixS: arc.endUnixS, law: arc.law, accelerationMps2: 0, fullThrust: true });
            }
          };
          if (m.kind === "qLaw") {
            const body = currentProp === "j2" ? EARTH_QLAW_BODY : { ...EARTH_QLAW_BODY, j2: 0 };
            if (m.target.semiMajorAxisM !== undefined && m.target.semiMajorAxisM * (1 - (m.target.eccentricity ?? 0)) <= body.radiusM) {
              throw new Skip("Target periapsis is below the Earth's surface; raise target a or reduce e.");
            }
            const result = solveQLaw(startEl, { ...common, target: m.target, ...(m.weights ? { weights: m.weights } : {}), ...(m.tolerances ? { tolerances: m.tolerances } : {}), body });
            if (result.status !== "converged") {
              const d = qLawFailure(result, {
                target: m.target, maxDurationS: m.maxDurationS, massKg: mass, dryMassKg: this.dryMassKg,
                thrustN: propulsion.electricThrustN, ispS: propulsion.electricIspS, mu,
              });
              throw new Skip(d.message, d.fix);
            }
            addSpiral(result, currentProp);
            const final: OrbitalElements = { ...result.final, raanRad: mod(result.final.raanRad, TAU), argumentOfPeriapsisRad: mod(result.final.argumentOfPeriapsisRad, TAU), meanAnomalyRad: mod(result.final.meanAnomalyRad, TAU) };
            this.phases.push({ startUnixS: result.endUnixS, propagator: currentProp, elements: final });
            mass = result.finalMassKg;
            current = final;
            lastEnd = result.endUnixS;
            const arcs = result.segments.filter(seg => seg.law !== null).length;
            resolved.push({
              ...base, status: "planned", message: `Electric Q-law, ${arcs} arcs over ${((result.endUnixS - result.startUnixS) / 86400).toFixed(1)} days`,
              startUnixS: m.startUnixS, endUnixS: result.endUnixS, deltaVMps: result.deltaVMps, propellantKg: result.propellantKg, massAfterKg: mass, burns: [], qLaw: result,
            });
            continue;
          }
          // lunarTransfer
          const result = solveLunarArrival(startEl, {
            ...common, lunarTarget: m.target, ...(m.weights ? { lunarWeights: m.weights } : {}), ...(m.tolerances ? { lunarTolerances: m.tolerances } : {}),
          });
          if (result.status !== "arrived") {
            const d = lunarTransferFailure(result, {
              startUnixS: m.startUnixS, maxDurationS: m.maxDurationS, massKg: mass, dryMassKg: this.dryMassKg, thrustN: propulsion.electricThrustN, ispS: propulsion.electricIspS,
              startSemiMajorAxisM: startEl.semiMajorAxisM, lunarSemiMajorAxisM: m.target.semiMajorAxisM ?? 4000e3,
            });
            throw new Skip(d.message, d.fix);
          }
          addSpiral(result.spiral, "j2");
          const S = result.samples;
          this.phases.push({ startUnixS: result.handoffUnixS, propagator: "twoBody", elements: result.spiral.final, cartesian: { timesUnixS: S.timesUnixS, states: S.states, count: S.count } });
          let runStart = -1;
          for (let k = 0; k < S.count; k++) {
            const code = S.thrust[k]!;
            const prev = k > 0 ? S.thrust[k - 1]! : 0;
            if (code !== prev || k === S.count - 1) {
              if (runStart >= 0 && prev !== 0) {
                const t0 = S.timesUnixS[runStart]!;
                const t1 = S.timesUnixS[k]!;
                this.massKnots.push({ startUnixS: t0, endUnixS: t1, massStartKg: S.massKg[runStart]!, massEndKg: S.massKg[k]!, decayPerS: 0, linear: true });
                this.arcs.push({ maneuverId: m.id, startUnixS: t0, endUnixS: t1, law: prev === 6 ? "capture" : (["A", "B", "C", "D", "E"] as const)[prev - 1]!, accelerationMps2: 0, fullThrust: true });
              }
              runStart = code !== 0 ? k : -1;
            }
          }
          const lunar = result.finalLunarElements!;
          this.phases.push({ startUnixS: result.endUnixS, propagator: "twoBody", elements: lunar, moonCentred: true });
          mass = result.finalMassKg;
          lastEnd = result.endUnixS;
          afterLunar = true;
          const days = (t: number): string => ((t - m.startUnixS) / 86400).toFixed(0);
          resolved.push({
            ...base, status: "planned",
            message: `Electric, spiral ${days(result.handoffUnixS)} d, captured at day ${result.captureUnixS === null ? "?" : days(result.captureUnixS)}, lunar orbit at day ${days(result.endUnixS)}: ${(lunar.semiMajorAxisM / 1000).toFixed(0)} km, e ${lunar.eccentricity.toFixed(3)}, i ${(lunar.inclinationRad * 180 / Math.PI).toFixed(1)}°`,
            startUnixS: m.startUnixS, endUnixS: result.endUnixS, deltaVMps: result.deltaVMps, propellantKg: result.propellantKg, massAfterKg: mass, burns: [], qLaw: result.spiral,
          });
          continue;
        }

        // Impulsive goals produce a list of burns plus the phases they create.
        if (m.kind === "lowThrust") {
          if (currentProp !== "j2") throw new Skip("Low-thrust maneuvers need the J2 propagator");
          if (!(propulsion.electricThrustN > 0)) throw new Skip("No electric thrust available");
          const accel = propulsion.electricThrustN / mass;
          const est = estimateLowThrustTransfer(current, m.target, accel);
          if (est.domainError) throw new Skip(`Closed-form low-thrust unavailable: ${est.domainError}.`);
          const transfer = solveLowThrustTransfer(current, m.target, {
            departureUnixS: m.departureUnixS, arrivalUnixS: m.arrivalUnixS, maxAccelerationMps2: accel,
          });
          if (!transfer) {
            const d = lowThrustFailure(current, m.target, m.departureUnixS, m.arrivalUnixS, accel, mass, propellantLeft, propulsion.electricIspS);
            throw new Skip(d.message, d.fix);
          }
          const decayScale = propulsion.electricIspS * g0;
          // Propellant from the flown arcs (acceleration x duration), not the summed estimate.
          const flownDv = transfer.segments.reduce((sum, seg) => sum + (seg.law ? seg.accelerationMps2 * seg.durationS : 0), 0);
          const used = mass * (1 - Math.exp(-flownDv / decayScale));
          if (used > propellantLeft + 1e-9) {
            throw new Skip(`Needs ${used.toFixed(2)} kg of propellant, ${propellantLeft.toFixed(2)} kg left`, makeFix({ extraPropellantKg: roundUp2(1.1 * (used - propellantLeft)) }));
          }
          const span = m.arrivalUnixS - m.departureUnixS;
          const stepS = Math.max(GRID_STEP_S, span / MAX_GRID_POINTS);
          const count = Math.ceil(span / stepS) + 1;
          const times = Array.from({ length: count }, (_, k) => Math.min(m.arrivalUnixS, m.departureUnixS + k * stepS));
          const sampled = propagateLowThrustTransfer(transfer, times, INTEGRATION_STEP_S);
          const values = new Float64Array(count * 6);
          sampled.forEach((el, k) => values.set([el.semiMajorAxisM, el.eccentricity, el.inclinationRad, el.raanRad, el.argumentOfPeriapsisRad, el.meanAnomalyRad], k * 6));
          const final = sampled[count - 1]!;
          this.phases.push({ startUnixS: m.departureUnixS, propagator: "j2", elements: sampled[0]!, grid: { stepS, values, count } });
          this.phases.push({ startUnixS: m.arrivalUnixS, propagator: "j2", elements: final });
          let mArc = mass;
          for (const seg of transfer.segments) {
            if (seg.law === null || seg.accelerationMps2 <= 0 || seg.durationS <= 0) continue;
            const decay = seg.accelerationMps2 / decayScale;
            const mEnd = mArc * Math.exp(-decay * seg.durationS);
            this.massKnots.push({ startUnixS: seg.startUnixS, endUnixS: seg.startUnixS + seg.durationS, massStartKg: mArc, massEndKg: mEnd, decayPerS: decay });
            this.arcs.push({ maneuverId: m.id, startUnixS: seg.startUnixS, endUnixS: seg.startUnixS + seg.durationS, law: seg.law, accelerationMps2: seg.accelerationMps2 });
            mArc = mEnd;
          }
          mass = mArc;
          current = final;
          currentProp = "j2";
          lastEnd = m.arrivalUnixS;
          const p = magnitude(subtract(propagateJ2(final, m.arrivalUnixS).positionM, propagateJ2(propagateMeanElementsJ2(m.target, m.arrivalUnixS), m.arrivalUnixS).positionM));
          resolved.push({
            ...base, status: "planned", message: `Electric, ${transfer.segments.filter(s => s.law).length} arcs, arrival miss ${(p / 1000).toFixed(2)} km`,
            startUnixS: m.departureUnixS, endUnixS: m.arrivalUnixS, deltaVMps: transfer.deltaVMps, propellantKg: used, massAfterKg: mass, burns: [], lowThrust: transfer,
          });
          continue;
        }

        const burns: ResolvedBurn[] = [];
        const newPhases: Phase[] = [];
        let next = current;
        const nextProp = currentProp;
        let end = start;
        let note = "Chemical";
        const addBurn = (timeUnixS: number, dvRtn: Vector3): void => {
          burns.push({ timeUnixS, deltaVRtnMps: dvRtn, magnitudeMps: magnitude(dvRtn) });
        };
        switch (m.kind) {
          case "deltaV": {
            next = burnAt(current, currentProp, m.timeUnixS, m.deltaVRtnMps, mu).after;
            addBurn(m.timeUnixS, m.deltaVRtnMps);
            newPhases.push({ startUnixS: m.timeUnixS, propagator: currentProp, elements: next });
            break;
          }
          case "coplanarTransfer": {
            const snap = meanAt(current, currentProp, m.earliestUnixS, mu);
            const to: OrbitalElements = { ...snap, semiMajorAxisM: m.semiMajorAxisM, eccentricity: m.eccentricity, argumentOfPeriapsisRad: m.argumentOfPeriapsisRad };
            if (to.semiMajorAxisM * (1 - to.eccentricity) <= 6378137) throw new Skip("Target periapsis is below the Earth's surface");
            const plan = coplanarApsisTransfer({ ...snap, raanRad: mod(snap.raanRad, TAU), argumentOfPeriapsisRad: mod(snap.argumentOfPeriapsisRad, TAU), meanAnomalyRad: mod(snap.meanAnomalyRad, TAU) }, to, mu);
            const t1 = timeAtTrueAnomaly(current, currentProp, plan.departureTrueAnomalyRad, m.earliestUnixS, mu);
            const transfer = burnAt(current, currentProp, t1, plan.departureBurn.deltaVRtnMps, mu).after;
            const t2 = t1 + plan.transferTimeS;
            next = burnAt(transfer, "twoBody", t2, plan.arrivalBurn.deltaVRtnMps, mu).after;
            addBurn(t1, plan.departureBurn.deltaVRtnMps);
            addBurn(t2, plan.arrivalBurn.deltaVRtnMps);
            newPhases.push({ startUnixS: t1, propagator: "twoBody", elements: transfer }, { startUnixS: t2, propagator: currentProp, elements: next });
            end = t2;
            note = `Chemical, transfer ${(plan.transferTimeS / 60).toFixed(0)} min`;
            break;
          }
          case "planeChange": {
            // Find the node time with the satellite's own propagator (J2 moves the node).
            let t = m.earliestUnixS;
            let nodeTime = t;
            for (let k = 0; k < 4; k++) {
              const snap = meanAt(current, currentProp, t, mu);
              const plan = planeChangeManeuver({ ...snap, raanRad: mod(snap.raanRad, TAU), argumentOfPeriapsisRad: mod(snap.argumentOfPeriapsisRad, TAU), meanAnomalyRad: mod(snap.meanAnomalyRad, TAU) }, m.inclinationRad, m.raanRad, mu);
              nodeTime = plan.burn.timeUnixS;
              if (plan.burn.magnitudeMps === 0) break;
              t = Math.max(m.earliestUnixS, nodeTime - 60);
            }
            const state = stateOf(current, currentProp, nodeTime, mu);
            const rHat = scale(state.positionM, 1 / magnitude(state.positionM));
            const h2: Vector3 = [Math.sin(m.raanRad) * Math.sin(m.inclinationRad), -Math.cos(m.raanRad) * Math.sin(m.inclinationRad), Math.cos(m.inclinationRad)];
            const basis = rtnBasis(state);
            const vr = dot(state.velocityMps, rHat);
            const vt = dot(state.velocityMps, basis.transverse);
            const t2 = cross(h2, rHat);
            const newV = add(scale(rHat, vr), scale(t2, vt / magnitude(t2)));
            const dvRtn = eciToRtn(basis, subtract(newV, state.velocityMps));
            next = elementsFromState({ ...state, velocityMps: newV }, mu);
            addBurn(nodeTime, dvRtn);
            newPhases.push({ startUnixS: nodeTime, propagator: currentProp, elements: next });
            end = nodeTime;
            break;
          }
          case "lambert": {
            const plan = lambertTransfer(current, m.target, m.departureUnixS, m.arrivalUnixS, { propagator: currentProp, mu });
            const targetState = stateOf(m.target, currentProp, m.arrivalUnixS, mu);
            next = elementsFromState(targetState, mu);
            addBurn(m.departureUnixS, plan.departureBurn.deltaVRtnMps);
            addBurn(m.arrivalUnixS, plan.arrivalBurn.deltaVRtnMps);
            newPhases.push({ startUnixS: m.departureUnixS, propagator: "twoBody", elements: plan.transferOrbit }, { startUnixS: m.arrivalUnixS, propagator: currentProp, elements: next });
            end = m.arrivalUnixS;
            note = `Chemical, rendezvous after ${((m.arrivalUnixS - m.departureUnixS) / 60).toFixed(0)} min`;
            break;
          }
        }
        if (next.semiMajorAxisM * (1 - next.eccentricity) <= 6378137) throw new Skip("Resulting periapsis is below the Earth's surface");
        let m1 = mass;
        const knots: MassKnot[] = [];
        for (const burn of burns) {
          const m2 = m1 - chemicalUse(burn.magnitudeMps, m1);
          knots.push({ startUnixS: burn.timeUnixS, endUnixS: burn.timeUnixS, massStartKg: m1, massEndKg: m2, decayPerS: 0 });
          m1 = m2;
        }
        const used = mass - m1;
        if (used > propellantLeft + 1e-9) throw new Skip(`Needs ${used.toFixed(2)} kg of propellant, ${propellantLeft.toFixed(2)} kg left`);
        this.phases.push(...newPhases);
        this.massKnots.push(...knots);
        mass = m1;
        current = next;
        currentProp = nextProp;
        lastEnd = end;
        resolved.push({
          ...base, status: "planned", message: note, startUnixS: burns[0]?.timeUnixS ?? start, endUnixS: end,
          deltaVMps: burns.reduce((sum, b) => sum + b.magnitudeMps, 0), propellantKg: used, massAfterKg: mass, burns,
        });
      } catch (error) {
        if (error instanceof Skip) { skip(error.message, error.fix); continue; }
        if (error instanceof RangeError) { skip(error.message); continue; }
        throw error;
      }
    }
    this.maneuvers = resolved;
  }

  private phaseAt(timeUnixS: number): Phase {
    return this.phases[Math.max(0, lastStarted(this.phases, timeUnixS))]!;
  }

  /** Mean elements valid at `timeUnixS` and the propagator to apply them with. */
  elementsAt(timeUnixS: number): { elements: OrbitalElements; propagator: Propagator } {
    const phase = this.phaseAt(timeUnixS);
    if (phase.cartesian || phase.moonCentred) {
      // Osculating geocentric elements of the flown state; the phase's elements when unbound.
      try {
        return { elements: elementsFromState(this.stateAt(timeUnixS), this.mu), propagator: "twoBody" };
      } catch {
        return { elements: phase.elements, propagator: "twoBody" };
      }
    }
    if (!phase.grid) return { elements: phase.elements, propagator: phase.propagator };
    const { stepS, values, count } = phase.grid;
    const k = Math.min(count - 1, Math.max(0, Math.floor((timeUnixS - phase.startUnixS) / stepS)));
    const o = k * 6;
    return {
      elements: {
        semiMajorAxisM: values[o]!, eccentricity: values[o + 1]!, inclinationRad: values[o + 2]!, raanRad: values[o + 3]!,
        argumentOfPeriapsisRad: values[o + 4]!, meanAnomalyRad: values[o + 5]!, epochUnixS: phase.startUnixS + k * stepS,
      },
      propagator: phase.propagator,
    };
  }

  stateAt(timeUnixS: number): CartesianState<"ECI"> {
    const phase = this.phaseAt(timeUnixS);
    if (phase.cartesian) return hermiteState(phase.cartesian, timeUnixS);
    if (phase.moonCentred) {
      const moon = moonStateEci(timeUnixS);
      const rel = propagateTwoBody(phase.elements, timeUnixS, MOON_GM_M3_S2);
      return { frame: "ECI", timeUnixS, positionM: add(moon.positionM, rel.positionM), velocityMps: add(moon.velocityMps, rel.velocityMps) };
    }
    const { elements, propagator } = this.elementsAt(timeUnixS);
    return stateOf(elements, propagator, timeUnixS, this.mu);
  }

  massAt(timeUnixS: number): number {
    const knot = this.massKnots[lastStarted(this.massKnots, timeUnixS)];
    if (!knot) return this.dryMassKg + this.initialPropellantKg;
    return timeUnixS >= knot.endUnixS ? knot.massEndKg
      : knot.linear ? knot.massStartKg + (knot.massEndKg - knot.massStartKg) * (timeUnixS - knot.startUnixS) / (knot.endUnixS - knot.startUnixS)
        : knot.massStartKg * Math.exp(-knot.decayPerS * (timeUnixS - knot.startUnixS));
  }

  propellantAt(timeUnixS: number): number {
    return Math.max(0, this.massAt(timeUnixS) - this.dryMassKg);
  }

  thrustAt(timeUnixS: number): ThrustState | null {
    const p = this.propulsion;
    if (!p) return null;
    const arc = this.arcs[lastStarted(this.arcs, timeUnixS)];
    if (!arc || timeUnixS >= arc.endUnixS) return null;
    if (arc.fullThrust) {
      return { maneuverId: arc.maneuverId, law: arc.law, accelerationMps2: p.electricThrustN / this.massAt(timeUnixS), throttle: 1, powerW: p.electricPowerW };
    }
    const throttle = p.electricThrustN > 0 ? Math.min(1, this.massAt(timeUnixS) * arc.accelerationMps2 / p.electricThrustN) : 0;
    return { maneuverId: arc.maneuverId, law: arc.law, accelerationMps2: arc.accelerationMps2, throttle, powerW: throttle * p.electricPowerW };
  }

  /** Memory its sampled orbits take. */
  get sampledBytes(): number {
    return this.phases.reduce((sum, { grid, cartesian }) => sum + (grid?.values.byteLength ?? 0) + (cartesian ? cartesian.states.byteLength + cartesian.timesUnixS.byteLength : 0), 0);
  }

  /** Electric-thruster power drawn from the bus at `timeUnixS`, W. */
  electricPowerW(timeUnixS: number): number {
    return this.thrustAt(timeUnixS)?.powerW ?? 0;
  }

  /** Thrust-on intervals, for plotting. */
  thrustIntervals(): readonly { readonly startUnixS: number; readonly endUnixS: number; readonly kind: "electric" | "chemical" }[] {
    const out: { startUnixS: number; endUnixS: number; kind: "electric" | "chemical" }[] = this.arcs.map(arc => ({ startUnixS: arc.startUnixS, endUnixS: arc.endUnixS, kind: "electric" }));
    for (const m of this.maneuvers) for (const burn of m.burns) out.push({ startUnixS: burn.timeUnixS, endUnixS: burn.timeUnixS, kind: "chemical" });
    return out.sort((p, q) => p.startUnixS - q.startUnixS);
  }
}

// Keyed by satellite object first, as mission objects are immutable, then by value: opening a
// mission, renaming a satellite and undoing make new objects, and a spiral takes a while to plan.
const timelines = new WeakMap<object, ManeuverTimeline>();
const timelinesByValue = new Map<string, ManeuverTimeline>();
/** Sampled orbits the second may hold on to, bytes: a spiral of nine months takes 19 MB. */
const VALUE_CACHE_BYTES = 64e6;
let valueCacheBytes = 0;

interface Maneuvering { readonly orbit: OrbitalElements; readonly propagator?: string; readonly propulsion?: PropulsionSystem; readonly maneuvers?: readonly Maneuver[] }
const planKey = ({ orbit, propagator, propulsion, maneuvers }: Maneuvering): string => JSON.stringify([earthOrientationVersion(), orbit, propagator, propulsion, maneuvers]);

/** Keeps a timeline as the newest by value, and lets the oldest go when they take too much room. */
function keepByValue(key: string, timeline: ManeuverTimeline): void {
  if (!timelinesByValue.delete(key)) valueCacheBytes += timeline.sampledBytes;
  timelinesByValue.set(key, timeline);
  for (const [oldest, { sampledBytes }] of timelinesByValue) {
    if (oldest === key || (valueCacheBytes <= VALUE_CACHE_BYTES && timelinesByValue.size <= 1000)) break;
    timelinesByValue.delete(oldest);
    valueCacheBytes -= sampledBytes;
  }
}

/** Cached timeline for a satellite object. */
export function maneuverTimeline(satellite: Maneuvering): ManeuverTimeline {
  let timeline = timelines.get(satellite);
  if (timeline) return timeline;
  // Without maneuvers there is nothing to plan.
  if (!satellite.maneuvers?.length) timeline = new ManeuverTimeline(satellite);
  else {
    const key = planKey(satellite);
    timeline = timelinesByValue.get(key) ?? new ManeuverTimeline(satellite);
    keepByValue(key, timeline);
  }
  timelines.set(satellite, timeline);
  return timeline;
}

/** The key of a flight that takes long to plan (a low-thrust spiral) and is not planned yet, else null. */
export function unplannedSpiral(satellite: Maneuvering): string | null {
  if (timelines.has(satellite) || !satellite.maneuvers?.some(({ kind }) => kind === "qLaw" || kind === "lunarTransfer")) return null;
  const key = planKey(satellite);
  return timelinesByValue.has(key) ? null : key;
}

/** Keeps a timeline planned in a worker, which arrives as its data alone, under the key unplannedSpiral gave. */
export function keepPlannedTimeline(key: string, data: object): void {
  if (!timelinesByValue.has(key)) keepByValue(key, Object.assign(Object.create(ManeuverTimeline.prototype) as ManeuverTimeline, data));
}

export function propagateManeuveredSatellite(satellite: { orbit: OrbitalElements; propagator?: string; propulsion?: PropulsionSystem; maneuvers?: readonly Maneuver[] }, timeUnixS: number): CartesianState<"ECI"> {
  finite(timeUnixS, "timeUnixS");
  return maneuverTimeline(satellite).stateAt(timeUnixS);
}

type ManeuveredSatellite = { orbit: OrbitalElements; propagator?: string; propulsion?: PropulsionSystem; maneuvers?: readonly Maneuver[] };

/** The satellite with `fix` applied to its propulsion and to maneuver `maneuverId`. */
export function applyManeuverFix<T extends ManeuveredSatellite>(satellite: T, maneuverId: string, fix: ManeuverFix): T {
  const base = satellite.propulsion ?? createDefaultPropulsion();
  const propulsion: PropulsionSystem = {
    ...base,
    ...(fix.extraPropellantKg !== undefined ? { propellantMassKg: Number((base.propellantMassKg + fix.extraPropellantKg).toPrecision(6)) } : {}),
    ...(fix.electricThrustN !== undefined ? { electricThrustN: fix.electricThrustN } : {}),
  };
  const maneuvers = (satellite.maneuvers ?? []).map((m): Maneuver => {
    if (m.id !== maneuverId) return m;
    if ((m.kind === "qLaw" || m.kind === "lunarTransfer") && fix.maxDurationS !== undefined) return { ...m, maxDurationS: Math.min(fix.maxDurationS, MAX_QLAW_DURATION_S) };
    if ((m.kind === "lowThrust" || m.kind === "lambert") && fix.arrivalUnixS !== undefined) return { ...m, arrivalUnixS: fix.arrivalUnixS };
    return m;
  });
  return { ...satellite, propulsion, maneuvers };
}

export interface FixedManeuverResult<T> {
  /** The satellite after the fixes that were applied (unchanged if none were). */
  readonly satellite: T;
  /** The maneuver as resolved on that satellite. */
  readonly resolved: ResolvedManeuver;
  /** The fixes applied, in order. */
  readonly applied: readonly ManeuverFix[];
}

/**
 * Resolve maneuver `maneuverId`; while it is skipped with a suggested fix, apply the fix and
 * try again, up to `maxAttempts` fixes (default 3). Suggestions are estimates, so a second
 * round often closes the remaining gap; lunar transfers, which take seconds each, are best
 * called with maxAttempts 1.
 */
export function resolveWithFixes<T extends ManeuveredSatellite>(satellite: T, maneuverId: string, maxAttempts = 3): FixedManeuverResult<T> {
  let current = satellite;
  const applied: ManeuverFix[] = [];
  const find = (sat: T): ResolvedManeuver => {
    const r = new ManeuverTimeline(sat).maneuvers.find(item => item.id === maneuverId);
    if (!r) throw new RangeError(`No maneuver ${maneuverId}`);
    return r;
  };
  let resolved = find(current);
  while (resolved.status === "skipped" && resolved.fix && applied.length < maxAttempts) {
    applied.push(resolved.fix);
    current = applyManeuverFix(current, maneuverId, resolved.fix);
    resolved = find(current);
  }
  return { satellite: current, resolved, applied };
}
