// The reel's shots. Each has a set-up (not filmed) and an action (filmed). One mission throughout:
// size the constellation, trade it, see its coverage, route through it, look through its sensors.
import { ecefToEci } from "../../src/core/frames/frames.ts";
import type { Stage } from "./studio.ts";

export interface Shot { readonly seed: number; /** False leaves the pointer out of the picture. */ readonly pointer?: false; readonly view?: { width: number; height: number }; setup(s: Stage): Promise<void>; action(s: Stage): Promise<void> }

const EPOCH = 1780272000, RAD = Math.PI / 180;
/** Seconds after the epoch when two imagers and the radar trio stand over Dubai together. */
export const FUSION_S = 13470;
const RADAR = { raanRad: 26 * RAD, meanAnomalyRad: 255 * RAD };
const BIG = { total: 40, planes: 10, phasing: 0 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Camera (scene coordinates) above a place, `distance` Earth radii out, looking at the Earth's centre. */
export function above(latitude: number, longitude: number, distance: number, offsetS: number): object {
  const a = latitude * RAD, o = longitude * RAD, r = 6378137 * distance;
  const p = ecefToEci({ frame: "ECEF", timeUnixS: EPOCH + offsetS, positionM: [r * Math.cos(a) * Math.cos(o), r * Math.cos(a) * Math.sin(o), r * Math.sin(a)], velocityMps: [0, 0, 0] } as any).positionM.map(v => v / 6378137);
  return { position: [p[0], p[2], -p[1]!], target: [0, 0, 0], up: [0, 1, 0] };
}
const tab = (s: Stage, name: string) => s.page.locator(`.panel-tab[data-tab="${name}"]`).click();
const pause = (s: Stage) => s.page.locator("#btn-pause").click();
const tree = (name: string) => `#object-tree .tree-item:has-text("${name}")`;
const RENDERED = `!document.getElementById("btn-img-render").disabled && !/Rendering/.test(document.getElementById("img-status").textContent)`;

async function openImagery(s: Stage, options: { satellite?: string; target: string; width?: string; sar?: boolean; scene?: string }): Promise<void> {
  await s.action("open-imaging"); await sleep(400);
  const { page } = s;
  await page.locator(options.sar ? "#img-tab-sar" : "#img-tab-optical").click();
  if (options.satellite) await page.locator(options.sar ? "#img-sar-tx" : "#img-opt-sat").selectOption({ label: options.satellite });
  if (options.scene) await page.locator("#img-scene").selectOption(options.scene);
  await page.locator("#img-target").selectOption({ label: options.target });
  if (options.width) { await page.locator("#img-size").fill(options.width); await page.locator("#img-size").press("Tab"); }
  await s.rendered();
}

export const shots: Record<string, Shot> = {
  // The whole mesh, turning.
  "01-network": { seed: 11,
    async setup(s) { await s.open({ walker: BIG, view: { startOffsetS: 9000, timeRate: 60, camera: above(18, 60, 3.1, 9000) } }); await s.layer("show-trails", false); await s.action("view-focus"); await sleep(1500); },
    async action(s) { await s.camera(1.28, { x: 640, y: 330 }, 0.02); await s.hold(0.05); await s.camera(1, undefined, 5.5); await s.hold(0.5); await s.drag({ x: 760, y: 400 }, { x: 645, y: 388 }, 4.6, 0.03); await s.hold(1); } },
  // An empty sky becomes forty satellites: type, type, Generate.
  "02-design": { seed: 23,
    async setup(s) { await s.open({ empty: true, view: { startOffsetS: 9000, timeRate: 60, camera: above(18, 60, 3.3, 9000) } }); await s.layer("show-trails", false); },
    async action(s) { await s.hold(0.4); await s.click(tree("Canal watch")); await s.hold(0.35); await s.camera(1.45, "#walker-p", 1.3); await s.type("#walker-t", "40"); await s.type("#walker-p", "10"); await s.hold(0.15); await s.move("#btn-generate-walker"); await s.camera(1, undefined, 1.2); await s.hold(0.2); await s.press(); await s.hold(0.7); await s.click("#btn-play"); await s.drag({ x: 620, y: 430 }, { x: 555, y: 420 }, 2.6); await s.hold(0.6); } },
  // The mission leaves the simulator: </> gives an embed for any web page.
  "03-export": { seed: 31,
    async setup(s) { await s.open({ walker: BIG, view: { startOffsetS: 9000, timeRate: 60, camera: above(18, 60, 3.3, 9000) } }); await s.layer("show-trails", false); },
    async action(s) { await s.hold(0.4); await s.click("#btn-embed-view"); await s.camera(1.5, { x: 640, y: 360 }, 1.3); await s.hold(1); await s.click("#embed-copy"); await s.hold(1.2); } },
  // The study as a standalone page: a live embed beside every pattern tried. Click a cell, the simulation rebuilds.
  "04-webpage": { seed: 43,
    async setup(s) { await s.browse("/canal-study/", "#sim2 iframe"); await s.page.evaluate(() => window.scrollTo(0, 0)); await sleep(800); },
    async action(s) { await s.hold(0.9); await s.move({ x: 1180, y: 430 }); await s.scroll(700, 0.9); await s.hold(0.1); await s.scroll(950, 0.9); await s.hold(0.45); await s.scroll(800, 0.9); await s.hold(0.05); await s.scrollUntil("#phaseGrid", 30, 0.9); await s.camera(1.28, { x: 640, y: 330 }, 1.6); await s.hold(0.3);
      for (const cell of [`#phaseGrid tbody tr:nth-child(2) td:nth-child(3)`, `#phaseGrid tbody tr:nth-child(4) td:nth-child(2)`]) { await s.click(cell); await s.hold(1.5); }
      await s.drag({ x: 640, y: 440 }, { x: 580, y: 432 }, 2); await s.hold(0.6); } },
  // Further down the same page: the crosslink trade, switched live by the reader.
  "05-webpage-network": { seed: 47,
    async setup(s) { await s.browse("/canal-study/", "#sim4 iframe"); await s.scrollTo("#sim4", 30); },
    async action(s) { await s.camera(1.28, { x: 640, y: 380 }, 0.02); await s.hold(0.6); await s.click(`[data-case4="downlink-only"]`); await s.hold(1.5); await s.click(`[data-case4="crosslinks"]`); await s.hold(1.4); await s.move({ x: 1180, y: 400 }); await s.scrollUntil("#netTable", 60, 1.2); await s.hold(1.6); } },
  // Four designs, two analyses, one button; then step through the designs.
  "11-report-tab": { seed: 37,
    async setup(s) { await s.open({ trade: true, view: { startOffsetS: 9000, timeRate: 60, camera: above(18, 60, 3.6, 9000) } }); await s.layer("show-trails", false); await s.page.locator("#btn-toggle-tree").click(); await s.widen(450); await tab(s, "report"); await s.page.evaluate(() => document.getElementById("report-case")!.scrollIntoView({ block: "start" })); },
    async action(s) { await s.hold(0.4); await s.click("#report-run"); await s.until(`/\\d+ results/.test(document.getElementById("report-status").textContent)`, 0.5); await s.hold(0.3); await s.camera(1.5, { x: 852, y: 395 }, 1.5); await s.hold(0.5);
      await s.move(`.report-analysis table tr:has-text("Longest gap, Suez") td:nth-child(2)`); await s.hold(0.25); const row = await s.box(`.report-analysis table tr:has-text("Longest gap, Suez") td:last-child`); await s.sweep(row.x + row.width * 0.5, row.y + 8, 1.2, 0.01); await s.hold(0.45);
      await s.move(`.report-analysis table tr:has-text("Route Canal watch") td:nth-child(2)`); await s.hold(0.25); const route = await s.box(`.report-analysis table tr:has-text("Route Canal watch") td:last-child`); await s.sweep(route.x + route.width * 0.45, route.y + 9, 1.4, 0.01); await s.hold(0.8);
      await s.camera(1, undefined, 1.3); await s.choose("#report-case", "+ crosslinks"); await s.hold(1.3); await s.choose("#report-case", "40 sats"); await s.hold(0.6); await s.click("#btn-play"); await s.drag({ x: 350, y: 420 }, { x: 285, y: 410 }, 2.4); await s.hold(0.7); } },
  // Coverage painted on the globe, then live: how old is the last look?
  "06-coverage": { seed: 41,
    async setup(s) { await s.open({ walker: BIG, view: { startOffsetS: 9000, timeRate: 240, camera: above(12, 60, 3.0, 9000) } }); await s.layer("show-trails", false); await tab(s, "analysis"); await s.page.locator("#coverage-resolution").fill("3"); await s.page.locator("#coverage-duration").fill("12");
      for (const [k, v] of [[1, 15], [2, 30], [3, 60], [4, 90], [5, 120]]) { const f = s.page.locator(`#thresh-${k}`); if (await f.count() && await f.isEnabled()) { await f.fill(String(v)); await f.press("Tab"); } }
      await s.page.evaluate(() => document.getElementById("coverage-duration")!.scrollIntoView({ block: "start" })); },
    async action(s) { await s.hold(0.4); await s.click("#btn-run-coverage"); await s.until(`!!document.querySelector("#results-modal:not([style*='none'])") && getComputedStyle(document.getElementById("coverage-progress-container")).display === "none"`, 0.6); await s.hold(0.5); await s.page.keyboard.press("Escape"); await s.hold(0.9); await s.choose("#coverage-metric", "Age of Data (Live)"); await s.hold(0.4); await s.drag({ x: 640, y: 420 }, { x: 545, y: 408 }, 3.6); await s.hold(1.2); } },
  // A route through the mesh that re-forms as the satellites move.
  "07-route": { seed: 53,
    async setup(s) { await s.open({ walker: BIG, view: { startOffsetS: 21480, timeRate: 3, camera: above(38, 42, 2.7, 21500) } }); await s.layer("show-trails", false); await s.layer("show-sensors", false); await s.page.locator(tree("Canal watch")).first().click(); await tab(s, "report"); await s.page.locator("#report-apply-view").click(); await sleep(1500); await tab(s, "links");
      await s.page.locator("#net-metrics-sf-source").selectOption({ label: "Dubai" }); await s.page.locator("#net-metrics-sf-dest").selectOption({ label: "Lisbon ground station" }); await s.page.evaluate(() => document.getElementById("net-metrics-active-isl")!.scrollIntoView({ block: "start" })); await sleep(1500); },
    async action(s) { await s.hold(1.1); await s.camera(1.3, "#net-metrics-sf-dest", 1.2); await s.choose("#net-metrics-sf-dest", "Hawaii ground station"); await s.hold(0.7); await s.camera(1, undefined, 1.5); await s.drag({ x: 660, y: 420 }, { x: 572, y: 428 }, 3.6); await s.hold(1.6); } },
  // Any target, through any satellite: the ground as that camera sees it, at any hour.
  "08-look": { seed: 61,
    async setup(s) { await s.open({ walker: BIG, view: { startOffsetS: FUSION_S - 200, timeRate: 10, camera: above(22, 55, 3.0, FUSION_S) } }); await s.layer("show-trails", false); await pause(s); },
    async action(s) { await s.hold(0.4); await s.click({ x: 596, y: 383 }, 1, "right"); await s.hold(0.3); await s.click(`#context-menu [data-action="place-image"]`); await s.click(`#img-places button:text-is("Dubai")`); await s.until(RENDERED, 0.6); await s.hold(0.5); await s.camera(1.35, "#img-canvas", 1.4); await s.hold(0.6); await s.drag({ x: 760, y: 300 }, { x: 640, y: 215 }, 1.1); await s.until(RENDERED, 0.4); await s.hold(0.7); await s.camera(1, undefined, 1.1); await s.choose("#img-light", "Low Sun"); await s.until(RENDERED, 0.4); await s.hold(1); await s.choose("#img-light", "Night"); await s.until(RENDERED, 0.4); await s.hold(1.6); } },
  // One radar transmitter, then two passive receivers: speckle drops and k-space fills.
  "09-radar": { seed: 71, view: { width: 1440, height: 810 },
    async setup(s) { await s.open({ radar: true, view: { startOffsetS: 0, camera: above(22, 55, 3.0, FUSION_S) } }); await s.layer("show-trails", false); await pause(s); await openImagery(s, { sar: true, satellite: "SAR-Tx", target: "Suez Canal", scene: "canal" }); await s.page.locator("#btn-img-pass").click(); await s.rendered(); },
    async action(s) { await s.hold(0.6); await s.camera(1.3, "#img-canvas", 1.6); await s.hold(1); await s.camera(1, undefined, 1.2); for (const name of ["SAR-Rx A", "SAR-Rx B"]) { await s.click(`#img-sar-receivers label:has-text("${name}") input, #img-sar-receivers div:has-text("${name}") input`); await s.until(RENDERED, 0.3); await s.hold(0.7); } await s.move({ x: 880, y: 420 }); await s.camera(1.35, { x: 830, y: 480 }, 1.6); await s.hold(2.4); } },
  // Two cameras and a radar formation on one city, the same second, live over the globe.
  "10-fusion": { seed: 83,
    async setup(s) { await s.open({ radar: true, radarOrbit: RADAR, walker: BIG, view: { startOffsetS: FUSION_S - 45, timeRate: 10, playing: false, camera: above(20, 60, 2.6, FUSION_S) } }); await s.layer("show-trails", false); await pause(s);
      await openImagery(s, { satellite: "Canal watch 10.4", target: "Dubai", width: "1200" }); await s.page.locator("#btn-img-live").click(); await sleep(500);
      await openImagery(s, { satellite: "Canal watch 7.1", target: "Dubai", width: "1200" }); await s.page.locator("#btn-img-live").click(); await sleep(500);
      await openImagery(s, { sar: true, satellite: "SAR-Tx", target: "Dubai", width: "1200" }); await s.page.locator("#btn-img-live").click(); await sleep(500);
      await s.action("view-focus"); await sleep(500);
      await s.page.evaluate(() => document.querySelectorAll<HTMLElement>(".live-view").forEach((v, i) => { v.style.width = v.style.height = "204px"; v.style.left = "1064px"; v.style.top = `${44 + i * 210}px`; })); await sleep(2500); },
    async action(s) { await s.hold(0.3); await s.click("#btn-play"); await s.hold(0.4); await s.drag({ x: 760, y: 420 }, { x: 712, y: 414 }, 3.4); await s.camera(1.45, { x: 1060, y: 370 }, 2); await s.hold(3.4); await s.camera(1, undefined, 2); await s.hold(2.4); } },
};
