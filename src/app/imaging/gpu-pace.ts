// How much the live views may ask of the graphics chip, from how long it takes to finish. The
// 3D view draws on the same chip, so a slow one gets fewer pictures at a time, then smaller ones.

/** Pictures drawn at once, at most. */
export const MOST_AT_ONCE = 6;
/** A round is slow from here on, quick up to here, and hopeless from here on, ms. */
const SLOW_MS = 50, QUICK_MS = 40, HOPELESS_MS = 300;
/** Slow rounds in a row before less is asked, hopeless ones before the chip is given up, and quick ones before more is asked. */
const SLOW_ROUNDS = 4, STRIKES = 5, QUICK_ROUNDS = 20, MOST_QUICK_ROUNDS = 1200;
const LEAST_SCALE = 0.5, STEP = 0.75;

export class Pace {
  /** Pictures to draw at once. */
  atOnce = MOST_AT_ONCE;
  /** Of the full picture's side, while a view changes. */
  scale = 1;
  /** The processor would do better. */
  hopeless = false;
  private strikes = 0;
  private slow = 0;
  private quick = 0;
  private needed = QUICK_ROUNDS;
  /** More was asked since the chip was last slow. */
  private raised = false;

  /** One round took so long, from when it was sent to when it was done. */
  took(ms: number): void {
    if (ms > SLOW_MS) {
      this.quick = 0;
      const least = this.atOnce === 1 && this.scale === LEAST_SCALE;
      if (!least) {
        // One slow round is a hiccup.
        this.slow += 1;
        if (this.slow < SLOW_ROUNDS) return;
        this.slow = 0;
        // What it just failed at is tried again later than before, so a chip at its limit does not go up and down.
        if (this.raised) this.needed = Math.min(MOST_QUICK_ROUNDS, this.needed * 4);
        this.raised = false;
        if (this.atOnce > 1) this.atOnce = Math.floor(this.atOnce / 2); else this.scale = Math.max(LEAST_SCALE, this.scale * STEP);
      } else this.strikes = ms > HOPELESS_MS ? this.strikes + 1 : 0;
      this.hopeless ||= this.strikes >= STRIKES;
      return;
    }
    this.strikes = this.slow = 0;
    if (ms > QUICK_MS || this.atOnce === MOST_AT_ONCE && this.scale === 1) return;
    this.quick += 1;
    if (this.quick < this.needed) return;
    this.quick = 0;
    this.raised = true;
    if (this.scale < 1) this.scale = Math.min(1, this.scale / STEP); else this.atOnce = Math.min(MOST_AT_ONCE, this.atOnce * 2);
  }
}
