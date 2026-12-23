// Plays the film: live in a browser tab at whatever rate it manages, or one exact frame at a time
// for record.ts. Every position on screen comes from the simulator's core, drawn in its own viewer.
import { CanvasTexture, Vector3 } from "three";
import { OrbitViewer } from "../../src/app/viewer/viewer.ts";
import { createDefaultMission, simulateMission } from "../../src/core/scenario/mission.ts";
import type { Mission } from "../../src/core/types.ts";
import { FilmLook, LENS } from "./look.ts";
import { smooth } from "./kit.ts";
import { LENGTH, setTerrain, shots, type Label, type Shot } from "./shots.ts";

const stage = document.getElementById("stage")!, viewer = new OrbitViewer(stage, message => console.error("viewer:", message));
const EMPTY: Mission = { ...createDefaultMission(1780272000), satellites: [], stations: [], groups: [], movers: [] } as Mission;
viewer.setMission(EMPTY); viewer.setCameraPlayback(true);
const look = new FilmLook(viewer, new Uint16Array(await (await fetch("/film/moon-relief.bin")).arrayBuffer())); await look.load(); setTerrain((a, b, c) => look.moonGroundKm(a, b, c));
const layers = new Set(shots.flatMap(s => s.layers)); for (const layer of layers) look.attach(layer as any);
const ready = new Set<Shot>(); const prepare = async (s: Shot) => { if (!ready.has(s)) { await s.prepare?.(); ready.add(s); } };
let labels: { label: Label; x: number; y: number; dx: number; dy: number; side: number; weight: number }[] = [];

function moment(shot: Shot, t: number, weight: number): void {
  const m = shot.at(t); for (const layer of layers) if (!shot.layers.includes(layer as any)) (layer as any).object.visible = false;
  Object.assign(look.lens, LENS, m.lens); look.time = m.time;
  viewer.applyCamera({ position: m.eye.toArray(), target: m.look.toArray(), up: m.up.toArray(), fovDeg: m.fov });
  look.gather(weight, () => viewer.render(simulateMission(EMPTY, m.time), "ECI", { selectedSatelliteId: null, selectedStationId: null, selectedMoverId: null, showOrbits: false, showGroundTrack: false, showFootprints: false, showLinks: false, networkEdges: [], showClouds: false, showNames: false, showSatellites: false, atmosphereEffects: false }));
  const camera = (viewer as any).camera; for (const label of m.labels ?? []) { const p = label.at.clone().project(camera); if (p.z < 1 && !behind(label.at, m.eye)) { const q = label.on.clone().project(camera); labels.push({ label, x: (p.x + 1) / 2, y: (1 - p.y) / 2, dx: (q.x - p.x) * look.width, dy: (p.y - q.y) * look.height, side: label.clear ? -Math.sign((q.y - p.y) * look.height * (p.x - label.clear.clone().project(camera).x) * look.width - (q.x - p.x) * look.width * (p.y - label.clear.clone().project(camera).y) * look.height) || 1 : 0, weight }); } }
}
/** Whether the Earth stands between a point and the eye. */
const behind = (p: Vector3, eye: Vector3) => { const d = p.clone().sub(eye), l = d.length(); d.divideScalar(l); const b = -eye.dot(d); return b > 0 && b < l && eye.clone().addScaledVector(d, b).length() < 1; };

const FADE_OUT = 5;
async function frame(t: number, samples: number, fps = 60, shutter = 0.5): Promise<void> {
  const on = shots.filter(s => t >= s.start && t < s.end); for (const s of on) await prepare(s); labels = []; look.begin();
  // Shots dissolve as light does: the incoming one is exposed over the outgoing one.
  const last = on[on.length - 1]!, k = last.fadeIn > 0 ? (last.dip ? Math.min(1, (t - last.start) / last.fadeIn) : smooth(0, last.fadeIn, t - last.start)) : 1;
  // How the picture is developed belongs to the whole frame, so it dissolves along with the light.
  const DEVELOP = ["bloom", "vignette", "saturation", "contrast", "streak"] as const, mixed = [0, 0, 0, 0, 0]; let shares = 0;
  for (const s of on) { const cross_ = last.dip ? (s === last ? smooth(0.45, 1, k) : 1 - smooth(0, 0.55, k)) : s === last ? k : 1 - k, share = cross_; if (share <= 2e-5) continue; for (let i = 0; i < samples; i += 1) moment(s, Math.max(0, t - s.start + (i / samples - 0.5) * shutter / fps), share / samples); DEVELOP.forEach((key, i) => { mixed[i]! += look.lens[key] * share; }); shares += share; }
  if (shares > 0) DEVELOP.forEach((key, i) => { look.lens[key] = mixed[i]! / shares; });
  look.finish(smooth(0, 3, t) * (1 - smooth(LENGTH - FADE_OUT, LENGTH - 0.4, t))); drawLabels();
}
// The ranges along the active route, set small in the frame.
const plate = document.createElement("canvas"); plate.width = look.width; plate.height = look.height; const ink = plate.getContext("2d", { willReadFrequently: true })!; void CanvasTexture; let plated = false;
function drawLabels(): void {
  if (plated) ink.clearRect(0, 0, plate.width, plate.height); plated = false; const merged = new Map<string, { x: number; y: number; dx: number; dy: number; side: number; w: number; text: string; n: number }>();
  for (const { label, x, y, dx, dy, side, weight } of labels) { const key = label.id, m = merged.get(key) ?? { x: 0, y: 0, dx: 0, dy: 0, side, w: 0, text: label.text, n: 0 }; m.x += x; m.y += y; m.dx += dx; m.dy += dy; m.w += label.opacity * weight; m.n += 1; merged.set(key, m); }
  const s = look.height / 2160; ink.font = `500 ${34 * s}px "SF Mono", Menlo, monospace`; ink.textAlign = "center"; ink.shadowColor = "rgba(0,0,0,.9)"; ink.shadowBlur = 14 * s;
  const placed = [...merged.values()].filter(m => m.w > 0.01).map(m => {
    // Square to its line and on the upper side, further off the steeper the line runs.
    const l = Math.hypot(m.dx, m.dy) || 1, up = m.side || (m.dx >= 0 ? 1 : -1), nx = m.dy / l * up, ny = -m.dx / l * up, off = (30 + 95 * Math.abs(nx)) * s; return { ...m, x: m.x / m.n * plate.width + nx * off, y: m.y / m.n * plate.height + ny * off + 12 * s }; }).sort((a, b) => a.y - b.y);
  // Texts that would touch give way to each other, gradually, up and down.
  for (let i = 0; i < placed.length; i += 1) for (let j = i + 1; j < placed.length; j += 1) { const a = placed[i]!, b = placed[j]!, over = Math.min(1, Math.max(0, (210 * s - Math.abs(a.x - b.x)) / (60 * s))), need = Math.max(0, 48 * s - (b.y - a.y)) * over; a.y -= need / 2; b.y += need / 2; }
  for (const m of placed) { plated = true; ink.fillStyle = `rgba(255,240,220,${0.92 * Math.min(1, m.w)})`;  ink.fillText(m.text, m.x, m.y); }
}
/** Frames handed over: their Blobs are only given back by a collection, so record.ts lets the page ask for one. */
let sent = 0;
const pixels = new Uint8Array(look.width * look.height * 4);
function compose(): Uint8Array {
  look.pixels(pixels); if (!plated) return pixels; const over = ink.getImageData(0, 0, plate.width, plate.height).data, W = look.width, H = look.height;
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) { const o = (y * W + x) * 4, a = over[o + 3]!; if (a) { const p = ((H - 1 - y) * W + x) * 4, k = a / 255; for (let c = 0; c < 3; c += 1) pixels[p + c] = pixels[p + c]! * (1 - k) + over[o + c]! * k; } }
  return pixels;
}
Object.assign(window, { film: { length: LENGTH, width: look.width, height: look.height, shots: shots.map(s => ({ name: s.name, start: s.start, end: s.end })),
  async send(t: number, samples: number, url: string, fps = 60) { await frame(t, samples, fps); const r = await fetch(url, { method: "POST", body: new Blob([compose() as BlobPart]), headers: { "Content-Type": "text/plain" } }); if (!r.ok) throw new Error(`recorder said ${r.status}`); await r.text(); if (++sent % 8 === 0) (window as any).gc?.(); } } });
if (!new URLSearchParams(location.search).has("record")) {
  for (const s of shots) await prepare(s); const sound = new Audio("/film/score.wav"); plate.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block!important;pointer-events:none"; stage.append(plate);
  let began: number | null = null; const tick = async () => { if (began !== null) { const t = sound.duration > 0 && !sound.paused ? sound.currentTime : (performance.now() - began) / 1000; if (t < LENGTH - 0.05) await frame(t, 1); } requestAnimationFrame(tick); };
  stage.style.cursor = "pointer"; stage.addEventListener("click", () => { began = performance.now(); stage.style.cursor = "none"; void sound.play().catch(() => {}); void document.documentElement.requestFullscreen?.().catch(() => {}); }, { once: true }); await frame(6, 1); void tick();
}
document.title = "Light: ready";
