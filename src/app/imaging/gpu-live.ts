// Live pictures drawn on the graphics chip, for looking down on real ground by day. The ground
// comes in pieces (core/imaging/ground-tile.ts) that workers build once and that stay on the
// chip, so a view that moves only draws again. Everything this does not take on (low angles,
// night, radar) goes on in core/imaging/optical.ts, which is the reference for this one.
import { type TileId, tilePosition } from "../../core/imaging/ground-map.ts";
import { TILE_BLOCKS, TILE_CELLS, TILE_SPAN, tileFrame, tileSceneSideM, tileSideM, tileZoomFor, type GroundTile } from "../../core/imaging/ground-tile.ts";
import { cloudThreshold, detectorGain, gaussianSource, meanStretch, OPTICAL_BAND_CENTRES_UM, opticalStretch, type OpticalStretch, prepare } from "../../core/imaging/optical.ts";
import type { GeodeticPosition } from "../../core/types.ts";
import type { ImagingClient } from "./imaging-client.ts";
import { fetchGround, fetchPhoto, missingTiles, PHOTO_LEAST_ZOOM, PHOTO_MOST_ZOOM } from "./map-source.ts";
import { Pace } from "./gpu-pace.ts";
import { BLUR, DETECT, DISPLAY, GROUND, SAMPLE, SKY, SUPERSAMPLE, VERTEX, WINDOW } from "./gpu-shaders.ts";
import type { OpticalShot, OpticalView } from "./shot.ts";

/** The Sun must stand this high: below it lamps start to matter, and they are not drawn here. */
export const GPU_LEAST_SUN_RAD = 5 * Math.PI / 180;
export const GPU_MOST_PX = 576;
/** Pieces kept on the chip, about 1.4 MB each. */
const LAYERS = 64;
/** Pieces under way at once. */
const MOST_PENDING = 6;
/** A cell may be this many pixels wide while the view moves. */
const MOVING_CELL_PX = 1.6;
/** Ground this many levels coarser will do where it is there. A view sweeps when it crosses more than about a picture's width in this time. */
const COARSER = 2, FAST_MS = 400;
/** Widest piece that can be built, and how wide a picture shows the Earth's curve, m. */
const LARGEST_PIECE_M = 18_500, GLOBE_FROM_M = 100_000;
/** From pixels this large on, m, buildings are lost from the map's own tiles, and the photo is the better picture. */
const PHOTO_FROM_M = 10;
/** Satellite photos kept on the chip, 0.25 MB each, and how many are fetched at once. */
const PHOTO_LAYERS = 96, MOST_PHOTOS_PENDING = 4;
/** A view this long in one place is drawn from finer ground. */
const STILL_MS = 350;
/** Traffic and waves: a piece in view is built again when it is this much out of date, clock and wall. */
const STALE_CLOCK_S = 0.4, STALE_WALL_MS = 500;
/** Map tiles one piece may need of each kind. */
const PIECE_TILES = 4;
/** Side of the thin sample the exposure is set from, how often it is taken, and how many are averaged. */
const SAMPLE_PX = 96, SAMPLE_MS = 120, SAMPLES = 6;
/** Rounds of pictures the chip may have before it, and the longest wait between two looks at it that still says how long they took, ms. */
const MOST_ROUNDS = 2, LOOK_MS = 40;
/** Browsers without a chip to draw on that make do with the processor: ours does better. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|basic render|software/i;

/** What a view keeps between its pictures. */
export interface GpuViewState {
  gain: number;
  stretches: OpticalStretch[];
  /** The ground the latest samples were taken of, and how many of them. */
  sampled: { ground: string; count: number };
  sampledMs: number;
  reading: { readonly buffer: WebGLBuffer; readonly sync: WebGLSync } | null;
  place: { readonly x: number; readonly y: number; readonly atMs: number } | null;
  /** Map units (whole map = 1) a millisecond. */
  speed: { x: number; y: number };
  movedMs: number;
}
export const newGpuViewState = (): GpuViewState => ({ gain: 0, stretches: [], sampled: { ground: "", count: 0 }, sampledMs: -Infinity, reading: null, place: null, speed: { x: 0, y: 0 }, movedMs: 0 });

export interface GpuPicture {
  readonly shot: OpticalShot;
  readonly settings: OpticalShot["settings"];
  readonly seed: number;
  readonly center: GeodeticPosition;
  readonly looking: OpticalView;
  readonly sizeM: number;
  readonly mostPx: number;
  readonly timeS: number;
  /** Of the centre, from the clouds' origin. */
  readonly anchorM: readonly [number, number];
}

interface Piece { readonly layer: number; readonly meanM: number; readonly maxM: number; readonly waves: number | null; readonly groundKey: string; timeS: number; builtMs: number; usedMs: number }
interface Wish { readonly key: string; readonly id: TileId; readonly seed: number; readonly windSpeedMS: number; readonly timeS: number; readonly rank: number; readonly atMs: number }
interface Program { readonly program: WebGLProgram; readonly at: (name: string) => WebGLUniformLocation | null }
interface Target { readonly texture: WebGLTexture; readonly frame: WebGLFramebuffer; width: number; height: number }

/** Whether so many new tiles of a kind may be fetched now. */
export type Spend = (count: number, of: "map" | "photos") => boolean;

const wrap = (x: number, n: number): number => ((x % n) + n) % n;

export class GpuLive {
  /** Goes up when ground arrives. */
  revision = 0;
  /** Milliseconds of the chip's time the latest pictures took, where it can be measured. */
  chipMs: number | null = null;
  readonly pace = new Pace();
  private rounds: { readonly sync: WebGLSync; readonly sentMs: number }[] = [];
  private lookedMs = 0;
  private built = false;
  private readonly canvas = new OffscreenCanvas(GPU_MOST_PX, GPU_MOST_PX);
  private readonly gl: WebGL2RenderingContext;
  private readonly programs: Record<"ground" | "sky" | "blur" | "sample" | "detect" | "display", Program>;
  private readonly arrays: Record<"colour" | "height" | "shape" | "wall" | "sky" | "block" | "photo", WebGLTexture>;
  private readonly targets: Record<"fine" | "half" | "radiance" | "sample" | "detected", Target>;
  private readonly rim: WebGLTexture;
  private readonly skyFrame: WebGLFramebuffer;
  private readonly pieces = new Map<string, Piece>();
  private readonly free = Array.from({ length: LAYERS }, (_, k) => k);
  private readonly pending = new Set<string>();
  private wishes = new Map<string, Wish>();
  private readonly photos = new Map<string, { readonly layer: number; usedMs: number }>();
  private photoWishes = new Map<string, { readonly id: TileId; readonly rank: number; readonly atMs: number }>();
  private readonly photosPending = new Set<string>();
  private readonly failed = new Map<string, number>();
  private readonly timer: { readonly TIME_ELAPSED_EXT: number; readonly GPU_DISJOINT_EXT: number } | null;
  private timing: WebGLQuery | null = null;
  private readonly client: ImagingClient;
  private readonly spend: Spend;
  private readonly signal: AbortSignal;
  private readonly draws = gaussianSource(7);
  private clouds = { key: "", value: 0 };

  /** Null where the browser or the chip cannot do it. It takes a moment to be `ready`. `anyChip`: even one that is only software. */
  static create(client: ImagingClient, spend: Spend, signal: AbortSignal, anyChip = false): GpuLive | null {
    try { return new GpuLive(client, spend, signal, anyChip); } catch (error) { console.warn("Live views stay on the processor:", error); return null; }
  }

  private constructor(client: ImagingClient, spend: Spend, signal: AbortSignal, anyChip: boolean) {
    this.client = client;
    this.spend = spend;
    this.signal = signal;
    const gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance", failIfMajorPerformanceCaveat: !anyChip });
    if (!gl) throw new Error("WebGL 2 is not available on a graphics chip.");
    const named = gl.getExtension("WEBGL_debug_renderer_info"), name = String(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    if (!anyChip && SOFTWARE.test(name)) { gl.getExtension("WEBGL_lose_context")?.loseContext(); throw new Error(`No graphics chip: ${name}.`); }
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("Pictures in floating point are not available.");
    this.gl = gl;
    this.timer = gl.getExtension("EXT_disjoint_timer_query_webgl2") as typeof this.timer;
    const build = (fragment: string) => this.program(fragment);
    this.programs = { ground: build(GROUND), sky: build(SKY), blur: build(BLUR), sample: build(SAMPLE), detect: build(DETECT), display: build(DISPLAY) };
    const array = (format: number, side: number, layers = LAYERS) => { const texture = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, side, side, layers); this.nearest(gl.TEXTURE_2D_ARRAY); return texture; };
    this.arrays = { colour: array(gl.RGBA8, TILE_CELLS), height: array(gl.R32F, TILE_SPAN), shape: array(gl.RGBA16F, TILE_CELLS), wall: array(gl.RGBA8, TILE_CELLS), sky: array(gl.R8, TILE_CELLS), block: array(gl.R32F, TILE_BLOCKS), photo: array(gl.RGBA8, TILE_CELLS, PHOTO_LAYERS) };
    this.rim = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.rim);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, TILE_SPAN, TILE_SPAN);
    this.nearest(gl.TEXTURE_2D);
    this.skyFrame = gl.createFramebuffer()!;
    const target = (): Target => ({ texture: gl.createTexture()!, frame: gl.createFramebuffer()!, width: 0, height: 0 });
    this.targets = { fine: target(), half: target(), radiance: target(), sample: target(), detected: target() };
    gl.bindVertexArray(gl.createVertexArray());
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (gl.getError() === gl.OUT_OF_MEMORY) { this.stop(); throw new Error("Not enough graphics memory."); }
  }

  /** False while the browser still builds the shaders, off the page's own thread where it can. Throws if they do not build. */
  get ready(): boolean {
    if (this.built) return true;
    const { gl } = this, all = Object.values(this.programs), background = gl.getExtension("KHR_parallel_shader_compile") as { readonly COMPLETION_STATUS_KHR: number } | null;
    if (background && all.some(({ program }) => gl.getProgramParameter(program, background.COMPLETION_STATUS_KHR) === false)) return false;
    for (const { program } of all) {
      if (gl.getProgramParameter(program, gl.LINK_STATUS) || gl.isContextLost()) continue;
      const shader = gl.getAttachedShaders(program)?.find(item => !gl.getShaderParameter(item, gl.COMPILE_STATUS));
      throw new Error((shader ? gl.getShaderInfoLog(shader) : gl.getProgramInfoLog(program)) || "A shader did not build.");
    }
    this.built = !gl.isContextLost();
    return this.built;
  }

  /** How many pictures may be drawn now: none while the chip has not caught up. */
  room(): number {
    const { gl } = this, now = performance.now(), looked = now - this.lookedMs;
    this.lookedMs = now;
    this.rounds = this.rounds.filter(({ sync, sentMs }) => {
      if (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) return true;
      gl.deleteSync(sync);
      // After a pause of the page's own there is no telling how long the chip took.
      if (looked < LOOK_MS) this.pace.took(now - sentMs);
      return false;
    });
    return this.rounds.length < MOST_ROUNDS ? this.pace.atOnce : 0;
  }
  /** Marks the end of the pictures drawn together. */
  sent(): void {
    const sync = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (sync) this.rounds.push({ sync, sentMs: performance.now() });
    this.gl.flush();
  }

  get lost(): boolean { return this.gl.isContextLost(); }

  private nearest(kind: number): void {
    const { gl } = this;
    gl.texParameteri(kind, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(kind, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(kind, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(kind, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private program(fragment: string): Program {
    const { gl } = this, program = gl.createProgram()!;
    for (const [kind, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, text); gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program); // `ready` asks how that went: asking now would hold the page up.
    const known = new Map<string, WebGLUniformLocation | null>();
    return { program, at: name => { if (!known.has(name)) known.set(name, gl.getUniformLocation(program, name)); return known.get(name)!; } };
  }

  private into(target: Target | null, width: number, height: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.frame ?? null);
    if (target && (target.width !== width || target.height !== height)) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      this.nearest(gl.TEXTURE_2D);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
      target.width = width; target.height = height;
    }
    gl.viewport(0, 0, width, height);
  }

  private from(program: Program, texture: WebGLTexture, name = "picture"): void {
    const { gl } = this;
    gl.useProgram(program.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(program.at(name), 0);
  }

  private fill(): void { this.gl.drawArrays(this.gl.TRIANGLES, 0, 3); }

  // --- The ground ------------------------------------------------------------------------------

  private store(key: string, id: TileId, tile: GroundTile, groundKey: string, timeS: number): void {
    const { gl } = this, now = performance.now(), known = this.pieces.get(key);
    let layer = known?.layer ?? this.free.pop();
    if (layer === undefined) {
      const [oldest, piece] = [...this.pieces].reduce((a, b) => a[1].usedMs <= b[1].usedMs ? a : b);
      this.pieces.delete(oldest);
      layer = piece.layer;
    }
    const put = (texture: WebGLTexture, side: number, format: number, type: number, data: ArrayBufferView) => { gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, side, side, 1, format, type, data); };
    gl.activeTexture(gl.TEXTURE0);
    put(this.arrays.colour, TILE_CELLS, gl.RGBA, gl.UNSIGNED_BYTE, tile.colour);
    put(this.arrays.height, TILE_SPAN, gl.RED, gl.FLOAT, tile.heightM);
    put(this.arrays.shape, TILE_CELLS, gl.RGBA, gl.FLOAT, tile.shape);
    put(this.arrays.wall, TILE_CELLS, gl.RGBA, gl.UNSIGNED_BYTE, tile.walls);
    put(this.arrays.block, TILE_BLOCKS, gl.RED, gl.FLOAT, tile.blockMaxM);
    // Open sky over each cell, once and for all.
    this.from(this.programs.sky, this.rim, "heights");
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TILE_SPAN, TILE_SPAN, gl.RED, gl.FLOAT, tile.heightM);
    gl.uniform1f(this.programs.sky.at("cellM"), tileFrame(id).sizeM / TILE_CELLS);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.skyFrame);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.arrays.sky, 0, layer);
    gl.viewport(0, 0, TILE_CELLS, TILE_CELLS);
    this.fill();
    this.pieces.set(key, { layer, meanM: tile.meanM, maxM: tile.maxM, waves: tile.waveSlopeVariance, groundKey, timeS, builtMs: now, usedMs: Math.max(now, known?.usedMs ?? 0) });
    this.revision += 1;
  }

  private wish(wish: Wish): void {
    if (this.pending.has(wish.key) || (this.failed.get(wish.key) ?? 0) > wish.atMs) return;
    const known = this.wishes.get(wish.key);
    if (!known || known.rank >= wish.rank) this.wishes.set(wish.key, wish);
  }

  /** Starts on the most wanted ground. Call after a round of pictures. */
  pump(): void {
    this.pumpPhotos();
    const now = performance.now(), wanted = [...this.wishes.values()].filter(wish => now - wish.atMs < 250).sort((a, b) => a.rank - b.rank);
    this.wishes = new Map(wanted.map(wish => [wish.key, wish]));
    for (const wish of wanted) {
      if (this.pending.size >= MOST_PENDING) return;
      // Ground that is only a little out of date gives way to ground that is missing.
      if (this.pieces.has(wish.key) && this.pending.size >= MOST_PENDING / 2) return;
      const { center } = tileFrame(wish.id), sideM = tileSceneSideM(tileFrame(wish.id));
      if (!this.spend(missingTiles(center, sideM, PIECE_TILES), "map")) return; // Nothing less wanted may use up what this waits for.
      this.wishes.delete(wish.key);
      this.pending.add(wish.key);
      void this.fetch(wish, center, sideM).catch((error: unknown) => {
        this.failed.set(wish.key, performance.now() + 3000);
        if (!this.signal.aborted) console.warn("Ground for a live view did not arrive:", error);
      }).finally(() => { this.pending.delete(wish.key); });
    }
  }

  /** Starts on the most wanted photos. */
  private pumpPhotos(): void {
    const now = performance.now(), wanted = [...this.photoWishes].filter(([, wish]) => now - wish.atMs < 250).sort((a, b) => a[1].rank - b[1].rank);
    this.photoWishes = new Map(wanted);
    for (const [key, { id }] of wanted) {
      if (this.photosPending.size >= MOST_PHOTOS_PENDING || !this.spend(1, "photos")) return;
      this.photoWishes.delete(key);
      this.photosPending.add(key);
      void fetchPhoto(id, this.signal).then(bitmap => { if (!this.signal.aborted && !this.lost) this.storePhoto(key, bitmap); bitmap.close(); }).catch(() => {
        // Without photos a sweep waits for the map: no more is lost.
        this.failed.set(key, performance.now() + 30_000);
      }).finally(() => { this.photosPending.delete(key); });
    }
  }

  private storePhoto(key: string, bitmap: ImageBitmap): void {
    const { gl } = this;
    let layer = this.photos.size;
    if (layer >= PHOTO_LAYERS) {
      const [oldest, photo] = [...this.photos].reduce((a, b) => a[1].usedMs <= b[1].usedMs ? a : b);
      this.photos.delete(oldest);
      layer = photo.layer;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.arrays.photo);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, TILE_CELLS, TILE_CELLS, 1, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    this.photos.set(key, { layer, usedMs: performance.now() });
    this.revision += 1;
  }

  private async fetch(wish: Wish, center: GeodeticPosition, sideM: number): Promise<void> {
    const { ground, key: groundKey } = await fetchGround(center, sideM, this.signal, PIECE_TILES);
    const tile = await this.client.groundTile({ tile: wish.id, seed: wish.seed, timeS: wish.timeS, windSpeedMS: wish.windSpeedMS, ground, groundKey });
    if (!this.signal.aborted && !this.lost) this.store(wish.key, wish.id, tile, groundKey, wish.timeS);
  }

  // --- Pictures --------------------------------------------------------------------------------

  /** Draws one picture; `source` then holds it in its lower left corner. Null when there is no ground to draw yet. */
  draw(view: GpuViewState, picture: GpuPicture): { readonly source: OffscreenCanvas; readonly side: number; readonly complete: boolean; /** Some of it is a real satellite photo. */ readonly photo: boolean } | null {
    const { gl } = this, { center, sizeM, looking, seed } = picture, now = performance.now();
    const made = prepare({ seed, cells: 1, cellM: sizeM, sizeM }, { ...looking, ...picture.settings, seed }), { air, sun, view: toSensor, sensor, atmosphere, rangeM } = made;
    const gsdM = rangeM * sensor.ifovRad / Math.sqrt(toSensor[2]), side = Math.max(16, Math.min(picture.mostPx, GPU_MOST_PX, Math.round(sizeM / gsdM))), pixelM = sizeM / side;

    // Where it looks, and how fast that moves over the map.
    const at = tilePosition(center.latitudeRad, center.longitudeRad, 0), last = view.place;
    if (last && now > last.atMs) {
      const moved = at.x !== last.x || at.y !== last.y, share = Math.min(1, (now - last.atMs) / 120);
      if (moved) view.movedMs = now;
      view.speed.x += share * ((at.x - last.x) / (now - last.atMs) - view.speed.x);
      view.speed.y += share * ((at.y - last.y) / (now - last.atMs) - view.speed.y);
    }
    view.place = { ...at, atMs: now };

    const fit = tileZoomFor(center.latitudeRad, MOVING_CELL_PX * pixelM), finer = tileZoomFor(center.latitudeRad, 1.05 * pixelM);
    const windSpeedMS = atmosphere.windSpeedMS, mapM = tileSideM(center.latitudeRad, 0);
    const keyOf = (id: TileId) => `${id.z}/${id.x}/${id.y}|${seed}|${windSpeedMS}`;
    /** The pieces a square about a point takes, and how many of them there are. */
    const level = (z: number, x = at.x, y = at.y, there = (id: TileId) => this.pieces.has(keyOf(id))) => {
      const n = 2 ** z, half = (sizeM / 2 + 2 * pixelM) / tileSideM(center.latitudeRad, z), ids: TileId[] = [];
      let up = half, down = half, across = half;
      if (sizeM > GLOBE_FROM_M) {
        // The map stretches toward the poles.
        const reach = sizeM / 2 / 6_371_009, most = 84.9 * Math.PI / 180, row = (latitudeRad: number) => tilePosition(Math.max(-most, Math.min(most, latitudeRad)), 0, z).y;
        up = row(center.latitudeRad) - row(center.latitudeRad + reach); down = row(center.latitudeRad - reach) - row(center.latitudeRad);
        across = Math.min(n / 2 - 0.01, half * Math.cos(center.latitudeRad) / Math.max(0.09, Math.cos(Math.min(most, Math.abs(center.latitudeRad) + reach))));
      }
      for (let ty = Math.max(0, Math.floor(y * n - up)); ty <= Math.min(n - 1, Math.floor(y * n + down)); ty += 1) for (let tx = Math.floor(x * n - across); tx <= Math.floor(x * n + across); tx += 1) ids.push({ z, x: wrap(tx, n), y: ty });
      return { z, ids, have: ids.filter(there).length };
    };
    const ask = (ids: readonly TileId[], rank: number, refresh = false) => {
      for (const id of ids) {
        const key = keyOf(id), piece = this.pieces.get(key);
        if (piece) {
          piece.usedMs = now;
          if (!refresh || Math.abs(picture.timeS - piece.timeS) < STALE_CLOCK_S || now - piece.builtMs < STALE_WALL_MS) continue;
        }
        this.wish({ key, id, seed, windSpeedMS, timeS: picture.timeS, rank: piece ? 9 : rank, atMs: now });
      }
    };
    const still = now - view.movedMs > STILL_MS, metresAMs = still ? 0 : Math.hypot(view.speed.x, view.speed.y) * mapM;
    // A wide view is the photo and no more. Where that cannot be had, the ground is built after all.
    const photoKey = (id: TileId) => `photo/${id.z}/${id.x}/${id.y}`, photoLevel = (z: number, x = at.x, y = at.y) => level(z, x, y, id => this.photos.has(photoKey(id)));
    const sharpest = Math.max(PHOTO_LEAST_ZOOM, Math.min(PHOTO_MOST_ZOOM, tileZoomFor(center.latitudeRad, 1.05 * pixelM, PHOTO_LEAST_ZOOM)));
    const wide = pixelM > PHOTO_FROM_M && !photoLevel(sharpest).ids.some(id => (this.failed.get(photoKey(id)) ?? 0) > now);
    const levels = [];
    for (let z = Math.max(fit, finer); z >= Math.max(0, fit - COARSER); z -= 1) levels.push(level(z));
    const chosen = levels.find(item => item.have === item.ids.length) ?? levels.reduce((a, b) => b.have / b.ids.length > a.have / a.ids.length ? b : a);
    const sweeping = metresAMs * FAST_MS > 1.5 * sizeM, whole = !wide && chosen.have === chosen.ids.length;
    // A sweep would be past any ground before it was built: the map tiles are better kept for where it ends.
    if (!sweeping && !wide && tileSideM(center.latitudeRad, fit) < LARGEST_PIECE_M) {
      // At rest, straight to the finest: the step between needs map tiles of its own.
      ask(level(still ? Math.max(fit, finer) : fit).ids, 0);
      // Ground the view is about to reach.
      if (!still) ask(level(fit, at.x + view.speed.x * FAST_MS, at.y + view.speed.y * FAST_MS).ids, 2);
      if (chosen.z >= fit) ask(chosen.ids, 1, true);
    }

    // Satellite photos lie under the ground until it is there. Each is one small file, and a far one covers a lot.
    const askPhotos = (ids: readonly TileId[], rank: number) => {
      for (const id of ids) {
        const key = photoKey(id), photo = this.photos.get(key), known = this.photoWishes.get(key);
        if (photo) photo.usedMs = now;
        else if (!this.photosPending.has(key) && (this.failed.get(key) ?? 0) <= now && (!known || known.rank >= rank || now - known.atMs > 50)) this.photoWishes.set(key, { id, rank, atMs: now });
      }
    };
    if (sweeping || wide && !still) {
      // As sharp as lasts a second in view, and the ones it is heading for.
      const lasting = Math.max(PHOTO_LEAST_ZOOM, Math.min(sharpest, Math.floor(Math.log2(mapM / (1000 * metresAMs))))), under = Math.max(PHOTO_LEAST_ZOOM, lasting - 2);
      const then = (z: number, ms: number) => photoLevel(z, at.x + view.speed.x * ms, at.y + view.speed.y * ms).ids;
      askPhotos(photoLevel(lasting).ids, 0);
      // A coarser one, sixteen times as large, lies ready for when they come too late.
      askPhotos(photoLevel(under).ids, 0); askPhotos(then(under, 1600), 1);
      askPhotos(then(lasting, 800), 1); askPhotos(then(lasting, 1600), 2);
    } else if (!whole) {
      askPhotos(photoLevel(sharpest).ids, 0);
    } else if (!still) askPhotos(photoLevel(Math.max(PHOTO_LEAST_ZOOM, sharpest - 2), at.x + view.speed.x * FAST_MS, at.y + view.speed.y * FAST_MS).ids, 1);
    let photo: ReturnType<typeof level> | null = null;
    if (!whole) for (let z = sharpest; z >= PHOTO_LEAST_ZOOM; z -= 1) {
      const item = photoLevel(z);
      if (item.have > 0 && (!photo || item.have / item.ids.length > photo.have / photo.ids.length)) photo = item;
      if (item.have === item.ids.length) break;
    }
    const bare = wide && photo !== null;
    if (chosen.have === 0 && !photo) return null;
    // Samples of rougher ground, or of another place, do not count towards a settled picture.
    const groundNow = `${chosen.z}|${chosen.have}|${photo ? `${photo.z}|${photo.have}` : ""}|${still}|${picture.timeS}`;
    if (view.sampled.ground !== groundNow) view.sampled = { ground: groundNow, count: 0 };

    // The window of pieces, rows from the south.
    const n = 2 ** chosen.z, tx = at.x * n, ty = at.y * n, x0 = Math.floor(tx) - WINDOW / 2, y0 = Math.floor(ty) - WINDOW / 2, pages = new Int32Array(WINDOW * WINDOW).fill(-1);
    const inView = new Set(chosen.ids.map(keyOf)), near: Piece[] = [];
    let topM = -Infinity, waves: number | null = null;
    for (let row = 0; row < WINDOW; row += 1) for (let column = 0; column < WINDOW; column += 1) {
      // One piece round those in view, for the shadows that fall in from it.
      if (Math.abs(row - WINDOW / 2 + 0.5) > 3 || Math.abs(column - WINDOW / 2 + 0.5) > 3) continue;
      const key = keyOf({ z: chosen.z, x: wrap(x0 + column, n), y: y0 + WINDOW - 1 - row }), piece = this.pieces.get(key);
      if (!piece || bare) continue;
      pages[row * WINDOW + column] = piece.layer;
      topM = Math.max(topM, piece.maxM);
      if (inView.has(key)) near.push(piece);
      waves ??= piece.waves;
    }
    if (near.length === 0) topM = 0;
    // The level the line of sight is aimed at, without steps from piece to piece.
    const mean = (cx: number, cy: number) => this.pieces.get(keyOf({ z: chosen.z, x: wrap(cx, n), y: cy }))?.meanM ?? near[0]?.meanM ?? 0;
    const mx = tx - 0.5, my = ty - 0.5, ix = Math.floor(mx), iy = Math.floor(my), fx = mx - ix, fy = my - iy;
    const referenceM = (mean(ix, iy) * (1 - fx) + mean(ix + 1, iy) * fx) * (1 - fy) + (mean(ix, iy + 1) * (1 - fx) + mean(ix + 1, iy + 1) * fx) * fy;
    const cellM = tileSideM(center.latitudeRad, chosen.z) / TILE_CELLS, fine = side * SUPERSAMPLE;

    const timed = this.time(), ended = () => { if (timed && this.timer) gl.endQuery(this.timer.TIME_ELAPSED_EXT); };
    const { ground, blur, sample, detect, display } = this.programs, { arrays, targets } = this;
    gl.useProgram(ground.program);
    ([["colourMap", arrays.colour], ["heightMap", arrays.height], ["shapeMap", arrays.shape], ["wallMap", arrays.wall], ["skyMap", arrays.sky], ["blockMap", arrays.block], ["photoMap", arrays.photo]] as const).forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); gl.uniform1i(ground.at(name), unit);
    });
    const three = (program: Program, name: string, value: readonly number[]) => gl.uniform3f(program.at(name), value[0]!, value[1]!, value[2]!);
    gl.uniform1iv(ground.at("pages"), pages);
    // The photos' own window, laid out the same way.
    const photoPages = new Int32Array(WINDOW * WINDOW).fill(-1);
    if (photo) {
      const m = 2 ** photo.z, px = at.x * m, py = at.y * m, left = Math.floor(px) - WINDOW / 2, top = Math.floor(py) - WINDOW / 2;
      for (let row = 0; row < WINDOW; row += 1) for (let column = 0; column < WINDOW; column += 1) {
        const held = this.photos.get(photoKey({ z: photo.z, x: wrap(left + column, m), y: top + WINDOW - 1 - row }));
        if (held) photoPages[row * WINDOW + column] = held.layer;
      }
      for (const id of photo.ids) { const held = this.photos.get(photoKey(id)); if (held) held.usedMs = now; }
      gl.uniform2f(ground.at("photoCentre"), (px - left) * TILE_CELLS, (top + WINDOW - py) * TILE_CELLS);
      gl.uniform1f(ground.at("photoCellM"), tileSideM(center.latitudeRad, photo.z) / TILE_CELLS);
    }
    const north = Math.max(-1.483, Math.min(1.483, center.latitudeRad));
    gl.uniform3f(ground.at("photoGlobe"), photo && sizeM > GLOBE_FROM_M ? TILE_CELLS * 2 ** photo.z / (2 * Math.PI) : 0, north, Math.log(Math.tan(Math.PI / 4 + north / 2)));
    gl.uniform1iv(ground.at("photoPages"), photoPages);
    gl.uniform2f(ground.at("centre"), (tx - x0) * TILE_CELLS, (y0 + WINDOW - ty) * TILE_CELLS);
    gl.uniform2f(ground.at("anchorM"), ...picture.anchorM);
    gl.uniform2f(ground.at("halfSize"), fine / 2, fine / 2);
    for (const [name, value] of [["cellsPerPixel", sizeM / fine / cellM], ["cellM", cellM], ["referenceM", referenceM], ["topM", topM], ["cloudHeightM", atmosphere.cloudHeightM], ["waveSpread", Math.max(0.002, 0.003 + 0.00512 * windSpeedMS - (waves ?? 0))]] as const) gl.uniform1f(ground.at(name), value);
    three(ground, "view", toSensor); three(ground, "sun", sun); three(ground, "sunBeam", air.sunBeam); three(ground, "sky", air.sky); three(ground, "path", air.path); three(ground, "through", air.viewTransmittance); three(ground, "cloudLight", air.cloudRadiance);
    three(ground, "missing", [0.075, 0.085, 0.05].map((albedo, band) => albedo / Math.PI * (air.sunBeam[band]! * Math.max(0, sun[2]) + air.sky[band]!) * air.viewTransmittance[band]! + air.path[band]!));
    const cover = atmosphere.cloudCover, cloudKey = `${cover}|${seed}`;
    if (cover > 0 && cover < 1 && this.clouds.key !== cloudKey) this.clouds = { key: cloudKey, value: cloudThreshold(cover, seed + 50) };
    gl.uniform1i(ground.at("clouds"), cover <= 0 ? 0 : cover >= 1 ? 2 : 1); gl.uniform1f(ground.at("cloudThreshold"), this.clouds.value); gl.uniform1i(ground.at("cloudSeed"), seed + 50);
    gl.uniform1i(ground.at("shadows"), picture.settings.shadows === false ? 0 : 1);
    this.into(targets.fine, fine, fine);
    // `into` may have bound its texture over the first unit.
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, arrays.colour);
    this.fill();

    const sigmaPx = Math.hypot(0.45 * OPTICAL_BAND_CENTRES_UM[1] * 1e-6 / sensor.apertureDiameterM * rangeM / pixelM, 0.35);
    for (const [from, to, width, height, along] of [[targets.fine, targets.half, side, fine, [1, 0]], [targets.half, targets.radiance, side, side, [0, 1]]] as const) {
      this.into(to, width, height);
      this.from(blur, from.texture);
      gl.uniform2i(blur.at("along"), along[0], along[1]); gl.uniform1i(blur.at("gather"), SUPERSAMPLE); gl.uniform1f(blur.at("sigma"), sigmaPx * SUPERSAMPLE);
      this.fill();
    }

    // Exposure and display curve follow a sample of the picture, a few times a second.
    const maxDn = 2 ** sensor.bits - 1, white = [0, 1, 2].map(band => (air.sunBeam[band]! * Math.max(0, sun[2]) + air.sky[band]!) * air.viewTransmittance[band]!);
    const measure = (radiance: Float32Array): void => {
      const kept: number[] = [];
      for (let index = 0; index < radiance.length; index += 4) if (radiance[index + 3]! > 0.99) kept.push(index);
      if (kept.length < 200) return;
      const set = detectorGain(Float32Array.from(kept, index => radiance[index + 1]!), sensor, false), dn = new Uint16Array(kept.length * 3);
      kept.forEach((index, k) => { for (let band = 0; band < 3; band += 1) { const electrons = radiance[index + band]! * set.gain; dn[k * 3 + band] = Math.round(Math.min(1, Math.max(0, electrons + Math.sqrt(electrons + sensor.readNoiseElectrons ** 2) * this.draws()) / sensor.fullWellElectrons) * maxDn); } });
      view.gain = set.gain;
      view.sampled.count += 1;
      view.stretches = [...view.stretches.slice(1 - SAMPLES), opticalStretch({ width: kept.length, height: 1, bits: sensor.bits, dn, whiteBalance: [white[0]! / white[1]!, 1, white[2]! / white[1]!], geometry: { sunElevationRad: Math.asin(sun[2]), viewZenithRad: Math.acos(toSensor[2]) }, radiometry: { exposureGain: set.gain / set.fixedGain } })];
    };
    if (view.reading) {
      const { buffer, sync } = view.reading;
      if (gl.clientWaitSync(sync, 0, 0) !== gl.TIMEOUT_EXPIRED) {
        const out = new Float32Array(SAMPLE_PX * SAMPLE_PX * 4);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteBuffer(buffer); gl.deleteSync(sync);
        view.reading = null;
        measure(out);
      }
    }
    if (view.stretches.length === 0 || (!view.reading && now - view.sampledMs > SAMPLE_MS)) {
      view.sampledMs = now;
      this.into(targets.sample, SAMPLE_PX, SAMPLE_PX);
      this.from(sample, targets.radiance.texture);
      gl.uniform2f(sample.at("size"), SAMPLE_PX, SAMPLE_PX);
      this.fill();
      if (view.stretches.length === 0) {
        const out = new Float32Array(SAMPLE_PX * SAMPLE_PX * 4);
        gl.readPixels(0, 0, SAMPLE_PX, SAMPLE_PX, gl.RGBA, gl.FLOAT, out);
        measure(out);
        if (view.stretches.length === 0) { ended(); return null; }
      } else {
        const buffer = gl.createBuffer()!;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer); gl.bufferData(gl.PIXEL_PACK_BUFFER, SAMPLE_PX * SAMPLE_PX * 16, gl.STREAM_READ);
        gl.readPixels(0, 0, SAMPLE_PX, SAMPLE_PX, gl.RGBA, gl.FLOAT, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        view.reading = { buffer, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)! };
      }
    }

    this.into(targets.detected, side, side);
    this.from(detect, targets.radiance.texture);
    gl.uniform1f(detect.at("gain"), view.gain); gl.uniform1f(detect.at("readNoise"), sensor.readNoiseElectrons); gl.uniform1f(detect.at("fullWell"), sensor.fullWellElectrons); gl.uniform1f(detect.at("maxDn"), maxDn);
    gl.uniform1ui(detect.at("seed"), (Math.random() * 4294967296) >>> 0);
    this.fill();

    const curve = meanStretch(view.stretches), fixedGain = detectorGain(new Float32Array(1), { ...sensor, exposure: "fixed" }, false).fixedGain, regain = view.gain / fixedGain / (curve.gain ?? 1), exposure = curve.exposure / regain;
    this.into(null, side, side);
    this.from(display, targets.detected.texture);
    three(display, "low", curve.low.map(value => value * regain)); three(display, "balance", curve.scale);
    gl.uniform1f(display.at("exposure"), exposure); gl.uniform1f(display.at("white"), curve.white); gl.uniform1f(display.at("maxDn"), maxDn);
    gl.uniform1f(display.at("quiet"), Math.max(0, Math.min(1, (exposure * maxDn - 6) / 8)));
    gl.uniform1f(display.at("detail"), 0.35 + 0.65 * Math.min(1, Math.asin(sun[2]) * 180 / Math.PI / 6));
    gl.uniform1i(display.at("linear"), picture.shot.stretch ? 0 : 1);
    this.fill();
    ended();
    return { source: this.canvas, side, complete: still && view.sampled.count > SAMPLES && (wide ? photo?.z === sharpest && photo.have === photo.ids.length : whole && chosen.z === Math.max(fit, finer)), photo: photo !== null };
  }

  /** One finished picture, or null if its ground does not come. */
  async still(picture: GpuPicture, patienceMs = 12_000): Promise<ImageData | null> {
    const view = newGpuViewState(), started = performance.now();
    try {
      while (performance.now() - started < patienceMs && !this.signal.aborted && !this.lost) {
        const drawn = this.draw(view, picture);
        this.pump();
        if (drawn?.complete) {
          const copy = new OffscreenCanvas(drawn.side, drawn.side), context = copy.getContext("2d")!;
          context.drawImage(drawn.source, 0, drawn.source.height - drawn.side, drawn.side, drawn.side, 0, 0, drawn.side, drawn.side);
          return context.getImageData(0, 0, drawn.side, drawn.side);
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return null;
    } finally { this.forget(view); }
  }

  /** Times a picture now and then: true if this is one. */
  private time(): boolean {
    const { gl, timer } = this;
    if (!timer) return false;
    if (this.timing) {
      if (!gl.getQueryParameter(this.timing, gl.QUERY_RESULT_AVAILABLE)) return false;
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) this.chipMs = gl.getQueryParameter(this.timing, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(this.timing);
    }
    this.timing = gl.createQuery();
    if (this.timing) gl.beginQuery(timer.TIME_ELAPSED_EXT, this.timing);
    return this.timing !== null;
  }

  /** Lets go of what a closed view was waiting for. */
  forget(view: GpuViewState): void {
    if (view.reading) { this.gl.deleteBuffer(view.reading.buffer); this.gl.deleteSync(view.reading.sync); view.reading = null; }
  }

  stop(): void { this.gl.getExtension("WEBGL_lose_context")?.loseContext(); }
}
