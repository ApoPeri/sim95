// Small windows that go on imaging as the clock runs, several at once.
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { ecefToLocal, localFrame } from "../../core/imaging/geometry.ts";
import { neiSceneFromMission, neiToRgba } from "../../core/imaging/nei.ts";
import { meanStretch, opticalStretch, type OpticalStretch, opticalToRgba } from "../../core/imaging/optical.ts";
import { sarToRgba } from "../../core/imaging/sar.ts";
import type { ClassicContext } from "../classic-context.ts";
import { errorText } from "../dom.ts";
import { ImagingClient } from "./imaging-client.ts";
import { missingTiles } from "./map-source.ts";
import { BORESIGHT, cameraAt, framedCells, frameOf, NoPicture, type Place, placeOf, sceneOf, sceneSizeM, type Shot, viewOf, spaceOf } from "./shot.ts";

export const MAX_LIVE_VIEWS = 6;
/** Picture sizes, px: they follow the window's, between these. */
const LEAST_PX = 128, MOST_PX = 288;
/** Shortest time between a view's frames. */
const FRAME_MS = 60;
/** Map tiles a live frame may need. */
const FRAME_TILES = 4;
/**
 * New map tiles for all live views: so many at once, then so many a second. A view that sweeps
 * the ground faster than that skips ahead between frames. With nobody at the controls for a
 * while no more are asked for: the tiles are a free public service.
 */
const TILE_BURST = 60, TILES_PER_S = 3, IDLE_MS = 10 * 60_000;
/** Frames whose display stretch is averaged, so the brightness does not flicker. */
const STRETCH_FRAMES = 6;
/** A moving view's ground patterns are fixed to the ground about here until it is this far away. */
const ORIGIN_REACH_M = 100_000;

interface Picture { readonly rgba: Uint8ClampedArray; readonly width: number; readonly height: number; readonly caption: string; /** Shows OpenStreetMap's data. */ readonly mapped?: boolean }

export interface LiveViewHooks {
  /** Opens the imaging window on this shot. */
  readonly open: (view: LiveView) => void;
  /** True while the imaging window is rendering: the live views wait. */
  readonly busy: () => boolean;
}

export interface LiveView { readonly shot: Shot; /** The window's fields as they were. */ readonly fields: Readonly<Record<string, string | boolean>> }

interface Running extends LiveView {
  readonly lane: number;
  readonly node: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly caption: HTMLElement;
  readonly credit: HTMLElement;
  working: boolean;
  /** What the picture shows: rendered again when any of it changes. */
  seen: string;
  startedMs: number;
  frames: number;
  stretches: OpticalStretch[];
  origin: { readonly place: Place; readonly frame: ReturnType<typeof localFrame> } | null;
}

export class LiveViews {
  private readonly views: Running[] = [];
  private readonly client = new ImagingClient(Math.max(1, Math.min(3, (globalThis.navigator?.hardwareConcurrency ?? 4) - 2)));
  private readonly context: ClassicContext;
  private readonly hooks: LiveViewHooks;
  private timer = 0;
  private revision = 0;
  private tiles = { left: TILE_BURST, atMs: performance.now() };
  private touchedMs = performance.now();

  constructor(context: ClassicContext, hooks: LiveViewHooks) {
    this.context = context;
    this.hooks = hooks;
    const options = { signal: context.signal, capture: true, passive: true };
    for (const event of ["pointerdown", "pointermove", "keydown", "wheel"]) window.addEventListener(event, () => { this.touchedMs = performance.now(); }, options);
    window.addEventListener("resize", () => { for (const view of this.views) this.settle(view.node); }, { signal: context.signal });
    context.subscribe(event => { if (event === "mission") { this.revision += 1; this.prune(); } });
    context.signal.addEventListener("abort", () => { for (const view of [...this.views]) this.close(view); this.client.stop(); }, { once: true });
  }

  add(view: LiveView, from?: DOMRect): void {
    if (this.views.length >= MAX_LIVE_VIEWS) throw new Error(`At most ${MAX_LIVE_VIEWS} live views: close one first.`);
    const { shot } = view, title = `${shot.satelliteName}: ${shot.targetName}`;
    const node = document.createElement("section");
    node.className = "live-view";
    node.setAttribute("aria-label", title);
    const part = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] => {
      const item = document.createElement(tag);
      item.className = className;
      node.append(item);
      return item;
    };
    const canvas = part("canvas", "live-view-picture"), words = part("div", "live-view-words"), credit = part("div", "live-view-credit"), buttons = part("div", "live-view-buttons");
    const name = document.createElement("div"), caption = document.createElement("div");
    name.textContent = title;
    caption.className = "live-view-caption";
    words.append(name, caption);
    credit.textContent = "© OpenStreetMap";
    credit.hidden = true;
    const button = (label: string, sign: string, className: string, action: () => void): void => {
      const item = document.createElement("button");
      item.type = "button"; item.className = className; item.title = label; item.textContent = sign; item.setAttribute("aria-label", label);
      item.addEventListener("click", action);
      buttons.append(item);
    };
    // Lanes share the workers: a new view takes the first one free.
    const lane = Array.from({ length: MAX_LIVE_VIEWS }, (_, k) => k).find(k => !this.views.some(other => other.lane === k))!;
    const running: Running = { ...view, lane, node, canvas, caption, credit, working: false, seen: "", startedMs: 0, frames: 0, stretches: [], origin: null };
    button("Restore", "❐", "live-view-restore", () => { this.close(running); this.hooks.open(view); });
    button("Close", "×", "live-view-close", () => this.close(running));
    document.body.append(node);
    this.place(node, lane);
    this.draggable(node);
    this.views.push(running);
    if (from && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const to = node.getBoundingClientRect();
      node.animate([{ transformOrigin: "0 0", transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`, opacity: 0.4 }, { transformOrigin: "0 0", transform: "none", opacity: 1 }], { duration: 180, easing: "steps(6)" });
    }
    if (!this.timer) this.timer = window.setInterval(() => this.tick(), 30);
  }

  /** The views stay above the clock's bar. */
  private floor(): number { return document.querySelector(".time-controls")?.getBoundingClientRect().top || window.innerHeight; }
  /** Keeps a view on the screen and off the bar, however it is moved or sized. */
  private settle(node: HTMLElement, left = node.offsetLeft, top = node.offsetTop): void {
    const floor = this.floor();
    const y = Math.max(0, Math.min(floor - Math.min(node.offsetHeight, floor), top));
    node.style.left = `${Math.min(window.innerWidth - 40, Math.max(40 - node.offsetWidth, left))}px`;
    node.style.top = `${y}px`;
    node.style.maxHeight = `${floor - y}px`;
  }

  /** Rows along the bottom of the 3D view, from the left. */
  private place(node: HTMLElement, lane: number): void {
    const area = (document.querySelector(".orbit-canvas") ?? document.body).getBoundingClientRect(), gap = 6;
    const width = node.offsetWidth + gap, height = node.offsetHeight + gap, across = Math.max(1, Math.floor((area.width - gap) / width));
    node.style.left = `${Math.max(0, area.left + gap + (lane % across) * width)}px`;
    node.style.top = `${Math.max(0, this.floor() - height * (1 + Math.floor(lane / across)))}px`;
    this.settle(node);
  }

  private draggable(node: HTMLElement): void {
    let grip: { x: number; y: number } | null = null;
    const front = (): void => { for (const view of this.views) view.node.style.zIndex = view.node === node ? "901" : "900"; };
    node.addEventListener("pointerdown", event => {
      front();
      if (event.button !== 0 || (event.target as Element).closest("button")) return;
      const at = node.getBoundingClientRect();
      // The corner sizes the view.
      if (event.clientX > at.right - 16 && event.clientY > at.bottom - 16) return;
      grip = { x: event.clientX - at.left, y: event.clientY - at.top };
      node.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    node.addEventListener("pointermove", event => {
      if (!grip) return;
      this.settle(node, event.clientX - grip.x, event.clientY - grip.y);
    });
    for (const event of ["pointerup", "pointercancel"]) node.addEventListener(event, () => { grip = null; });
  }

  private close(view: Running): void {
    const at = this.views.indexOf(view);
    if (at < 0) return;
    this.views.splice(at, 1);
    view.node.remove();
    if (this.views.length > 0) return;
    clearInterval(this.timer);
    this.timer = 0;
  }

  /** Closes the views of satellites and targets that are gone. */
  private prune(): void {
    const { satellites, stations } = this.context.getMission(), has = (items: readonly { id: string }[], id: string) => items.some(item => item.id === id);
    for (const view of [...this.views]) {
      const { mode, satelliteId, targetId } = view.shot;
      if (!has(satellites, satelliteId) || !targetId.startsWith("imaging:") && !has(mode === "nei" ? satellites : stations, targetId)) this.close(view);
    }
  }

  private tick(): void {
    if (document.hidden || this.hooks.busy()) return;
    const now = performance.now(), timeUnixS = this.context.getTimeUnixS();
    for (const view of this.views) {
      if (view.working || now - view.startedMs < FRAME_MS) continue;
      const cells = Math.round(Math.min(MOST_PX, Math.max(LEAST_PX, Math.min(view.canvas.clientWidth, view.canvas.clientHeight))) / 32) * 32;
      const seen = `${timeUnixS}|${this.revision}|${cells}`;
      if (seen === view.seen) continue;
      view.working = true;
      view.startedMs = now;
      void this.frame(view, timeUnixS, cells).then(picture => {
        // No tiles to spare yet: try again shortly.
        if (!picture) { view.startedMs = performance.now() + 250; return; }
        view.seen = seen;
        view.frames += 1;
        this.show(view, picture);
      }, error => {
        if (this.context.signal.aborted) return;
        view.seen = seen;
        // Wait a little before trying again what failed for another reason than the geometry.
        if (!(error instanceof NoPicture)) view.startedMs = performance.now() + 3000;
        view.canvas.getContext("2d")?.clearRect(0, 0, view.canvas.width, view.canvas.height);
        view.credit.hidden = true;
        view.caption.textContent = error instanceof NoPicture ? error.brief : errorText(error);
      }).finally(() => { view.working = false; });
    }
  }

  private show(view: Running, { rgba, width, height, caption, mapped }: Picture): void {
    const { canvas } = view;
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    canvas.dataset.frames = String(view.frames);
    if (view.caption.textContent !== caption) view.caption.textContent = caption;
    view.credit.hidden = !mapped;
  }

  /** Whether `count` new tiles may be fetched now. */
  private spend(count: number): boolean {
    const now = performance.now();
    this.tiles = { left: Math.min(TILE_BURST, this.tiles.left + (now - this.tiles.atMs) / 1000 * TILES_PER_S), atMs: now };
    if (count === 0) return true;
    if (now - this.touchedMs > IDLE_MS || this.tiles.left < count) return false;
    this.tiles.left -= count;
    return true;
  }

  private async frame(view: Running, timeUnixS: number, cells: number): Promise<Picture | null> {
    const { shot, lane } = view, mission = this.context.getMission(), { signal } = this.context;
    if (shot.nei) {
      const { model, settings } = shot.nei;
      const image = await this.client.liveNei(lane, { scene: neiSceneFromMission(mission, shot.satelliteId, shot.targetId, timeUnixS), model, ...settings, noiseSeed: settings.seed + view.frames });
      return { ...neiToRgba(image, 2), caption: image.geometry.sunlit ? "" : "In Earth shadow" };
    }
    const space = spaceOf(mission, shot, timeUnixS);
    if (space) return { rgba: await this.client.liveSpace(space, cells), width: cells, height: cells, caption: "" };
    const mapped = shot.ground.kind === "map";
    const place = placeOf(mission, shot, timeUnixS), sizeM = sceneSizeM(shot, place), looking = viewOf(mission, shot, place, timeUnixS, shot.optical?.sun);
    const framed = shot.optical ? frameOf(shot.optical, [looking], sizeM) : undefined, sideM = framed?.sideM ?? sizeM;
    if (mapped && !this.spend(missingTiles(place.position, sideM, FRAME_TILES))) return null;
    const base = { sizeM: sideM, mostCells: framed ? framedCells(cells, sideM, sizeM) : cells, mostTiles: FRAME_TILES, signal };
    if (shot.sar) {
      const { source } = await sceneOf(shot.ground, place, { ...base, cellM: 1.6 });
      const { receiverIds, systems, options, minDb, maxDb } = shot.sar;
      const image = await this.client.liveSar(lane, source, { mission, transmitterId: shot.satelliteId, receiverIds, timeUnixS, systems, options });
      return { rgba: sarToRgba(image.sigma0, image.width, image.height, minDb, maxDb), width: image.width, height: image.height, caption: "", mapped };
    }
    const { stretch } = shot.optical!, settings = cameraAt(shot.optical!, looking.sensorLocalM);
    let anchorM: [number, number] = [0, 0];
    if (shot.targetId.startsWith(BORESIGHT)) {
      const reach = view.origin && ecefToLocal(view.origin.frame, geodeticToEcef(place.position));
      if (reach && Math.hypot(...reach) < ORIGIN_REACH_M) anchorM = [reach[0], reach[1]];
      else view.origin = { place, frame: localFrame(place.position) };
    }
    const { source } = await sceneOf(shot.ground, place, { ...base, cellM: 0.8, motion: { timeS: timeUnixS, anchorM } });
    const image = await this.client.liveOptical(lane, source, { ...looking, ...settings, seed: source.seed, noiseSeed: source.seed + view.frames, maxPixels: cells, ...(framed ? { frame: framed.frame } : {}) });
    view.stretches = [...view.stretches.slice(1 - STRETCH_FRAMES), opticalStretch(image)];
    return { rgba: opticalToRgba(image, stretch ? meanStretch(view.stretches) : "linear"), width: image.width, height: image.height, caption: image.lighting === "day" || image.lighting === "low sun" ? "" : image.lighting[0]!.toUpperCase() + image.lighting.slice(1), mapped };
  }
}
