// Records the 60-second LinkedIn demo reel (see demo-reel-60s.md) by driving the app with
// Playwright. Each shot is set up off camera and recorded at real time through the Chrome
// DevTools screencast into demo-reel/raw/<shot>.mp4. The reel is then cut from those clips by
// demo-reel/edit.json (order, trims, time on screen, dissolves): see assemble.ts. The cursor is
// drawn in the page so it shows in the capture.
//
//   npm run dev                                    # in another terminal
//   node tools/demo-reel/record.ts                 # record every shot, then assemble the reel
//   node tools/demo-reel/record.ts orbit tle       # re-record only these shots, then assemble
//   node tools/demo-reel/assemble.ts               # re-cut after editing edit.json: no recording
//   SETUP_ONLY=1 node tools/demo-reel/record.ts orbit   # stop after setup, write a still
//
// BASE (default http://localhost:5173) points at the running simulator; OUT_DIR (default
// demo-reel/) receives the clips, edit.json and the reel.
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createDefaultBus } from "../../src/core/spacecraft/bus.ts";
import { cislunarOrbits, ephemerisRows } from "./cislunar-orbits.ts";
import { assemble } from "./assemble.ts";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = resolve(process.env.OUT_DIR ?? "demo-reel");
const SETUP_ONLY = process.env.SETUP_ONLY === "1";
const W = 1920, H = 1080, FPS = 30;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

// ---------------------------------------------------------------------------------------------
// Page helpers

/** A drawn arrow cursor that follows real mouse input, also inside a fullscreen element. */
const CURSOR_SCRIPT = `(() => {
  try { localStorage.setItem("sim95.frames", "simplified"); } catch {}
  const make = () => {
    const c = document.createElement("div");
    c.id = "reel-cursor";
    c.innerHTML = '<svg width="26" height="30" viewBox="0 0 26 30"><path d="M2 2 L2 24 L8 18.5 L12.5 28 L16.5 26.2 L12 17 L20 17 Z" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: "fixed", left: "-100px", top: "-100px", zIndex: 2147483647, pointerEvents: "none", transform: "translate(-2px,-2px)", transition: "transform 80ms", filter: "drop-shadow(0 1px 2px rgba(0,0,0,.5))" });
    return c;
  };
  let cursor = null;
  const host = () => document.fullscreenElement ?? document.body;
  const ensure = () => { if (!document.body) return; cursor ??= make(); if (cursor.parentElement !== host()) host().append(cursor); };
  addEventListener("pointermove", e => { if (!e.isTrusted) return; ensure(); cursor.style.left = e.clientX + "px"; cursor.style.top = e.clientY + "px"; }, true);
  addEventListener("pointerdown", e => { if (!e.isTrusted) return; ensure(); cursor.style.transform = "translate(-2px,-2px) scale(.85)"; }, true);
  addEventListener("pointerup", e => { if (!e.isTrusted) return; ensure(); cursor.style.transform = "translate(-2px,-2px)"; }, true);
  document.addEventListener("fullscreenchange", ensure);
  const style = document.createElement("style");
  style.textContent = "*, *::before, *::after { cursor: none !important; }";
  addEventListener("DOMContentLoaded", () => document.head.append(style));
})();`;

class Mouse {
  x = W / 2; y = H / 2;
  private readonly page: Page;
  constructor(page: Page) { this.page = page; }
  async move(x: number, y: number, ms = 600): Promise<void> {
    // Time-based, so a move takes ms of wall time however slow each input event is.
    const sx = this.x, sy = this.y, start = Date.now();
    for (;;) {
      const t = Math.min(1, (Date.now() - start) / ms);
      const k = ease(t);
      await this.page.mouse.move(sx + (x - sx) * k, sy + (y - sy) * k);
      if (t >= 1) break;
      await sleep(8);
    }
    this.x = x; this.y = y;
  }
  async click(x: number, y: number, ms = 600): Promise<void> {
    await this.move(x, y, ms);
    await sleep(120);
    await this.page.mouse.down(); await sleep(90); await this.page.mouse.up();
    await sleep(150);
  }
  async clickOn(page: Page, selector: string, ms = 600): Promise<void> {
    const box = await page.locator(selector).first().boundingBox();
    if (!box) throw new Error(`Not visible: ${selector}`);
    await this.click(box.x + box.width / 2, box.y + box.height / 2, ms);
  }
  /** Press, follow the waypoints over ms, release. */
  async drag(path: readonly (readonly [number, number])[], ms: number): Promise<void> {
    const [first, ...rest] = path;
    await this.move(first![0], first![1], 400);
    await sleep(150);
    await this.page.mouse.down();
    for (const [x, y] of rest) await this.move(x, y, ms / rest.length);
    await sleep(120);
    await this.page.mouse.up();
  }
  async wheel(dy: number, ticks: number, ms: number): Promise<void> {
    await this.page.mouse.move(this.x, this.y);
    for (let i = 0; i < ticks; i++) { await this.page.mouse.wheel(0, dy); await sleep(Math.max(40, ms / ticks)); }
  }
}

/** Opens a scenario by URL (never through the Scenarios menu) and waits for it. */
async function openScenario(page: Page, file: string, title: RegExp): Promise<void> {
  await page.goto(`${BASE}/?scenario=/scenarios/${file}`);
  await page.waitForFunction(t => new RegExp(t).test(document.title), title.source, { timeout: 30_000 });
  await page.locator("canvas").first().waitFor();
  await sleep(1500);
}

async function setChecked(page: Page, id: string, on: boolean): Promise<void> {
  if (await page.locator("#layers-panel").isHidden()) await page.locator("#btn-layers").click();
  const box = page.locator(`#${id}`);
  if ((await box.isChecked()) !== on) await box.click();
}
async function closeLayers(page: Page): Promise<void> {
  if (await page.locator("#layers-panel").isVisible()) await page.locator("#btn-layers").click();
}

/** Points in the 3D view where a handle or attitude ring is under the pointer (cursor "grab"). */
async function findGrabbable(page: Page, rect: { x0: number; y0: number; x1: number; y1: number }, step = 6): Promise<{ x: number; y: number; label: string }[]> {
  return page.evaluate(({ rect, step }) => {
    const canvas = [...document.querySelectorAll("canvas")].find(c => c.width > 400)!;
    const hits: { x: number; y: number; label: string }[] = [];
    for (let y = rect.y0; y <= rect.y1; y += step) for (let x = rect.x0; x <= rect.x1; x += step) {
      canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y, buttons: 0, bubbles: true, pointerType: "mouse" }));
      if (canvas.style.cursor === "grab") {
        const label = [...document.querySelectorAll<HTMLElement>(".orbit-handle-label")].find(l => !l.hidden)?.textContent ?? "";
        hits.push({ x, y, label });
      }
    }
    canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: -10, clientY: -10, buttons: 0, bubbles: true }));
    return hits;
  }, { rect, step });
}

/** Groups grab points into knobs and names each one by the readout a press on it shows (the press is
 *  cancelled without moving, so nothing changes). */
async function nameKnobs(page: Page, hits: readonly { x: number; y: number }[]): Promise<{ x: number; y: number; label: string }[]> {
  const knobs: { x: number; y: number; n: number }[] = [];
  for (const h of hits) {
    const k = knobs.find(k => Math.hypot(k.x / k.n - h.x, k.y / k.n - h.y) < 14);
    if (k) { k.x += h.x; k.y += h.y; k.n++; } else knobs.push({ x: h.x, y: h.y, n: 1 });
  }
  return page.evaluate(points => {
    const canvas = [...document.querySelectorAll("canvas")].find(c => c.width > 400)!;
    const fire = (type: string, x: number, y: number, buttons: number) => canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, buttons, button: 0, bubbles: true, pointerType: "mouse", pointerId: 1, isPrimary: true }));
    return points.map(({ x, y }) => {
      fire("pointermove", x, y, 0);
      fire("pointerdown", x, y, 1);
      fire("pointermove", x, y, 1);
      const label = [...document.querySelectorAll<HTMLElement>(".orbit-handle-label")].find(l => !l.hidden)?.textContent ?? "";
      fire("pointercancel", x, y, 0);
      for (const l of document.querySelectorAll<HTMLElement>(".orbit-handle-label")) l.hidden = true;
      return { x, y, label };
    });
  }, knobs.map(k => ({ x: Math.round(k.x / k.n), y: Math.round(k.y / k.n) })));
}

/** The hit closest to a point. */
function nearest<T extends { x: number; y: number }>(hits: readonly T[], x: number, y: number): T {
  if (hits.length === 0) throw new Error("No handle found in the search area");
  return [...hits].sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0]!;
}


// ---------------------------------------------------------------------------------------------
// Recording

class Recorder {
  private cdp: CDPSession | null = null;
  private frames: { file: string; t: number }[] = [];
  private dir = "";
  private n = 0;
  private paused = false;
  private pauseStart = 0;
  private pausedTotal = 0;
  private readonly page: Page;
  constructor(page: Page) { this.page = page; }
  async start(name: string): Promise<void> {
    this.dir = join(OUT, "frames", name);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.frames = []; this.n = 0; this.paused = false; this.pausedTotal = 0;
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.cdp.on("Page.screencastFrame", async ({ data, sessionId, metadata }) => {
      if (this.paused) { await this.cdp?.send("Page.screencastFrameAck", { sessionId }).catch(() => {}); return; }
      const file = join(this.dir, `${String(this.n++).padStart(5, "0")}.jpg`);
      writeFileSync(file, Buffer.from(data, "base64"));
      this.frames.push({ file, t: (metadata.timestamp ?? Date.now() / 1000) - this.pausedTotal });
      await this.cdp?.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    });
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 95, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    await sleep(100);
  }
  /** Cuts out what happens until resume(): a hard cut over a wait. */
  pause(): void { this.paused = true; this.pauseStart = Date.now() / 1000; }
  resume(): void { this.pausedTotal += Date.now() / 1000 - this.pauseStart; this.paused = false; }
  /** Stops and encodes the clip at real time to raw/<name>.mp4; edit.json decides how it is cut. */
  async stop(name: string): Promise<string> {
    if (this.paused) this.resume();
    const end = Date.now() / 1000 - this.pausedTotal;
    await this.cdp!.send("Page.stopScreencast");
    await this.cdp!.detach();
    this.cdp = null;
    if (this.frames.length === 0) throw new Error(`No frames captured for ${name}`);
    const lines: string[] = [];
    this.frames.forEach((f, i) => {
      const next = this.frames[i + 1]?.t ?? end;
      lines.push(`file '${f.file}'`, `duration ${Math.max(0.001, next - f.t).toFixed(4)}`);
    });
    lines.push(`file '${this.frames.at(-1)!.file}'`);
    const list = join(this.dir, "list.txt");
    writeFileSync(list, lines.join("\n"));
    mkdirSync(join(OUT, "raw"), { recursive: true });
    const clip = join(OUT, "raw", `${name}.mp4`);
    const recorded = end - this.frames[0]!.t;
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
      "-vf", `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=${FPS},format=yuv420p`,
      "-t", recorded.toFixed(3), "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-an", clip]);
    rmSync(this.dir, { recursive: true, force: true });
    console.log(`  ${name}: ${recorded.toFixed(1)} s recorded -> ${clip}`);
    return clip;
  }
}

// ---------------------------------------------------------------------------------------------
// Shots. Each has a setup (not recorded) and an action (recorded), and a slot length in the cut.

interface Shot {
  readonly name: string;
  readonly seconds: number;
  /** A panel shot: recorded at 1280×720 with 1.5× pixels, so the interface reads at 1080p. */
  readonly ui?: boolean;
  setup(page: Page, mouse: Mouse): Promise<void>;
  action(page: Page, mouse: Mouse): Promise<void>;
}

/** Handle positions found during setup, used by the recorded action. */
let recorder: Recorder;
const state: { ring?: { x: number; y: number }; apo?: { x: number; y: number }; peri?: { x: number; y: number }; aim?: { x: number; y: number } } = {};

/** A Molniya-type satellite with a bus, high on its way to apogee, with model, rings and handles on. */
async function openHeo(page: Page): Promise<void> {
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
  await openScenario(page, "reel-heo.json", /Molniya/);
  await page.locator("#btn-pause").click();
  await setChecked(page, "show-model", true);
  await setChecked(page, "show-rings", true);
  await setChecked(page, "show-orbit-handles", true);
  await closeLayers(page);
}

async function cameraFullscreen(page: Page, on: boolean): Promise<void> {
  const active = await page.evaluate(() => document.fullscreenElement !== null);
  if (active === on) return;
  if (on) await page.locator("#btn-camera-fullscreen").click();
  else await page.evaluate(() => document.exitFullscreen());
  await sleep(800);
}

/** Viewport size of a page (3D shots run at 1920×1080, panel shots at 1280×720 shown 1.5×). */
function size(page: Page): { w: number; h: number } {
  const v = page.viewportSize()!;
  return { w: v.width, h: v.height };
}

/** Turns a display layer off or on from inside camera fullscreen, where the Layers menu is hidden. */
async function layer(page: Page, id: string, on: boolean): Promise<void> {
  await page.evaluate(({ id, on }) => { const box = document.getElementById(id) as HTMLInputElement; if (box.checked !== on) box.click(); }, { id, on });
}

/** Screen positions of the selected orbit's knobs, from the symbol the viewer draws beside each. */
async function orbitKnobs(page: Page): Promise<Record<string, { x: number; y: number }>> {
  return page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>(".orbit-handle-symbol")].filter(e => !e.hidden).map(e => {
    // Hidden by CSS in camera fullscreen, but the viewer still places them (9 px right of and above the knob).
    const box = e.parentElement!.getBoundingClientRect();
    return [e.textContent ?? "", { x: Math.round(box.left + parseFloat(e.style.left) - 9), y: Math.round(box.top + parseFloat(e.style.top) + 9) }];
  })));
}

const shots: Shot[] = [
  {
    name: "opener",
    seconds: 3,
    async setup(page) {
      await openScenario(page, "reel-leo-imaging.json", /LEO imaging/);
      await setChecked(page, "show-sensors", true);
      await setChecked(page, "show-names", false);
      await closeLayers(page);
      await page.locator("#btn-play").click();
      await cameraFullscreen(page, true);
      await sleep(1500);
    },
    async action(_page, mouse) {
      // A slow camera orbit around the constellation.
      await mouse.drag([[W * 0.62, H * 0.5], [W * 0.4, H * 0.46]], 2600);
    },
  },
  {
    name: "attitude",
    seconds: 4.5,
    async setup(page, mouse) {
      await openHeo(page);
      await page.locator(".tree-item").filter({ hasText: /Molniya 1$/ }).first().click();
      await sleep(2500);
      await cameraFullscreen(page, true);
      await page.mouse.move(W / 2, H / 2);
      for (let i = 0; i < Number(process.env.ZOOM ?? 60); i++) { await page.mouse.wheel(0, -120); await sleep(40); }
      await sleep(800);
      // Tilt so the Earth sits behind the bus.
      await page.mouse.move(W * 0.7, H * 0.4); await page.mouse.down();
      await page.mouse.move(W * 0.55, H * 0.5, { steps: 25 }); await page.mouse.up();
      await sleep(1000);
      const hits = await findGrabbable(page, { x0: W / 2 - 200, y0: H / 2 - 200, x1: W / 2 + 200, y1: H / 2 + 200 }, 5);
      if (process.env.DEBUG) console.log("rings", hits.length);
      state.ring = nearest(hits.filter(h => Math.hypot(h.x - W / 2, h.y - H / 2) > 60), W / 2 + 110, H / 2);
      await mouse.move(W * 0.62, H * 0.62, 10);
    },
    async action(_page, mouse) {
      const ring = state.ring!, cx = W / 2, cy = H / 2;
      const a0 = Math.atan2(ring.y - cy, ring.x - cx), r = Math.hypot(ring.x - cx, ring.y - cy);
      const arc = Array.from({ length: 14 }, (_, i) => { const a = a0 + (i / 13) * 2.4; return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const; });
      await mouse.drag(arc, 3000);
      await sleep(700);
    },
  },
  {
    name: "orbit",
    seconds: 5,
    async setup(page, mouse) {
      if (!/Molniya/.test(await page.title())) {
        await openHeo(page);
        await page.locator(".tree-item").filter({ hasText: /Molniya 1$/ }).first().click();
        await sleep(1500);
        await cameraFullscreen(page, true);
      }
      await layer(page, "show-orbit-handles", true);
      await page.evaluate(() => (document.querySelector('[data-action="view-reset"]') as HTMLElement).click());
      await sleep(1800);
      await page.mouse.move(W / 2, H / 2);
      for (let i = 0; i < Number(process.env.ZOOM_OUT ?? 21); i++) { await page.mouse.wheel(0, 120); await sleep(40); }
      await sleep(1200);
      const knobs = await orbitKnobs(page);
      if (process.env.DEBUG) console.log("orbit knobs", knobs);
      const apo = knobs["rₐ"], peri = knobs["ω rₚ"];
      if (!apo || !peri) throw new Error("No apsis knobs in view");
      state.apo = apo;
      state.peri = peri;
      await mouse.move(W * 0.5, H * 0.75, 10);
    },
    async action(page, mouse) {
      // Pull the apogee out along the line of apsides, then swing the perigee round.
      const k = state.apo!, dx = k.x - W / 2, dy = k.y - H / 2, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
      await mouse.drag([[k.x, k.y], [k.x + ux * 50, k.y + uy * 50], [k.x + ux * 85, k.y + uy * 85]], 1600);
      await sleep(200);
      const p = (await orbitKnobs(page))["ω rₚ"] ?? state.peri!;
      const r = Math.hypot(p.x - W / 2, p.y - H / 2), a0 = Math.atan2(p.y - H / 2, p.x - W / 2);
      const arc = Array.from({ length: 10 }, (_, i) => { const a = a0 + (i / 9) * 0.9; return [W / 2 + r * Math.cos(a), H / 2 + r * Math.sin(a)] as const; });
      await mouse.drag(arc, 2200);
      await sleep(600);
    },
  },
  {
    name: "sensor",
    seconds: 4.5,
    async setup(page, mouse) {
      // The same Molniya satellite: its imager's aim knob on the Earth below.
      await page.mouse.move(W / 2, H / 2);
      for (let i = 0; i < Number(process.env.ZOOM_SENSOR ?? 10); i++) { await page.mouse.wheel(0, -120); await sleep(40); }
      await sleep(1200);
      const orbit = Object.values(await orbitKnobs(page));
      const hits = (await findGrabbable(page, { x0: W / 2 - 260, y0: H / 2 - 260, x1: W / 2 + 260, y1: H / 2 + 260 }, 4))
        .filter(h => orbit.every(o => Math.hypot(o.x - h.x, o.y - h.y) > 24));
      const knobs = await nameKnobs(page, hits);
      if (process.env.DEBUG) console.log("sensor knobs", knobs.map(k => `${k.x},${k.y}`));
      if (knobs.length === 0) throw new Error("No sensor knob in view");
      state.aim = nearest(knobs, W / 2, H / 2);
      await mouse.move(W * 0.62, H * 0.72, 10);
    },
    async action(_page, mouse) {
      const a = state.aim!;
      const d = Number(process.env.AIM ?? 60);
      await mouse.drag([[a.x, a.y], [a.x - d, a.y + d * 0.5], [a.x - d * 1.4, a.y - d * 0.4], [a.x - d * 0.4, a.y - d]], 3200);
      await sleep(500);
    },
  },
  {
    name: "nei",
    seconds: 4.5,
    ui: true,
    async setup(page) {
      await openScenario(page, "nei-spaceplane.json", /NEI/);
      await page.evaluate(() => (document.querySelector('[data-action="open-imaging"]') as HTMLElement).click());
      await page.locator("#img-tab-nei").click();
      await page.locator("#img-nei-upsample").selectOption("6");
      await page.locator("#btn-img-pass").click();
      await page.waitForFunction(() => /GSD/.test(document.getElementById("img-status")?.textContent ?? ""), undefined, { timeout: 60_000 });
      // The same pose as the comparison render (real-vs-sim.png); Next Opportunity resets it.
      await page.locator("#img-nei-rotation").fill("-155"); // 205°, in the field's −180…180 range
      await page.locator("#img-nei-rotation").press("Tab");
      await sleep(800);
    },
    async action(page, mouse) {
      await sleep(500);
      await mouse.clickOn(page, "#btn-img-render", 800);
      await page.waitForFunction(() => /GSD/.test(document.getElementById("img-status")?.textContent ?? "") && !(document.getElementById("btn-img-render") as HTMLButtonElement).disabled, undefined, { timeout: 60_000 });
      // Hold on the render; the comparison beat that follows shows it full size beside the real frame.
      await page.mouse.move(-20, -20);
      await sleep(1600);
    },
  },
  {
    name: "compare",
    seconds: 4.5,
    async setup(page) {
      // The NEI render beside the real WorldView-2 frame (demo-reel/real-vs-sim.png), held with a slow push-in.
      const image = resolve(OUT, "real-vs-sim.png");
      if (!existsSync(image)) throw new Error(`Missing ${image}`);
      await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
      await page.setContent(`<body style="margin:0;background:#0b0d12;overflow:hidden"><img id="i" src="data:image/png;base64,${readFileSync(image).toString("base64")}" style="width:100vw;height:100vh;object-fit:contain;transform:scale(1);transition:transform 4000ms linear"></body>`);
      await page.mouse.move(-20, -20);
      await sleep(500);
    },
    async action(page) {
      await page.evaluate(() => { (document.getElementById("i") as HTMLElement).style.transition = "transform 5200ms linear"; (document.getElementById("i") as HTMLElement).style.transform = "scale(1.05)"; });
      await sleep(4900);
    },
  },
  {
    name: "cislunar",
    seconds: 5,
    async setup(page) {
      // The free-return film's Earthrise over the far side, served without captions or labels
      // (reel-flyby.json below); recording starts a few seconds in, at the close pass.
      await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
      await page.goto(`${BASE}/index.html?embed=1&scenario=/scenarios/free-return.json&cinematic=/cinematics/reel-flyby.json&title=0&controls=0`);
      await page.locator("canvas").first().waitFor();
      await page.waitForFunction(() => /Free return/.test(document.title), undefined, { timeout: 30_000 }).catch(() => {});
      await sleep(Number(process.env.CIS_SKIP ?? 4500));
    },
    async action() {
      await sleep(5600);
    },
  },
  {
    name: "orbits",
    seconds: 6.5,
    async setup(page, mouse) {
      // NRHO, halos, Lyapunov and DRO in the Earth–Moon rotating frame, Lagrange points marked.
      await openScenario(page, "reel-cislunar.json", /Cislunar orbits/);
      await page.evaluate(revs => {
        const set = (id: string, value: string | boolean) => {
          const field = document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
          if (typeof value === "boolean") (field as HTMLInputElement).checked = value; else field.value = value;
          field.dispatchEvent(new Event("change", { bubbles: true }));
        };
        set("coord-trail-scope", "all");
        set("coord-eci-trail-revs", revs);
        set("coord-trail-lead-revs", "0");
        set("coord-show-eci-trail", true);
        set("coord-show-ecef-trail", false);
        set("coord-show-ground-track", false);
      }, process.env.ORBIT_REVS ?? "1000"); // capped at the viewer's fixed maximum window: an osculating "rev" is meaningless here and made the trails jump
      if (process.env.DEBUG) console.log(await page.evaluate(() => ({
        rotating: document.querySelector('[data-action="view-em-rotating"]')?.getAttribute("aria-checked"),
        lagrange: document.querySelector('[data-action="view-lagrange"]')?.getAttribute("aria-checked"),
        eciTrail: (document.getElementById("coord-show-eci-trail") as HTMLInputElement).checked,
        revs: (document.getElementById("coord-eci-trail-revs") as HTMLInputElement).value,
        step: (document.getElementById("coord-trail-step") as HTMLInputElement)?.value,
        status: document.querySelector(".status-bar, #status")?.textContent?.slice(0, 200),
      })));
      await cameraFullscreen(page, true);
      await page.mouse.move(W / 2, H / 2);
      const zoom = Number(process.env.ORBITS_ZOOM ?? -60);
      for (let i = 0; i < Math.abs(zoom); i++) { await page.mouse.wheel(0, Math.sign(zoom) * -120); await sleep(40); }
      // Tilt so the halos stand out of the Earth–Moon plane.
      const tilt = Number(process.env.ORBITS_TILT ?? 160);
      await page.mouse.move(W * 0.5, H * 0.5); await page.mouse.down();
      await page.mouse.move(W * 0.5, H * 0.5 - tilt, { steps: 20 }); await page.mouse.up();
      await sleep(2500);
      await mouse.move(W * 0.7, H * 0.8, 10);
    },
    async action(_page, mouse) {
      await sleep(600);
      await mouse.drag([[W * 0.7, H * 0.8], [W * 0.45, H * 0.78]], 5600);
      await sleep(400);
    },
  },
  {
    name: "bus",
    seconds: 6,
    ui: true,
    async setup(page) {
      // The electric spiral from above its orbit plane, so the months of spiralling read as a disk.
      await openScenario(page, "reel-spiral.json", /Electric spiral/);
      await page.evaluate(revs => {
        const set = (id: string, value: string | boolean) => {
          const field = document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
          if (typeof value === "boolean") (field as HTMLInputElement).checked = value; else field.value = value;
          field.dispatchEvent(new Event("change", { bubbles: true }));
        };
        set("coord-eci-trail-revs", revs);
        set("coord-trail-lead-revs", "0");
        set("coord-show-eci-trail", true);
        set("coord-show-ecef-trail", false);
        set("coord-show-ground-track", false);
      }, process.env.SPIRAL_REVS ?? "400");
      // The disk and the bus readout only: no burn overlay, readout scrolled into the panel.
      await page.locator("#burn-hud-close").click().catch(() => {});
      await page.evaluate(() => document.getElementById("prop-status")?.scrollIntoView({ block: "center" }));
      await sleep(5000);
    },
    async action(page, mouse) {
      await sleep(1000);
      const table = await page.locator("#prop-status").boundingBox();
      if (table) await mouse.move(table.x + table.width * 0.6, table.y + table.height * 0.35, 1200);
      await sleep(1200);
      await mouse.wheel(60, 4, 1200);
      await sleep(2100);
    },
  },
  {
    name: "lowthrust",
    seconds: 6,
    ui: true,
    async setup(page) {
      await openScenario(page, "canal-watch-5-deployment.json", /Canal watch 5/);
      await page.locator("#btn-pause").click();
      await page.locator(".tree-item").filter({ hasText: /Canal watch 1A$/ }).first().click();
      await sleep(1500);
      await page.locator("#mnv-kind").selectOption("lowThrust");
      await page.locator("#mnv-target").selectOption("canal-2a");
      await page.evaluate(() => document.getElementById("mnv-kind")!.scrollIntoView({ block: "start" }));
    },
    async action(page, mouse) {
      await mouse.clickOn(page, "#mnv-duration", 700);
      await page.locator("#mnv-duration").selectText();
      await page.keyboard.type("2", { delay: 120 });
      await page.keyboard.press("Tab");
      await page.locator("#btn-mnv-apply-fix").waitFor({ state: "visible" });
      await sleep(1400);
      await mouse.clickOn(page, "#btn-mnv-apply-fix", 800);
      await page.waitForFunction(() => /Ready/.test(document.getElementById("mnv-guidance")!.textContent ?? ""));
      await sleep(2400);
    },
  },
  {
    name: "embed",
    seconds: 7,
    ui: true,
    async setup(page) {
      await openScenario(page, "reel-leo-imaging.json", /LEO imaging/);
      await page.locator("#btn-play").click();
      // Warm the article's simulator so it is ready when the cut lands there.
      const warm = await page.context().newPage();
      await warm.goto(`${BASE}/embed-demo/index.html`);
      await warm.locator(".sim iframe, iframe").first().scrollIntoViewIfNeeded();
      await sleep(6000);
      await warm.close();
      await page.bringToFront();
    },
    async action(page, mouse) {
      await mouse.clickOn(page, "#btn-embed-view", 700);
      await page.locator("#embed-snippet").waitFor();
      await sleep(1200);
      await mouse.clickOn(page, "#embed-copy", 700);
      await sleep(500);
      // The article loads off camera, so the cut lands on a running simulator.
      recorder.pause();
      await page.goto(`${BASE}/embed-demo/index.html`);
      await page.evaluate(() => document.querySelector(".figure, .sim")?.scrollIntoView({ block: "center" }));
      const frame = page.frameLocator("iframe").first();
      await frame.locator("canvas").first().waitFor({ timeout: 20_000 });
      await sleep(2500);
      recorder.resume();
      await sleep(600);
      const play = frame.locator("#btn-play, [title='Play']").first();
      if (await play.count()) { const b = await play.boundingBox(); if (b) await mouse.click(b.x + b.width / 2, b.y + b.height / 2, 800); }
      await sleep(900);
      await mouse.clickOn(page, "button.chip:has-text('600 km')", 900);
      await sleep(2200);
    },
  },
  {
    name: "tle",
    seconds: 6.8,
    ui: true,
    async setup(page) {
      await page.goto(`${BASE}/`);
      await page.locator("canvas").first().waitFor();
      await sleep(2000);
      // An empty sky, names off, real time: the import is the only thing on screen.
      await page.locator("#btn-clear-all").click();
      await sleep(800);
      await setChecked(page, "show-names", false);
      await closeLayers(page);
      await page.locator("#time-rate").fill("1");
      await page.locator("#time-rate").press("Enter");
      await page.locator("#btn-play").click();
      await sleep(800);
    },
    async action(page, mouse) {
      const { w, h } = size(page);
      await mouse.clickOn(page, '[data-menu="import"]', 600);
      await mouse.clickOn(page, '[data-action="import-catalog"]', 500);
      await page.locator("#tle-import-catalog-area").waitFor();
      await sleep(900);
      await mouse.clickOn(page, "#tle-import-catalog-area :text-is('Starlink')", 800);
      await page.locator("#tle-import-confirm:has-text('Import (')").waitFor();
      await sleep(1000);
      const create = (await page.locator("#tle-import-confirm").boundingBox())!;
      await mouse.move(create.x + create.width / 2, create.y + create.height / 2, 700);
      await sleep(150);
      await page.mouse.down();
      await sleep(200);
      // Building 10,573 satellites still blocks the page for about two seconds: cut over it.
      recorder.pause();
      await page.mouse.up();
      await page.locator("#tle-import-catalog-area").waitFor({ state: "hidden" });
      await cameraFullscreen(page, true);
      await mouse.move(w / 2, h / 2, 10);
      await sleep(1500);
      recorder.resume();
      await mouse.wheel(-120, 8, 2200);
      await sleep(900);
    },
  },
];

// ---------------------------------------------------------------------------------------------

/** Scenario and film variants made for the reel; only the browser sees them. */
async function routeScenarios(context: BrowserContext): Promise<void> {
  // The imaging satellites have no bus in the example; this copy gives each one the default
  // bus so the 3D model and its attitude rings appear. Only the browser sees it.
  await context.route(url => url.pathname === "/scenarios/reel-leo-imaging.json", async route => {
    const scenario = JSON.parse(readFileSync("examples/leo-imaging-passes.json", "utf8"));
    for (const group of scenario.groups ?? []) group.busModel = true;
    for (const sat of scenario.satellites ?? []) sat.bus ??= createDefaultBus();
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(scenario) });
  });
  // A single Molniya-type satellite (e 0.74, 63.4°, apogee about 40,000 km) with a bus.
  await context.route(url => url.pathname === "/scenarios/reel-heo.json", async route => {
    const base = JSON.parse(readFileSync("examples/leo-imaging-passes.json", "utf8"));
    const sat = base.satellites[0];
    const scenario = {
      version: base.version, name: "Molniya", epochUnixS: base.epochUnixS,
      groups: [{ ...base.groups[0], id: "heo", name: "HEO", busModel: true }],
      satellites: [{ id: "molniya-1", name: "Molniya 1", color: "#ffc34d", groupId: "heo", propagator: "j2", bus: createDefaultBus(),
        sensors: [{ id: "molniya-1-imager", name: "Imager", geometry: { shape: "cone", halfAngleRad: 3 * Math.PI / 180 }, pointing: { mode: "nadir" }, constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 } }],
        orbit: { semiMajorAxisM: 26_600_000, eccentricity: 0.74, inclinationRad: 63.4 * Math.PI / 180, raanRad: 0.6, argumentOfPeriapsisRad: Number(process.env.HEO_ARGP ?? 235) * Math.PI / 180, meanAnomalyRad: Number(process.env.HEO_M ?? 100) * Math.PI / 180, epochUnixS: sat.orbit.epochUnixS } }],
      stations: [], movers: [],
      view: { timeRate: 60, display: { names: false, trails: false, sensors: true } },
    };
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(scenario) });
  });
  // Five periodic Earth–Moon orbits as ECI ephemerides (cislunar-orbits.ts), for the rotating view.
  await context.route(url => url.pathname === "/scenarios/reel-cislunar.json", async route => {
    const base = JSON.parse(readFileSync("examples/free-return.json", "utf8"));
    const epochUnixS = base.epochUnixS;
    const satellites = cislunarOrbits().map(orbit => ({
      id: orbit.id, name: orbit.name, color: orbit.color, groupId: null, sensors: [],
      // 60 days either side of the shot, so trails never reach past the data.
      ephemeris: { frame: "ECI", epochUnixS: epochUnixS - 60 * 86400, interpolation: "hermite", points: ephemerisRows(orbit, epochUnixS - 60 * 86400, 120 * 86400, 1800) },
    }));
    const scenario = {
      version: base.version, name: "Cislunar orbits", epochUnixS, groups: [], satellites, stations: [], movers: [],
      view: { startOffsetS: 2 * 86400, timeRate: Number(process.env.ORBITS_RATE ?? 15000), playing: true, follow: "moon",
        display: { moon: true, lagrangePoints: true, earthMoonRotating: true, trails: true, names: false, model: false, sensors: false } },
    };
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(scenario) });
  });
  // The electric spiral months in, seen from above its orbit plane.
  await context.route(url => url.pathname === "/scenarios/reel-spiral.json", async route => {
    const scenario = JSON.parse(readFileSync("examples/lowthrust-moon-spiral.json", "utf8"));
    const { inclinationRad: i, raanRad: o } = scenario.satellites.find((s: { id: string }) => s.id === "orbiter").orbit;
    const normal = [Math.sin(i) * Math.sin(o), -Math.sin(i) * Math.cos(o), Math.cos(i)];
    const d = Number(process.env.SPIRAL_DISTANCE ?? 40);
    // Render frame: (x, z, −y) in Earth radii.
    const position = [normal[0]! * d, normal[2]! * d, -normal[1]! * d];
    scenario.view = { startOffsetS: Number(process.env.SPIRAL_DAYS ?? 50) * 86400, timeRate: 4000, playing: true, selectedId: "orbiter",
      camera: { position, target: [0, 0, 0], up: [Math.cos(o), 0, -Math.sin(o)] },
      display: { moon: true, names: false, trails: true, downlinks: false, model: false, sensors: false } };
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(scenario) });
  });
  // The free-return film from 92 s to 104 s, with no captions and no name labels.
  await context.route(url => url.pathname === "/cinematics/reel-flyby.json", async route => {
    const film = JSON.parse(readFileSync("web/public/cinematics/free-return.json", "utf8"));
    const from = 92, to = 104;
    const keyframes = film.timeline.keyframes.filter((k: { at: number }) => k.at >= from && k.at < to).map((k: Record<string, unknown> & { at: number; layers?: Record<string, boolean> }) => {
      const { caption: _caption, ...rest } = k;
      return { ...rest, at: k.at - from, layers: { ...(k.layers ?? {}), names: false } };
    });
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ...film, scenarioFile: "scenarios/free-return.json", timeline: { ...film.timeline, durationS: to - from, keyframes } }) });
  });
}

async function main(): Promise<void> {
  const wanted = process.argv.slice(2);
  const run = wanted.length ? shots.filter(s => wanted.includes(s.name)) : shots;
  if (run.length === 0) throw new Error(`No such shot. Shots: ${shots.map(s => s.name).join(", ")}`);
  mkdirSync(OUT, { recursive: true });

  const browser: Browser = await chromium.launch({ headless: false, args: [`--window-size=${W},${H + 120}`, "--force-device-scale-factor=1", "--hide-scrollbars", "--autoplay-policy=no-user-gesture-required"] });
  // 3D shots: 1920×1080 at 1×. Panel shots: 1280×720 at 1.5×, the same 1920×1080 frames with the
  // interface half as large again, so the two kinds of shot read as one film.
  const studio = async (width: number, height: number, scale: number) => {
    const context: BrowserContext = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, permissions: ["clipboard-read", "clipboard-write"] });
    await context.addInitScript(CURSOR_SCRIPT);
    await routeScenarios(context);
    const page = await context.newPage();
    page.on("dialog", d => d.accept());
    return { page, mouse: new Mouse(page), recorder: new Recorder(page) };
  };
  const wide = await studio(W, H, 1);
  const panel = await studio(1280, 720, 1.5);
  panel.mouse.x = 640; panel.mouse.y = 360;
  const clips: string[] = [];
  try {
    for (const shot of run) {
      const { page, mouse, recorder: shotRecorder } = shot.ui ? panel : wide;
      recorder = shotRecorder;
      await page.bringToFront();
      console.log(`${shot.name}: setup`);
      await shot.setup(page, mouse);
      if (SETUP_ONLY) { await page.screenshot({ path: join(OUT, `${shot.name}-setup.png`) }); continue; }
      await recorder.start(shot.name);
      await shot.action(page, mouse);
      clips.push(await recorder.stop(shot.name));
    }
  } finally {
    await browser.close();
  }
  if (SETUP_ONLY) return;
  // The cut list: written once with every shot's default slot, then yours to edit. The reel is
  // assembled from it and the raw clips (node tools/demo-reel/assemble.ts to re-cut only).
  const edit = join(OUT, "edit.json");
  if (!existsSync(edit)) {
    writeFileSync(edit, JSON.stringify({ fade: 0.3, target: 60, shots: shots.map(shot => ({ clip: shot.name, in: 0, out: null, seconds: shot.seconds })) }, null, 2) + "\n");
    console.log(`wrote ${edit}`);
  }
  if (shots.every(shot => existsSync(join(OUT, "raw", `${shot.name}.mp4`)))) assemble(OUT, edit);
  else console.log(`Recorded. Still to record: ${shots.filter(shot => !existsSync(join(OUT, "raw", `${shot.name}.mp4`))).map(shot => shot.name).join(", ")}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
