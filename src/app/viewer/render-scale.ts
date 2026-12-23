// How many pixels the view draws for each one on screen. A dense (Retina) screen hides the steps
// in a thin line; an ordinary one does not, so there the view is drawn half as large again and
// scaled down. That costs graphics time, so it is given up where frames then come slowly, and
// taken back if giving it up did not help (a slow frame may be the page's work, or the system
// holding the frame rate down on battery).

const SHARPER = 1.5;
/** Frames measured before each decision. */
const WINDOW = 60;
/** A frame this long is slow (under about 40 a second), ms. */
const SLOW_MS = 25;
/** Left out of account at the start, while the page is still loading, ms. */
const SETTLING_MS = 5000;
/** The most pixels drawn for the sake of sharpness: a 2560 × 1440 window at 1.5. */
const MOST_PIXELS = 8.5e6;

export class RenderScale {
  private native = 0;
  private sharp = false;
  /** Frame time at which sharpness is next in question; grows when dropping it did not help. */
  private slowMs = SLOW_MS;
  /** The slow frame time that made it drop to native, while seeing whether that helped. */
  private droppedAtMs: number | null = null;
  private givenUp = false;
  private last: number | null = null;
  private startedMs = 0;
  /** The last window was slow too: one alone may be a passing load. */
  private slowBefore = false;
  private readonly intervals: number[] = [];

  private readonly software: boolean;

  /** @param software drawn by the processor, with no graphics card: never worth more pixels */
  constructor(software: boolean) { this.software = software; }

  /** The scale to draw the next frame at. `width` and `height` are the view's size in CSS pixels. */
  next(nowMs: number, devicePixelRatio: number, width: number, height: number): number {
    const native = Math.min(devicePixelRatio || 1, 2);
    if (native !== this.native) {
      // First frame, or the window moved to another screen.
      this.native = native;
      this.sharp = native < SHARPER && !this.software;
      this.givenUp = !this.sharp;
      this.slowMs = SLOW_MS;
      this.droppedAtMs = null;
      this.last = null;
      this.startedMs = nowMs;
      this.slowBefore = false;
      this.intervals.length = 0;
    }
    if (!this.givenUp) this.measure(nowMs);
    return this.sharp && width * height * SHARPER * SHARPER <= MOST_PIXELS ? SHARPER : native;
  }

  private measure(nowMs: number): void {
    const interval = this.last === null ? null : nowMs - this.last;
    this.last = nowMs;
    // A gap is a hidden tab or a load, not a slow frame.
    if (interval === null || interval > 1000 || nowMs - this.startedMs < SETTLING_MS) return;
    this.intervals.push(interval);
    if (this.intervals.length < WINDOW) return;
    const median = this.intervals.sort((a, b) => a - b)[WINDOW / 2]!;
    this.intervals.length = 0;
    if (this.droppedAtMs !== null) {
      if (median < this.droppedAtMs * 0.8) this.givenUp = true;
      else { this.sharp = true; this.slowMs = Math.max(this.slowMs, this.droppedAtMs * 1.5); }
      this.droppedAtMs = null;
    } else if (median > this.slowMs && this.slowBefore) {
      this.sharp = this.slowBefore = false;
      this.droppedAtMs = median;
    } else this.slowBefore = median > this.slowMs;
  }
}

/** Whether the graphics context is drawn by the processor. */
export function softwareRendered(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return info !== null && /swiftshader|llvmpipe|software|basic render/i.test(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)));
}
