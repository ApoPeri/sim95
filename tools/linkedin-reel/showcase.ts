// The 30-second showcase: orbit handles and networks only, on the night side, with no window
// around the view. The page runs in its embedded mode; camera moves are cinematic scripts
// (docs/cinematic-scripts.md) played by the film's clock, and handle drags are real pointer input.
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { walkerElements } from "../../src/core/scenario/generators.ts";
import { canalWatch } from "./scenario.ts";
import type { Shot } from "./shots.ts";
import { above } from "./shots.ts";
import type { Stage } from "./studio.ts";

const RAD = Math.PI / 180, EPOCH = 1780272000, sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const at = (offsetS: number) => new Date((EPOCH + offsetS) * 1000).toISOString();
/** Midnight stands over about 45° E: Europe, the Gulf and India are lit up. */
const NIGHT = 75600;

const WIDE = { width: 960, height: 540 }; // lines and knobs are drawn in window pixels: a smaller window makes them bolder on film
interface MeshOptions { total?: number; planes?: number; altitudeKm?: number; inclinationDeg?: number; raanDeg?: number; sensors?: boolean; trails?: boolean; network?: Record<string, unknown>; offsetS?: number; rate?: number; camera?: object; route?: readonly [string, string]; colour?: string }

const pattern = (o: MeshOptions) => ({ pattern: "delta" as const, total: o.total ?? 96, planes: o.planes ?? 12, phasing: 1, altitudeM: (o.altitudeKm ?? 1000) * 1000, inclinationRad: (o.inclinationDeg ?? 53) * RAD, raanRad: (o.raanDeg ?? 0) * RAD, epochUnixS: EPOCH });
/** The member nearest a place at a moment, going up (north) or down. */
export function over(o: MeshOptions, latDeg: number, lonDeg: number, offsetS: number, up = true): string {
  let best = "", least = Infinity;
  walkerElements(pattern(o)).forEach((m, index) => {
    const p = eciToEcef(propagateTwoBody(m.orbit, EPOCH + offsetS)), [x, y, z] = p.positionM, lat = Math.atan2(z, Math.hypot(x, y)) / RAD, lon = Math.atan2(y, x) / RAD;
    const away = Math.hypot(lat - latDeg, ((lon - lonDeg + 540) % 360 - 180) * Math.cos(latDeg * RAD)) + ((p.velocityMps[2] > 0) === up ? 0 : 1000);
    if (away < least) { least = away; best = `imagers-sat-${index + 1}`; }
  });
  return best;
}

function mission(o: MeshOptions): Record<string, any> {
  const { epochUnixS: _epoch, ...walker } = pattern(o);
  const base = canalWatch({ walker, view: { startOffsetS: o.offsetS ?? NIGHT, timeRate: o.rate ?? 30, camera: o.camera ?? above(25, 45, 3, o.offsetS ?? NIGHT), display: { sensors: o.sensors ?? false, trails: o.trails ?? false, names: false, isl: true, downlinks: true } } });
  const group = base.groups[0];
  Object.assign(group, { name: "Constellation", color: o.colour ?? "#d6f3ff", trailColor: "#2b7fa8", sensorColor: "#58c8ff" });
  Object.assign(group.network, { linkColor: "#4be3ff", downlinkColor: "#ffb454", maximumRangeM: 6_000_000, topology: "grid", updateRateS: 10, maxDownlinks: 1, ...o.network });
  if (o.route) base.stations = base.stations.filter((x: any) => o.route!.includes(x.name)); else base.stations = [];
  return { ...base, name: "Canal watch showcase" };
}

const LOOK = `.sixthsensor, .cinematic-title, .cinematic-caption, #cinematic-caption { display: none !important }`;

async function open(s: Stage, o: MeshOptions): Promise<void> {
  const { page } = s;
  // The embedded view takes orders from the page around it: here, a stand-in for one.
  await page.addInitScript(`{ const p = new MessageChannel().port1; p.postMessage = m => { window.__said = m; }; window.parent = p; window.__order = data => window.dispatchEvent(new MessageEvent("message", { data, source: p })); }`);
  await page.route(u => u.pathname === "/scenarios/reel.json", r => r.fulfill({ json: mission(o) }));
  await page.goto(`${process.env.BASE ?? "http://127.0.0.1:4190"}/?scenario=/scenarios/reel.json&embed=1&controls=0&title=0`);
  await page.waitForFunction(() => /Canal watch/.test(document.title));
  await page.addStyleTag({ content: LOOK });
  await sleep(2000);
  // The route drawn through the mesh, if any.
  await page.evaluate(names => { for (const [id, k] of [["net-metrics-sf-source", 0], ["net-metrics-sf-dest", 1]] as const) { const e = document.getElementById(id) as HTMLSelectElement, pick = names && [...e.options].find(x => x.textContent!.includes(names[k]!)); e.value = pick ? pick.value : ""; if (!pick) e.selectedIndex = -1; e.dispatchEvent(new Event("change", { bubbles: true })); } }, o.route ?? null);
  await sleep(800);
}
const play = (s: Stage, durationS: number, keyframes: object[]) => s.page.evaluate(script => (window as any).__order({ sim95: "cinematic", script }), { format: "sim95-cinematic", version: 1, timeline: { durationS: durationS + 5, keyframes } });
const layers = { names: false, sensors: false, trails: false, links: true, satellites: true };

async function groupHandles(s: Stage): Promise<void> {
  await s.page.evaluate(() => { const m = document.getElementById("context-menu")!; m.dataset.targetId = "imagers"; (document.querySelector('[data-action="orbit-handles-group"]') as HTMLElement).click(); });
  await sleep(1200);
}
/** The knob a handle's symbol stands beside. */
const knob = async (s: Stage, symbol: string) => { const b = await s.page.evaluate(t => { const e = [...document.querySelectorAll(".orbit-handle-symbol")].find(x => x.textContent === t && !(x as HTMLElement).hidden) as HTMLElement; const r = e.getBoundingClientRect(); return { x: r.left, y: r.top }; }, symbol); return { x: b.x - 9, y: b.y + 9 }; };
/** Takes hold of a knob, leads it through some points without letting go, and releases. */
async function lead(s: Stage, symbol: string, points: readonly (readonly [number, number, number])[]): Promise<void> {
  const k = await knob(s, symbol), step = points[0]!;
  await s.move(k, 1.5); await s.hold(0.35);
  s.grip = () => s.page.evaluate(() => { const e = document.querySelector(".orbit-handle-label:not([hidden])"); if (!e) return null; const r = e.getBoundingClientRect(); return [r.left - 18, r.top + 8] as [number, number]; });
  const mouse = s.page.mouse; await mouse.down(); await s.hold(0.12);
  for (const [dx, dy, seconds] of [step, ...points.slice(1)]) { await s.sweep(k.x + dx, k.y + dy, seconds, 0.01); await s.hold(0.12); }
  await mouse.up(); await s.hold(0.05);
}

const LIMB: MeshOptions = { trails: false }, limbSat = over(LIMB, 22, 30, NIGHT + 60);
const NEAR: MeshOptions = { sensors: true, altitudeKm: 800 }, nearSat = over(NEAR, 32, 42, NIGHT + 40);

export const showcase: Record<string, Shot> = {
  // Low over the night side, lights below, the mesh passing overhead.
  "s1-limb": { seed: 5, pointer: false, view: WIDE,
    async setup(s) { await open(s, LIMB); },
    async action(s) { await play(s, 8, [{ at: 0, simTime: at(NIGHT), rate: 14, layers, camera: { type: "orbit", target: limbSat, rangeKm: 3800, azimuthDeg: 200, elevationDeg: 24, fovDeg: 38 } }, { at: 0.02, transitionS: 9, ease: "linear", camera: { type: "orbit", target: limbSat, rangeKm: 2300, azimuthDeg: 168, elevationDeg: 16, fovDeg: 38 } }]); await s.hold(8); } },
  // One knob tilts every orbit in the constellation; the links re-form as it moves.
  "s2-tilt": { seed: 9, view: WIDE,
    async setup(s) { await open(s, { rate: 6, trails: true, camera: above(14, 45, 3.5, NIGHT) }); await s.layer("show-trails", true); await groupHandles(s); },
    async action(s) { await s.hold(0.6); await lead(s, "i", [[4, 200, 4], [2, 12, 3]]); await s.hold(1.2); } },
  // Pulling one apoapsis draws every orbit out into an ellipse.
  "s3-stretch": { seed: 13, view: WIDE,
    async setup(s) { await open(s, { rate: 6, trails: true, raanDeg: -45, network: { maximumRangeM: 14_000_000 }, camera: above(-34, 30, 5.9, NIGHT) }); await s.layer("show-trails", true); await groupHandles(s); },
    async action(s) { await s.hold(0.6); const k = await knob(s, "rₐ"), out = [(k.x - 480) * 1.35, (k.y - 270) * 1.35] as const; await lead(s, "rₐ", [[out[0], out[1], 4.2]]); await s.hold(1.4); } },
  // Among the satellites: each one's view of the ground, and its beams to its neighbours.
  "s4-close": { seed: 17, pointer: false, view: WIDE,
    async setup(s) { await open(s, NEAR); },
    async action(s) { await play(s, 8, [{ at: 0, simTime: at(NIGHT), rate: 8, layers: { ...layers, sensors: true }, camera: { type: "orbit", target: nearSat, rangeKm: 2600, azimuthDeg: 150, elevationDeg: 26, fovDeg: 40, spinDegPerS: 2.2 } }]); await s.hold(8); } },
  // A message finds its way through the moving mesh.
  "s5-route": { seed: 21, pointer: false, view: WIDE,
    async setup(s) { await open(s, { route: ["Dubai", "Lisbon ground station"], network: { updateRateS: 5 } }); },
    async action(s) { await play(s, 8, [{ at: 0, simTime: at(NIGHT), rate: 12, layers, camera: { type: "earth", latDeg: 20, lonDeg: 48, altitudeKm: 6500, fovDeg: 36 } }, { at: 0.02, transitionS: 9, ease: "linear", camera: { type: "earth", latDeg: 26, lonDeg: 24, altitudeKm: 6500, fovDeg: 36 } }]); await s.hold(8); } },
  // Back out until the whole mesh is in frame.
  "s6-wide": { seed: 19, pointer: false, view: WIDE,
    async setup(s) { await open(s, {}); },
    async action(s) { await play(s, 9, [{ at: 0, simTime: at(NIGHT + 900), rate: 40, layers, camera: { type: "earth", latDeg: 24, lonDeg: 36, altitudeKm: 7000 } }, { at: 0.02, transitionS: 9, ease: "easeInOut", camera: { type: "earth", latDeg: 12, lonDeg: 64, altitudeKm: 17000 } }]); await s.hold(9); } },
};
