// Small windows that go on imaging as the clock runs, several at once.
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { ecefToLocal, localFrame } from "../../core/imaging/geometry.ts";
import { tilePosition } from "../../core/imaging/ground-map.ts";
import { TINT } from "../../core/imaging/scene.ts";
import { TILE_CELLS, tileSideM } from "../../core/imaging/ground-tile.ts";
import { neiSceneFromMission, neiToRgba } from "../../core/imaging/nei.ts";
import { lightingRegime, meanStretch, type OpticalFrame, opticalStretch, type OpticalStretch, opticalToRgba } from "../../core/imaging/optical.ts";
import { type ThermalRange, thermalRange, thermalToRgba } from "../../core/imaging/thermal.ts";
import type { ClassicContext } from "../classic-context.ts";
import { errorText, format } from "../dom.ts";
import { GPU_LEAST_SUN_RAD, GPU_MOST_PX, GpuLive, type GpuPicture, type GpuViewState, newGpuViewState } from "./gpu-live.ts";
import { ImagingClient } from "./imaging-client.ts";
import { FEATURE_ZOOM, missingTiles, PHOTO_CREDIT, PHOTO_LEAST_ZOOM, PHOTO_MOST_ZOOM } from "./map-source.ts";
import { type Patch, patchSideM, RadarStrip } from "./radar-strip.ts";
import { Skim, type SkimTrack, type Stretch, WIDTHS_PER_S } from "./skim.ts";
import { drawOutline, outlined, type Sight, sightOf } from "./sight.ts";
import { BORESIGHT, cameraAt, enlargedNote, framedAcross, framedCells, frameOf, NoPicture, ownView, type Place, placeOf, radarView, sceneOf, sceneSizeM, type Shot, thermalAt, thermalCellM, viewOf, spaceOf, WIDEST_BUILT_M, WIDEST_PHOTO_M } from "./shot.ts";

export const MAX_LIVE_VIEWS = 6;
/** Picture sizes, px: they follow the window's, between these. */
const LEAST_PX = 128, MOST_PX = 288;
/** Workers for the live views: up to six, but four cores are left for the page, the chip's driver and all else; of a few cores, two. */
const liveWorkers = (cores: number): number => Math.max(1, Math.min(3, cores - 2), Math.min(6, cores - 4));
/** Shortest time between a view's frames. */
const FRAME_MS = 30;
/** Map tiles a live frame may need. */
const FRAME_TILES = 4;
/**
 * New map tiles for all live views: so many at once, then so many a second. A view that sweeps
 * the ground faster than that skips ahead between frames. With nobody at the controls for a
 * while no more are asked for: the tiles are a free public service.
 */
const MAP_BURST = 120, PHOTO_BURST = 60, TILES_PER_S = 3, IDLE_MS = 10 * 60_000;
/** Frames whose display stretch is averaged, so the brightness does not flicker. */
const STRETCH_FRAMES = 6;
/** A moving view's ground patterns are fixed to the ground about here until it is this far away. */
const ORIGIN_REACH_M = 100_000;
/** For testing: `?gpu-imagery=0` in the address, or this set to "off", leaves everything to the processor; 1 or "on" takes even a chip that is only software. */
const GPU_SETTING = "sim95.gpuImagery";
/** A picture still waiting for finer ground is drawn again this often, and one with no ground at all is left to the processor after so long. */
const GPU_WAIT_MS = 100, GPU_PATIENCE_MS = 4000;

/** A lost chip is tried again after this long, then twice as long each time up to the most, which is also how long one that is too slow is left alone. */
const GPU_RETRY_MS = 2000, GPU_LONGEST_RETRY_MS = 5 * 60_000;
/** How long a view waits for the chip to get ready before the processor starts on it. */
const GPU_START_MS = 1500;
/** Shortest time between two rounds of the chip's pictures: 60 a second, also on a quicker screen. */
const GPU_ROUND_MS = 13;
/**
 * A running clock can carry a boresight over the ground faster than anything is built, and then a
 * photo is all the chip has: one map tile a second, 256 cells wide. Where such a cell would be more
 * than this many pixels wide the view skims instead (skim.ts), over photos whose cells are no wider
 * than the last of these: a coarse one covers a whole stretch.
 */
const GPU_BLUR_PX = 3, PHOTO_CELLS = 256, SKIM_CELL_PX = 2.2;
/** A view that skims goes on until it would be this many times slower than one that starts to: the clock's rate as measured is never quite steady. */
const SKIM_SLACK = 1.25;
/** After dark a moving view must take this long to cross its own width, s. */
const DARK_LASTS_S = 3;
/** A view that changed this lately may be drawn smaller by a slow chip. */
const LIVELY_MS = 500;
/** Ground cells of a radar strip across one of a still: it has more time. */
const STRIP_FINER = 1.5;
/** How long stills do for a radar view whose strip could not be imaged, ms. */
const STRIP_REST_MS = 3000;
/** How often the ground a skimming view goes to next is looked after, ms. */
const AHEAD_MS = 50;

function gpuSetting(): "off" | "auto" | "any" {
  try {
    const asked = new URLSearchParams(location.search).get("gpu-imagery") ?? localStorage.getItem(GPU_SETTING);
    return asked === "0" || asked === "off" ? "off" : asked === "1" || asked === "on" ? "any" : "auto";
  } catch { return "auto"; }
}

/** What a view says of its light: nothing by day. */
function lightOf(sunElevationRad: number): string {
  const regime = lightingRegime(sunElevationRad);
  return regime === "day" || regime === "low sun" ? "" : regime[0]!.toUpperCase() + regime.slice(1);
}

/** Says so when a picture is less than the sensor sees. */
function partOf({ widthM, viewM }: Place, shownM: number, framed: boolean): string {
  const whole = (framed ? viewM?.widthM : widthM) ?? 0;
  return whole > shownM * 1.02 ? `Middle ${format(shownM / 1000, 0)} of ${format(whole / 1000, 0)} km` : "";
}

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
  /** The same for the infrared: the scales of the last frames. */
  ranges: ThermalRange[];
  /** The graphics chip's side of the view, whether its latest picture can still get better, and since when it has had no ground. */
  gpu: GpuViewState;
  /** The clock and scenario the chip last drew, and when they last changed. */
  drew: string;
  changedMs: number;
  settling: boolean;
  bareMs: number | null;
  origin: { readonly place: Place; readonly frame: ReturnType<typeof localFrame> } | null;
  /** While the clock runs too fast for the view to follow. */
  skim: { readonly by: Skim; since: number; aheadMs: number; /** Its ground is there. */ ready: Stretch | null } | null;
  /** The same for a radar view, and until when stills are to do instead. */
  strip: { readonly by: RadarStrip; readonly revision: number } | null;
  stripFromMs: number;
}

/** The ground a view has at a time, and how the chip is to draw it. */
interface Look { readonly place: Place; readonly sizeM: number; readonly frame: OpticalFrame | undefined; readonly looking: ReturnType<typeof viewOf>; readonly timeS: number; readonly skim?: GpuPicture["skim"] }

export class LiveViews {
  private readonly views: Running[] = [];
  private readonly client = new ImagingClient(liveWorkers(globalThis.navigator?.hardwareConcurrency ?? 4));
  private readonly context: ClassicContext;
  private readonly hooks: LiveViewHooks;
  private timer = 0;
  private revision = 0;
  /** Two services, each with an allowance of its own. */
  private readonly tiles = { map: { most: MAP_BURST, left: MAP_BURST, atMs: performance.now() }, photos: { most: PHOTO_BURST, left: PHOTO_BURST, atMs: performance.now() }, hills: { most: PHOTO_BURST, left: PHOTO_BURST, atMs: performance.now() } };
  private touchedMs = performance.now();
  /** Null until it is first wanted, and while it cannot be had: not before `gpuFromMs`. */
  private gpu: GpuLive | null = null;
  private readonly gpuSetting = gpuSetting();
  private gpuFromMs = 0;
  private gpuStartedMs = 0;
  private gpuRoundMs = 0;
  private gpuLosses = 0;
  /** The view whose turn it is, when the chip cannot draw all at once. */
  private gpuTurn = 0;
  /** Seconds of the clock in one of ours, and when that was last looked at. */
  private clockRate = 0;
  private clockSeen = { timeUnixS: 0, atMs: -Infinity };
  private gpuFrame = 0;

  constructor(context: ClassicContext, hooks: LiveViewHooks) {
    this.context = context;
    this.hooks = hooks;
    const options = { signal: context.signal, capture: true, passive: true };
    for (const event of ["pointerdown", "pointermove", "keydown", "wheel"]) window.addEventListener(event, () => { this.touchedMs = performance.now(); }, options);
    window.addEventListener("resize", () => { for (const view of this.views) this.settle(view.node); }, { signal: context.signal });
    context.subscribe(event => { if (event === "mission") { this.revision += 1; this.prune(); } });
    context.signal.addEventListener("abort", () => { for (const view of [...this.views]) this.close(view); this.client.stop(); this.gpu?.stop(); }, { once: true });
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
    const canvas = part("canvas", "live-view-picture"), words = part("div", "live-view-words"), credit = part("details", "live-view-credit"), buttons = part("div", "live-view-buttons");
    const name = document.createElement("div"), caption = document.createElement("div");
    name.textContent = title;
    caption.className = "live-view-caption";
    words.append(name, caption);
    const info = document.createElement("summary");
    info.textContent = "ⓘ"; info.title = "Credits"; info.setAttribute("aria-label", "Credits");
    credit.append(info, "© OpenStreetMap");
    credit.hidden = true;
    const button = (label: string, sign: string, className: string, action: () => void): void => {
      const item = document.createElement("button");
      item.type = "button"; item.className = className; item.title = label; item.textContent = sign; item.setAttribute("aria-label", label);
      item.addEventListener("click", action);
      buttons.append(item);
    };
    // Lanes share the workers: a new view takes the first one free.
    const lane = Array.from({ length: MAX_LIVE_VIEWS }, (_, k) => k).find(k => !this.views.some(other => other.lane === k))!;
    const running: Running = { ...view, lane, node, canvas, caption, credit, working: false, seen: "", startedMs: 0, frames: 0, stretches: [], ranges: [], gpu: newGpuViewState(), drew: "", changedMs: 0, settling: false, bareMs: null, origin: null, skim: null, strip: null, stripFromMs: 0 };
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
    if (!this.gpuFrame) this.gpuFrame = requestAnimationFrame(() => this.screenTick());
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
      if (event.button !== 0 || (event.target as Element).closest("button, a, summary")) return;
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
    this.gpu?.forget(view.gpu);
    if (this.views.length > 0) return;
    clearInterval(this.timer);
    this.timer = 0;
    cancelAnimationFrame(this.gpuFrame);
    this.gpuFrame = 0;
  }

  /** Closes the views of satellites and targets that are gone. */
  private prune(): void {
    const { satellites, stations } = this.context.getMission(), has = (items: readonly { id: string }[], id: string) => items.some(item => item.id === id);
    for (const view of [...this.views]) {
      const { mode, satelliteId, targetId } = view.shot;
      if (!has(satellites, satelliteId) || !targetId.startsWith("imaging:") && !has(mode === "nei" ? satellites : stations, targetId)) this.close(view);
    }
  }

  /** Follows how fast the clock runs, in steps long enough to tell. */
  private watchClock(now: number, timeUnixS: number): void {
    const { clockSeen } = this, passedMs = now - clockSeen.atMs;
    if (passedMs < 200) return;
    const rate = passedMs < 1000 ? (timeUnixS - clockSeen.timeUnixS) / passedMs * 1000 : 0, change = rate - this.clockRate;
    // A frame more or less in so short a time is no change of the clock's.
    this.clockRate = Math.abs(change) < 0.15 * Math.abs(this.clockRate) ? this.clockRate + 0.25 * change : rate;
    this.clockSeen = { timeUnixS, atMs: now };
  }
  /** Whether the clock carries this view along too fast for a photo as sharp as its picture, or after dark, when no photo will do, for its ground to be built. */
  private blurs({ shot, canvas, skim }: Running, place: Place, sizeM: number, lamplit: boolean, timeUnixS: number): boolean {
    if (this.clockRate === 0 || !shot.targetId.startsWith(BORESIGHT)) return false;
    const a = geodeticToEcef(place.position), b = geodeticToEcef(placeOf(this.context.getMission(), shot, timeUnixS + 1).position);
    const speedMS = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * Math.abs(this.clockRate) * (skim ? SKIM_SLACK : 1), cellM = speedMS / PHOTO_CELLS;
    return lamplit ? speedMS * DARK_LASTS_S > sizeM : cellM > GPU_BLUR_PX * sizeM / Math.max(LEAST_PX, Math.min(canvas.clientWidth, canvas.clientHeight));
  }

  private tick(): void {
    if (document.hidden || this.hooks.busy()) return;
    const now = performance.now(), timeUnixS = this.context.getTimeUnixS();
    this.watchClock(now, timeUnixS);
    for (const view of this.views) {
      if (view.working || now - view.startedMs < FRAME_MS || this.stripTakes(view, timeUnixS) || this.gpuTakes(view, timeUnixS)) continue;
      const cells = this.cellsOf(view);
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
      }).finally(() => {
        view.working = false;
        view.bareMs = null;
        // Straight on to the next, rather than at the timer's next turn.
        window.setTimeout(() => this.tick(), Math.max(0, view.startedMs + FRAME_MS - performance.now()));
      });
    }
  }

  private show(view: Running, { rgba, width, height, caption, mapped }: Picture): void {
    const { canvas } = view;
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    canvas.dataset.frames = String(view.frames);
    canvas.dataset.drawn = "processor";
    if (view.caption.textContent !== caption) view.caption.textContent = caption;
    view.credit.hidden = !mapped;
    this.creditPhotos(view, false);
  }

  /** Whether `count` new tiles may be fetched now. */
  private spend(count: number, of: "map" | "photos" | "hills" = "map"): boolean {
    const now = performance.now(), purse = this.tiles[of];
    purse.left = Math.min(purse.most, purse.left + (now - purse.atMs) / 1000 * TILES_PER_S);
    purse.atMs = now;
    if (count === 0) return true;
    if (now - this.touchedMs > IDLE_MS || purse.left < count) return false;
    purse.left -= count;
    return true;
  }

  /** Where the ground's patterns are fixed for a view that moves over it: the centre's place from there, m. */
  private anchor(view: Running, place: Place): [number, number] {
    if (!view.shot.targetId.startsWith(BORESIGHT)) return [0, 0];
    const reach = view.origin && ecefToLocal(view.origin.frame, geodeticToEcef(place.position));
    if (reach && Math.hypot(...reach) < ORIGIN_REACH_M) return [reach[0], reach[1]];
    view.origin = { place, frame: localFrame(place.position) };
    return [0, 0];
  }

  /** The pixels across a processor's picture in the room it has. */
  private cellsOf({ canvas }: Running): number { return Math.round(Math.min(MOST_PX, Math.max(LEAST_PX, Math.min(canvas.clientWidth, canvas.clientHeight))) / 32) * 32; }

  /** Whether a radar view goes over the ground too fast for stills. */
  private stripTakes(view: Running, timeUnixS: number): boolean {
    const { shot } = view;
    if (!shot.sar || shot.ground.kind !== "map" || this.clockRate === 0 || !shot.targetId.startsWith(BORESIGHT) || performance.now() < view.stripFromMs) return false;
    try {
      const mission = this.context.getMission(), here = placeOf(mission, shot, timeUnixS), a = geodeticToEcef(here.position), b = geodeticToEcef(placeOf(mission, shot, timeUnixS + 1).position);
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * Math.abs(this.clockRate) * (view.strip ? SKIM_SLACK : 1) > WIDTHS_PER_S * sceneSizeM(shot, here)) return true;
    } catch { /* The other path says what is wrong. */ }
    view.strip = null;
    return false;
  }

  /** Images the ground around a stretch of a radar view's track. */
  private async patch(view: Running, { fromS, toS }: Stretch): Promise<Patch | null> {
    const { shot, lane } = view, mission = this.context.getMission(), timeS = (fromS + toS) / 2, place = placeOf(mission, shot, timeS), frame = localFrame(place.position), sizeM = sceneSizeM(shot, place), cellM = sizeM / this.cellsOf(view) / STRIP_FINER;
    const reach = (atS: number): [number, number] => { const [east, north] = ecefToLocal(frame, geodeticToEcef(placeOf(mission, shot, atS).position)); return [east, north]; };
    viewOf(mission, shot, place, timeS); // Says so if the radar cannot see it.
    const sideM = patchSideM([reach(fromS), reach(toS)], sizeM, cellM);
    if (!this.spend(missingTiles(place.position, sideM, FRAME_TILES))) return null;
    const { source } = await sceneOf({ ...shot.ground, tint: 0 }, place, { sizeM: sideM, cellM, mostCells: Infinity, mostTiles: FRAME_TILES, signal: this.context.signal }), { receiverIds, systems, options, minDb, maxDb } = shot.sar!;
    const { rgba, width, height, pixelM } = await this.client.liveSar(lane, source, { mission, transmitterId: shot.satelliteId, receiverIds, timeUnixS: timeS, systems, options: { ...options, pixelM: sizeM / this.cellsOf(view) / 2, maxPixels: Math.round(2 * sideM / cellM) } }, minDb, maxDb);
    const picture = new OffscreenCanvas(width, height);
    picture.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    return { picture, width, height, pixelM, reach };
  }

  /** Draws the radar views that slide over their strips. */
  private stripTick(now: number, timeUnixS: number): void {
    for (const view of this.views) {
      if (!view.shot.sar || !this.stripTakes(view, timeUnixS)) continue;
      const mission = this.context.getMission(), { shot, canvas } = view;
      if (view.strip?.revision !== this.revision) view.strip = { by: new RadarStrip(stretch => this.patch(view, stretch)), revision: this.revision };
      const { by } = view.strip, sizeM = sceneSizeM(shot, placeOf(mission, shot, timeUnixS));
      const shown = by.at(now, timeUnixS, this.clockRate, {
        sizeM,
        at: timeS => {
          try {
            const { position } = placeOf(mission, shot, timeS), { x, y } = tilePosition(position.latitudeRad, position.longitudeRad, FEATURE_ZOOM);
            return { x, y, tileM: tileSideM(position.latitudeRad, FEATURE_ZOOM) };
          } catch { return null; }
        },
      });
      // Out of the radar's sight, say: stills say why, and come back to this in a while.
      if (by.failed !== null) { view.strip = null; view.stripFromMs = now + STRIP_REST_MS; continue; }
      if (!shown || view.working) continue;
      const { patch, timeS, sinceMs: skimmed } = shown, [east, north] = patch.reach(timeS), side = Math.min(patch.width, Math.round(sizeM / patch.pixelM));
      const left = Math.round(patch.width / 2 + east / patch.pixelM - side / 2), top = Math.round(patch.height / 2 - north / patch.pixelM - side / 2);
      const seen = `strip|${skimmed}|${left}|${top}|${side}`;
      canvas.dataset.behindS = (timeUnixS - timeS).toFixed(3);
      if (seen === view.seen) continue;
      if (canvas.width !== side || canvas.height !== side) { canvas.width = side; canvas.height = side; }
      canvas.getContext("2d")?.drawImage(patch.picture, left, top, side, side, 0, 0, side, side);
      view.seen = seen;
      view.frames += 1;
      canvas.dataset.frames = String(view.frames);
      canvas.dataset.drawn = "strip";
      if (view.caption.textContent !== "Slowed") view.caption.textContent = "Slowed";
      view.credit.hidden = false;
      this.creditPhotos(view, false);
    }
  }

  /** The chip's renderer, made when first wanted. */
  private chip(): GpuLive | null {
    const now = performance.now();
    if (this.gpu && (this.gpu.lost || this.gpu.pace.hopeless)) {
      // Asleep, reset, or too busy: the processor takes over, and the chip gets another chance.
      this.dropChip(this.gpu.lost ? Math.min(GPU_LONGEST_RETRY_MS, GPU_RETRY_MS * 2 ** this.gpuLosses) : GPU_LONGEST_RETRY_MS);
      this.gpuLosses += 1;
    }
    if (!this.gpu && now >= this.gpuFromMs && this.gpuSetting !== "off" && !this.context.signal.aborted) {
      this.gpu = GpuLive.create(this.client, (count, of) => this.spend(count, of), this.context.signal, this.gpuSetting === "any");
      this.gpuStartedMs = now;
      if (!this.gpu) this.gpuFromMs = Infinity;
    }
    return this.gpu;
  }
  private dropChip(restMs: number): void {
    this.gpu?.stop();
    this.gpu = null;
    this.gpuFromMs = performance.now() + restMs;
    for (const view of this.views) { view.gpu = newGpuViewState(); view.settling = false; view.bareMs = null; }
  }
  /** Whether the chip can draw now. */
  private chipReady(): boolean {
    try { return this.chip()?.ready ?? false; } catch (error) {
      console.warn("Live views stay on the processor:", error);
      this.dropChip(Infinity);
      return false;
    }
  }
  /** The chip once it can draw, or null if it cannot. */
  async chipSoon(): Promise<GpuLive | null> {
    while (!this.chipReady()) {
      if (!this.gpu || performance.now() - this.gpuStartedMs > 10 * GPU_START_MS) return null;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return this.gpu;
  }

  /** The ground in view at a time, or null where there is none that can be drawn. */
  private lookAt({ shot }: Running, timeS: number): (Look & { readonly lamplit: boolean }) | null {
    const mission = this.context.getMission();
    if (spaceOf(mission, shot, timeS)) return null;
    const place = placeOf(mission, shot, timeS), looking = viewOf(mission, shot, place, timeS, shot.optical!.sun), lamplit = looking.illumination.sunLocal[2] < Math.sin(GPU_LEAST_SUN_RAD);
    // Wider ground than can be built is a photo, laid out as a map: by day.
    const sizeM = sceneSizeM(shot, place, lamplit ? WIDEST_BUILT_M : WIDEST_PHOTO_M);
    return { place, sizeM, looking, lamplit, timeS, frame: sizeM > WIDEST_BUILT_M ? undefined : frameOf(shot.optical!, [looking], sizeM, ownView(shot, [place]))?.frame };
  }
  /** What the graphics chip would draw, "soon" while its ground is on the way, or null for a view it does not take on. */
  private gpuLook(view: Running, timeUnixS: number): Look | "soon" | null {
    const { shot, bareMs } = view;
    if (!shot.optical || shot.ground.kind !== "map") return null;
    if (!this.chipReady() && !(this.gpu && performance.now() - this.gpuStartedMs < GPU_START_MS)) return null;
    if (bareMs !== null && performance.now() - bareMs > GPU_PATIENCE_MS) return null;
    try {
      const look = this.lookAt(view, timeUnixS);
      if (!look) return null;
      if (!this.blurs(view, look.place, look.sizeM, look.lamplit, timeUnixS)) {
        // From a place on its track back to where the clock is.
        if (view.skim) { view.skim = null; this.gpu?.jumped(view.gpu); }
        return look;
      }
      return this.skims(view, look, timeUnixS);
    } catch { return null; } // The other path says what is wrong.
  }
  /** The view where it skims, instead of where the clock has it. */
  private skims(view: Running, here: Look & { readonly lamplit: boolean }, timeUnixS: number): Look | "soon" {
    const now = performance.now(), skim = view.skim ??= { by: new Skim(), since: 0, aheadMs: -Infinity, ready: null }, mission = this.context.getMission(), { shot } = view, { sizeM } = here;
    const pixelM = sizeM / Math.max(LEAST_PX, Math.min(view.canvas.clientWidth, view.canvas.clientHeight));
    /** The photo a stretch is to be, or no zoom where none is sharp enough and by night. */
    const drawnAs = ({ lamplit, place: { position: { latitudeRad } } }: Pick<ReturnType<typeof this.lookAt> & object, "lamplit" | "place">) => {
      const cellM = tileSideM(latitudeRad, PHOTO_MOST_ZOOM) / TILE_CELLS;
      return { photoZoom: lamplit || cellM > GPU_BLUR_PX * pixelM ? null : Math.max(PHOTO_LEAST_ZOOM, PHOTO_MOST_ZOOM - Math.max(0, Math.floor(Math.log2(SKIM_CELL_PX * pixelM / cellM)))) };
    };
    const zoom = drawnAs(here).photoZoom ?? PHOTO_MOST_ZOOM;
    const track: SkimTrack = {
      sizeM,
      at: timeS => {
        try {
          const { position } = placeOf(mission, shot, timeS), { x, y } = tilePosition(position.latitudeRad, position.longitudeRad, zoom);
          return { x, y, tileM: tileSideM(position.latitudeRad, zoom) };
        } catch { return null; }
      },
      ready: stretch => {
        if (skim.ready === stretch) return true;
        if (now - skim.aheadMs < AHEAD_MS || !this.gpu?.ready) return false;
        skim.aheadMs = now;
        let ready = true;
        for (const timeS of [stretch.fromS, (stretch.fromS + stretch.toS) / 2, stretch.toS]) {
          const look = this.lookAt(view, timeS);
          if (!look) return false;
          ready = this.gpu.ahead(view.gpu, this.pictureOf(view, { ...look, skim: drawnAs(look) }, 1)) && ready;
        }
        if (ready) skim.ready = stretch;
        return ready;
      },
    };
    const timeS = skim.by.time(now, timeUnixS, this.clockRate, track);
    if (timeS === null) return "soon";
    const look = this.lookAt(view, timeS);
    if (!look) return "soon";
    if (skim.since !== skim.by.since) { skim.since = skim.by.since; this.gpu?.jumped(view.gpu); }
    return { ...look, skim: drawnAs(look) };
  }
  /** Pixels across a chip's picture in the room it has. */
  private acrossPx({ canvas }: Running, frame: OpticalFrame | undefined, scale: number): number {
    const [wide, high] = [canvas.clientWidth, canvas.clientHeight].map(side => scale * side * devicePixelRatio) as [number, number], shape = frame ?? { widthM: 1, heightM: 1 };
    return Math.round(Math.min(framedAcross(GPU_MOST_PX, shape), Math.max(scale * (frame ? 32 : LEAST_PX), Math.min(wide, high * shape.widthM / shape.heightM))));
  }
  private pictureOf(view: Running, { place, sizeM, frame, looking, timeS, skim }: Look, scale: number): GpuPicture {
    const { shot } = view;
    return { shot: shot.optical!, settings: cameraAt(shot.optical!, looking), seed: shot.ground.seed, yards: shot.ground.yards, scrub: shot.ground.scrub, snowM: shot.ground.snowM, tint: shot.ground.tint, greenness: shot.ground.greenness, looking, sharers: this.views.length, mostPx: this.acrossPx(view, frame, scale), center: place.position, sizeM, frame, timeS, anchorM: this.anchor(view, place), skim };
  }
  private gpuTakes(view: Running, timeUnixS: number): boolean { return this.gpuSight(view, timeUnixS) !== null || this.gpuLook(view, timeUnixS) !== null; }
  /** What a sensor sees where that is more than can be built, if the chip can draw it. */
  private gpuSight({ shot, bareMs }: Running, timeUnixS: number): Sight | null {
    if (!shot.optical || bareMs !== null && performance.now() - bareMs > GPU_PATIENCE_MS) return null;
    if (!this.chipReady() && !(this.gpu && performance.now() - this.gpuStartedMs < GPU_START_MS)) return null;
    try { return sightOf(this.context.getMission(), shot, shot.optical, shot.ground, timeUnixS); } catch { return null; } // The other path says what is wrong.
  }

  private screenTick(): void {
    this.gpuFrame = this.views.length > 0 ? requestAnimationFrame(() => this.screenTick()) : 0;
    if (document.hidden || this.hooks.busy()) return;
    const now = performance.now();
    this.stripTick(now, this.context.getTimeUnixS());
    this.gpuTick(now);
  }

  private gpuTick(now: number): void {
    if (now - this.gpuRoundMs < GPU_ROUND_MS || !this.chipReady()) return;
    this.gpuRoundMs = now;
    const gpu = this.gpu!, timeUnixS = this.context.getTimeUnixS(), room = gpu.room(), count = this.views.length;
    let drawnNow = 0;
    for (let k = 0, first = this.gpuTurn; k < count && drawnNow < room; k += 1) {
      const view = this.views[(first + k) % count]!;
      if (view.working) continue;
      const { canvas, shot } = view, drew = `${timeUnixS}|${this.revision}`;
      if (view.drew !== drew) { view.drew = drew; view.changedMs = now; }
      const scale = now - view.changedMs < LIVELY_MS ? gpu.pace.scale : 1;
      const roomPx = [canvas.clientWidth, canvas.clientHeight].map(side => scale * side * devicePixelRatio) as [number, number];
      const seen = `gpu|${drew}|${Math.round(roomPx[0])}|${Math.round(roomPx[1])}|${gpu.revision}`;
      if (seen === view.seen && !(view.settling && now - view.startedMs > GPU_WAIT_MS)) continue;
      const sighted = this.gpuSight(view, timeUnixS), look = sighted ? null : this.gpuLook(view, timeUnixS);
      if (look === "soon") { view.bareMs ??= now; continue; }
      const looking = sighted?.looking ?? look?.looking;
      if (!looking) continue;
      const frame = sighted ? { widthM: sighted.sight.halfWide, heightM: sighted.sight.halfTall } : look!.frame;
      const drawn = sighted ? gpu.drawSight(view.gpu, { shot: shot.optical!, settings: cameraAt(shot.optical!, looking), seed: shot.ground.seed, sharers: count, mostPx: this.acrossPx(view, frame, scale), ...sighted, anchorM: this.anchor(view, { id: shot.targetId, position: sighted.sight.center }) })
        : gpu.draw(view.gpu, this.pictureOf(view, look!, scale));
      view.seen = seen;
      view.startedMs = now;
      view.settling = !drawn?.complete;
      drawnNow += 1;
      this.gpuTurn = (first + k + 1) % count;
      if (!drawn) { view.bareMs ??= now; continue; }
      view.bareMs = null;
      view.frames += 1;
      const { source, width, height } = drawn;
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const shown = canvas.getContext("2d");
      shown?.drawImage(source, 0, source.height - height, width, height, 0, 0, width, height);
      if (sighted && shown) drawOutline(shown, sighted.sight);
      canvas.dataset.frames = String(view.frames);
      canvas.dataset.drawn = "chip";
      canvas.dataset.settled = String(drawn.complete);
      if (gpu.chipMs !== null) canvas.dataset.chipMs = gpu.chipMs.toFixed(2);
      const [e, n, up] = looking.illumination.sunLocal;
      if (look?.skim) canvas.dataset.behindS = (timeUnixS - look.timeS).toFixed(3); else delete canvas.dataset.behindS;
      const said = [look && shot.sensorFov ? partOf(look.place, frame?.widthM ?? look.sizeM, frame !== undefined) : "", lightOf(Math.asin(up / Math.hypot(e, n, up))), enlargedNote(shot.optical!, cameraAt(shot.optical!, looking), true), drawn.photo ? "Satellite photo" : "", look?.skim ? "Slowed" : ""].filter(Boolean).join("  ");
      if (view.caption.textContent !== said) view.caption.textContent = said;
      this.creditPhotos(view, drawn.photo || shot.ground.kind === "map" && (shot.ground.tint ?? TINT) > 0);
      view.credit.hidden = false;
    }
    if (drawnNow > 0) gpu.sent();
    gpu.pump();
  }

  /** Says so, and whose it is, while a real photo shows. */
  private creditPhotos({ credit }: Running, shown: boolean): void {
    const known = credit.querySelector<HTMLElement>(".live-view-photo");
    if (known) { known.hidden = !shown; return; }
    if (!shown) return;
    const line = document.createElement("div");
    line.className = "live-view-photo";
    line.append(...PHOTO_CREDIT.map(({ text, href }) => {
      if (!href) return document.createTextNode(text);
      const link = document.createElement("a");
      link.href = href; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = text;
      return link;
    }));
    credit.append(line);
  }

  private async frame(view: Running, timeUnixS: number, cells: number): Promise<Picture | null> {
    const { shot, lane } = view, mission = this.context.getMission(), { signal } = this.context;
    if (shot.nei) {
      const { model, settings } = shot.nei;
      const image = await this.client.liveNei(lane, { scene: neiSceneFromMission(mission, shot.satelliteId, shot.targetId, timeUnixS), model, ...settings, noiseSeed: settings.seed + view.frames });
      return { ...neiToRgba(image, 2), caption: image.geometry.sunlit ? "" : "In Earth shadow" };
    }
    const sighted = shot.optical && sightOf(mission, shot, shot.optical, shot.ground, timeUnixS);
    if (sighted) {
      const { sight, look } = sighted, across = framedAcross(cells, { widthM: sight.halfWide, heightM: sight.halfTall }), high = Math.max(8, Math.round(across * sight.halfTall / sight.halfWide));
      const picture = outlined(new ImageData(new Uint8ClampedArray(await this.client.liveSpace(look, across, high)), across, high), sight);
      return { rgba: picture.data, width: across, height: high, caption: "" };
    }
    const space = spaceOf(mission, shot, timeUnixS);
    if (space) return { rgba: await this.client.liveSpace(space, cells), width: cells, height: cells, caption: "" };
    const mapped = shot.ground.kind === "map";
    const place = placeOf(mission, shot, timeUnixS), sizeM = sceneSizeM(shot, place), looking = viewOf(mission, shot, place, timeUnixS, shot.optical?.sun);
    const camera = shot.optical ?? shot.thermal, framed = camera ? frameOf(camera, [looking], sizeM, ownView(shot, [place])) : undefined, sideM = framed?.sideM ?? sizeM;
    if (mapped && !this.spend(missingTiles(place.position, sideM, FRAME_TILES, !shot.sar && (shot.ground.tint ?? TINT) > 0))) return null;
    const base = { sizeM: sideM, mostCells: framed ? framedCells(cells, sideM, sizeM) : cells, mostTiles: FRAME_TILES, signal };
    if (shot.sar) {
      const { receiverIds, systems, options, minDb, maxDb } = shot.sar;
      const { source } = await sceneOf({ ...shot.ground, tint: 0 }, place, { ...base, cellM: 1.6, ...radarView(looking, options, 1.6) });
      return { ...await this.client.liveSar(lane, source, { mission, transmitterId: shot.satelliteId, receiverIds, timeUnixS, systems, options: { ...options, pictureM: sizeM } }, minDb, maxDb), caption: "", mapped };
    }
    if (shot.thermal) {
      const { palette, range: fixed } = shot.thermal, options = thermalAt(shot.thermal, looking, place, timeUnixS, framed?.frame.widthM ?? sizeM), anchorM = this.anchor(view, place);
      const { source, marginCells } = await sceneOf(shot.ground, place, { ...base, cellM: thermalCellM(options), view: { ...looking, frame: framed?.frame }, motion: { timeS: timeUnixS, anchorM, from: (shot.targetId.startsWith(BORESIGHT) && view.origin ? view.origin.place : place).position } });
      const image = await this.client.liveThermal(lane, source, { ...options, seed: source.seed, noiseSeed: source.seed + view.frames, maxPixels: framed ? framedAcross(cells, framed.frame) : cells, ...(framed ? { frame: framed.frame } : { marginCells }) });
      view.ranges = [...view.ranges.slice(1 - STRETCH_FRAMES), thermalRange(image)];
      const mean = (of: (range: ThermalRange) => number) => view.ranges.reduce((sum, range) => sum + of(range), 0) / view.ranges.length, range = fixed ?? { minK: mean(item => item.minK), maxK: mean(item => item.maxK) };
      return { rgba: thermalToRgba(image, palette, range), width: image.width, height: image.height, caption: [shot.sensorFov ? partOf(place, framed?.frame.widthM ?? sizeM, framed !== undefined) : "", `${format(range.minK - 273.15, 0)} to ${format(range.maxK - 273.15, 0)} °C`, enlargedNote(shot.thermal, options, true)].filter(Boolean).join("  "), mapped };
    }
    const { stretch } = shot.optical!, settings = cameraAt(shot.optical!, looking);
    const anchorM = this.anchor(view, place);
    const { source, marginCells } = await sceneOf(shot.ground, place, { ...base, cellM: 0.8, view: { ...looking, frame: framed?.frame }, motion: { timeS: timeUnixS, anchorM, from: (shot.targetId.startsWith(BORESIGHT) && view.origin ? view.origin.place : place).position } });
    const image = await this.client.liveOptical(lane, source, { ...looking, ...settings, seed: source.seed, noiseSeed: source.seed + view.frames, maxPixels: framed ? framedAcross(cells, framed.frame) : cells, ...(framed ? { frame: framed.frame } : { marginCells }) });
    view.stretches = [...view.stretches.slice(1 - STRETCH_FRAMES), opticalStretch(image)];
    return { rgba: opticalToRgba(image, stretch ? meanStretch(view.stretches) : "linear"), width: image.width, height: image.height, caption: [shot.sensorFov ? partOf(place, framed?.frame.widthM ?? sizeM, framed !== undefined) : "", lightOf(image.geometry.sunElevationRad), enlargedNote(shot.optical!, settings, true)].filter(Boolean).join("  "), mapped };
  }
}
