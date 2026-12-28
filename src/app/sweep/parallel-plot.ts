// A parallel coordinates plot: an upright axis per quantity and a line per run across them all.
// Drag along an axis to keep only the runs that pass there, click a title to colour by it, drag a
// title to move its axis, click a line to pick the run.
export interface PlotAxis {
  readonly id: string;
  readonly label: string;
  readonly unit: string;
  readonly input: boolean;
  /** Tick values, for a variable with few of them. */
  readonly ticks?: readonly number[];
}
/** `out` leaves a run out of those kept, as if a range did not reach it. */
export interface PlotRow { readonly id: number; readonly values: ReadonlyMap<string, number | null>; readonly out?: boolean }

export interface ParallelPlot {
  show(axes: readonly PlotAxis[], rows: readonly PlotRow[]): void;
  select(id: number | null): void;
  /** The runs inside every range that is set. */
  kept(): readonly PlotRow[];
  axes(): readonly PlotAxis[];
  reset(): void;
}

const NS = "http://www.w3.org/2000/svg";
const TOP = 22, BOTTOM = 232, NONE = 252, SIDE = 46, MIN_GAP = 92;
/** Light to dark blue: more is darker. */
const RAMP = [[0x84, 0xb9, 0xf3], [0x33, 0x8c, 0xed], [0x1b, 0x64, 0xbe], [0x0e, 0x3d, 0x7e]] as const;
const DROPPED = "#e4e4e4", PICKED = "#d03b00", HOVER = "#000";

export function rampColour(share: number): string {
  const at = Math.max(0, Math.min(1, share)) * (RAMP.length - 1), k = Math.min(RAMP.length - 2, Math.floor(at));
  return `rgb(${RAMP[k]!.map((value, c) => Math.round(value + (RAMP[k + 1]![c]! - value) * (at - k))).join(",")})`;
}

export function plotNumber(value: number): string {
  const size = Math.abs(value);
  return size >= 1e6 || (size > 0 && size < 1e-3) ? value.toExponential(2) : String(Number(value.toFixed(size >= 1000 ? 0 : size >= 100 ? 1 : size >= 1 ? 2 : 4)));
}

function niceStep(low: number, high: number): number {
  const rough = (high - low) / 4, power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map(k => k * power).find(value => value >= rough * 0.999)!;
}

function niceTicks(low: number, high: number): readonly number[] {
  const step = niceStep(low, high);
  const ticks: number[] = [];
  for (let k = Math.ceil(low / step - 1e-9); k * step <= high + step * 1e-9; k += 1) ticks.push(Number((k * step).toPrecision(12)));
  return ticks;
}

export function createParallelPlot(host: HTMLElement, changed: { select(id: number | null): void; filter(): void }, signal: AbortSignal): ParallelPlot {
  let axes: readonly PlotAxis[] = [], rows: readonly PlotRow[] = [];
  let order: string[] = [], colourBy: string | null = null, picked: number | null = null, hovered: number | null = null;
  const ranges = new Map<string, readonly [number, number]>();
  const domains = new Map<string, readonly [number, number]>();
  const svg = document.createElementNS(NS, "svg"), titles = document.createElement("div"), inner = document.createElement("div");
  titles.className = "plot-titles";
  inner.className = "plot-inner";
  inner.append(titles, svg);
  host.append(inner);
  let paths = new Map<number, SVGPathElement>();
  let overlay: SVGGElement | null = null, width = 0;

  const make = (tag: string, attributes: Readonly<Record<string, string | number>>, parent: Element = svg): SVGElement => {
    const node = document.createElementNS(NS, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    parent.append(node);
    return node;
  };
  const shown = (): PlotAxis[] => order.map(id => axes.find(axis => axis.id === id)).filter((axis): axis is PlotAxis => axis !== undefined);
  const gap = (): number => shown().length < 2 ? 0 : (width - 2 * SIDE) / (shown().length - 1);
  const xOf = (index: number): number => SIDE + index * gap();
  const yOf = (id: string, value: number | null | undefined): number => {
    if (value === null || value === undefined) return NONE;
    const [low, high] = domains.get(id)!;
    return high === low ? (TOP + BOTTOM) / 2 : BOTTOM - (value - low) / (high - low) * (BOTTOM - TOP);
  };
  const valueAt = (id: string, y: number): number => {
    const [low, high] = domains.get(id)!;
    return low + (BOTTOM - Math.max(TOP, Math.min(BOTTOM, y))) / (BOTTOM - TOP) * (high - low);
  };
  const passes = (row: PlotRow): boolean => !row.out && [...ranges].every(([id, [low, high]]) => {
    const value = row.values.get(id);
    return value !== null && value !== undefined && value >= low && value <= high;
  });
  const colour = (row: PlotRow): string => {
    const value = colourBy === null ? undefined : row.values.get(colourBy);
    if (value === null || value === undefined) return "#909090";
    const [low, high] = domains.get(colourBy!)!;
    return rampColour(high === low ? 1 : (value - low) / (high - low));
  };
  const line = (row: PlotRow): string => shown().map((axis, k) => `${k ? "L" : "M"}${xOf(k).toFixed(1)} ${yOf(axis.id, row.values.get(axis.id)).toFixed(1)}`).join("");

  /** Colours the lines and draws the picked and pointed-at runs on top, with their values. */
  function paint(): void {
    const parent = svg.querySelector(".plot-lines");
    const front: SVGPathElement[] = [];
    for (const row of rows) {
      const path = paths.get(row.id)!, on = passes(row);
      path.setAttribute("stroke", on ? colour(row) : DROPPED);
      path.classList.toggle("dropped", !on);
      if (on) front.push(path);
    }
    if (front.length < rows.length) parent?.append(...front);
    overlay?.replaceChildren();
    for (const [id, ink] of [[picked, PICKED], [hovered === picked ? null : hovered, HOVER]] as const) {
      const row = id === null ? undefined : rows.find(item => item.id === id);
      if (!row) continue;
      make("path", { d: line(row), fill: "none", stroke: "#fff", "stroke-width": 5 }, overlay!);
      make("path", { d: line(row), fill: "none", stroke: ink, "stroke-width": 2.5 }, overlay!);
      // Values beside the points, for the run pointed at, or else the picked one.
      if (hovered !== null && id !== hovered) continue;
      for (const [k, axis] of shown().entries()) {
        const value = row.values.get(axis.id), last = k === shown().length - 1;
        make("circle", { cx: xOf(k), cy: yOf(axis.id, value), r: 4, fill: ink, stroke: "#fff", "stroke-width": 2 }, overlay!);
        make("text", { x: xOf(k) + (last ? -8 : 8), y: yOf(axis.id, value) - 6, "text-anchor": last ? "end" : "start", class: "plot-value" }, overlay!).textContent = value === null || value === undefined ? "none" : plotNumber(value);
      }
    }
  }

  function draw(): void {
    const list = shown();
    width = Math.max(host.clientWidth - 4, 2 * SIDE + MIN_GAP * Math.max(1, list.length - 1));
    inner.style.width = `${width}px`;
    svg.setAttribute("width", String(width));
    svg.replaceChildren();
    for (const axis of list) {
      const values = rows.map(row => row.values.get(axis.id)).filter((value): value is number => typeof value === "number");
      const low = values.length ? values.reduce((a, b) => Math.min(a, b)) : 0, high = values.length ? values.reduce((a, b) => Math.max(a, b)) : 1;
      // A result's axis ends on round numbers; a variable's on the ends of its range.
      const step = axis.input || high === low ? 0 : niceStep(low, high);
      domains.set(axis.id, step ? [Number((Math.floor(low / step + 1e-9) * step).toPrecision(12)), Number((Math.ceil(high / step - 1e-9) * step).toPrecision(12))] : [low, high]);
    }
    const gaps = list.some(axis => rows.some(row => typeof row.values.get(axis.id) !== "number"));
    svg.setAttribute("height", String(gaps ? NONE + 20 : BOTTOM + 12));
    const lines = make("g", { class: "plot-lines", fill: "none", "stroke-width": rows.length > 300 ? 1 : 1.5, "stroke-opacity": rows.length > 300 ? 0.6 : 0.85 });
    paths = new Map(rows.map(row => [row.id, make("path", { d: line(row) }, lines) as SVGPathElement]));
    for (const [k, axis] of list.entries()) {
      const x = xOf(k), [low, high] = domains.get(axis.id)!;
      if (axis.id === colourBy) for (let step = 0; step < 24; step += 1) make("rect", { x: x - 4, y: BOTTOM - (step + 1) * (BOTTOM - TOP) / 24, width: 8, height: (BOTTOM - TOP) / 24 + 0.5, fill: rampColour(step / 23) });
      make("line", { x1: x, x2: x, y1: TOP, y2: BOTTOM, stroke: "#404040" });
      const ticks = high === low ? [low] : axis.ticks && axis.ticks.length <= 9 ? axis.ticks.filter(value => value >= low && value <= high) : niceTicks(low, high);
      const right = k < list.length - 1;
      for (const tick of ticks) {
        const y = yOf(axis.id, tick);
        make("line", { x1: x, x2: x + (right ? 5 : -5), y1: y, y2: y, stroke: "#404040" });
        make("text", { x: x + (right ? 8 : -8), y: y + 3.5, "text-anchor": right ? "start" : "end", class: "plot-tick" }).textContent = plotNumber(tick);
      }
      if (rows.some(row => row.values.get(axis.id) === null || row.values.get(axis.id) === undefined)) make("text", { x: x, y: NONE + 13, "text-anchor": "middle", class: "plot-tick" }).textContent = "none";
      const range = ranges.get(axis.id);
      if (range) make("rect", { x: x - 7, y: yOf(axis.id, range[1]), width: 14, height: Math.max(2, yOf(axis.id, range[0]) - yOf(axis.id, range[1])), class: "plot-range" });
    }
    overlay = make("g", { class: "plot-overlay" }) as SVGGElement;
    titles.replaceChildren(...list.map((axis, k) => {
      const title = document.createElement("button");
      title.type = "button";
      title.dataset.axis = axis.id;
      title.style.left = `${xOf(k)}px`;
      title.style.width = `${Math.min(150, Math.max(MIN_GAP, gap()) - 8)}px`;
      title.classList.toggle("input", axis.input);
      title.setAttribute("aria-pressed", String(axis.id === colourBy));
      title.title = `${axis.label}${axis.unit ? ` (${axis.unit})` : ""}`;
      title.textContent = title.title;
      return title;
    }));
    paint();
  }

  const at = (event: PointerEvent): { x: number; y: number } => { const box = svg.getBoundingClientRect(); return { x: event.clientX - box.left, y: event.clientY - box.top }; };
  const axisNear = (x: number): PlotAxis | null => { const list = shown(), k = gap() ? Math.round((x - SIDE) / gap()) : 0; return list[k] && Math.abs(x - xOf(k)) <= 10 ? list[k]! : null; };
  const runNear = (x: number, y: number): number | null => {
    const list = shown();
    if (list.length < 2) return null;
    const k = Math.max(0, Math.min(list.length - 2, Math.floor((x - SIDE) / gap()))), share = Math.max(0, Math.min(1, (x - xOf(k)) / gap()));
    let best: number | null = null, distance = 9;
    for (const row of rows) {
      if (!passes(row)) continue;
      const a = yOf(list[k]!.id, row.values.get(list[k]!.id)), b = yOf(list[k + 1]!.id, row.values.get(list[k + 1]!.id));
      // Upright distance, shortened for a steep line.
      const d = Math.abs(a + (b - a) * share - y) / Math.hypot(1, (b - a) / gap());
      if (d < distance) { distance = d; best = row.id; }
    }
    return best;
  };

  let brush: { axis: PlotAxis; y: number; moved: boolean } | null = null;
  svg.addEventListener("pointerdown", event => {
    const { x, y } = at(event), axis = axisNear(x);
    if (event.button !== 0) return;
    if (!axis) { picked = runNear(x, y); paint(); changed.select(picked); return; }
    brush = { axis, y, moved: false };
    svg.setPointerCapture(event.pointerId);
    event.preventDefault();
  }, { signal });
  svg.addEventListener("pointermove", event => {
    const { x, y } = at(event);
    if (brush) {
      if (Math.abs(y - brush.y) > 3) brush.moved = true;
      if (!brush.moved) return;
      const ends = [valueAt(brush.axis.id, brush.y), valueAt(brush.axis.id, y)].sort((a, b) => a - b), slack = (domains.get(brush.axis.id)![1] - domains.get(brush.axis.id)![0]) * 0.01;
      ranges.set(brush.axis.id, [ends[0]! - slack, ends[1]! + slack]);
      hovered = null;
      draw();
      changed.filter();
      return;
    }
    const near = axisNear(x) ? null : runNear(x, y);
    svg.style.cursor = axisNear(x) ? "ns-resize" : near === null ? "default" : "pointer";
    if (near !== hovered) { hovered = near; paint(); }
  }, { signal });
  const release = (): void => {
    if (brush && !brush.moved && ranges.delete(brush.axis.id)) { draw(); changed.filter(); }
    brush = null;
  };
  svg.addEventListener("pointerup", release, { signal });
  svg.addEventListener("pointercancel", release, { signal });
  svg.addEventListener("pointerleave", () => { if (hovered !== null) { hovered = null; paint(); } }, { signal });

  let carry: { id: string; x: number; moved: boolean } | null = null;
  titles.addEventListener("pointerdown", event => {
    const title = (event.target as Element).closest<HTMLElement>("button");
    if (!title || event.button !== 0) return;
    carry = { id: title.dataset.axis!, x: event.clientX, moved: false };
    title.setPointerCapture(event.pointerId);
  }, { signal });
  titles.addEventListener("pointermove", event => {
    if (!carry) return;
    const title = event.target as HTMLElement, by = event.clientX - carry.x;
    if (Math.abs(by) > 5) carry.moved = true;
    if (carry.moved) title.style.transform = `translateX(calc(-50% + ${by}px))`;
  }, { signal });
  titles.addEventListener("pointerup", event => {
    if (!carry?.moved) return;
    const list = shown().map(axis => axis.id), from = list.indexOf(carry.id);
    const to = Math.max(0, Math.min(list.length - 1, Math.round(from + (event.clientX - carry.x) / Math.max(1, gap()))));
    list.splice(to, 0, ...list.splice(from, 1));
    order = [...list, ...order.filter(id => !list.includes(id))];
    // The click that follows the drag must not recolour the plot; the redraw below drops its target.
    setTimeout(() => { carry = null; draw(); changed.filter(); });
  }, { signal });
  titles.addEventListener("pointercancel", () => { carry = null; draw(); }, { signal });
  titles.addEventListener("click", event => {
    const id = (event.target as Element).closest<HTMLElement>("button")?.dataset.axis;
    if (!id || carry?.moved) return;
    carry = null;
    colourBy = id;
    draw();
    titles.querySelector<HTMLElement>(`[data-axis="${CSS.escape(id)}"]`)?.focus();
  }, { signal });
  const resized = new ResizeObserver(() => { if (host.clientWidth && rows.length) draw(); });
  resized.observe(host);
  signal.addEventListener("abort", () => resized.disconnect(), { once: true });

  return {
    show(nextAxes, nextRows) {
      axes = nextAxes;
      rows = nextRows;
      for (const axis of axes) if (!order.includes(axis.id)) order.push(axis.id);
      for (const id of ranges.keys()) if (!axes.some(axis => axis.id === id)) ranges.delete(id);
      // Until a title is clicked, the first result gives the colour.
      if (colourBy === null || !axes.some(axis => axis.id === colourBy)) colourBy = (axes.find(axis => !axis.input) ?? axes[0])?.id ?? null;
      draw();
    },
    select(id) { picked = id; paint(); },
    kept: () => rows.filter(passes),
    axes: shown,
    reset() { order = []; colourBy = null; picked = hovered = null; ranges.clear(); },
  };
}
