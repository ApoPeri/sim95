// The trade-study reel's own shots: a parametric sweep narrowed to one design and flown, the study's
// web page, the spiral to the Moon beside its budgets, and the satellite catalog.
//   WORK=... BASE=http://localhost:5199 node tools/trade-reel/shots.ts [shots...]   (STILL=1: set up only)
// Filmed with tools/linkedin-reel/studio.ts; tools/linkedin-reel/compose.ts encodes it.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ecefToEci } from "../../src/core/frames/frames.ts";
import { canalWatch } from "../linkedin-reel/scenario.ts";
import { above, type Shot } from "../linkedin-reel/shots.ts";
import { launch, stage, type Stage } from "../linkedin-reel/studio.ts";

const WORK = process.env.WORK ?? "/tmp/trade-reel";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const SWEPT = [["Satellites", "20", "60", "5"], ["Altitude (km)", "400", "700", "7"], ["Inc (deg)", "35", "65", "7"]] as const;
const DONE = `document.getElementById("sweep-run").textContent === "Run" && document.getElementById("sweep-progress").hidden`;
/** The plot's measures (src/app/sweep/parallel-plot.ts). */
const TOP = 22, BOTTOM = 232, SIDE = 46;
/** A point on one of the plot's axes, `share` of the way up. */
async function onAxis(s: Stage, name: string, share: number): Promise<{ x: number; y: number }> {
  const svg = await s.box("#sweep-plot svg"), names = await s.page.locator(".plot-titles button").allTextContents(), k = names.findIndex(n => n.includes(name));
  return { x: svg.x + SIDE + k * (svg.width - 2 * SIDE) / (names.length - 1), y: svg.y + BOTTOM - share * (BOTTOM - TOP) };
}
/** Keeps the runs in a range of an axis: a brisk drag along it. */
async function keep(s: Stage, name: string, from: number, to: number, seconds: number): Promise<void> { const a = await onAxis(s, name, from), b = await onAxis(s, name, to); await s.drag(a, b, seconds, 0); }
/** The kept run with the most looks, where its line runs between two axes. */
async function bestLine(s: Stage, left: string, right: string, share: number): Promise<{ x: number; y: number }> {
  const a = await onAxis(s, left, 0), b = await onAxis(s, right, 0), svg = await s.box("#sweep-plot svg"), x = a.x + (b.x - a.x) * share;
  const y = await s.page.evaluate(([at]) => Math.min(...[...document.querySelectorAll<SVGPathElement>("#sweep-plot .plot-lines path:not(.dropped)")].map(p => { const q = [...p.getAttribute("d")!.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map(m => [Number(m[1]), Number(m[2])] as const), k = q.findIndex((c, i) => c[0] <= at! && (q[i + 1]?.[0] ?? -1) >= at!); return q[k]![1] + (q[k + 1]![1] - q[k]![1]) * (at! - q[k]![0]) / (q[k + 1]![0] - q[k]![0]); })), [x - svg.x]);
  return { x, y: svg.y + y };
}
/** The study's page with only the embeds a shot uses, scrolled to one of them. */
async function study(s: Stage, embeds: readonly string[], margin: number): Promise<void> {
  const { page } = s; await page.goto(`${process.env.BASE}/canal-study/index.html`); await page.locator(`${embeds[0]} iframe`).waitFor({ state: "attached" });
  await page.evaluate(keep => { for (const f of document.querySelectorAll(".sim iframe")) if (!keep.some(k => f.closest(k))) f.remove(); }, embeds);
  for (const id of [...embeds].reverse()) { await s.scrollTo(id, margin); await sleep(9000); }
}
/** Who images what in the live shot, all at once. */
const LIVE = { at: 36820, views: [{ by: "11.3", of: "Suez Canal", scene: "canal", width: 1200 }, { by: "3.2", of: "Dubai", scene: "map", width: 1400 }, { by: "10.3", of: "Strait of Gibraltar", scene: "port", width: 1000, radar: true }, { by: "12.4", of: "Strait of Malacca", scene: "port", width: 900 }] };
/** The design the study settles on, playing, as both embed shots show it. */
const CHOSEN = { trade: true, walker: { total: 20, planes: 10, phasing: 0 }, view: { startOffsetS: 9000, timeRate: 60, playing: true, camera: above(18, 60, 3.2, 9000) } };
const SIMULATOR = "https://sim.example.com"; // The address the Embed dialog is filmed with (studio.ts), answered by BASE.
/** One satellite in the morning light over the Red Sea, its camera scored by a formula of its own: sharp near nadir, blind in the Sun's glint. */
const SCORE = "100 * cosd(incidenceDeg)**4\n * smoothstep(4, 22,\n     glintAngleDeg)";
function scored(): Record<string, any> {
  const m = canalWatch({ empty: true, links: false }), RAD = Math.PI / 180, at = 28800, lat = 22 * RAD, lon = 40 * RAD, i = 98 * RAD, R = 6378137, a = R + 1_100_000;
  const eci = (la: number, lo: number, r: number): number[] => ecefToEci({ frame: "ECEF", timeUnixS: m.epochUnixS + at, positionM: [r * Math.cos(la) * Math.cos(lo), r * Math.cos(la) * Math.sin(lo), r * Math.sin(la)], velocityMps: [0, 0, 0] } as any).positionM.map(v => v / R);
  // Heading south, as a morning satellite does: past the top of its orbit.
  const u = Math.PI - Math.asin(Math.sin(lat) / Math.sin(i)), over = eci(lat, lon, a), raan = Math.atan2(over[1]!, over[0]!) - Math.atan2(Math.cos(i) * Math.sin(u), Math.cos(u));
  const scene = (p: number[]) => [p[0], p[2], -p[1]!], off = { enabled: false, resolutionDeg: 1, colorScale: "rdylgn", steps: 0 };
  m.satellites = [{ id: "imager", name: "Imager", color: "#38ffb4", groupId: null, propagator: "j2", role: "", notes: "", orbit: { semiMajorAxisM: a, eccentricity: 0.0001, inclinationRad: i, raanRad: (raan + 4 * Math.PI) % (2 * Math.PI), argumentOfPeriapsisRad: 0, meanAnomalyRad: u, epochUnixS: m.epochUnixS + at },
    sensors: [{ id: "camera", name: "Camera", geometry: { shape: "cone", halfAngleRad: 24 * RAD }, pointing: { mode: "nadir" }, constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 },
      advanced: { maskByPointing: true, renderMode: "mesh", gsd: { ...off, usePixelParams: true, wavelengthNm: 550, focalLengthMm: 1000, mirrorDiameterMm: 250, sensorWidthMm: 56.4, pixelCountX: 12000, minGsd: 2, maxGsd: 4 }, rf: { ...off, frequencyMHz: 2200, targetSnrDb: 10, rxGainDbi: 30, noiseFigureDb: 2, bandwidthMHz: 10, dataRateMbps: 50, totalLossesDb: 2.5, atmospheric: true, rain: false, ionospheric: false, minEirpDbm: 0, maxEirpDbm: 60 },
        custom: { enabled: true, expression: SCORE, example: "", resolutionDeg: 0.25, colorScale: "plasma", minValue: 0, maxValue: 100, steps: 10 } } }] }];
  m.analyses = []; m.cases = []; m.stations = [];
  m.view = { startOffsetS: at, timeRate: 1, playing: false, selectedId: "imager", camera: { position: scene(eci(-1 * RAD, 26 * RAD, 1.52 * R)), target: scene(eci(20 * RAD, 41 * RAD, 1.05 * R)), up: [0, 1, 0] }, display: { sensors: true, trails: false, names: false, isl: false, downlinks: false } };
  return m;
}
/** Where a sensor's knob is on screen: the pointer over it brings up its label. */
async function sensorKnob(s: Stage, says: RegExp, near: { x: number; y: number }, reach: number): Promise<{ x: number; y: number }> {
  for (let r = 0; r <= reach; r += 7) for (let k = 0, n = Math.max(1, Math.round(2 * Math.PI * r / 7)); k < n; k += 1) {
    await s.page.mouse.move(near.x + r * Math.cos(2 * Math.PI * k / n), near.y + r * Math.sin(2 * Math.PI * k / n));
    const at = await held(s, says); if (at) return { x: at[0], y: at[1] };
  }
  throw new Error(`No knob: ${says}`);
}
const held = (s: Stage, says: RegExp) => s.page.evaluate(source => { const e = document.querySelector<HTMLElement>(".orbit-handle-label:not([hidden])"); if (!e || !new RegExp(source).test(e.textContent!)) return null; const r = e.getBoundingClientRect(); return [r.left - 14, r.top - 14] as [number, number]; }, says.source);
/** A page's source beside the page itself, redrawn as the source changes. Stands in for any site editor. */
function editor(): string {
  const page = readFileSync(new URL("../../web/public/canal-study/index.html", import.meta.url), "utf8"), style = /<style>[\s\S]*?<\/style>/.exec(page)![0], header = /  <header>[\s\S]*?<\/header>/.exec(page)![0].replace(/^  /gm, "");
  const before = `${header}\n\n<main>\n  <div class="figure">\n    `, after = `\n  </div>\n\n${/  <h2>The problem[\s\S]*?<\/table>/.exec(page)![0].replace(/^  /gm, "")}\n`;
  return `<!doctype html><meta charset="utf-8"><title>index.html</title><style>
    body{margin:0;height:100vh;display:grid;grid-template-columns:500px 1fr;background:#15181d;overflow:hidden}
    pre{margin:0;padding:22px 0 0 18px;font:13px/1.75 ui-monospace,Menlo,monospace;color:#c9d1d9;overflow:hidden;cursor:text;white-space:pre;outline:0;caret-color:#fff;border-right:1px solid #2b3038}
    i{font-style:normal;color:#7ee787}b{font-weight:400;color:#a5d6ff}#slot{display:inline-block;min-width:460px;height:1.75em;vertical-align:top}#slot.on{background:#222831}#slot.new{background:#1d3a5c}
    #slot.on:empty::before{content:"";display:inline-block;width:1.5px;height:1.2em;margin-top:.25em;background:#fff}iframe{border:0;width:100%;height:100%;background:#fbfbf9}</style>
    <pre id="source"></pre><iframe id="page"></iframe><script type="module">
    const before=${JSON.stringify(before).replace(/</g, "\\u003c")}, after=${JSON.stringify(after).replace(/</g, "\\u003c")}, style=${JSON.stringify(style).replace(/</g, "\\u003c")};
    const esc=s=>s.replace(/&/g,"&amp;").replace(/</g,"&lt;"), paint=s=>esc(s).replace(/(&lt;\\/?[a-z0-9]+)((?:[^>"]|"[^"]*")*)(>)/g,(_,a,m,z)=>"<i>"+a+"</i>"+m.replace(/"[^"]*"/g,"<b>$&</b>")+"<i>"+z+"</i>");
    const source=document.getElementById("source"), show=embed=>{document.getElementById("page").srcdoc="<!doctype html><html data-theme=light><meta charset=utf-8>"+style+"<style>html{zoom:.86;overflow:hidden}header{padding-top:26px}.figure{margin-top:14px}</style>"+before+embed+after};
    source.innerHTML=paint(before)+'<span id="slot"></span>'+paint(after); show("");
    const slot=document.getElementById("slot"); source.addEventListener("click",()=>slot.classList.add("on"));
    addEventListener("paste",e=>{const text=e.clipboardData.getData("text/plain"); slot.innerHTML=paint(text); slot.classList.add("new"); window.update=()=>show(text);});</script>`;
}
const shots: Record<string, Shot> = {
  // The design on screen becomes a line of HTML: </>, Copy.
  "embed-copy": { seed: 71,
    async setup(s) { await s.open(CHOSEN); await s.layer("show-trails", false); await sleep(3000); },
    async action(s) { await s.hold(0.3); await s.click("#btn-embed-view"); s.mark("dialog"); await s.camera(1.5, { x: 640, y: 360 }, 0.9); await s.hold(0.35); await s.click("#embed-copy"); s.mark("copied"); await s.hold(0.7); } },
  // Pasted into the study page's source, it is the same view, live. The wait while it loads is not filmed.
  "embed-paste": { seed: 73,
    async setup(s) {
      const { page } = s; await s.open(CHOSEN); await s.layer("show-trails", false); await sleep(1500); await page.locator("#btn-embed-view").click(); await page.waitForFunction(() => (document.getElementById("embed-snippet") as HTMLTextAreaElement).value.startsWith("<iframe"));
      const snippet = await page.locator("#embed-snippet").inputValue(); console.log(`snippet: ${snippet.length} characters`);
      await page.route(`${SIMULATOR}/**`, async r => { const u = new URL(r.request().url()); await r.fulfill({ response: await r.fetch({ url: `${process.env.BASE}${u.pathname}${u.search}` }) }).catch(() => {}); });
      await page.route(u => u.pathname === "/reel-editor.html", r => r.fulfill({ contentType: "text/html", body: editor() })); await page.goto(`${process.env.BASE}/reel-editor.html`); await page.evaluate(t => { (window as any).snippet = t; }, snippet); await sleep(800);
    },
    async action(s) {
      const { page } = s; await s.camera(1.45, { x: 330, y: 300 }, 0.02); await s.hold(0.25); await s.click("#slot"); await s.hold(0.25); s.mark("paste");
      await page.evaluate(() => { const d = new DataTransfer(); d.setData("text/plain", (window as any).snippet); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true })); }); await s.hold(0.4); await page.evaluate(() => (window as any).update());
      const sim = () => page.frames().find(f => f.url().startsWith(SIMULATOR)); for (let i = 0; !sim() && i < 100; i += 1) await sleep(100); await sim()!.locator(".orbit-canvas").waitFor(); await sleep(12_000); await (s as any).clocks(true);
      s.mark("alive"); await s.camera(1.55, { x: 890, y: 440 }, 1.1); await s.hold(0.15); await s.drag({ x: 890, y: 500 }, { x: 960, y: 480 }, 2.2); s.mark("dragged"); await s.hold(0.5); } },
  sweep: { seed: 29,
    async setup(s) {
      await s.open({ trade: true, walker: { total: 20, planes: 10, phasing: 0 }, view: { startOffsetS: 9000, timeRate: 60, camera: above(18, 60, 3.2, 9000) } }); await s.layer("show-trails", false);
      const { page } = s, box = (row: number, label: string) => page.locator("#sweep-rows tr").nth(row).getByLabel(label, { exact: true });
      await s.action("open-sweep"); await sleep(300); await page.locator("#sweep-add").click();
      while (await page.locator("#sweep-rows tr").count() < SWEPT.length) await page.locator("#sweep-add").click();
      for (const [k] of SWEPT.entries()) await box(k, "Object").selectOption({ label: "Canal watch" });
      // From the last row up, so that no variable is still held by a row below.
      for (const [k, [name]] of [...SWEPT.entries()].reverse()) if (await box(k, "Variable").locator("option:checked").textContent() !== name) await box(k, "Variable").selectOption({ label: name });
      for (const [k, [, from, to, steps]] of SWEPT.entries()) { await box(k, "From").fill(from); await box(k, "To").fill(to); await box(k, "Steps").fill(steps); }
      for (const label of await page.locator("#sweep-analyses label").all()) await label.locator("input").setChecked(/chokepoint|through the mesh/.test((await label.textContent())!));
      await sleep(300); console.log(await page.locator("#sweep-status").textContent());
      if (process.env.STILL) { const t = Date.now(); await page.locator("#sweep-run").click(); await page.waitForFunction(DONE, undefined, { timeout: 300_000 }); console.log(`swept in ${(Date.now() - t) / 1000} s:`, await page.locator("#sweep-status").textContent()); console.log(await page.locator("#sweep-table").innerText().then(t => t.split("\n").slice(0, 60).join("\n"))); console.log(await page.locator("#sweep-axes").innerText()); }
    },
    async action(s) {
      await s.hold(0.3); await s.click("#sweep-run"); await s.until(`!document.getElementById("sweep-output").hidden`, 0); s.mark("plot"); await s.camera(1.3, "#sweep-plot", 1.6); await s.move({ x: 1090, y: 222 }); await s.until(DONE, 1); s.mark("swept"); await s.hold(0.5);
      s.mark("filter"); await keep(s, "Malacca", -0.02, 0.115, 0.6); await s.hold(0.15); await keep(s, "Satellites", -0.02, 0.53, 0.7); await s.hold(0.2);
      s.mark("pick"); await s.click(await bestLine(s, "Windows", "Sensor time", 0.35)); await s.hold(0.7); console.log(await s.page.locator('#sweep-table tr[aria-selected="true"]').innerText());
      s.mark("load"); await s.camera(1, undefined, 0.9); await s.click("#sweep-load"); await s.hold(0.25); await s.click("#btn-play"); await s.drag({ x: 620, y: 430 }, { x: 520, y: 418 }, 2.2); await s.hold(0.4); } },
  // Four satellites imaging four places as they pass, each in a window of its own, live beside the globe.
  live: { seed: 79,
    async setup(s) {
      const at = Number(process.env.AT ?? LIVE.at); await s.open({ walker: { total: 120, planes: 12, phasing: 2, altitudeM: 900_000 }, links: false, view: { startOffsetS: at, timeRate: 20, playing: false, camera: above(24, 48, 3.0, at), display: { sensors: true, trails: false, names: false, isl: false, downlinks: false } } }); await s.action("view-focus"); await sleep(800);
      const { page } = s; let lane = 0;
      for (const v of LIVE.views) {
        await s.action("open-imaging"); await sleep(300); await page.locator(`#img-tab-${v.radar ? "sar" : "optical"}`).click();
        await page.locator(v.radar ? "#img-sar-tx" : "#img-opt-sat").selectOption({ label: `Canal watch ${v.by}` }); await page.locator("#img-target").selectOption({ label: v.of });
        await page.locator("#img-scene").selectOption(v.scene); await page.locator("#img-size").fill(String(v.width)); await page.locator("#img-size").press("Tab"); await s.rendered(); console.log(v.of, (await page.locator("#img-status").textContent())!.slice(0, 160)); await page.locator("#btn-img-live").click(); await sleep(300);
        await page.locator(".live-view").nth(lane).evaluate((n, k) => Object.assign((n as HTMLElement).style, { width: "290px", height: "290px", maxHeight: "none", left: `${k % 2 ? 972 : 18}px`, top: `${k < 2 ? 76 : 376}px` }), lane); lane += 1;
      }
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>(".live-view canvas")].every(c => Number(c.dataset.frames ?? 0) > 0), undefined, { timeout: 60_000 }); await sleep(2500);
    },
    async action(s) { await s.hold(0.2); await s.click("#btn-play"); s.mark("play"); await s.drag({ x: 690, y: 420 }, { x: 640, y: 412 }, 3); await s.hold(1.6); console.log(await s.page.locator(".live-view canvas").evaluateAll(n => n.map(c => (c as HTMLElement).dataset.frames))); } },
  // A sensor scored by a formula: its boresight led over the ground, then its field drawn wider, the score following.
  contour: { seed: 83,
    async setup(s) {
      const { page } = s; await page.route(u => u.pathname === "/scenarios/reel.json", r => r.fulfill({ json: scored() })); await page.goto(`${process.env.BASE}/?scenario=/scenarios/reel.json`); await page.waitForFunction(() => /Canal watch/.test(document.title)); await sleep(2500);
      // Its properties, open at the formula. Choosing it in the tree also flies to it: come down beside it with the mouse.
      await page.evaluate(() => { (document.querySelector('#object-tree [data-type="sensor"]') as HTMLElement).click(); const box = document.getElementById("prop-sensor-adv-custom-enabled")!; (box.closest("fieldset[data-fold-default]")!.querySelector("legend") as HTMLElement).click(); });
      await s.layer("show-orbit-handles", true); await page.locator("#btn-toggle-tree").click(); await s.widen(50); await sleep(2500);
      await page.mouse.move(200, 500); await page.mouse.down(); await page.mouse.move(236, 424, { steps: 12 }); await page.mouse.up(); for (let k = 0; k < 4; k += 1) { await page.mouse.wheel(0, -300); await sleep(100); }
      await page.evaluate(() => document.getElementById("prop-sensor-adv-custom-enabled")!.closest("label")!.scrollIntoView({ block: "start" })); await sleep(2000);
    },
    async action(s) {
      const c = await s.box("#canvas-container"), middle = { x: c.x + c.width * 0.46, y: c.y + c.height * 0.68 }, still = async (says: RegExp, near: { x: number; y: number }) => { const k = await sensorKnob(s, says, near, 260); await s.page.mouse.move(s.x, s.y); return k; };
      const lead = async (k: { x: number; y: number }, says: RegExp, points: readonly (readonly [number, number, number])[]) => {
        await s.move(k); await s.hold(0.12); s.grip = () => held(s, says); await s.page.mouse.down(); await s.hold(0.08);
        for (const [x, y, seconds] of points) { await s.sweep(x, y, seconds, 0.03); await s.hold(0.05); } await s.page.mouse.up(); await s.hold(0.05); const at = await held(s, says); s.grip = null; (s as any).held = null; if (at) { s.x = at[0]; s.y = at[1]; } };
      const aim = await still(/aim/, middle); console.log("aim", aim); if (process.env.STILL) return;
      await s.camera(1.2, { x: 715, y: 420 }, 0.02); await s.hold(0.25); s.mark("aim"); await lead(aim, /aim/, [[aim.x - 58, aim.y - 16, 0.9], [aim.x + 30, aim.y + 16, 1]]);
      const at = { x: s.x, y: s.y }, edge = await still(/field/, at), out = (f: number) => [at.x + (edge.x - at.x) * f, at.y + (edge.y - at.y) * f] as const; console.log("edge", edge);
      s.mark("size"); await lead(edge, /field/, [[...out(1.45), 0.75], [...out(0.45), 0.85], [...out(1.3), 0.7]]); s.mark("end"); await s.hold(0.4); } },
  // The study as a web page: an altitude picked from the table, the footprints recoloured by resolution.
  "study-altitude": { seed: 31,
    async setup(s) { await study(s, ["#sim1", "#sim2"], -130); },
    async action(s) { await s.camera(1.04, { x: 640, y: 370 }, 0.02); await s.hold(0.3); for (const row of [7, 1]) { await s.click(`#altTable tbody tr:nth-child(${row}) td:nth-child(2)`); s.mark(`row${row}`); await s.hold(1.1); } await s.camera(1.35, { x: 640, y: 400 }, 0.75); await s.scrollUntil("#phaseGrid", 60, 1); s.mark("grid"); await s.hold(0.2);
      for (const [r, c] of [[1, 2], [3, 5], [4, 2]]) { await s.click(`#phaseGrid tbody tr:nth-child(${r}) td:nth-child(${c})`); s.mark(`cell${r}${c}`); await s.hold(0.8); } } },
  // Its power budget: the same satellite, three ways of flying it.
  "study-bus": { seed: 37,
    async setup(s) { await study(s, ["#sim3"], -170); },
    async action(s) { await s.camera(1.2, { x: 640, y: 420 }, 0.02); await s.hold(0.4); for (const k of [2, 3]) { await s.click(`.chip >> nth=${k - 1}`); s.mark(`chip${k}`); await s.hold(1.1); } } },
  // Its last step: a pair of satellites thrusting to their places.
  "study-deploy": { seed: 39,
    async setup(s) { await study(s, ["#sim5"], -60); },
    async action(s) { await s.camera(1.3, { x: 640, y: 380 }, 0.02); await s.hold(0.3); for (const k of [3, 4]) { await s.click(`#eventButtons .chip:nth-of-type(${k})`); s.mark(`event${k}`); await s.hold(1.2); } } },
  // The electric spiral to the Moon from above its plane, propellant and power beside it.
  spiral: { seed: 43,
    async setup(s) {
      const m = JSON.parse(readFileSync(new URL("../../examples/lowthrust-moon-spiral.json", import.meta.url), "utf8")), { inclinationRad: i, raanRad: o } = m.satellites.find((x: any) => x.id === "orbiter").orbit, d = 34;
      const n = [Math.sin(i) * Math.sin(o), -Math.sin(i) * Math.cos(o), Math.cos(i)].map(v => v * d);
      m.view = { startOffsetS: 50 * 86400, timeRate: 90000, playing: true, selectedId: "orbiter", camera: { position: [n[0], n[2], -n[1]!], target: [0, 0, 0], up: [Math.cos(o), 0, -Math.sin(o)] }, display: { moon: true, names: false, trails: true, downlinks: false, model: false, sensors: false } };
      const { page } = s; await page.route(u => u.pathname === "/scenarios/reel.json", r => r.fulfill({ json: m })); await page.goto(`${process.env.BASE}/?scenario=/scenarios/reel.json`); await page.waitForFunction(() => /spiral/i.test(document.title)); await sleep(2500);
      await page.evaluate(() => { const set = (id: string, v: string | boolean) => { const f = document.getElementById(id) as HTMLInputElement; if (typeof v === "boolean") f.checked = v; else f.value = v; f.dispatchEvent(new Event("change", { bubbles: true })); }; set("coord-eci-trail-revs", "400"); set("coord-trail-lead-revs", "0"); set("coord-show-eci-trail", true); set("coord-show-ecef-trail", false); set("coord-show-ground-track", false); });
      await page.locator("#burn-hud-close").click().catch(() => {}); await page.evaluate(() => document.getElementById("prop-status")?.scrollIntoView({ block: "start" })); await sleep(4000);
    },
    async action(s) { await s.hold(0.3); await s.move("#prop-status"); await s.camera(1.35, { x: 900, y: 380 }, 1.6); await s.scroll(240, 1); await s.hold(1.6); } },
  // The website's login: the orbit opens into an eye as the pointer nears the Earth, and blinks at the click.
  // SITE holds the site's static files (index.html, orbit.js, sim95.webp); nothing reaches a server.
  login: { seed: 67,
    async setup(s) {
      const { page } = s, site = process.env.SITE!;
      await page.route("http://site.local/**", r => { const f = new URL(r.request().url()).pathname; return f === "/" ? r.fulfill({ path: join(site, "index.html"), contentType: "text/html" }) : f === "/orbit.js" ? r.fulfill({ path: join(site, "orbit.js"), contentType: "text/javascript" }) : f === "/sim95.webp" ? r.fulfill({ path: join(site, "sim95.webp") }) : f === "/shared/csrf.ts" ? r.fulfill({ contentType: "text/javascript", body: "export const getCSRFHeaders = () => ({});" }) : f === "/account/" ? r.fulfill({ status: 204 }) : r.fulfill({ status: 401, body: "" }); });
      await page.goto("http://site.local/"); await page.mouse.move(1180, 660); await sleep(1500);
    },
    async action(s) { await s.hold(1.1); await s.camera(1.5, ".earth circle", 3.2); s.mark("approach"); await s.move({ x: 668, y: 345 }, 1.5); s.mark("near"); await s.hold(1.7); await s.move(".earth text", 1.1); s.mark("press"); await s.press(); s.mark("click"); await s.hold(0.55); } },
  // Every Starlink satellite, from the catalog to the sky.
  catalog: { seed: 53,
    async setup(s) { const { page } = s; await page.goto(`${process.env.BASE}/`); await page.locator(".orbit-canvas").waitFor(); await sleep(2500); await s.action("clear-all").catch(async () => { await page.locator("#btn-clear-all").click(); }); await sleep(800); await s.layer("show-names", false); await page.locator("#time-rate").fill("30"); await page.locator("#time-rate").press("Enter"); await s.action("import-catalog"); await page.locator("#tle-import-catalog-area").waitFor(); await sleep(1500); },
    async action(s) { await s.hold(0.25); await s.click(`#tle-import-catalog-area :text-is("Starlink")`); await s.until(`/Import|Create/.test(document.getElementById("tle-import-confirm")?.textContent ?? "") && !document.getElementById("tle-import-confirm").disabled`, 0.4); s.mark("listed"); await s.hold(0.4); await s.click("#tle-import-confirm"); await s.until(`!document.querySelector("#tle-import-catalog-area")?.offsetParent`, 0.05); s.mark("sky"); await s.click("#btn-play"); await s.drag({ x: 700, y: 400 }, { x: 580, y: 385 }, 2.6); await s.hold(0.4); } },
};

const wanted = process.argv.slice(2), browser = await launch(); mkdirSync(join(WORK, "stills"), { recursive: true });
await Promise.all(Object.entries(shots).filter(([n]) => !wanted.length || wanted.includes(n)).map(async ([name, shot]) => {
  const s = await stage(browser, shot.seed, shot.view), still = (tag = "") => s.page.screenshot({ path: join(WORK, "stills", `${name}${tag}.jpg`), type: "jpeg", quality: 85, timeout: 8000 });
  try { await shot.setup(s); if (process.env.STILL) { if (name === "contour") await shot.action(s); await still(); console.log(`${name}: still`); } else { await s.roll(join(WORK, "takes", name), name === "login" ? { x: 1180, y: 660 } : { x: 820, y: 560 }); await shot.action(s); console.log(`${name}: ${((await s.cut()).frames / 60).toFixed(1)} s`); } }
  catch (error) { console.log(`${name} FAILED: ${String(error).slice(0, 700)}`); await still("-failed").catch(() => {}); process.exitCode = 1; }
  await s.page.context().close();
}));
await browser.close();
