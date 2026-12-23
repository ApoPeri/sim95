// The imagery reel's shots of the program itself: where the pictures come from.
//   WORK=... BASE=http://localhost:5199 node tools/imagery-reel/shots.ts [shots...]   (STILL=1: set up only)
// Filmed frame by frame with tools/linkedin-reel/studio.ts; tools/linkedin-reel/compose.ts encodes them.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { canalWatch } from "../linkedin-reel/scenario.ts";
import { above, type Shot } from "../linkedin-reel/shots.ts";
import { at } from "../linkedin-reel/showcase.ts";
import { launch, stage, type Stage } from "../linkedin-reel/studio.ts";

const RAD = Math.PI / 180, BASE = process.env.BASE ?? "http://localhost:5199", WORK = process.env.WORK ?? "/tmp/imagery-reel", WIDE = { width: 960, height: 540 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Midnight in Chicago. */
const NIGHT = 21000;
const chicago = (like: any) => ({ ...like, id: "chicago", name: "Chicago", role: "Monitoring target", notes: "", position: { ...like.position, latitudeRad: 41.8835 * RAD, longitudeRad: -87.6275 * RAD, heightM: 180 } });
const RENDERED = `!document.getElementById("btn-img-render").disabled && !/Rendering|Fetching/.test(document.getElementById("img-status").textContent)`;

async function load(s: Stage, mission: Record<string, any>, query = ""): Promise<void> {
  await s.page.route(u => u.pathname === "/scenarios/reel.json", r => r.fulfill({ json: mission }));
  await s.page.goto(`${BASE}/?scenario=/scenarios/reel.json${query}`);
  await s.page.waitForFunction(name => document.title.includes(name), mission.name as string); await sleep(2500);
}
const play = (s: Stage, durationS: number, keyframes: object[]) => s.page.evaluate(script => (window as any).__order({ sim95: "cinematic", script }), { format: "sim95-cinematic", version: 1, timeline: { durationS: durationS + 5, keyframes } });

const shots: Record<string, Shot> = {
  // The picture's way home at night, each hop with its length.
  route: { seed: 21, pointer: false, view: WIDE,
    async setup(s) {
      const m = canalWatch({ walker: { total: 96, planes: 12, phasing: 1, altitudeM: 1_000_000, inclinationRad: 53 * RAD }, view: { startOffsetS: NIGHT, timeRate: 12, camera: above(40, -55, 2.4, NIGHT), display: { sensors: false, trails: false, names: false, isl: true, downlinks: true } } });
      Object.assign(m.groups[0], { name: "Imagers", color: "#d6f3ff", trailColor: "#2b7fa8" }); Object.assign(m.groups[0].network, { linkColor: "#4be3ff", downlinkColor: "#ffb454", maximumRangeM: 6_000_000, topology: "grid", updateRateS: 5, maxDownlinks: 1 });
      m.stations = [chicago(m.stations[0]), m.stations.find((x: any) => /Lisbon/.test(x.name))]; m.name = "Night route";
      await s.page.addInitScript(`{ const p = new MessageChannel().port1; p.postMessage = m => { window.__said = m; }; window.parent = p; window.__order = data => window.dispatchEvent(new MessageEvent("message", { data, source: p })); }`);
      await load(s, m, "&embed=1&controls=0&title=0"); await s.page.addStyleTag({ content: `.sixthsensor, .cinematic-title, .cinematic-caption, #cinematic-caption { display: none !important }` });
      await s.page.evaluate(() => { for (const [id, name] of [["net-metrics-sf-source", "Chicago"], ["net-metrics-sf-dest", "Lisbon"]] as const) { const e = document.getElementById(id) as HTMLSelectElement; e.value = [...e.options].find(x => x.textContent!.includes(name))!.value; e.dispatchEvent(new Event("change", { bubbles: true })); } }); await sleep(800);
    },
    async action(s) { const layers = { names: false, sensors: false, trails: false, links: true, satellites: true }; await play(s, 7, [{ at: 0, simTime: at(NIGHT), rate: 12, layers, camera: { type: "earth", latDeg: 47, lonDeg: -76, altitudeKm: 5200, fovDeg: 36 } }, { at: 0.02, transitionS: 6.5, ease: "easeInOut", camera: { type: "earth", latDeg: 50, lonDeg: -48, altitudeKm: 7400, fovDeg: 36 } }]); await s.hold(7); } },
  // One click: every pass over the city for a day.
  passes: { seed: 33,
    async setup(s) { await s.page.addInitScript(`localStorage.setItem("sim95.detailLevel", "simple")`); await s.page.goto(`${BASE}/`); await s.page.locator(".orbit-canvas").waitFor(); await sleep(3000); await s.action("getting-started"); await sleep(600); },
    async action(s) { await s.hold(0.4); await s.click(`#getting-started button:has-text("LEO imaging passes")`); await s.until(`/passes over/.test(document.getElementById("pass-status")?.textContent ?? "")`, 0.4); await s.camera(1.35, { x: 600, y: 350 }, 2.4); await s.hold(1.2); await s.drag({ x: 560, y: 470 }, { x: 640, y: 455 }, 2.6); await s.hold(1); } },
  // How old is the last look at each place, live.
  coverage: { seed: 41,
    async setup(s) {
      const m = canalWatch({ walker: { total: 40, planes: 10, phasing: 0 }, view: { startOffsetS: 57000, timeRate: 240, camera: above(24, -90, 2.9, 57000) } }); m.name = "Coverage study"; m.stations = [chicago(m.stations[0]), ...m.stations]; await load(s, m); await s.layer("show-trails", false);
      const { page } = s; await page.locator(`.panel-tab[data-tab="analysis"]`).click(); await page.locator("#coverage-resolution").fill("2"); await page.locator("#coverage-duration").fill("12");
      for (const [k, v] of [[1, 15], [2, 30], [3, 60], [4, 90], [5, 120]]) { const f = page.locator(`#thresh-${k}`); if (await f.count() && await f.isEnabled()) { await f.fill(String(v)); await f.press("Tab"); } }
      await page.locator("#btn-run-coverage").click(); await page.waitForFunction(() => getComputedStyle(document.getElementById("coverage-progress-container")!).display === "none" && /omplete/.test(document.body.innerText), undefined, { timeout: 60_000 }); await page.keyboard.press("Escape"); await sleep(400);
      await page.evaluate(() => (window as any).__pick(document.querySelector("#coverage-metric"), [...(document.querySelector("#coverage-metric") as HTMLSelectElement).options].find(o => /Age of Data/.test(o.textContent!))!.value)); await sleep(800); await s.action("view-focus"); await sleep(800);
    },
    async action(s) { await s.hold(0.4); await s.drag({ x: 760, y: 420 }, { x: 640, y: 404 }, 4); await s.hold(1.6); } },
  // The new button, and the city through it; then live over the globe.
  live: { seed: 61,
    async setup(s) {
      const m = canalWatch({ walker: { total: 40, planes: 10, phasing: 0 }, view: { startOffsetS: 57000, timeRate: 10, playing: false, camera: above(30, -88, 2.7, 57000) } }); m.name = "Live look"; m.stations = [chicago(m.stations[0]), ...m.stations]; await load(s, m); await s.layer("show-trails", false);
      const { page } = s; await s.action("open-imaging"); await sleep(400); await page.locator("#img-tab-optical").click(); await page.locator("#img-target").selectOption({ label: "Chicago" }); await sleep(400); await s.rendered(); await page.locator("#btn-img-pass").click(); await s.rendered(); console.log((await page.locator("#img-status").textContent())!.slice(0, 330)); await page.locator("#imaging-modal-close, #imaging-modal .modal-close, #imaging-modal .window-btn:last-child").first().click(); await sleep(400);
    },
    async action(s) { await s.hold(0.4); await s.click("#btn-imagery"); await s.until(RENDERED, 0.3); await s.camera(1.5, "#img-canvas", 1.4); await s.hold(0.7); await s.drag({ x: 760, y: 330 }, { x: 690, y: 290 }, 1.1); await s.until(RENDERED, 0.4); await s.hold(0.7); await s.camera(1, undefined, 1.1); await s.click("#btn-img-live"); await s.hold(0.2); await s.click("#btn-play"); await s.camera(1.6, ".live-view", 1.8); await s.hold(2.6); } },
};

const wanted = process.argv.slice(2), browser = await launch(); mkdirSync(join(WORK, "stills"), { recursive: true });
await Promise.all(Object.entries(shots).filter(([n]) => !wanted.length || wanted.includes(n)).map(async ([name, shot]) => {
  const s = await stage(browser, shot.seed, shot.view), still = (tag = "") => s.page.screenshot({ path: join(WORK, "stills", `${name}${tag}.jpg`), type: "jpeg", quality: 85, timeout: 8000 });
  try { await shot.setup(s); if (process.env.STILL) { await still(); console.log(`${name}: still`); } else { await s.roll(join(WORK, "takes", name), { x: 820, y: 560 }); if (shot.pointer === false) s.hidePointer(); await shot.action(s); console.log(`${name}: ${((await s.cut()).frames / 60).toFixed(1)} s`); } }
  catch (error) { console.log(`${name} FAILED: ${String(error).slice(0, 500)}`); await still("-failed").catch(() => {}); process.exitCode = 1; }
  await s.page.context().close();
}));
await browser.close();
