// Films the simulator one frame at a time. The page's clock (requestAnimationFrame and
// performance.now) is stepped 1/60 s per frame, so motion is perfectly even however long a frame
// takes to draw. The mouse is real input following human-like paths; the pointer itself and the
// camera moves are recorded as data and drawn later by compose.ts, so both can be tuned
// without filming again.
import { chromium, type Browser, type CDPSession, type Page } from "@playwright/test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canalWatch, type ReelOptions } from "./scenario.ts";

export const FPS = 60, VIEW = { width: 1280, height: 720 }, SCALE = 2;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const PAGE_SCRIPT = `(() => {
  try { localStorage.setItem("sim95.frames", "simplified"); localStorage.setItem("sim95.detailLevel", "advanced"); localStorage.setItem("sim95.embedSimulatorUrl", "https://sim.example.com/"); } catch {}
  try { navigator.clipboard.writeText = async () => {}; } catch {} // never touch the real clipboard
  const now = performance.now.bind(performance), raf = window.requestAnimationFrame.bind(window);
  let offset = 0, film = false, at = 0, id = 1, queue = new Map();
  performance.now = () => film ? at : now() + offset;
  window.requestAnimationFrame = f => { queue.set(++id, f); return id; };
  window.cancelAnimationFrame = k => { queue.delete(k); };
  const flush = () => { const run = queue; queue = new Map(); for (const f of run.values()) { try { f(performance.now()); } catch (e) { console.error(e); } } };
  const pump = () => { if (!film) flush(); raf(pump); }; raf(pump);
  window.__film = on => { if (on === film) return; if (on) at = performance.now(); else offset = at - now(); film = on; };
  window.__tick = (ms, x, y) => { at += ms; flush(); const e = document.elementFromPoint(x, y); if (!e) return "default";
    if (e.closest(".reel-menu")) return "default"; const c = getComputedStyle(e).cursor; return c === "auto" && e.matches("input:not([type=checkbox]):not([type=range]):not([type=color]),textarea") ? "text" : c; };
  // Browsers draw a select's list outside the page, so no capture shows it: this draws the same list in the page.
  window.__menu = select => { const r = select.getBoundingClientRect(), s = getComputedStyle(select), m = document.createElement("div"); m.className = "reel-menu"; m.popover = "manual";
    Object.assign(m.style, { position: "fixed", inset: "auto", margin: 0, padding: 0, left: r.left + "px", minWidth: r.width - 2 + "px", background: "#fff", color: "#000", border: "1px solid #000", font: s.font, maxHeight: "260px", overflow: "hidden" });
    for (const o of select.options) { if (o.hidden) continue; const d = document.createElement("div"); d.textContent = o.textContent; d.dataset.value = o.value; Object.assign(d.style, { padding: "2px 5px", whiteSpace: "nowrap", lineHeight: "15px" });
      const on = () => { for (const x of m.children) { x.style.background = ""; x.style.color = ""; } d.style.background = "#000080"; d.style.color = "#fff"; }; d.addEventListener("pointerenter", on); m.append(d); if (o.selected) on(); }
    (select.closest("dialog") ?? document.body).append(m); m.showPopover(); const chosen = m.children[select.selectedIndex]; if (chosen) m.scrollTop = chosen.offsetTop - 120; const h = m.offsetHeight; m.style.top = (r.bottom + h > innerHeight ? Math.max(2, r.top - h) : r.bottom) + "px"; };
  window.__pick = (select, value) => { document.querySelector(".reel-menu")?.remove(); select.value = value; select.dispatchEvent(new Event("input", { bubbles: true })); select.dispatchEvent(new Event("change", { bubbles: true })); };
})();`;

/** Per frame: pointer position, pressed, pointer shape. */
export type Row = [number, number, 0 | 1, string];
export interface Move { frame: number; x: number; y: number; zoom: number; frames: number }
export interface Take { frames: number; rows: Row[]; camera: Move[]; marks: Record<string, number>; view: { width: number; height: number }; pointer?: boolean }
type Target = string | { x: number; y: number };
interface Box { x: number; y: number; width: number; height: number }

function random(seed: number): () => number { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const minimumJerk = (t: number) => t * t * t * (10 - 15 * t + 6 * t * t);

export class Stage {
  readonly page: Page;
  x = 900; y = 560;
  private down = false;
  /** While set, says where the held thing is on screen. */
  grip: (() => Promise<[number, number] | null>) | null = null;
  private held: [number, number] | null = null;
  private filming = false;
  private cdp!: CDPSession;
  private take: Take = { frames: 0, rows: [], camera: [], marks: {}, view: VIEW };
  private dir = "";
  private writes: Promise<void>[] = [];
  private readonly rand: () => number;
  constructor(page: Page, seed: number, view = VIEW) { this.page = page; this.take.view = view; this.rand = random(seed); }

  // --- Setup (not filmed) ---
  async open(options: ReelOptions): Promise<void> {
    await this.page.route(u => u.pathname === "/scenarios/reel.json", r => r.fulfill({ json: canalWatch(options) }));
    await this.page.goto(`${process.env.BASE ?? "http://127.0.0.1:4190"}/?scenario=/scenarios/reel.json`);
    await this.page.waitForFunction(() => /Canal watch/.test(document.title));
    await sleep(2500);
  }
  action(name: string): Promise<void> { return this.page.evaluate(a => (document.querySelector(`[data-action="${a}"]`) as HTMLElement).click(), name); }
  async layer(id: string, on: boolean): Promise<void> { await this.page.evaluate(([i, o]) => { const b = document.getElementById(i as string) as HTMLInputElement; if (b.checked !== o) b.click(); }, [id, on] as const); }
  /** Widens (positive) the right panel by dragging its edge. */
  async widen(px: number): Promise<void> { const r = (await this.page.locator("#right-resizer").boundingBox())!; await this.page.mouse.move(r.x + 2, 350); await this.page.mouse.down(); await this.page.mouse.move(r.x + 2 - px, 350, { steps: 8 }); await this.page.mouse.up(); }
  async rendered(): Promise<void> { await sleep(700); await this.page.waitForFunction(() => !(document.getElementById("btn-img-render") as HTMLButtonElement).disabled, undefined, { timeout: 45_000, polling: 100 }); await sleep(150); }

  // --- Filming ---
  async roll(dir: string, start: { x: number; y: number }): Promise<void> {
    this.dir = dir; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    this.x = start.x; this.y = start.y; await this.page.mouse.move(this.x, this.y);
    this.cdp = await this.page.context().newCDPSession(this.page);
    await this.clocks(true);
    this.filming = true;
  }
  async cut(): Promise<Take> {
    await Promise.all(this.writes);
    await this.clocks(false);
    this.filming = false;
    writeFileSync(join(this.dir, "take.json"), JSON.stringify(this.take));
    return this.take;
  }
  /** Hands every clock to the film, or back: an embedded simulator is a frame with a clock of its own. */
  private async clocks(film: boolean): Promise<void> { await Promise.all(this.page.frames().map(f => f.evaluate(on => (window as any).__film(on), film).catch(() => {}))); }
  /** A web page rather than the simulator. Scrolls through once so its embeds have loaded. */
  async browse(path: string, ready: string): Promise<void> {
    await this.page.goto(`${process.env.BASE ?? "http://127.0.0.1:4190"}${path}`);
    await this.page.locator(ready).first().scrollIntoViewIfNeeded(); await sleep(5000);
  }
  /** Puts an element's top `margin` pixels below the window's (not filmed). */
  async scrollTo(selector: string, margin = 40): Promise<void> { await this.page.evaluate(([q, m]) => { const e = document.querySelector(q as string)!; window.scrollTo(0, e.getBoundingClientRect().top + scrollY - (m as number)); }, [selector, margin] as const); await sleep(1500); }
  /** Scrolls (filmed) until an element's top is `margin` pixels below the window's. */
  async scrollUntil(selector: string, margin: number, seconds: number): Promise<void> { await this.scroll((await this.box(selector)).y - margin, seconds); }
  hidePointer(): void { this.take.pointer = false; }
  mark(name: string): void { this.take.marks[name] = this.take.frames; }
  private async frame(): Promise<void> {
    if (!this.filming) return;
    const shape = await this.page.evaluate(([ms, x, y]) => (window as any).__tick(ms, x, y), [1000 / FPS, this.x, this.y]);
    await Promise.all(this.page.frames().slice(1).map(async f => { const e = await f.frameElement().catch(() => null), b = await e?.boundingBox(); if (b && b.y < this.take.view.height && b.y + b.height > 0) await f.evaluate(ms => (window as any).__tick(ms, -1, -1), 1000 / FPS).catch(() => {}); }));
    const { data } = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 94, optimizeForSpeed: true });
    writeFileSync(join(this.dir, `${String(this.take.frames).padStart(5, "0")}.jpg`), Buffer.from(data, "base64"));
    // A knob keeps to its own path, which the mouse only leads: the pointer is drawn on the knob.
    if (this.grip) this.held = await this.grip() ?? this.held;
    const [x, y] = this.held ?? [this.x, this.y];
    this.take.rows.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100, this.down ? 1 : 0, shape as string]);
    this.take.frames += 1;
  }
  async hold(seconds: number): Promise<void> { for (let i = Math.round(seconds * FPS); i > 0; i -= 1) await this.frame(); }
  /** Holds until something in the page is true, at least `least` seconds of film. */
  async until(test: string, least = 0.2, most = 20): Promise<void> {
    await this.hold(least);
    for (let i = 0; i < most * FPS; i += 1) { if (await this.page.evaluate(test)) return; await this.frame(); }
    throw new Error(`Still waiting: ${test}`);
  }
  /** Moves the film camera (drawn by compose.ts) to frame a point or element, from now, over `seconds`. */
  async camera(zoom: number, on: Target = { x: this.take.view.width / 2, y: this.take.view.height / 2 }, seconds = 1.4): Promise<void> {
    const b = typeof on === "string" ? await this.box(on) : { ...on, width: 0, height: 0 };
    this.take.camera.push({ frame: this.take.frames, x: b.x + b.width / 2, y: b.y + b.height / 2, zoom, frames: Math.round(seconds * FPS) });
  }
  async box(selector: string): Promise<Box> { const b = await this.page.locator(selector).first().boundingBox(); if (!b) throw new Error(`Not on screen: ${selector}`); return b; }
  private async spot(target: Target): Promise<{ x: number; y: number; size: number }> {
    if (typeof target !== "string") return { ...target, size: 30 };
    const b = await this.box(target), jitter = () => (this.rand() + this.rand() - 1) * 0.22;
    return { x: b.x + b.width * (0.5 + jitter()), y: b.y + b.height * (0.52 + jitter()), size: Math.min(b.width, b.height) };
  }
  /** One reach: Fitts's-law time, a slightly bowed path, a fast start and long settle, and a small correction at the end of long reaches. */
  async move(target: Target, pace = 1): Promise<void> {
    const to = await this.spot(target), distance = Math.hypot(to.x - this.x, to.y - this.y);
    if (distance < 1) return;
    const far = distance > 160, miss = far ? 3 + this.rand() * 5 : 0, ux = (to.x - this.x) / distance, uy = (to.y - this.y) / distance;
    await this.sweep(to.x + ux * miss * (this.rand() < 0.6 ? 1 : -1) - uy * miss * 0.4, to.y + uy * miss * 0.6 + ux * miss * 0.4, (0.2 + 0.115 * Math.log2(distance / Math.max(12, to.size) + 1)) * pace * (0.94 + this.rand() * 0.14));
    if (far) { await this.hold(0.03); await this.sweep(to.x, to.y, 0.17); }
  }
  /** A straight-ish sweep to a point in a given time; also used with the button held. */
  async sweep(x: number, y: number, seconds: number, bow = 0.05): Promise<void> {
    const sx = this.x, sy = this.y, dx = x - sx, dy = y - sy, side = (this.rand() < 0.5 ? -1 : 1) * bow * (0.5 + this.rand()), n = Math.max(3, Math.round(seconds * FPS)), phase = this.rand() * 6;
    for (let i = 1; i <= n; i += 1) {
      const t = i / n, k = minimumJerk(t ** 0.86), arc = Math.sin(Math.PI * k) * side, shake = Math.sin(Math.PI * t) * 0.35;
      this.x = sx + dx * k - dy * arc + Math.sin(i * 0.9 + phase) * shake; this.y = sy + dy * k + dx * arc + Math.cos(i * 0.7 + phase) * shake;
      await this.page.mouse.move(this.x, this.y); await this.frame();
    }
    this.x = x; this.y = y;
  }
  async press(button: "left" | "right" = "left"): Promise<void> { this.down = true; await this.page.mouse.down({ button }); await this.hold(0.075 + this.rand() * 0.03); this.down = false; await this.page.mouse.up({ button }); await this.frame(); }
  async click(target: Target, pace = 1, button: "left" | "right" = "left"): Promise<void> { await this.move(target, pace); await this.hold(0.09 + this.rand() * 0.09); await this.press(button); await this.hold(0.12); }
  /** Selects a field's value and types over it at an uneven human rhythm. */
  async type(target: string, text: string): Promise<void> {
    await this.move(target); await this.hold(0.1); await this.press(); await this.hold(0.05); this.down = true; await this.page.mouse.down({ clickCount: 2 }); await this.hold(0.06); this.down = false; await this.page.mouse.up({ clickCount: 2 });
    await this.page.evaluate(s => (document.querySelector(s) as HTMLInputElement).select(), target);
    await this.hold(0.22);
    for (const c of text) { await this.page.keyboard.type(c); await this.hold(0.09 + this.rand() * 0.08); }
  }
  /** Opens a drop-down, runs down to an option and picks it. */
  async choose(select: string, label: string): Promise<void> {
    await this.move(select); await this.hold(0.1); this.down = true; await this.hold(0.08); this.down = false;
    await this.page.evaluate(s => (window as any).__menu(document.querySelector(s)), select); await this.hold(0.2);
    const item = `.reel-menu > div:text-is("${label}")`; await this.move(item, 1.1); await this.hold(0.14); this.down = true; await this.hold(0.08); this.down = false;
    const value = await this.page.locator(item).getAttribute("data-value");
    await this.page.evaluate(([s, v]) => (window as any).__pick(document.querySelector(s!), v), [select, value]); await this.hold(0.1);
  }
  /** Drags through points at an even, eased pace. */
  async drag(from: Target, to: { x: number; y: number }, seconds: number, bow = 0.04): Promise<void> {
    await this.move(from); await this.hold(0.08); this.down = true; await this.page.mouse.down(); await this.hold(0.05); await this.sweep(to.x, to.y, seconds, bow); await this.hold(0.06); this.down = false; await this.page.mouse.up(); await this.frame();
  }
  /** A trackpad scroll: quick start, long glide. `total` is in wheel pixels (negative zooms in). */
  async scroll(total: number, seconds: number): Promise<void> {
    const n = Math.round(seconds * FPS); let sent = 0;
    for (let i = 1; i <= n; i += 1) { const want = total * minimumJerk((i / n) ** 0.7); await this.page.mouse.wheel(0, want - sent); sent = want; await this.frame(); }
  }
}

export async function launch(): Promise<Browser> { return chromium.launch({ headless: true, channel: "chromium", args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", "--disable-smooth-scrolling"] }); }
export async function stage(browser: Browser, seed: number, view = VIEW): Promise<Stage> {
  const context = await browser.newContext({ viewport: view, deviceScaleFactor: SCALE * VIEW.width / view.width });
  await context.addInitScript(PAGE_SCRIPT);
  const page = await context.newPage(); page.setDefaultTimeout(20_000);
  page.on("dialog", d => d.accept()); page.on("pageerror", e => console.log("page error:", e.message));
  return new Stage(page, seed, view);
}
