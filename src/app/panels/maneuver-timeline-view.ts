// Burn timelines: a Gantt lane per maneuver in the Maneuvers panel, and a mission-clock
// HUD along the bottom of the 3D viewport with a T-minus countdown to the next burn.
// Both are drawn from the resolved ManeuverTimeline, so they show the burns as flown
// (node crossings, Hohmann apsides, Lambert departure/arrival, low-thrust arcs), not
// just the requested goals. Clicking a burn moves the clock to a minute before it.
import type { BusReadout } from "../../core/spacecraft/bus.ts";
import { maneuverTimeline, type ManeuverTimeline, type ResolvedManeuver } from "../../core/maneuvers/propulsion.ts";
import type { CartesianState, Maneuver, SatelliteAsset } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element } from "../dom.ts";
import { relativeTime, timeLabel, timeStep, type Band, type Marker } from "./strip-chart.ts";
import { propagateTwoBody } from "../../core/propagation/orbit.ts";
import { moonStateEci } from "../../core/environment/moon.ts";
import { cross, magnitude, scale } from "../../core/vector.ts";
import type { Vector3 } from "../../core/types.ts";
import type { ManeuverSceneArc, ManeuverSceneBurn, ManeuverSceneOrbit, ManeuverScenePlan } from "../viewer/maneuver-overlay.ts";
import type { OrbitViewer } from "../viewer/viewer.ts";

const LEAD_S = 60;
/** Clicks this close (px) to a maneuver's start tick jump to T−60 s; elsewhere on its span they scrub. */
const SPAN_START_PX = 6;
const KIND_COLOR: Record<Maneuver["kind"], string> = {
  deltaV: "#e07000", coplanarTransfer: "#d0a000", planeChange: "#00a0c0", lambert: "#e03070", lowThrust: "#a040ff",
  qLaw: "#6060ff", lunarTransfer: "#c0c0c0",
};
const KIND_LABEL: Record<Maneuver["kind"], string> = {
  deltaV: "Δv burn", coplanarTransfer: "Transfer", planeChange: "Plane change", lambert: "Lambert rendezvous", lowThrust: "Low-thrust rendezvous",
  qLaw: "Q-law transfer", lunarTransfer: "Lunar transfer",
};

// ---------------------------------------------------------------- chart overlays
export function maneuverOverlays(timeline: ManeuverTimeline): { bands: Band[]; markers: Marker[] } {
  const bands: Band[] = timeline.thrustIntervals()
    .filter(interval => interval.kind === "electric")
    .map(interval => ({ from: interval.startUnixS, to: interval.endUnixS, color: "rgba(128, 0, 192, 0.10)", label: "Electric thrust" }));
  const markers: Marker[] = [];
  for (const m of timeline.maneuvers) {
    if (m.status !== "planned") continue;
    m.burns.forEach((burn, k) => markers.push({
      timeUnixS: burn.timeUnixS, color: "#c06000",
      label: `▼ ${m.name}${m.burns.length > 1 ? ` burn ${k + 1}/${m.burns.length}` : ""}: ${burn.magnitudeMps.toFixed(1)} m/s`,
    }));
  }
  return { bands, markers };
}

export function eclipseBands(samples: readonly BusReadout[]): Band[] {
  const bands: Band[] = [];
  let start: number | null = null;
  let darkest = 0;
  samples.forEach((sample, k) => {
    const dark = 1 - sample.environment.illumination;
    if (dark > 0.001 && start === null) { start = sample.timeUnixS; darkest = 0; }
    if (start !== null) darkest = Math.max(darkest, dark);
    const last = k === samples.length - 1;
    if (start !== null && (dark <= 0.001 || last)) {
      bands.push({ from: start, to: sample.timeUnixS, color: `rgba(0, 0, 96, ${(0.06 + 0.1 * darkest).toFixed(3)})`, label: darkest >= 0.999 ? "Eclipse (umbra)" : "Penumbra" });
      start = null;
    }
  });
  return bands;
}

// ---------------------------------------------------------------- 3D scene plan
const ORBIT_RING_SAMPLES = 180;
const normalize = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));
const TRANSFER_SAMPLES = 160;

function ring(timeline: ManeuverTimeline, atUnixS: number): Vector3[] {
  const { elements } = timeline.elementsAt(atUnixS);
  const points: Vector3[] = [];
  for (let k = 0; k <= ORBIT_RING_SAMPLES; k += 1) {
    const E = k / ORBIT_RING_SAMPLES * 2 * Math.PI;
    const meanAnomalyRad = E - elements.eccentricity * Math.sin(E);
    points.push(propagateTwoBody({ ...elements, meanAnomalyRad }, elements.epochUnixS).positionM);
  }
  return points;
}

function sampleArc(timeline: ManeuverTimeline, from: number, to: number, count: number, color: string): ManeuverSceneArc {
  const pointsM: Vector3[] = [], timesUnixS: number[] = [];
  for (let k = 0; k < count; k += 1) {
    // Stay strictly inside (from, to) so the first and last points are on the transfer path.
    const t = from + (to - from) * (0.0005 + 0.999 * k / (count - 1));
    pointsM.push(timeline.stateAt(t).positionM);
    timesUnixS.push(t);
  }
  return { pointsM, timesUnixS, color };
}

/**
 * A low-thrust or lunar path sampled by angle, not by time: each step turns about
 * SPIRAL_STEP_RAD about Earth or the Moon, whichever is turning faster. Uniform time steps put
 * whole perigee passes (and lunar orbits at the end) between two samples, drawn as chords
 * through the Earth; this keeps every revolution smooth at the same cost per revolution.
 */
const SPIRAL_STEP_RAD = 0.05;
const MAX_ADAPTIVE_SAMPLES = 40_000;
/** The Moon never comes nearer the Earth, nor moves faster, than these. */
const NEAREST_MOON_M = 350e6, FASTEST_MOON_MPS = 1200;
function sampleSpiral(timeline: ManeuverTimeline, from: number, to: number, color: string): ManeuverSceneArc {
  const pad = (to - from) * 0.0005;
  const start = from + pad, end = to - pad;
  const turnTime = ({ timeUnixS, positionM: r, velocityMps: v }: CartesianState<"ECI">): number => {
    const distance = magnitude(r), speed = magnitude(v), earth = distance / Math.max(1, speed);
    // Even at its nearest and with the Moon flying against it, the path turns no faster about the Moon.
    if (earth <= (NEAREST_MOON_M - distance) / (speed + FASTEST_MOON_MPS)) return earth;
    const moon = moonStateEci(timeUnixS);
    const rm: Vector3 = [r[0] - moon.positionM[0], r[1] - moon.positionM[1], r[2] - moon.positionM[2]];
    const vm: Vector3 = [v[0] - moon.velocityMps[0], v[1] - moon.velocityMps[1], v[2] - moon.velocityMps[2]];
    return Math.min(earth, magnitude(rm) / Math.max(1, magnitude(vm)));
  };
  let step = SPIRAL_STEP_RAD;
  for (;;) {
    const pointsM: Vector3[] = [], timesUnixS: number[] = [];
    let t = start;
    while (t < end && pointsM.length < MAX_ADAPTIVE_SAMPLES) {
      const state = timeline.stateAt(t);
      pointsM.push(state.positionM);
      timesUnixS.push(t);
      t += Math.max(1, step * turnTime(state));
    }
    if (t < end) { step *= 2; continue; }
    pointsM.push(timeline.stateAt(end).positionM);
    timesUnixS.push(end);
    // Which segments the thruster is firing on, by each segment's midpoint.
    const thrusting = timesUnixS.slice(1).map((t1, k) => timeline.thrustAt((timesUnixS[k]! + t1) / 2) !== null);
    return { pointsM, timesUnixS, color, thrusting };
  }
}

export function maneuverScenePlan(satellite: SatelliteAsset, timeline: ManeuverTimeline): ManeuverScenePlan {
  const planned = timeline.maneuvers.filter(m => m.status === "planned");
  const burns: ManeuverSceneBurn[] = [];
  const arcs: ManeuverSceneArc[] = [];
  const orbits: ManeuverSceneOrbit[] = [];
  planned.forEach((m, index) => {
    const color = KIND_COLOR[m.kind];
    m.burns.forEach((burn, k) => {
      // RTN axes from the state just before the impulse.
      const state = timeline.stateAt(burn.timeUnixS - 0.01);
      const r = normalize(state.positionM);
      const n = normalize(cross(state.positionM, state.velocityMps));
      const t = cross(n, r);
      const [dr, dt, dn] = burn.deltaVRtnMps;
      const direction: Vector3 = [r[0] * dr + t[0] * dt + n[0] * dn, r[1] * dr + t[1] * dt + n[1] * dn, r[2] * dr + t[2] * dt + n[2] * dn];
      if (magnitude(direction) === 0) return;
      burns.push({
        key: `${m.id}#${k}`, name: `${m.name}${m.burns.length > 1 ? ` (${k + 1}/${m.burns.length})` : ""}`,
        timeUnixS: burn.timeUnixS, positionM: state.positionM, directionEci: normalize(direction), magnitudeMps: burn.magnitudeMps, color,
      });
    });
    if (m.burns.length >= 2) {
      arcs.push(sampleArc(timeline, m.burns[0]!.timeUnixS, m.burns[m.burns.length - 1]!.timeUnixS, TRANSFER_SAMPLES, color));
    } else if ((m.kind === "lowThrust" || m.kind === "qLaw" || m.kind === "lunarTransfer") && m.endUnixS > m.startUnixS) {
      arcs.push(sampleSpiral(timeline, m.startUnixS, m.endUnixS, color));
    }
    const until = planned[index + 1]?.startUnixS ?? Infinity;
    orbits.push({ pointsM: ring(timeline, m.endUnixS + 1), color, fromUnixS: m.endUnixS, untilUnixS: until });
  });
  return { satelliteId: satellite.id, burns, arcs, orbits };
}

// ---------------------------------------------------------------- drawing
interface Theme {
  readonly axis: string; readonly grid: string; readonly text: string; readonly track: string; readonly past: string; readonly now: string;
}
const LIGHT: Theme = { axis: "#606060", grid: "#ececec", text: "#202020", track: "#f6f6f6", past: "rgba(255,255,255,0.6)", now: "#000" };

interface Hit { readonly x0: number; readonly x1: number; readonly y0: number; readonly y1: number; readonly maneuver: ResolvedManeuver; readonly burn?: number }

interface Geometry { left: number; right: number; from: number; to: number }

function planSpan(timeline: ManeuverTimeline, now: number): { from: number; to: number } {
  const planned = timeline.maneuvers.filter(m => m.status === "planned");
  const first = Math.min(now, ...planned.map(m => m.startUnixS));
  const last = Math.max(now, ...planned.map(m => m.endUnixS));
  const pad = Math.max(600, (last - first) * 0.06);
  return { from: first - pad, to: last + pad };
}

function drawDiamond(g: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, outline: string): void {
  g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath();
  g.fillStyle = color; g.fill(); g.strokeStyle = outline; g.lineWidth = 1; g.stroke();
}

function drawTimeline(
  canvas: HTMLCanvasElement, height: number, timeline: ManeuverTimeline, now: number, theme: Theme, lanes: "perManeuver" | "single", focus: string | null,
): { hits: Hit[]; geometry: Geometry } {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(120, canvas.clientWidth);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio); canvas.style.height = `${height}px`;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  const { from, to } = planSpan(timeline, now);
  const left = 4, right = width - 4, axisH = 13;
  const geometry = { left, right, from, to };
  const x = (t: number): number => left + (t - from) / (to - from) * (right - left);
  const planned = timeline.maneuvers.filter(m => m.status === "planned");
  const laneCount = lanes === "single" ? 1 : Math.max(1, planned.length);
  const laneH = (height - axisH - 2) / laneCount;
  g.font = "9px Tahoma, sans-serif";

  // Time axis along the bottom.
  const step = timeStep(to - from, Math.max(2, Math.floor(width / 70)));
  g.textAlign = "center"; g.textBaseline = "top";
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
    const px = Math.round(x(t)) + 0.5;
    g.strokeStyle = theme.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, height - axisH); g.stroke();
    g.fillStyle = theme.axis;
    if (px > left + 14 && px < right - 14) g.fillText(timeLabel(t, step), px, height - axisH + 2);
  }

  const hits: Hit[] = [];
  let labelEnd = -Infinity;
  const electric = timeline.thrustIntervals().filter(i => i.kind === "electric");
  planned.forEach((m, k) => {
    const lane = lanes === "single" ? 0 : k;
    const y0 = 1 + lane * laneH, y1 = y0 + laneH - 2, mid = (y0 + y1) / 2;
    const color = KIND_COLOR[m.kind];
    const dim = focus !== null && focus !== m.id;
    g.globalAlpha = dim ? 0.45 : 1;
    if (lanes === "perManeuver") { g.fillStyle = theme.track; g.fillRect(left, y0, right - left, y1 - y0); }
    // Span bar: the whole maneuver window (transfer coast, low-thrust duration).
    const xs = x(m.startUnixS), xe = Math.max(xs + 2, x(m.endUnixS));
    const barH = Math.min(8, (y1 - y0) * 0.5);
    // Hairline span with end ticks rather than a shaded bar.
    g.strokeStyle = color; g.lineWidth = 1;
    g.beginPath();
    g.moveTo(xs, Math.round(mid) + 0.5); g.lineTo(xe, Math.round(mid) + 0.5);
    g.moveTo(Math.round(xs) + 0.5, mid - barH / 2); g.lineTo(Math.round(xs) + 0.5, mid + barH / 2);
    g.moveTo(Math.round(xe) + 0.5, mid - barH / 2); g.lineTo(Math.round(xe) + 0.5, mid + barH / 2);
    g.stroke();
    // Electric arcs inside a low-thrust maneuver.
    if (m.kind === "lowThrust" || m.kind === "qLaw" || m.kind === "lunarTransfer") {
      g.fillStyle = color;
      for (const arc of electric) if (arc.startUnixS >= m.startUnixS - 1 && arc.endUnixS <= m.endUnixS + 1) {
        g.fillRect(x(arc.startUnixS), mid - barH / 2, Math.max(1, x(arc.endUnixS) - x(arc.startUnixS)), barH);
      }
    }
    // Impulses: diamonds sized by Δv.
    m.burns.forEach((burn, b) => {
      const r = Math.max(3.5, Math.min(Math.min(7, (y1 - y0) / 2 - 1), 2 + Math.sqrt(burn.magnitudeMps)));
      const bx = x(burn.timeUnixS);
      drawDiamond(g, bx, mid, r, color, color);
      hits.push({ x0: bx - r - 2, x1: bx + r + 2, y0, y1, maneuver: m, burn: b });
    });
    hits.push({ x0: xs - 2, x1: xe + 2, y0, y1, maneuver: m });
    // Single lane: short name right of the maneuver when it does not collide with the previous label.
    if (lanes === "single") {
      const w = g.measureText(m.name).width;
      if (xe + 7 > labelEnd && xe + 7 + w < right) {
        g.textAlign = "left"; g.textBaseline = "middle"; g.fillStyle = theme.text; g.fillText(m.name, xe + 7, mid);
        labelEnd = xe + 7 + w + 6;
      }
    }
    // Label beside the bar in per-maneuver lanes.
    if (lanes === "perManeuver") {
      const text = `${m.name} · ${m.deltaVMps.toFixed(1)} m/s`;
      const w = g.measureText(text).width;
      g.textBaseline = "middle"; g.fillStyle = theme.text;
      if (xe + 8 + w < right) { g.textAlign = "left"; g.fillText(text, xe + 8, mid); }
      else if (xs - 8 - w > left) { g.textAlign = "right"; g.fillText(text, xs - 8, mid); }
      else { g.textAlign = "left"; g.fillText(text, left + 2, y0 + 5); }
    }
    g.globalAlpha = 1;
  });

  // Grey out the past.
  if (now > from) {
    g.fillStyle = theme.past;
    g.fillRect(left, 0, Math.min(right, x(now)) - left, height - axisH);
  }
  if (now >= from && now <= to) {
    const px = Math.round(x(now)) + 0.5;
    g.strokeStyle = theme.now; g.lineWidth = 1.5; g.beginPath(); g.moveTo(px, 0); g.lineTo(px, height - axisH); g.stroke();
    g.fillStyle = theme.now; g.beginPath(); g.moveTo(px - 4, 0); g.lineTo(px + 4, 0); g.lineTo(px, 5); g.closePath(); g.fill();
  }
  return { hits, geometry };
}

function describe(m: ResolvedManeuver, burn: number | undefined, now: number, scrubTo: number | null = null): string {
  const lines = [`${m.name} — ${KIND_LABEL[m.kind]}`];
  if (burn !== undefined) {
    const b = m.burns[burn]!;
    lines.push(`Burn ${burn + 1}/${m.burns.length}: ${b.magnitudeMps.toFixed(2)} m/s`, `R ${b.deltaVRtnMps[0].toFixed(1)} · T ${b.deltaVRtnMps[1].toFixed(1)} · N ${b.deltaVRtnMps[2].toFixed(1)} m/s`,
      `${new Date(b.timeUnixS * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC (${relativeTime(b.timeUnixS - now)})`);
  } else {
    lines.push(`${new Date(m.startUnixS * 1000).toISOString().slice(0, 16).replace("T", " ")} → ${new Date(m.endUnixS * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  }
  lines.push(`Total ${m.deltaVMps.toFixed(1)} m/s · ${m.propellantKg.toFixed(2)} kg propellant`, m.message,
    scrubTo === null ? "Click to jump to T−60 s" : `Click to move the clock to ${new Date(scrubTo * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  return lines.join("\n");
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  const hms = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return d ? `${d}d ${hms}` : hms;
}

// ---------------------------------------------------------------- wiring
export function initManeuverTimeline(context: ClassicContext, getViewer: () => OrbitViewer | undefined): void {
  const events = { signal: context.signal };
  const gantt = element<HTMLCanvasElement>("mnv-gantt");
  const hud = element("burn-hud");
  const hudCanvas = element<HTMLCanvasElement>("burn-hud-canvas");
  const tip = document.createElement("div");
  tip.className = "burn-tip";
  tip.hidden = true;
  document.body.append(tip);
  context.signal.addEventListener("abort", () => tip.remove());

  let ganttHits: Hit[] = [];
  let hudHits: Hit[] = [];
  let ganttGeometry: Geometry | null = null;
  let hudGeometry: Geometry | null = null;
  let lastDrawMs = -Infinity;
  let focus: string | null = null;
  let dismissedKey = "";

  // The HUD follows the selected satellite, or else the first one that has a plan.
  const subject = (): SatelliteAsset | undefined => {
    const satellites = context.getMission().satellites;
    const planned = (asset: SatelliteAsset): boolean => Boolean(asset.maneuvers?.length && asset.propulsion && !asset.tle && asset.propagator !== "numerical");
    const selected = satellites.find(asset => asset.id === context.getSelection().satelliteId);
    return selected && planned(selected) ? selected : satellites.find(planned);
  };
  const planKey = (asset: SatelliteAsset): string => `${asset.id}|${JSON.stringify(asset.maneuvers)}`;

  const timeAt = (geometry: Geometry, offsetX: number): number =>
    geometry.from + (offsetX - geometry.left) / (geometry.right - geometry.left) * (geometry.to - geometry.from);
  /** A span (not a burn) is a jump target only near its start tick; elsewhere a click scrubs. */
  const scrubs = (hit: Hit, geometry: Geometry | null, offsetX: number): boolean => {
    if (hit.burn !== undefined || !geometry) return false;
    const start = geometry.left + (hit.maneuver.startUnixS - geometry.from) / (geometry.to - geometry.from) * (geometry.right - geometry.left);
    return Math.abs(offsetX - start) > SPAN_START_PX;
  };
  const seek = (hit: Hit | undefined, geometry: Geometry | null, offsetX: number): void => {
    if (hit && scrubs(hit, geometry, offsetX)) hit = undefined;
    if (hit) {
      const t = hit.burn !== undefined ? hit.maneuver.burns[hit.burn]!.timeUnixS : hit.maneuver.startUnixS;
      context.setSimulationTime(t - LEAD_S);
      context.report(`Clock set to T−${LEAD_S} s before ${hit.maneuver.name}${hit.burn !== undefined && hit.maneuver.burns.length > 1 ? ` burn ${hit.burn + 1}` : ""}`);
    } else if (geometry) {
      context.setSimulationTime(timeAt(geometry, offsetX));
    }
  };
  const find = (hits: Hit[], x: number, y: number): Hit | undefined =>
    hits.find(h => h.burn !== undefined && x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) ?? hits.find(h => x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1);

  const bind = (canvas: HTMLCanvasElement, hits: () => Hit[], geometry: () => Geometry | null): void => {
    canvas.addEventListener("pointermove", event => {
      const hit = find(hits(), event.offsetX, event.offsetY);
      canvas.style.cursor = hit ? "pointer" : "crosshair";
      const nextFocus = hit?.maneuver.id ?? null;
      if (nextFocus !== focus) { focus = nextFocus; lastDrawMs = -Infinity; update(); }
      if (!hit) { tip.hidden = true; return; }
      const scrub = scrubs(hit, geometry(), event.offsetX);
      tip.textContent = describe(hit.maneuver, hit.burn, context.getTimeUnixS(), scrub ? timeAt(geometry()!, event.offsetX) : null);
      tip.hidden = false;
      const box = tip.getBoundingClientRect();
      const px = Math.min(window.innerWidth - box.width - 8, event.clientX + 12);
      const py = event.clientY - box.height - 12 < 4 ? event.clientY + 16 : event.clientY - box.height - 12;
      tip.style.left = `${px}px`; tip.style.top = `${py}px`;
    }, events);
    canvas.addEventListener("pointerleave", () => { tip.hidden = true; if (focus) { focus = null; lastDrawMs = -Infinity; update(); } }, events);
    canvas.addEventListener("click", event => seek(find(hits(), event.offsetX, event.offsetY), geometry(), event.offsetX), events);
  };
  bind(gantt, () => ganttHits, () => ganttGeometry);
  bind(hudCanvas, () => hudHits, () => hudGeometry);

  element("burn-hud-close").addEventListener("click", () => {
    const asset = subject();
    dismissedKey = asset ? planKey(asset) : "";
    hud.hidden = true;
  }, events);
  element("burn-hud-jump").addEventListener("click", () => {
    const asset = subject();
    if (!asset) return;
    const now = context.getTimeUnixS();
    const next = upcoming(maneuverTimeline(asset), now);
    if (next) seek({ x0: 0, x1: 0, y0: 0, y1: 0, maneuver: next.maneuver, ...(next.burn !== undefined ? { burn: next.burn } : {}) }, null, 0);
  }, events);

  function upcoming(timeline: ManeuverTimeline, now: number): { maneuver: ResolvedManeuver; burn?: number; time: number } | null {
    let best: { maneuver: ResolvedManeuver; burn?: number; time: number } | null = null;
    for (const m of timeline.maneuvers) {
      if (m.status !== "planned") continue;
      if (m.burns.length) m.burns.forEach((b, k) => { if (b.timeUnixS > now && (!best || b.timeUnixS < best.time)) best = { maneuver: m, burn: k, time: b.timeUnixS }; });
      else if (m.startUnixS > now && (!best || m.startUnixS < best.time)) best = { maneuver: m, time: m.startUnixS };
    }
    return best;
  }

  function updateHud(asset: SatelliteAsset | undefined, timeline: ManeuverTimeline | null, now: number, redraw: boolean): void {
    if (!asset || !timeline || !timeline.maneuvers.some(m => m.status === "planned") || dismissedKey === planKey(asset)) { hud.hidden = true; return; }
    hud.hidden = false;
    const planned = timeline.maneuvers.filter(m => m.status === "planned");
    const thrust = timeline.thrustAt(now);
    const recent = planned.flatMap(m => m.burns.map((b, k) => ({ m, b, k }))).find(({ b }) => now >= b.timeUnixS && now - b.timeUnixS < 20);
    const next = upcoming(timeline, now);
    let state: "next" | "firing" | "thrusting" | "done";
    let name = "", countdown = "", detail = "";
    if (recent) {
      state = "firing"; name = `${recent.m.name}${recent.m.burns.length > 1 ? ` · burn ${recent.k + 1}/${recent.m.burns.length}` : ""}`;
      countdown = `T+${clock(now - recent.b.timeUnixS)}`; detail = `${recent.b.magnitudeMps.toFixed(1)} m/s`;
    } else if (thrust) {
      const m = planned.find(item => item.id === thrust.maneuverId);
      state = "thrusting"; name = m?.name ?? "Electric thrust";
      countdown = m ? `${clock(m.endUnixS - now)} left` : ""; detail = `${(thrust.throttle * 100).toFixed(0)}% · ${thrust.powerW.toFixed(0)} W`;
    } else if (next) {
      state = "next"; name = `${next.maneuver.name}${next.burn !== undefined && next.maneuver.burns.length > 1 ? ` · burn ${next.burn + 1}/${next.maneuver.burns.length}` : ""}`;
      countdown = `T−${clock(next.time - now)}`;
      detail = next.burn !== undefined ? `${next.maneuver.burns[next.burn]!.magnitudeMps.toFixed(1)} m/s` : `${next.maneuver.deltaVMps.toFixed(1)} m/s`;
    } else {
      state = "done"; name = "Plan complete";
      detail = `${planned.reduce((s, m) => s + m.deltaVMps, 0).toFixed(1)} m/s · ${planned.reduce((s, m) => s + m.propellantKg, 0).toFixed(2)} kg used`;
    }
    hud.dataset.state = state;
    element("burn-hud-sat").textContent = asset.name;
    element("burn-hud-status").textContent = { next: "NEXT BURN", firing: "BURN", thrusting: "THRUSTING", done: "COMPLETE" }[state];
    element("burn-hud-name").textContent = name;
    element("burn-hud-countdown").textContent = countdown;
    element("burn-hud-dv").textContent = detail;
    element("burn-hud-jump").hidden = !next || state === "firing";
    const propellant = timeline.propellantAt(now);
    const p0 = asset.propulsion?.propellantMassKg ?? 0;
    element("burn-hud-prop").textContent = p0 > 0 ? `${propellant.toFixed(1)} kg` : "";
    element("burn-hud-prop-fill").style.width = p0 > 0 ? `${(propellant / p0 * 100).toFixed(1)}%` : "0";
    if (redraw) {
      const drawn = drawTimeline(hudCanvas, 30, timeline, now, LIGHT, "single", focus);
      hudHits = drawn.hits; hudGeometry = drawn.geometry;
    }
  }

  let sceneKey = "";
  function syncScene(asset: SatelliteAsset | undefined, timeline: ManeuverTimeline | null): void {
    const viewer = getViewer();
    const key = asset && timeline ? `${planKey(asset)}|${JSON.stringify([asset.orbit, asset.propulsion, asset.propagator])}` : "none";
    if (!viewer || key === sceneKey) return;
    sceneKey = key;
    try {
      viewer.setManeuverPlan(asset && timeline ? maneuverScenePlan(asset, timeline) : null);
    } catch (error) {
      viewer.setManeuverPlan(null);
      context.report(`Maneuver overlay unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function update(): void {
    const now = context.getTimeUnixS();
    const wall = performance.now();
    const redraw = wall - lastDrawMs >= 100;
    if (redraw) lastDrawMs = wall;
    const asset = subject();
    let timeline: ManeuverTimeline | null = null;
    try { timeline = asset ? maneuverTimeline(asset) : null; } catch { timeline = null; }
    updateHud(asset, timeline, now, redraw);
    syncScene(asset, timeline);

    // Panel Gantt: only for the satellite shown in Properties.
    const selected = context.getMission().satellites.find(item => item.id === context.getSelection().satelliteId);
    const planned = selected?.maneuvers?.length && selected.propulsion && !selected.tle ? maneuverTimeline(selected).maneuvers.filter(m => m.status === "planned").length : 0;
    element("mnv-gantt-wrap").hidden = !planned;
    if (planned && redraw && selected && gantt.clientWidth > 0) {
      const drawn = drawTimeline(gantt, Math.min(160, 22 * planned + 16), maneuverTimeline(selected), now, LIGHT, "perManeuver", focus);
      ganttHits = drawn.hits; ganttGeometry = drawn.geometry;
    }
  }

  context.subscribe(event => {
    if (event !== "time") lastDrawMs = -Infinity;
    update();
  });
  window.addEventListener("resize", () => { lastDrawMs = -Infinity; update(); }, events);
  element("object-tree")?.addEventListener("click", () => queueMicrotask(() => { lastDrawMs = -Infinity; update(); }), events);
  update();
}
