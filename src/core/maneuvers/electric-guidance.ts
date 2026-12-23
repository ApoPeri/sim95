// Pre-flight guidance for electric transfers: before a lowThrust, qLaw or lunarTransfer maneuver is
// added, say whether it should fly as set up and, if not, offer one concrete change (a
// ManeuverFix) that should make it fly. Fast enough to run as the user types: the closed-form
// rendezvous is solved outright (a few ms, plus a duration search of ~50 ms when the window is
// too short); Q-law and lunar transfers, which take seconds to fly, are judged from Δv estimates.
import { EARTH_MU_M3_S2 } from "../constants.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { estimateLowThrustTransfer, findFeasibleLowThrustTransfer, solveLowThrustTransfer } from "./maneuvers-lowthrust.ts";
import {
  estimateQLawDeltaV, LUNAR_TRANSFER_ACCELERATION_MPS2, STANDARD_GRAVITY_MPS2, typicalLunarTransferDeltaV, type ManeuverFix,
} from "./propulsion.ts";
import { MOON_SOI_RADIUS_M } from "./qlaw-lunar.ts";
import type { OrbitalElements, PropulsionSystem, QLawTarget } from "../types.ts";

export interface TransferGuidance {
  /** ok: should fly as set up; warn: will likely be skipped, `fix` says what to change; err: cannot fly as set up. */
  readonly level: "ok" | "warn" | "err";
  readonly message: string;
  readonly fix?: ManeuverFix;
}

export interface GuidanceVehicle {
  readonly propulsion: PropulsionSystem;
  /** Wet mass at the start of the maneuver, kg (after earlier maneuvers). */
  readonly massKg: number;
}

/**
 * Fraction of the time a Q-law spiral starting at semi-major axis `a` thrusts: the worst-case
 * (Sun in the orbit plane) sunlit fraction of a circular orbit, times 0.8 for the coasts where
 * the steering law is ineffective. Conservative for spirals that climb out of eclipse.
 */
const qLawDuty = (a: number): number => 0.8 * (1 - Math.asin(Math.min(1, EARTH_RADIUS_M / a)) / Math.PI);
/** Q-law spirals slow as they near the target; size to finish in this fraction of the allowed time. */
const QLAW_TIME_MARGIN = 0.85;
const EARTH_RADIUS_M = 6378137;

function roundUp2(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return x;
  const step = 10 ** (Math.floor(Math.log10(x)) - 1);
  return Number((Math.ceil(x / step - 1e-9) * step).toPrecision(3));
}

const km = (m: number): string => `${(m / 1000).toFixed(2)} km/s`;
const mmps2 = (a: number): string => `${(a * 1000).toFixed(2)} mm/s²`;
const span = (s: number): string => (s < 48 * 3600 ? `${Math.ceil(s / 3600)} h` : `${(s / 86400).toFixed(1)} d`);

function fix(parts: Omit<ManeuverFix, "summary">, startUnixS?: number): ManeuverFix {
  const out: string[] = [];
  if (parts.extraPropellantKg !== undefined) out.push(`+${parts.extraPropellantKg} kg propellant`);
  if (parts.electricThrustN !== undefined) out.push(`${roundUp2(parts.electricThrustN * 1000)} mN thrust`);
  if (parts.maxDurationS !== undefined) out.push(`${Math.ceil(parts.maxDurationS / 86400)} days allowed`);
  if (parts.arrivalUnixS !== undefined && startUnixS !== undefined) out.push(`${span(parts.arrivalUnixS - startUnixS)} transfer`);
  return { ...parts, summary: out.join(", ") };
}

function tank(vehicle: GuidanceVehicle): { dry: number; left: number; c: number; holds: number; accel: number } {
  const { propulsion: p, massKg } = vehicle;
  const c = p.electricIspS * STANDARD_GRAVITY_MPS2;
  return { dry: p.dryMassKg, left: massKg - p.dryMassKg, c, holds: c * Math.log(Math.max(1, massKg / p.dryMassKg)), accel: p.electricThrustN / massKg };
}

/**
 * Closed-form J2 rendezvous from `chaser` (mean elements) to `target` over
 * [departureUnixS, arrivalUnixS]. Solves it outright; when the window is infeasible, searches for
 * the shortest feasible window and offers it as the fix.
 */
export function lowThrustGuidance(chaser: OrbitalElements, target: OrbitalElements, departureUnixS: number, arrivalUnixS: number, vehicle: GuidanceVehicle): TransferGuidance {
  const { left, c, accel } = tank(vehicle);
  if (!(vehicle.propulsion.electricThrustN > 0)) return { level: "err", message: "Electric thrust is 0 mN.", fix: fix({ electricThrustN: 0.02 }) };
  if (!(arrivalUnixS > departureUnixS)) return { level: "err", message: "Transfer duration must be positive." };
  const est = estimateLowThrustTransfer(chaser, target, accel);
  if (est.domainError) return { level: "err", message: `Closed-form low-thrust unavailable: ${est.domainError}.` };
  const used = (dv: number): number => vehicle.massKg * -Math.expm1(-dv / c);
  const tr = solveLowThrustTransfer(chaser, target, { departureUnixS, arrivalUnixS, maxAccelerationMps2: accel });
  if (tr) {
    const kg = used(tr.deltaVMps);
    if (kg > left) {
      return {
        level: "warn",
        message: `Feasible in ${span(arrivalUnixS - departureUnixS)} but needs ${kg.toFixed(1)} kg propellant (${tr.deltaVMps.toFixed(0)} m/s); ${left.toFixed(1)} kg left.`,
        fix: fix({ extraPropellantKg: roundUp2(1.1 * (kg - left)) }),
      };
    }
    return { level: "ok", message: `Ready: ${tr.deltaVMps.toFixed(0)} m/s over ${span(arrivalUnixS - departureUnixS)}, ${kg.toFixed(1)} of ${left.toFixed(1)} kg propellant at ${mmps2(accel)}.` };
  }
  const alt = findFeasibleLowThrustTransfer(chaser, target, { departureUnixS, maxAccelerationMps2: accel });
  if (alt) {
    const hours = Math.ceil((alt.arrivalUnixS - departureUnixS) / 3600);
    const kg = used(alt.deltaVMps);
    const extra = kg > left ? { extraPropellantKg: roundUp2(1.1 * (kg - left)) } : {};
    const shorter = arrivalUnixS - departureUnixS > hours * 3600;
    return {
      level: "warn",
      message: `No feasible schedule in ${span(arrivalUnixS - departureUnixS)} at ${mmps2(accel)}. ${shorter ? "A" : "The shortest"} feasible window is ~${span(hours * 3600)} (${alt.deltaVMps.toFixed(0)} m/s, ${kg.toFixed(1)} kg).`,
      fix: fix({ arrivalUnixS: departureUnixS + hours * 3600, ...extra }, departureUnixS),
    };
  }
  return {
    level: "warn",
    message: `No feasible closed-form schedule within a year at ${mmps2(accel)} (rough Δv ${km(est.deltaVMps)}). Raise electric thrust, or use a Q-law transfer for large orbit changes.`,
    fix: fix({ electricThrustN: roundUp2(2 * vehicle.propulsion.electricThrustN * 1000) / 1000 }),
  };
}

/** Q-law spiral from `chaser` to `target` within `maxDurationS`, judged from a Δv estimate. */
export function qLawGuidance(chaser: OrbitalElements, target: QLawTarget, maxDurationS: number, vehicle: GuidanceVehicle, mu = EARTH_MU_M3_S2): TransferGuidance {
  const { dry, left, c, holds } = tank(vehicle);
  const a = target.semiMajorAxisM ?? chaser.semiMajorAxisM;
  const e = target.eccentricity ?? chaser.eccentricity;
  if (a * (1 - e) <= EARTH_RADIUS_M) return { level: "err", message: "Target periapsis is below the Earth's surface; raise a or reduce e." };
  const dv = estimateQLawDeltaV(chaser, target, mu);
  const maxDays = maxDurationS / 86400;
  const needKg = dry * Math.expm1(1.3 * dv / c);
  const extra = needKg > left ? roundUp2(needKg - left) : undefined;
  const mass = vehicle.massKg + (extra ?? 0);
  const thrust = vehicle.propulsion.electricThrustN;
  const duty = qLawDuty(chaser.semiMajorAxisM);
  const days = thrust > 0 ? dv / (thrust / mass * duty * 86400) : Infinity;
  const needThrust = days > QLAW_TIME_MARGIN * maxDays ? roundUp2(dv * mass / (duty * QLAW_TIME_MARGIN * Math.max(1, maxDays) * 86400) * 1000) / 1000 : undefined;
  const head = `Est. ~${km(dv)}${Number.isFinite(days) ? ` over ~${Math.max(1, Math.ceil(days))} d` : ""}; ~${needKg.toFixed(1)} kg propellant with margin (${left.toFixed(1)} kg left); tank holds ${km(holds)}`;
  if (extra !== undefined || needThrust !== undefined) {
    return {
      level: "warn",
      message: `${head}${needThrust !== undefined ? `, ${maxDays.toFixed(0)} d allowed` : ""}.`,
      fix: fix({ ...(extra !== undefined ? { extraPropellantKg: extra } : {}), ...(needThrust !== undefined ? { electricThrustN: needThrust } : {}) }),
    };
  }
  return { level: "ok", message: `Ready: ${head}.` };
}

/** Lunar transfer to a Moon-centred `target`, judged against the thrust window and typical Δv. */
export function lunarTransferGuidance(chaser: OrbitalElements, target: QLawTarget, vehicle: GuidanceVehicle): TransferGuidance {
  const { dry, left, c, holds, accel } = tank(vehicle);
  const a = target.semiMajorAxisM ?? 4000e3;
  const e = target.eccentricity ?? 0;
  if (a * (1 - e) <= MOON_RADIUS_M + 30e3) return { level: "err", message: `Lunar target periapsis must be at least 30 km above the Moon (> ${((MOON_RADIUS_M + 30e3) / 1000).toFixed(0)} km).` };
  if (a * (1 + e) >= 0.5 * MOON_SOI_RADIUS_M) return { level: "err", message: `Lunar target apoapsis must be below ${(0.5 * MOON_SOI_RADIUS_M / 1000).toFixed(0)} km.` };
  const typical = typicalLunarTransferDeltaV(chaser.semiMajorAxisM, a);
  const { min, max } = LUNAR_TRANSFER_ACCELERATION_MPS2;
  const needKg = dry * Math.expm1(1.3 * typical / c);
  const extra = holds < 1.3 * typical ? roundUp2(needKg - left) : undefined;
  const depMass = vehicle.massKg + (extra ?? 0);
  const newAccel = vehicle.propulsion.electricThrustN / depMass;
  const burnSeconds = vehicle.massKg * -Math.expm1(-typical / c) * c / vehicle.propulsion.electricThrustN;
  const sizing = `Allow ~${needKg.toFixed(1)} kg propellant with margin (${left.toFixed(1)} kg left).${Number.isFinite(burnSeconds) ? ` Typical thrust time at current mass and thrust: ~${Math.ceil(burnSeconds / 86400)} d, plus coasts.` : ""}`;
  // 1 mm/s² is the middle of the window: thrust in mN equals the departure mass in kg.
  const needThrust = newAccel < min || newAccel > max ? roundUp2(depMass) / 1000 : undefined;
  const window = `${(min * 1000).toFixed(1)}–${(max * 1000).toFixed(1)} mm/s²`;
  if (extra !== undefined || needThrust !== undefined) {
    return {
      level: "warn",
      message: `Needs ~${km(typical)} (up to ${km(1.3 * typical)}); tank holds ${km(holds)}, thrust/mass ${mmps2(accel)} (works at ${window}). ${sizing}`,
      fix: fix({ ...(extra !== undefined ? { extraPropellantKg: extra } : {}), ...(needThrust !== undefined ? { electricThrustN: needThrust } : {}) }),
    };
  }
  return { level: "ok", message: `Ready: thrust/mass ${mmps2(accel)} (in the ${window} window), tank holds ${km(holds)} vs ~${km(typical)} typical. ${sizing} The encounter is sensitive: if it misses, the fix offered nudges thrust.` };
}
