// Large Walker constellations as points. The Walker Generator on a constellation makes full
// satellites up to a size the app can propagate, draw and analyse one by one. Past that it
// offers to make the constellation's members as points instead: the constellation gets a
// `megaconstellation` block (src/core/propagation/megaconstellation.ts) and its members are
// flown in bulk and drawn on the GPU, without sensors, links, labels, selection or analyses.
// One constellation is one shell; several shells are several constellations.
import { MAX_WALKER_TOTAL } from "../../core/scenario/generators.ts";
import { MAX_MEGACONSTELLATION_MEMBERS } from "../../core/propagation/megaconstellation.ts";
import { MAX_LUNAR_CONSTELLATION } from "../../core/scenario/central-body.ts";
import type { Megaconstellation } from "../../core/types.ts";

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

/** The `megaconstellation` block for a Walker Generator request. */
export function walkerPoints(request: WalkerRequest): Megaconstellation {
  if (!Number.isInteger(request.total) || !Number.isInteger(request.planes) || request.planes < 1 || request.total % request.planes !== 0) {
    throw new RangeError("Walker T must be a whole multiple of P");
  }
  return { planes: request.planes, perPlane: request.total / request.planes, phasing: request.phasing, altitudeM: request.altitudeM, inclinationRad: request.inclinationRad, epochUnixS: request.epochUnixS };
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
export function walkerHint(total: number, body: "earth" | "moon" = "earth"): string {
  if (body === "moon") return `Around the Moon: altitude above the Moon, numerical propagation, up to ${MAX_LUNAR_CONSTELLATION} satellites.`;
  if (!Number.isFinite(total) || total <= FULL_SATELLITE_COMFORT) return "";
  if (total > MAX_MEGACONSTELLATION_MEMBERS) return `Over the ${count(MAX_MEGACONSTELLATION_MEMBERS)} limit, even as points.`;
  if (total > MAX_WALKER_TOTAL) return `Over ${count(MAX_WALKER_TOTAL)}: generated as points only (no sensors, links or analyses), up to ${count(MAX_MEGACONSTELLATION_MEMBERS)}.`;
  return `Over ${count(FULL_SATELLITE_COMFORT)}: slow as full satellites; you can generate them as points instead.`;
}
