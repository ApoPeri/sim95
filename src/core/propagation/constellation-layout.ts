// A constellation's layout as planes: which members share an orbit plane, the spacing in RAAN
// between neighbouring planes, and the phasing (step in argument of latitude) from one plane
// to the next. Edits respread or rephase the planes by adding k times a step to plane k, so
// the plane being dragged (1) moves by one step and the reference plane (0) stays put.
//
// Members are grouped by their elements, so a constellation built by the Walker generator, a
// `walker` block or by hand all work, as long as each plane's members share RAAN and inclination.
import { TAU } from "../constants.ts";
import type { OrbitalElements } from "../types.ts";

export interface ConstellationPlanes {
  /** Member ids by plane, plane 0 holding the reference member; planes run eastward in RAAN. */
  readonly planes: readonly (readonly string[])[];
  /** Each member's plane number. */
  readonly planeOf: Readonly<Record<string, number>>;
  /** Members in each plane (the most any plane has). */
  readonly perPlane: number;
  readonly total: number;
  /** The first member of plane 1 ahead of the reference in argument of latitude. */
  readonly leadId: string;
}

const PLANE_TOLERANCE_RAD = 0.5 * Math.PI / 180;
const wrap = (angle: number): number => ((angle % TAU) + TAU) % TAU;
/** Signed difference a − b folded into (−π, π]. */
const angleDiff = (a: number, b: number): number => { const d = wrap(a - b); return d > Math.PI ? d - TAU : d; };

/**
 * Splits members into planes (shared RAAN and inclination, within half a degree). Null when
 * there are fewer than two planes or the reference is not a member.
 */
export function constellationPlanes(members: readonly { readonly id: string; readonly orbit: OrbitalElements }[], referenceId: string, mu: number): ConstellationPlanes | null {
  const reference = members.find(member => member.id === referenceId);
  if (!reference) return null;
  const clusters: { raan: number; inclination: number; ids: string[] }[] = [];
  for (const member of members) {
    const cluster = clusters.find(item => Math.abs(angleDiff(item.raan, member.orbit.raanRad)) < PLANE_TOLERANCE_RAD && Math.abs(item.inclination - member.orbit.inclinationRad) < PLANE_TOLERANCE_RAD);
    if (cluster) cluster.ids.push(member.id);
    else clusters.push({ raan: member.orbit.raanRad, inclination: member.orbit.inclinationRad, ids: [member.id] });
  }
  if (clusters.length < 2) return null;
  const base = clusters.find(item => item.ids.includes(referenceId))!;
  clusters.sort((a, b) => wrap(a.raan - base.raan) - wrap(b.raan - base.raan));
  const planeOf: Record<string, number> = {};
  clusters.forEach((cluster, k) => { for (const id of cluster.ids) planeOf[id] = k; });
  const byId = new Map(members.map(member => [member.id, member.orbit]));
  const uRef = argumentOfLatitudeAt(reference.orbit, reference.orbit.epochUnixS, mu);
  let leadId = clusters[1]!.ids[0]!;
  let leadAhead = Infinity;
  for (const id of clusters[1]!.ids) {
    const ahead = wrap(argumentOfLatitudeAt(byId.get(id)!, reference.orbit.epochUnixS, mu) - uRef);
    if (ahead < leadAhead) { leadAhead = ahead; leadId = id; }
  }
  return { planes: clusters.map(cluster => cluster.ids), planeOf, perPlane: Math.max(...clusters.map(cluster => cluster.ids.length)), total: members.length, leadId };
}

/** Mean argument of latitude (ω + M) at a time, from the elements' epoch at two-body mean motion. */
export function argumentOfLatitudeAt(orbit: OrbitalElements, timeUnixS: number, mu: number): number {
  const n = Math.sqrt(mu / orbit.semiMajorAxisM ** 3);
  return wrap(orbit.argumentOfPeriapsisRad + orbit.meanAnomalyRad + n * (timeUnixS - orbit.epochUnixS));
}

/** Plane k's member moved by k RAAN steps and k phase steps. */
export function relayoutOrbit(orbit: OrbitalElements, plane: number, raanStepRad: number, phaseStepRad: number): OrbitalElements {
  return { ...orbit, raanRad: wrap(orbit.raanRad + plane * raanStepRad), meanAnomalyRad: wrap(orbit.meanAnomalyRad + plane * phaseStepRad) };
}

/**
 * The phase step snapped to whole Walker F units (2π/T each; F from 0 to P − 1), unless it
 * should be left free. Returns the snapped step and F, or the step and null.
 */
export function snapPhasing(phaseRad: number, total: number, planes: number, perPlane: number, free: boolean): { phaseRad: number; phasing: number | null } {
  const slot = TAU / perPlane;
  const folded = ((phaseRad % slot) + slot) % slot;
  if (free) return { phaseRad: folded, phasing: null };
  const unit = TAU / total;
  const phasing = Math.round(folded / unit) % planes;
  return { phaseRad: phasing * unit, phasing };
}

/** The spacing snapped to an even spread (2π/P for a delta pattern, π/P for a star) when within a degree and a half. */
export function snapSpacing(spacingRad: number, planes: number, free: boolean): { spacingRad: number; pattern: "delta" | "star" | null } {
  const folded = wrap(spacingRad);
  if (!free) {
    for (const [pattern, even] of [["delta", TAU / planes], ["star", Math.PI / planes]] as const) {
      if (Math.abs(folded - even) < 1.5 * Math.PI / 180) return { spacingRad: even, pattern };
    }
  }
  return { spacingRad: folded, pattern: null };
}
