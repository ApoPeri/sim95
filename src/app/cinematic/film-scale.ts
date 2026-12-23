// How film light adapts: the exposure to what is in view, and the resolution to the machine.

/**
 * Exposure for a view of which `sunlit` (0 to 1) shows sunlit ground: a night scene is held open
 * several stops longer than a daylit one.
 */
export function filmExposure(sunlit: number): number {
  const ease = (from: number, to: number): number => { const t = Math.min(1, Math.max(0, (sunlit - from) / (to - from))); return t * t * (3 - 2 * t); };
  return 8 * (2.3 / 8) ** ease(0, 0.08) * (1.12 / 2.3) ** ease(0.08, 0.6);
}

/** Frames looked at before each decision. */
const WINDOW = 12;
/** A frame this long is slow (under about 40 a second), ms. */
const SLOW_MS = 24;
const LOWEST = 0.3;

/**
 * The share of full resolution to draw at, from how long frames take: down when they are slow,
 * back up when there is room. Where lowering it does not make frames quicker (the system is
 * holding the rate down, or the time goes elsewhere) the sharper picture is given back.
 */
export class FilmScale {
  value = 0.6;
  private last: number | null = null;
  private readonly intervals: number[] = [];
  private slowMs = SLOW_MS;
  /** Where it stood, and how slow it was, when it last began to come down. */
  private before: { readonly value: number; readonly ms: number } | null = null;
  private roomy = 0;
  private ceiling = 1;
  private raisedMs = Number.NEGATIVE_INFINITY;

  /** The scale for the frame drawn at `nowMs`. */
  next(nowMs: number): number {
    const interval = this.last === null ? null : nowMs - this.last;
    this.last = nowMs;
    // A gap is a hidden tab or a load, not a slow frame.
    if (interval === null || interval > 1000) return this.value;
    this.intervals.push(interval);
    if (this.intervals.length < WINDOW) return this.value;
    const ms = this.intervals.sort((a, b) => a - b)[WINDOW >> 1]!;
    this.intervals.length = 0;
    if (ms > this.slowMs) this.lower(ms, nowMs);
    else this.raise(ms, nowMs);
    return this.value;
  }

  private lower(ms: number, nowMs: number): void {
    this.roomy = 0;
    if (this.before && (this.value <= this.before.value - 0.2 || this.value <= LOWEST)) {
      if (ms > this.before.ms * 0.85) { this.value = this.before.value; this.slowMs = ms * 1.3; this.before = null; return; }
      this.before = null;
    }
    if (this.value <= LOWEST) return;
    // Raising it was what made it slow: do not go back there.
    if (nowMs - this.raisedMs < 2000) this.ceiling = this.set(this.value - 0.05);
    this.before ??= { value: this.value, ms };
    this.value = Math.max(LOWEST, this.set(this.value - 0.1));
  }

  private raise(ms: number, nowMs: number): void {
    if (ms < SLOW_MS * 0.8) this.slowMs = SLOW_MS;
    this.before = null;
    this.roomy = ms < this.slowMs * 0.8 ? this.roomy + 1 : 0;
    if (this.roomy < 3 || this.value >= this.ceiling) return;
    this.value = Math.min(this.ceiling, this.set(this.value + 0.05));
    this.raisedMs = nowMs;
    this.roomy = 0;
  }

  /** Twentieths, so that the picture is not remade for a hair's difference. */
  private set(value: number): number { return Math.round(value * 20) / 20; }
}
