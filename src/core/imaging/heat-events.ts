/**
 * Heat events to look for with a thermal camera: flames and fireballs spanning five orders of
 * magnitude, from a campfire to an exploding fuel store. Sizes and temperatures are round, typical values;
 * a real one of each kind can be ten times weaker or stronger.
 *
 * Each is a flat, evenly hot patch that does not change with time. Left out: smoke, flicker and growth, height
 * and motion (a rocket is on its pad), the light it throws on the ground, and hot gas that shines only in its own lines.
 */
export const HEAT_EVENT_KINDS = ["campfire", "car", "house", "flare", "rocket", "wildfire", "explosion"] as const;
export type HeatEventKind = typeof HEAT_EVENT_KINDS[number];

export interface HeatEventType {
  readonly name: string;
  readonly temperatureK: number;
  /** North–south and east–west, m. */
  readonly lengthM: number;
  readonly widthM: number;
}
/** Weakest first. */
export const HEAT_EVENTS: Readonly<Record<HeatEventKind, HeatEventType>> = {
  campfire: { name: "Campfire", temperatureK: 1000, lengthM: 0.7, widthM: 0.7 },
  car: { name: "Burning car", temperatureK: 1100, lengthM: 4, widthM: 1.75 },
  house: { name: "House fire", temperatureK: 1100, lengthM: 13, widthM: 10 },
  flare: { name: "Gas flare", temperatureK: 1800, lengthM: 13, widthM: 10 },
  rocket: { name: "Rocket launch", temperatureK: 1800, lengthM: 60, widthM: 10 },
  wildfire: { name: "Wildfire front", temperatureK: 1000, lengthM: 400, widthM: 30 },
  explosion: { name: "Fuel explosion", temperatureK: 1700, lengthM: 90, widthM: 90 },
};
/** Share of a black body's radiance that thick flames give off. */
export const FLAME_EMISSIVITY = 0.9;

export interface HeatEvent {
  readonly kind: HeatEventKind;
  /** Its middle on the scene's ground, m; on a moving scene's, from the first picture's centre (SyntheticScene.anchorM). */
  readonly eastM: number;
  readonly northM: number;
  /** Area beside the usual. Default 1. */
  readonly size?: number;
}

/** Sides of an event, m. */
export function heatEventExtent({ kind, size = 1 }: Pick<HeatEvent, "kind" | "size">): { lengthM: number; widthM: number } {
  const { lengthM, widthM } = HEAT_EVENTS[kind], scale = Math.sqrt(size);
  return { lengthM: lengthM * scale, widthM: widthM * scale };
}
/** All it radiates upward, over the whole spectrum, W. */
export function heatEventPowerW(event: Pick<HeatEvent, "kind" | "size">): number {
  const { lengthM, widthM } = heatEventExtent(event);
  return FLAME_EMISSIVITY * 5.670374419e-8 * HEAT_EVENTS[event.kind].temperatureK ** 4 * lengthM * widthM;
}

/** One event in the middle of a picture, or all of them in two rows, weakest first from the north-west. */
export function placeHeatEvents(which: HeatEventKind | "all", pictureWidthM: number, size = 1): HeatEvent[] {
  if (which !== "all") return [{ kind: which, eastM: 0, northM: 0, size }];
  return HEAT_EVENT_KINDS.map((kind, k) => ({ kind, size, eastM: (k < 4 ? k - 1.5 : k - 5) * 0.2 * pictureWidthM, northM: (k < 4 ? 0.17 : -0.17) * pictureWidthM }));
}
