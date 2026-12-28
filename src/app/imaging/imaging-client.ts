// Runs imaging jobs on a small pool of workers, so the globe keeps moving while an image renders.
import { getEarthOrientationModel } from "../../core/frames/frames.ts";
import type { NeiImage, NeiRenderOptions } from "../../core/imaging/nei.ts";
import { thermalHeight, type ThermalImage, type ThermalRenderOptions } from "../../core/imaging/thermal.ts";
import { opticalHeight, type OpticalImage, type OpticalPatch, type OpticalRenderOptions } from "../../core/imaging/optical.ts";
import type { SpaceLook } from "../../core/imaging/space-view.ts";
import type { SarImage, SarShare } from "../../core/imaging/sar.ts";
import { NO_MAP_DATA } from "./imaging-protocol.ts";
import type { GroundTile } from "../../core/imaging/ground-tile.ts";
import type { GroundTileSource, ImagingJob, ImagingRequest, ImagingResponse, ImagingResults, LiveSarPicture, SarJob, SceneSource, ShownOptical } from "./imaging-protocol.ts";

/** Rows go out in more bands than workers, so one slow band does not hold up the rest. */
const BANDS_PER_WORKER = 3;
/** Shares a radar image is worked out in: always as many, so that it is the same image however many workers there are. */
const RADAR_SHARES = 12;

/** Shares of a live radar picture for each worker on it, so that one with a slow share does not hold up the rest; and the most workers on it: more finish it no sooner. */
const SHARES_PER_HELPER = 2, MOST_HELPERS = 4;
/** A worker stays with a scene until it has not been asked for this long, so it does not build two by turns. */
const SERVES_MS = 1000;

/** Splits `rows` into contiguous bands. */
export function rowBands(rows: number, bands: number): { start: number; end: number }[] {
  const count = Math.max(1, Math.min(rows, Math.floor(bands)));
  return Array.from({ length: count }, (_, k) => ({ start: Math.floor(rows * k / count), end: Math.floor(rows * (k + 1) / count) }));
}

interface Slot { readonly worker: Worker; sceneKey: string | null; groundKey: string | null }

const patchOf = ({ seed, cells, sizeM }: SceneSource): OpticalPatch => ({ seed, cells, sizeM, cellM: sizeM / cells });

export interface ThermalClipFrame { readonly source: SceneSource; readonly options: ThermalRenderOptions }
export interface ClipFrame { readonly source: SceneSource; readonly options: OpticalRenderOptions }

export class ImagingClient {
  private readonly slots: Slot[] = [];
  private readonly waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
  private nextId = 1;
  private readonly size: number;

  constructor(size = Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency ?? 4) - 2))) { this.size = size; }

  private slot(index: number): Slot {
    const existing = this.slots[index];
    if (existing) return existing;
    const worker = new Worker(new URL("./imaging-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event: MessageEvent<ImagingResponse>) => {
      const { data } = event, job = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if (!job) return;
      if ("error" in data) job.reject(new Error(data.error)); else job.resolve(data.result as never);
    });
    // A worker that cannot start never answers: fail everything waiting, and start afresh next time.
    worker.addEventListener("error", event => { this.stop(new Error(event.message || "The image renderer could not start.")); });
    return this.slots[index] = { worker, sceneKey: null, groundKey: null };
  }

  private post<K extends ImagingJob["kind"]>(slot: Slot, job: Extract<ImagingJob, { kind: K }>, transfer: ArrayBuffer[] = []): Promise<ImagingResults[K]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: never) => void, reject });
      const request: ImagingRequest = { id, eop: getEarthOrientationModel().eop ?? null, job };
      slot.worker.postMessage(request, transfer);
    });
  }

  private async load(slot: Slot, source: SceneSource): Promise<void> {
    if (slot.sceneKey === source.key) return;
    slot.sceneKey = source.key;
    const { ground, ...rest } = source, known = source.groundKey !== undefined && slot.groundKey === source.groundKey;
    if (!known) slot.groundKey = source.groundKey ?? slot.groundKey;
    try { await this.post(slot, { kind: "scene", source: known || !ground ? rest : source }); } catch (error) { slot.sceneKey = slot.groundKey = null; throw error; }
  }

  /** A picture's rows, made in bands by all the workers, in order. */
  private async inBands<T>(source: SceneSource, rows: number, make: (slot: Slot, from: number, to: number) => Promise<T>): Promise<T[]> {
    const bands = rowBands(rows, this.size * BANDS_PER_WORKER), parts: T[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: this.size }, async (_, index) => {
      const slot = this.slot(index);
      await this.load(slot, source);
      for (let at = next++; at < bands.length; at = next++) parts[at] = await make(slot, bands[at]!.start, bands[at]!.end);
    }));
    return parts;
  }

  async optical(source: SceneSource, options: OpticalRenderOptions, stretch: "linear" | "auto" = "auto"): Promise<ShownOptical> {
    const patch = patchOf(source), parts = await this.inBands(source, opticalHeight(patch, options), (slot, from, to) => this.post(slot, { kind: "opticalPart", sceneKey: source.key, options, from, to }));
    return this.post(this.slot(0), { kind: "opticalExpose", patch, options, parts, stretch }, parts.map(part => part.buffer as ArrayBuffer));
  }

  async thermal(source: SceneSource, options: ThermalRenderOptions): Promise<ThermalImage> {
    const patch = patchOf(source), parts = await this.inBands(source, thermalHeight(patch, options), (slot, from, to) => this.post(slot, { kind: "thermalPart", sceneKey: source.key, options, from, to }));
    return this.post(this.slot(0), { kind: "thermalExpose", patch, options, parts }, parts.map(({ data }) => data.buffer as ArrayBuffer));
  }

  async sar(source: SceneSource, job: SarJob): Promise<SarImage> {
    const shares: SarShare[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: this.size }, async (_, index) => {
      const slot = this.slot(index);
      await this.load(slot, source);
      for (let part = next++; part < RADAR_SHARES; part = next++) shares[part] = await this.post(slot, { kind: "sarShare", sceneKey: source.key, job, part, parts: RADAR_SHARES });
    }));
    return this.post(this.slot(0), { kind: "sarFinish", sceneKey: source.key, job, shares }, shares.flatMap(({ images }) => images.map(({ data }) => data.buffer as ArrayBuffer)));
  }

  nei(options: NeiRenderOptions): Promise<NeiImage> { return this.post(this.slot(0), { kind: "nei", options }); }

  /** Renders a clip, each worker taking the next frame; `onFrame` gets them as they finish, not in order. Stops at the first failure or when `signal` aborts. */
  async clip(count: number, frame: (index: number) => Promise<ClipFrame>, onFrame: (index: number, image: OpticalImage) => void, signal: AbortSignal): Promise<void> {
    await this.each(count, signal, async (slot, index) => {
      const { source, options } = await frame(index);
      signal.throwIfAborted();
      await this.load(slot, source);
      onFrame(index, await this.post(slot, { kind: "opticalFrame", sceneKey: source.key, options }));
    });
  }

  /** The same for the infrared. */
  async thermalClip(count: number, frame: (index: number) => Promise<ThermalClipFrame>, onFrame: (index: number, image: ThermalImage) => void, signal: AbortSignal): Promise<void> {
    await this.each(count, signal, async (slot, index) => {
      const { source, options } = await frame(index);
      signal.throwIfAborted();
      await this.load(slot, source);
      onFrame(index, await this.post(slot, { kind: "thermalFrame", sceneKey: source.key, options }));
    });
  }

  async neiClip(count: number, frame: (index: number) => NeiRenderOptions, onFrame: (index: number, image: NeiImage) => void, signal: AbortSignal): Promise<void> {
    await this.each(count, signal, async (slot, index) => { onFrame(index, await this.post(slot, { kind: "nei", options: frame(index) })); });
  }

  private async each(count: number, signal: AbortSignal, work: (slot: Slot, index: number) => Promise<void>): Promise<void> {
    let next = 0, failed = false;
    await Promise.all(Array.from({ length: Math.min(this.size, count) }, async (_, worker) => {
      while (next < count && !failed) {
        const index = next++;
        signal.throwIfAborted();
        try { await work(this.slot(worker), index); } catch (error) { failed = true; throw error; }
      }
    }));
  }

  // Live views: each has a lane, and a lane always has the same worker, whose caches then fit it.
  private readonly lanes: Promise<unknown>[] = [];
  /** Work given to each worker and not finished. */
  private readonly queued: number[] = [];
  private live<T>(lane: number, work: (slot: Slot) => Promise<T>): Promise<T> {
    const index = lane % this.size, done = (this.lanes[index] ?? Promise.resolve()).then(() => work(this.slot(index)));
    this.queued[index] = (this.queued[index] ?? 0) + 1;
    this.lanes[index] = done.catch(() => undefined).then(() => { this.queued[index]! -= 1; });
    return done;
  }

  /** Posts a job with its scene, but the map tiles only when the worker turns out not to have them. */
  private async withGround<T>(source: SceneSource, slot: Slot, post: (source: SceneSource) => Promise<T>): Promise<T> {
    const { ground, ...rest } = source;
    if (!ground || slot.groundKey !== source.groundKey) { slot.groundKey = source.groundKey ?? slot.groundKey; return post(source); }
    try { return await post(rest); } catch (error) { if (error instanceof Error && error.message === NO_MAP_DATA) return post(source); throw error; }
  }

  liveOptical(lane: number, source: SceneSource, options: OpticalRenderOptions): Promise<OpticalImage> {
    this.serves[lane % this.size] = { key: source.key, atMs: performance.now() };
    return this.live(lane, slot => this.withGround(source, slot, sent => this.post(slot, { kind: "liveOptical", source: sent, options })));
  }

  liveThermal(lane: number, source: SceneSource, options: ThermalRenderOptions): Promise<ThermalImage> {
    this.serves[lane % this.size] = { key: source.key, atMs: performance.now() };
    return this.live(lane, slot => this.withGround(source, slot, sent => this.post(slot, { kind: "liveThermal", source: sent, options })));
  }

  /** The scene each worker is for: that of its own live view, or of one that it helps. */
  private readonly serves: ({ readonly key: string; readonly atMs: number } | undefined)[] = [];

  /** A radar picture. Of ground that stays the same, workers with nothing else to do help with it, once they have the scene built. */
  async liveSar(lane: number, source: SceneSource, job: SarJob, minDb: number, maxDb: number): Promise<LiveSarPicture> {
    const own = lane % this.size, { key } = source, atMs = performance.now(), stays = this.serves[own]?.key === key, helpers = [own];
    this.serves[own] = { key, atMs };
    for (let index = 0, taken = 1; stays && index < this.size && taken < MOST_HELPERS; index += 1) {
      const serves = this.serves[index];
      if (index === own || this.queued[index] || (serves && serves.key !== key && atMs - serves.atMs < SERVES_MS)) continue;
      this.serves[index] = { key, atMs };
      taken += 1;
      if (serves?.key === key) helpers.push(index);
      else void this.live(index, slot => this.withGround(source, slot, sent => this.post(slot, { kind: "liveScene", source: sent }))).catch(() => undefined);
    }
    if (helpers.length === 1) return this.live(lane, slot => this.withGround(source, slot, sent => this.post(slot, { kind: "liveSar", source: sent, job, minDb, maxDb })));
    const shares: SarShare[] = [], parts = helpers.length * SHARES_PER_HELPER;
    let next = 0;
    await Promise.all(helpers.map(index => this.live(index, async slot => {
      for (let part = next++; part < parts; part = next++) shares[part] = await this.withGround(source, slot, sent => this.post(slot, { kind: "liveSarShare", source: sent, job, part, parts }));
    })));
    return this.live(lane, slot => this.withGround(source, slot, sent => this.post(slot, { kind: "liveSarFinish", source: sent, job, shares, minDb, maxDb }, shares.flatMap(({ images }) => images.map(({ data }) => data.buffer as ArrayBuffer)))));
  }
  private readonly building: number[] = [];
  /** Builds a piece of ground on the least busy worker. One that has its map already is not sent it again. */
  async groundTile(source: GroundTileSource): Promise<GroundTile> {
    const { ground, ...rest } = source, name = `${source.groundKey}|${source.tile.z}/${source.tile.x}/${source.tile.y}`;
    const known = this.mapped.get(name), index = known !== undefined && (this.building[known] ?? 0) < 2 ? known : Array.from({ length: this.size }, (_, k) => k).reduce((a, b) => (this.building[b] ?? 0) < (this.building[a] ?? 0) ? b : a);
    this.building[index] = (this.building[index] ?? 0) + 1;
    try {
      return await this.live(index, async slot => {
        if (known === index) { try { return await this.post(slot, { kind: "groundTile", source: rest }); } catch (error) { if (!(error instanceof Error && error.message === NO_MAP_DATA)) throw error; } }
        const tile = await this.post(slot, { kind: "groundTile", source });
        this.mapped.set(name, index);
        if (this.mapped.size > 200) this.mapped.delete(this.mapped.keys().next().value!);
        return tile;
      });
    } finally { this.building[index]! -= 1; }
  }
  /** The worker that has a piece's map. */
  private readonly mapped = new Map<string, number>();

  // The maps take tens of megabytes, so one worker does all of these. They render in a few milliseconds.
  liveSpace(look: SpaceLook, sizePx: number, highPx = sizePx): Promise<Uint8ClampedArray> { return this.live(0, () => this.space(look, sizePx, highPx)); }
  space(look: SpaceLook, sizePx: number, highPx = sizePx): Promise<Uint8ClampedArray> {
    return this.post(this.slot(0), { kind: "space", look, sizePx, highPx, textures: new URL("textures/", document.baseURI).href });
  }

  liveNei(lane: number, options: NeiRenderOptions): Promise<NeiImage> { return this.live(lane, slot => this.post(slot, { kind: "nei", options })); }

  /** Ends the workers and fails what they were doing. */
  stop(reason = new Error("Rendering was stopped.")): void {
    for (const slot of this.slots) slot?.worker.terminate();
    this.slots.length = 0;
    const jobs = [...this.waiting.values()];
    this.waiting.clear();
    for (const job of jobs) job.reject(reason);
  }
}
