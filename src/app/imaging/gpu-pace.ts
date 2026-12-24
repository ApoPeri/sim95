// How much the live views may ask of the graphics chip, from how long it takes to finish. The
// 3D view draws on the same chip, so a slow one gets fewer pictures at a time, then smaller ones.

/** Pictures drawn at once, at most. */
export const MOST_AT_ONCE = 6;
/** A round is slow from here on, quick up to here, and hopeless from here on, ms. */
const SLOW_MS = 50, QUICK_MS = 40, HOPELESS_MS = 300;
/** Hopeless rounds in a row before the chip is given up, and quick ones before more is asked of it. */
const STRIKES = 5, QUICK_ROUNDS = 30;
const LEAST_SCALE = 0.5, STEP = 0.75;

export class Pace {
  /** Pictures to draw at once. */
  atOnce = MOST_AT_ONCE;
  /** Of the full picture's side, while a view changes. */
  scale = 1;
  /** The processor would do better. */
  hopeless = false;
  private strikes = 0;
  private quick = 0;
  private needed = QUICK_ROUNDS;

  /** One round took so long, from when it was sent to when it was done. */
  took(ms: number): void {
    if (ms > SLOW_MS) {
      this.quick = 0;
      if (this.atOnce > 1) this.atOnce = Math.floor(this.atOnce / 2);
      else if (this.scale > LEAST_SCALE) this.scale = Math.max(LEAST_SCALE, this.scale * STEP);
      else if (ms > HOPELESS_MS) { this.strikes += 1; this.hopeless ||= this.strikes >= STRIKES; return; }
      this.strikes = 0;
      return;
    }
    this.strikes = 0;
    if (ms > QUICK_MS || this.atOnce === MOST_AT_ONCE && this.scale === 1) return;
    this.quick += 1;
    if (this.quick < this.needed) return;
    // Each step up is tried less eagerly than the last, so a chip at its limit does not go up and down.
    this.quick = 0;
    this.needed = Math.min(1200, this.needed * 2);
    if (this.scale < 1) this.scale = Math.min(1, this.scale / STEP);
    else this.atOnce += 1;
  }
}
