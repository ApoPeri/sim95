// Stacked time-series strips that share one time axis: each strip gets its own
// auto-scaled y range (so a 2 kg propellant drop or a 80→100 % SoC swing fills the
// strip instead of hugging a fixed 0–100 % axis), plus shaded bands (eclipse, thrust),
// event markers (impulsive burns), a "now" line, a hover crosshair with a readout, and
// an expand button that redraws the same chart large in a floating window.

export type Point = readonly [timeUnixS: number, value: number];

export interface Series {
  readonly label: string;
  readonly color: string;
  readonly points: readonly Point[];
  /** Fill the area under the line (to the strip floor). */
  readonly fill?: boolean;
  readonly dashed?: boolean;
}

export interface Strip {
  readonly label: string;
  readonly series: readonly Series[];
  readonly format: (value: number) => string;
  /** Hard limits the auto range never crosses (e.g. 0 and 1 for SoC). */
  readonly floor?: number;
  readonly ceiling?: number;
  /** Smallest y span shown, so a flat line is not blown up into noise. */
  readonly minSpan?: number;
  /** Always include these values in the range (e.g. 0 W for power). */
  readonly include?: readonly number[];
  readonly thresholds?: readonly { readonly value: number; readonly color: string; readonly label: string }[];
  /** Relative height (default 1). */
  readonly weight?: number;
}

export interface Band { readonly from: number; readonly to: number; readonly color: string; readonly label?: string }
export interface Marker { readonly timeUnixS: number; readonly color: string; readonly label: string }

export interface ChartSpec {
  readonly title: string;
  readonly from: number;
  readonly to: number;
  readonly now: number;
  readonly strips: readonly Strip[];
  readonly bands?: readonly Band[];
  readonly markers?: readonly Marker[];
}

const FONT = "9px Tahoma, sans-serif";
const AXIS_H = 14;
const MARKER_H = 10;

const TIME_STEPS_S = [60, 300, 600, 900, 1800, 3600, 2 * 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400];

function niceStep(span: number, targetTicks: number): number {
  const raw = span / Math.max(1, targetTicks);
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * power >= raw) return m * power;
  return 10 * power;
}

export function timeStep(spanS: number, maxTicks: number): number {
  return TIME_STEPS_S.find(step => spanS / step <= maxTicks) ?? TIME_STEPS_S[TIME_STEPS_S.length - 1]!;
}

export function timeLabel(t: number, stepS: number): string {
  const iso = new Date(t * 1000).toISOString();
  if (stepS >= 86400) return iso.slice(5, 10);
  const hhmm = iso.slice(11, 16);
  return hhmm === "00:00" ? iso.slice(5, 10) : hhmm;
}

export function relativeTime(seconds: number): string {
  const sign = seconds < 0 ? "−" : "+";
  const s = Math.abs(seconds);
  if (s < 90) return `${sign}${s.toFixed(0)} s`;
  if (s < 5400) return `${sign}${(s / 60).toFixed(0)} min`;
  if (s < 2 * 86400) return `${sign}${(s / 3600).toFixed(1)} h`;
  return `${sign}${(s / 86400).toFixed(1)} d`;
}

function valueAt(points: readonly Point[], t: number): number | null {
  if (!points.length || t < points[0]![0] || t > points[points.length - 1]![0]) return null;
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid]![0] <= t) lo = mid; else hi = mid; }
  const [t0, v0] = points[lo]!, [t1, v1] = points[hi]!;
  return t1 === t0 ? v1 : v0 + (v1 - v0) * (t - t0) / (t1 - t0);
}

function range(strip: Strip, from: number, to: number): { min: number; max: number } {
  let min = Infinity, max = -Infinity;
  for (const series of strip.series) for (const [t, v] of series.points) {
    if (t < from || t > to || !Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  for (const v of strip.include ?? []) { min = Math.min(min, v); max = Math.max(max, v); }
  if (!Number.isFinite(min)) { min = strip.floor ?? 0; max = strip.ceiling ?? 1; }
  const minSpan = strip.minSpan ?? 1e-9;
  if (max - min < minSpan) { const mid = (max + min) / 2; min = mid - minSpan / 2; max = mid + minSpan / 2; }
  const pad = (max - min) * 0.08;
  min -= pad; max += pad;
  if (strip.floor !== undefined && min < strip.floor) { max += strip.floor - min; min = strip.floor; }
  if (strip.ceiling !== undefined && max > strip.ceiling) { min = Math.max(strip.floor ?? -Infinity, min - (max - strip.ceiling)); max = strip.ceiling; }
  return { min, max };
}

interface Layout { readonly left: number; readonly right: number; readonly strips: readonly { strip: Strip; top: number; bottom: number; min: number; max: number }[] }

function draw(g: CanvasRenderingContext2D, width: number, height: number, spec: ChartSpec, hoverX: number | null, large: boolean): Layout {
  g.clearRect(0, 0, width, height);
  g.font = large ? "11px Tahoma, sans-serif" : FONT;
  const left = large ? 56 : 40, right = width - (large ? 12 : 6);
  const top = MARKER_H + 2, bottom = height - AXIS_H;
  const span = spec.to - spec.from;
  const x = (t: number): number => left + (t - spec.from) / span * (right - left);
  const gap = large ? 10 : 6;
  const weights = spec.strips.map(s => s.weight ?? 1);
  const total = weights.reduce((a, b) => a + b, 0);
  const usable = bottom - top - gap * (spec.strips.length - 1);
  let cursor = top;
  const strips = spec.strips.map((strip, k) => {
    const h = usable * weights[k]! / total;
    const entry = { strip, top: cursor, bottom: cursor + h, ...range(strip, spec.from, spec.to) };
    cursor += h + gap;
    return entry;
  });

  // Bands span every strip.
  for (const band of spec.bands ?? []) {
    if (band.to < spec.from || band.from > spec.to) continue;
    const x0 = x(Math.max(spec.from, band.from)), x1 = x(Math.min(spec.to, band.to));
    g.fillStyle = band.color;
    for (const s of strips) g.fillRect(x0, s.top, Math.max(1, x1 - x0), s.bottom - s.top);
  }

  // Time grid.
  const stepS = timeStep(span, large ? 12 : 5);
  g.textBaseline = "top"; g.textAlign = "center";
  for (let t = Math.ceil(spec.from / stepS) * stepS; t <= spec.to; t += stepS) {
    const px = Math.round(x(t)) + 0.5;
    g.strokeStyle = "#e4e4e4"; g.lineWidth = 1;
    for (const s of strips) { g.beginPath(); g.moveTo(px, s.top); g.lineTo(px, s.bottom); g.stroke(); }
    g.fillStyle = "#606060";
    const clearOfNow = spec.now < spec.from || spec.now > spec.to || Math.abs(px - x(spec.now)) > (large ? 34 : 26);
    if (px > left + 14 && px < right - 14 && clearOfNow) g.fillText(timeLabel(t, stepS), px, bottom + 3);
  }
  g.textAlign = "left"; g.fillStyle = "#808080";
  g.fillText("UTC", 2, bottom + 3);

  for (const s of strips) {
    const y = (v: number): number => s.bottom - (v - s.min) / (s.max - s.min) * (s.bottom - s.top);
    // Value grid and labels.
    const step = niceStep(s.max - s.min, large ? 5 : (s.bottom - s.top) > 50 ? 3 : 2);
    g.textBaseline = "middle"; g.textAlign = "right";
    for (let v = Math.ceil(s.min / step) * step; v <= s.max + step * 1e-6; v += step) {
      const py = Math.round(y(v)) + 0.5;
      g.strokeStyle = "#e4e4e4"; g.beginPath(); g.moveTo(left, py); g.lineTo(right, py); g.stroke();
      g.fillStyle = "#505050"; g.fillText(s.strip.format(v), left - 3, py);
    }
    for (const threshold of s.strip.thresholds ?? []) {
      if (threshold.value < s.min || threshold.value > s.max) continue;
      const py = Math.round(y(threshold.value)) + 0.5;
      g.strokeStyle = threshold.color; g.setLineDash([4, 3]);
      g.beginPath(); g.moveTo(left, py); g.lineTo(right, py); g.stroke(); g.setLineDash([]);
      g.fillStyle = threshold.color; g.textAlign = "right"; g.textBaseline = "bottom";
      g.fillText(threshold.label, right - 2, py - 1);
    }
    // Series.
    g.save();
    g.beginPath(); g.rect(left, s.top, right - left, s.bottom - s.top); g.clip();
    for (const series of s.strip.series) {
      const pts = series.points;
      if (pts.length < 2) continue;
      if (series.fill) {
        g.beginPath(); g.moveTo(x(pts[0]![0]), s.bottom);
        for (const [t, v] of pts) g.lineTo(x(t), y(v));
        g.lineTo(x(pts[pts.length - 1]![0]), s.bottom); g.closePath();
        g.globalAlpha = 0.18; g.fillStyle = series.color; g.fill(); g.globalAlpha = 1;
      }
      g.strokeStyle = series.color; g.lineWidth = large ? 2 : 1.5; g.lineJoin = "round";
      if (series.dashed) g.setLineDash([4, 3]);
      g.beginPath();
      pts.forEach(([t, v], k) => k ? g.lineTo(x(t), y(v)) : g.moveTo(x(t), y(v)));
      g.stroke(); g.setLineDash([]);
    }
    g.restore();
    // Frame and strip title.
    g.strokeStyle = "#a0a0a0"; g.lineWidth = 1;
    g.strokeRect(left + 0.5, Math.round(s.top) + 0.5, right - left - 1, Math.round(s.bottom - s.top) - 1);
    g.textAlign = "left"; g.textBaseline = "top"; g.font = (large ? "bold 11px" : "bold 9px") + " Tahoma, sans-serif";
    const titleW = g.measureText(s.strip.label).width;
    g.fillStyle = "rgba(255,255,255,0.85)"; g.fillRect(left + 2, s.top + 2, titleW + 4, large ? 13 : 11);
    g.fillStyle = s.strip.series[0]?.color ?? "#000"; g.fillText(s.strip.label, left + 4, s.top + 3);
    g.font = large ? "11px Tahoma, sans-serif" : FONT;
  }

  // Burn markers: dashed line through every strip with a triangle on top.
  for (const marker of spec.markers ?? []) {
    if (marker.timeUnixS < spec.from || marker.timeUnixS > spec.to) continue;
    const px = Math.round(x(marker.timeUnixS)) + 0.5;
    g.strokeStyle = marker.color; g.lineWidth = 1; g.setLineDash([3, 2]);
    g.beginPath(); g.moveTo(px, top); g.lineTo(px, bottom); g.stroke(); g.setLineDash([]);
    g.fillStyle = marker.color;
    g.beginPath(); g.moveTo(px - 4, 1); g.lineTo(px + 4, 1); g.lineTo(px, MARKER_H); g.closePath(); g.fill();
  }

  // Now line.
  if (spec.now >= spec.from && spec.now <= spec.to) {
    const px = Math.round(x(spec.now)) + 0.5;
    g.strokeStyle = "#000"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(px, top); g.lineTo(px, bottom); g.stroke();
    g.textAlign = "center"; g.textBaseline = "top";
    const w = g.measureText("now").width + 6;
    const cx = Math.min(right - w / 2, Math.max(left + w / 2, px));
    g.fillStyle = "#000"; g.fillRect(cx - w / 2, bottom + 1, w, AXIS_H - 2);
    g.fillStyle = "#fff"; g.fillText("now", cx, bottom + 2);
  }

  // Hover crosshair and readout.
  if (hoverX !== null && hoverX >= left && hoverX <= right) {
    const t = spec.from + (hoverX - left) / (right - left) * span;
    g.strokeStyle = "rgba(0,0,128,0.6)"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(hoverX + 0.5, top); g.lineTo(hoverX + 0.5, bottom); g.stroke();
    const lines: { text: string; color: string }[] = [{ text: `${new Date(t * 1000).toISOString().slice(5, 19).replace("T", " ")} (${relativeTime(t - spec.now)})`, color: "#000" }];
    for (const s of strips) for (const series of s.strip.series) {
      const v = valueAt(series.points, t);
      if (v === null) continue;
      const y = s.bottom - (v - s.min) / (s.max - s.min) * (s.bottom - s.top);
      g.fillStyle = series.color; g.beginPath(); g.arc(hoverX, y, 2.5, 0, 2 * Math.PI); g.fill();
      lines.push({ text: `${series.label}: ${s.strip.format(v)}`, color: series.color });
    }
    for (const band of spec.bands ?? []) if (band.label && t >= band.from && t <= band.to) lines.push({ text: band.label, color: "#404040" });
    const near = (spec.markers ?? []).find(m => Math.abs(x(m.timeUnixS) - hoverX) < 5);
    if (near) lines.push({ text: near.label, color: near.color });
    const lineH = large ? 14 : 11;
    const boxW = Math.max(...lines.map(l => g.measureText(l.text).width)) + 8;
    const boxH = lines.length * lineH + 4;
    const bx = hoverX + 8 + boxW > right ? hoverX - 8 - boxW : hoverX + 8;
    const by = top + 2;
    g.fillStyle = "rgba(255,255,225,0.95)"; g.fillRect(bx, by, boxW, boxH);
    g.strokeStyle = "#000"; g.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);
    g.textAlign = "left"; g.textBaseline = "top";
    lines.forEach((l, k) => { g.fillStyle = l.color; g.fillText(l.text, bx + 4, by + 3 + k * lineH); });
  }
  return { left, right, strips };
}

function fit(canvas: HTMLCanvasElement, height: number): { g: CanvasRenderingContext2D; width: number } | null {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(120, canvas.clientWidth);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.height = `${height}px`;
  }
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { g, width };
}

export interface StripChartOptions {
  /** Pixel height per strip in the panel (the total grows with the strip count). */
  readonly stripHeight: number;
  readonly signal: AbortSignal;
  /** Called with a time when the user clicks the chart (e.g. to seek the clock). */
  readonly onSeek?: (timeUnixS: number) => void;
}

export class StripChart {
  private spec: ChartSpec | null = null;
  private hoverX: number | null = null;
  private popout: { root: HTMLElement; canvas: HTMLCanvasElement; hoverX: number | null } | null = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly options: StripChartOptions;

  constructor(canvas: HTMLCanvasElement, options: StripChartOptions) {
    this.canvas = canvas;
    this.options = options;
    const events = { signal: options.signal };
    this.bindHover(canvas, x => { this.hoverX = x; this.paint(); }, false);
    // Expand button sits in the canvas's top-right corner (absolutely positioned wrapper).
    const wrapper = document.createElement("div");
    wrapper.className = "strip-chart";
    canvas.replaceWith(wrapper);
    wrapper.append(canvas);
    const expand = document.createElement("button");
    expand.type = "button";
    expand.className = "btn strip-chart-expand";
    expand.title = "Open this chart in a larger window";
    expand.setAttribute("aria-label", "Expand chart");
    expand.textContent = "⤢";
    expand.addEventListener("click", () => this.open(), events);
    wrapper.append(expand);
    window.addEventListener("resize", () => this.paint(), events);
    options.signal.addEventListener("abort", () => this.close());
  }

  private bindHover(canvas: HTMLCanvasElement, set: (x: number | null) => void, large: boolean): void {
    const events = { signal: this.options.signal };
    canvas.addEventListener("pointermove", event => set(event.offsetX), events);
    canvas.addEventListener("pointerleave", () => set(null), events);
    canvas.addEventListener("click", event => {
      if (!this.spec || !this.options.onSeek) return;
      const width = canvas.clientWidth;
      const left = large ? 56 : 40, right = width - (large ? 12 : 6);
      if (event.offsetX < left || event.offsetX > right) return;
      this.options.onSeek(this.spec.from + (event.offsetX - left) / (right - left) * (this.spec.to - this.spec.from));
    }, events);
    if (this.options.onSeek) canvas.style.cursor = "crosshair";
  }

  render(spec: ChartSpec): void {
    this.spec = spec;
    this.paint();
  }

  clear(): void {
    this.spec = null;
    const g = this.canvas.getContext("2d");
    g?.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private paint(): void {
    if (!this.spec) return;
    const height = this.spec.strips.reduce((sum, s) => sum + (s.weight ?? 1) * this.options.stripHeight, 0) + AXIS_H + MARKER_H + 8;
    const panel = fit(this.canvas, Math.round(height));
    if (panel) draw(panel.g, panel.width, Math.round(height), this.spec, this.hoverX, false);
    if (this.popout) {
      const big = fit(this.popout.canvas, Math.max(240, this.popout.canvas.clientHeight));
      if (big) draw(big.g, big.width, Math.max(240, this.popout.canvas.clientHeight), this.spec, this.popout.hoverX, true);
      const title = this.popout.root.querySelector(".window-titlebar span");
      if (title) title.textContent = this.spec.title;
    }
  }

  private open(): void {
    if (this.popout) { this.close(); return; }
    const root = document.createElement("div");
    root.className = "window strip-chart-window";
    root.setAttribute("role", "dialog");
    root.innerHTML = `<div class="window-titlebar"><span></span><div class="window-buttons"><button class="window-btn" type="button" aria-label="Close">×</button></div></div><canvas></canvas><div class="strip-chart-hint">Hover for values${this.options.onSeek ? " · click to jump the clock there" : ""} · Esc closes</div>`;
    document.body.append(root);
    const canvas = root.querySelector("canvas")!;
    this.popout = { root, canvas, hoverX: null };
    this.bindHover(canvas, x => { if (this.popout) this.popout.hoverX = x; this.paint(); }, true);
    root.querySelector("button")!.addEventListener("click", () => this.close());
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") this.close(); };
    window.addEventListener("keydown", onKey, { signal: this.options.signal });
    (root as HTMLElement & { cleanup?: () => void }).cleanup = () => window.removeEventListener("keydown", onKey);
    this.paint();
  }

  private close(): void {
    if (!this.popout) return;
    (this.popout.root as HTMLElement & { cleanup?: () => void }).cleanup?.();
    this.popout.root.remove();
    this.popout = null;
  }
}
