// A fast clock carries a close view over the ground quicker than any ground can be fetched. Such
// a view skims: it shows short stretches of the ground its line of sight really crosses, each at
// the moments it crosses them, slowed down until the next is ready. The next one is chosen where
// the clock will be by then, and where it takes the fewest map tiles.

/** A stretch of the track, by the clock's time. */
export interface Stretch {
  readonly fromS: number;
  readonly toS: number;
  /** The clock is expected to be here when it shows. */
  readonly dueS: number;
}

export interface SkimTrack {
  /** Where the view looks, in tiles of the size that is fetched, and how far apart those are on the ground, m; null off the Earth. */
  readonly at: (timeUnixS: number) => { readonly x: number; readonly y: number; readonly tileM: number } | null;
  /** Side of the ground in view, m. */
  readonly sizeM: number;
  /** Whether the ground of a stretch is there. Asks for what is missing: called again and again until it is. */
  readonly ready: (stretch: Stretch) => boolean;
}

/** How long a stretch shows at least, and how long one may take to get ready before another is tried, ms. */
const LEAST_MS = 700, PATIENCE_MS = 4000;
/** Of the view's width, how much passes in a second. */
export const WIDTHS_PER_S = 0.45;
/** A stretch may go on this many times as long while the next is not ready. */
const OVERRUN = 3;
/** Places looked at for the next stretch, over this much of our time either side of when it is due, ms. */
const CHOICES = 40, SPREAD_MS = 350;
/** First guess of how long ground takes to come, and what it may be, ms. */
const LEAD_MS = 900, LEAST_LEAD_MS = 250;

export class Skim {
  private shown: { readonly stretch: Stretch; readonly sinceMs: number } | null = null;
  private next: { readonly stretch: Stretch; readonly askedMs: number; readonly rate: number } | null = null;
  private leadMs = LEAD_MS;

  /** The clock's time to draw now, or null until there is a first stretch. `rate`: seconds of the clock in one of ours, either way. */
  time(nowMs: number, clockS: number, rate: number, track: SkimTrack): number | null {
    if (this.next && (Math.abs(this.next.rate - rate) > 0.2 * Math.abs(rate) || nowMs - this.next.askedMs > PATIENCE_MS)) {
      this.leadMs = Math.min(PATIENCE_MS / 2, this.leadMs * 1.5);
      this.next = null;
    }
    if (!this.next) {
      const waitMs = this.shown ? Math.max(this.leadMs, LEAST_MS - (nowMs - this.shown.sinceMs)) : this.leadMs, stretch = choose(clockS + rate * waitMs / 1000, rate, track);
      if (stretch) this.next = { stretch, askedMs: nowMs, rate };
    }
    const { shown, next } = this;
    if (next && track.ready(next.stretch)) {
      if (!shown || nowMs - shown.sinceMs >= LEAST_MS) {
        this.shown = { stretch: next.stretch, sinceMs: nowMs };
        this.next = null;
      }
      // Counted once, when it first got ready.
      if (!this.wasReady) this.leadMs += 0.3 * (Math.max(LEAST_LEAD_MS, nowMs - next.askedMs) - this.leadMs);
      this.wasReady = this.next !== null;
    } else this.wasReady = false;
    if (!this.shown) return null;
    const { stretch: { fromS, toS }, sinceMs } = this.shown;
    return fromS + (toS - fromS) * Math.min(1, (nowMs - sinceMs) / (LEAST_MS * OVERRUN));
  }
  private wasReady = false;

  /** The stretch that shows. */
  get stretch(): Stretch | null { return this.shown?.stretch ?? null; }
  /** Goes up by one with every stretch: the picture jumps. */
  get since(): number { return this.shown?.sinceMs ?? 0; }
}

/** The stretch due about then that lies best within one tile. */
function choose(dueS: number, rate: number, { at, sizeM }: SkimTrack): Stretch | null {
  const a = at(dueS), b = at(dueS + 1);
  if (!a || !b) return null;
  const speedMS = Math.hypot(a.x - b.x, a.y - b.y) * a.tileM, spreadS = Math.abs(rate) * SPREAD_MS / 1000;
  if (!(speedMS > 0)) return null;
  // The view goes over so much ground, the way the clock runs.
  const lengthS = Math.sign(rate || 1) * WIDTHS_PER_S * sizeM * LEAST_MS * OVERRUN / 1000 / speedMS;
  let best: Stretch | null = null, most = -Infinity;
  for (let k = 0; k < CHOICES; k += 1) {
    const middleS = dueS + ((k + 0.5) / CHOICES - 0.5) * 2 * spreadS, fromS = middleS - lengthS / 2, toS = middleS + lengthS / 2, start = at(fromS), end = at(toS);
    if (!start || !end) continue;
    // Room between the ground in view and the edge of its tile: less than none if it takes another.
    const room = Math.min(...[start, end].flatMap(({ x, y, tileM }) => [x - Math.floor(start.x), y - Math.floor(start.y)].map(place => Math.min(place, 1 - place) * tileM))) - sizeM / 2;
    // Of places as good as each other, the one nearest the time it is due.
    const worth = Math.min(room, 0.15 * sizeM) - 1e-3 * sizeM * Math.abs(middleS - dueS) / spreadS;
    if (worth > most) { most = worth; best = { fromS, toS, dueS: middleS }; }
  }
  return best;
}
