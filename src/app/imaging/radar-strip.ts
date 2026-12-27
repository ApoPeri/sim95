// A radar view that the clock carries along faster than pictures are made. As a real radar in strip
// mode does, it images a longer piece of ground than it shows, and the view slides over that: in
// the tenth of a second of the clock a stretch lasts, neither the geometry nor the speckle changes.
import { Skim, type SkimTrack, type Stretch } from "./skim.ts";

/** A finished picture, north up, of the ground around a stretch. */
export interface Patch {
  readonly picture: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly pixelM: number;
  /** Where the view looks at a time, m east and north of the picture's middle. */
  readonly reach: (timeUnixS: number) => readonly [number, number];
}

/** How long to wait before asking again for a patch that could not be started, ms. */
const AGAIN_MS = 250;

export class RadarStrip {
  private readonly skim = new Skim();
  private ahead: { readonly stretch: Stretch; patch: Patch | null; working: boolean; askedMs: number } | null = null;
  private shown: { readonly stretch: Stretch; readonly patch: Patch } | null = null;
  private readonly make: (stretch: Stretch) => Promise<Patch | null>;
  /** What stopped the last patch, if anything did. */
  failed: unknown = null;

  /** `make` resolves to null when no tiles may be fetched just now. */
  constructor(make: (stretch: Stretch) => Promise<Patch | null>) { this.make = make; }

  /** The patch to show now, and the clock's time to show it at; null until there is one. */
  at(nowMs: number, clockS: number, rate: number, track: Omit<SkimTrack, "ready">): { readonly patch: Patch; readonly timeS: number; /** Since when this patch shows. */ readonly sinceMs: number } | null {
    const timeS = this.skim.time(nowMs, clockS, rate, { ...track, ready: stretch => this.ready(stretch, nowMs) }), { stretch } = this.skim;
    if (timeS === null || !stretch) return null;
    if (this.shown?.stretch !== stretch && this.ahead?.stretch === stretch && this.ahead.patch) this.shown = { stretch, patch: this.ahead.patch };
    return this.shown?.stretch === stretch ? { patch: this.shown.patch, timeS, sinceMs: this.skim.since } : null;
  }

  private ready(stretch: Stretch, nowMs: number): boolean {
    if (this.ahead?.stretch !== stretch) this.ahead = { stretch, patch: null, working: false, askedMs: -Infinity };
    const { ahead } = this;
    if (!ahead.patch && !ahead.working && nowMs - ahead.askedMs > AGAIN_MS) {
      ahead.working = true;
      ahead.askedMs = nowMs;
      this.make(stretch).then(patch => { ahead.patch = patch; }, error => { this.failed = error ?? new Error("No picture"); }).finally(() => { ahead.working = false; });
    }
    return ahead.patch !== null;
  }
}

/** The side of the square around a view's path that holds all it shows, m, in whole cells of `cellM`: `ends` are where it looks at the ends, from the middle. */
export function patchSideM(ends: readonly (readonly [number, number])[], sizeM: number, cellM: number): number {
  const reachM = Math.max(...ends.flat().map(Math.abs)) + sizeM / 2;
  // Even, so that the middle is where two cells meet however long the stretch is.
  return 2 * Math.ceil(reachM / cellM) * cellM;
}
