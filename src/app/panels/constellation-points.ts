// Large Walker constellations as points. The Walker Generator on a constellation makes full
// satellites up to a size the app can propagate, draw and analyse one by one. Past that it
// offers to make the constellation's members as points instead: a megaconstellation tied to
// the constellation by `groupId` (src/core/propagation/megaconstellation.ts), flown in bulk
// and drawn on the GPU, but without sensors, links, labels, selection or analyses.
import { MAX_WALKER_TOTAL } from "../../core/scenario/generators.ts";
import { MAX_MEGACONSTELLATION_MEMBERS, megaconstellationCount } from "../../core/propagation/megaconstellation.ts";
import type { ConstellationGroup, Megaconstellation, Mission } from "../../core/types.ts";

/** Past this many full satellites playback and analyses slow down noticeably. */
export const FULL_SATELLITE_COMFORT = 10_000;

const count = (value: number): string => value.toLocaleString("en-US");

export interface WalkerRequest {
  readonly total: number;
  readonly planes: number;
  readonly phasing: number;
  readonly altitudeM: number;
  readonly inclinationRad: number;
  readonly epochUnixS: number;
}

/** The points that stand in for `groupId`'s members, if it has any. */
export function groupPoints(mission: Mission, groupId: string): Megaconstellation | undefined {
  return mission.megaconstellations?.find(item => item.groupId === groupId);
}

/** Points held by every megaconstellation except the one belonging to `groupId`. */
export function pointsElsewhere(mission: Mission, groupId: string): number {
  return (mission.megaconstellations ?? []).filter(item => item.groupId !== groupId).reduce((sum, item) => sum + megaconstellationCount(item), 0);
}

/** The scenario without the points of the given constellations. */
export function withoutGroupPoints(mission: Mission, groupIds: ReadonlySet<string>): Mission {
  if (!mission.megaconstellations) return mission;
  const kept = mission.megaconstellations.filter(item => item.groupId === undefined || !groupIds.has(item.groupId));
  const { megaconstellations: _all, ...rest } = mission;
  return kept.length ? { ...rest, megaconstellations: kept } : rest;
}

/** One Walker shell of points for `group`, replacing whatever points it had. */
export function walkerPoints(group: ConstellationGroup, request: WalkerRequest): Megaconstellation {
  if (!Number.isInteger(request.total) || !Number.isInteger(request.planes) || request.planes < 1 || request.total % request.planes !== 0) {
    throw new RangeError("Walker T must be a whole multiple of P");
  }
  return {
    id: `${group.id}-points`, name: group.name, color: group.color, groupId: group.id, epochUnixS: request.epochUnixS,
    shells: [{ planes: request.planes, perPlane: request.total / request.planes, phasing: request.phasing, altitudeM: request.altitudeM, inclinationRad: request.inclinationRad }],
  };
}

export type WalkerSize =
  /** Small enough for full satellites without asking. */
  | { readonly kind: "full" }
  /** Full satellites still possible, but slow: ask, defaulting to points. */
  | { readonly kind: "either"; readonly message: string }
  /** Too many for full satellites: points or nothing. */
  | { readonly kind: "points"; readonly message: string }
  /** More than even points allow. */
  | { readonly kind: "too-many"; readonly message: string };

/** The limits as a reader needs them, one per line. */
export function limitsText(): string {
  return [
    `• Full satellites (sensors, links, labels, selection, analyses): up to ${count(MAX_WALKER_TOTAL)} per constellation; playback slows past about ${count(FULL_SATELLITE_COMFORT)}.`,
    `• Points: up to ${count(MAX_MEGACONSTELLATION_MEMBERS)} across the scenario, on circular J2 orbits. Drawn only: no sensors, links, labels, selection or analyses.`,
  ].join("\n");
}

/** What a Walker Generator request of `total` satellites can become. */
export function walkerSize(total: number, elsewhere: number): WalkerSize {
  const room = MAX_MEGACONSTELLATION_MEMBERS - elsewhere;
  if (total > room) {
    return { kind: "too-many", message: `${count(total)} satellites is over the limit of ${count(MAX_MEGACONSTELLATION_MEMBERS)} points across the scenario${elsewhere ? ` (other constellations already use ${count(elsewhere)})` : ""}.\n\n${limitsText()}` };
  }
  if (total <= FULL_SATELLITE_COMFORT) return { kind: "full" };
  if (total > MAX_WALKER_TOTAL) {
    return { kind: "points", message: `${count(total)} satellites is more than the ${count(MAX_WALKER_TOTAL)} full satellites a constellation can hold.\n\n${limitsText()}\n\nOK: generate them as points.  Cancel: stop.` };
  }
  return { kind: "either", message: `${count(total)} satellites will make playback and analyses slow as full satellites.\n\n${limitsText()}\n\nOK: generate them as points.  Cancel: generate full satellites anyway.` };
}

/** A one-line note under the Walker T field as the count grows; empty when nothing to say. */
export function walkerHint(total: number): string {
  if (!Number.isFinite(total) || total <= FULL_SATELLITE_COMFORT) return "";
  if (total > MAX_MEGACONSTELLATION_MEMBERS) return `Over the ${count(MAX_MEGACONSTELLATION_MEMBERS)} limit, even as points.`;
  if (total > MAX_WALKER_TOTAL) return `Over ${count(MAX_WALKER_TOTAL)}: generated as points only (no sensors, links or analyses), up to ${count(MAX_MEGACONSTELLATION_MEMBERS)}.`;
  return `Over ${count(FULL_SATELLITE_COMFORT)}: slow as full satellites; you can generate them as points instead.`;
}
