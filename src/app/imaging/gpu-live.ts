// Live pictures of real ground drawn on the graphics chip, by day and by night. The ground
// comes in pieces (core/imaging/ground-tile.ts) that workers build once and that stay on the
// chip, so a view that moves only draws again. core/imaging/optical.ts, which draws everything
// else, is the reference for this one.
import { type TileId, tilePosition } from "../../core/imaging/ground-map.ts";
import { TILE_BLOCKS, TILE_CELLS, TILE_SPAN, tileFrame, tileSceneSideM, tileSideM, tileZoomFor, type GroundTile } from "../../core/imaging/ground-tile.ts";
import { SCRUB, TINT, YARDS } from "../../core/imaging/scene.ts";
import { cloudThreshold, detectorGain, framedGround, FULL_MOON_RATIO, gaussianSource, isDark, meanStretch, moonPhaseFactor, OPTICAL_BAND_CENTRES_UM, opticalDepths, type OpticalFrame, type OpticalSensor, opticalStretch, unresolvedSlopeVariance, SOLAR_BAND_IRRADIANCE_1AU, type OpticalStretch, prepare, whiteRadiance } from "../../core/imaging/optical.ts";
import { localFrame } from "../../core/imaging/geometry.ts";
import { type Heights, HILL_WINDOW, hillTiles, type HillTiles, hillZoom, stretchesOf, TALLEST_M } from "../../core/imaging/hills.ts";
import { type SensorSight, sightGround } from "../../core/imaging/sensor-view.ts";
import type { SpaceLook } from "../../core/imaging/space-view.ts";
import type { GeodeticPosition, Vector3 } from "../../core/types.ts";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../core/constants.ts";
import type { ImagingClient } from "./imaging-client.ts";
import { fetchGround, fetchHeights, fetchPhoto, missingTiles, PHOTO_LEAST_ZOOM, PHOTO_MOST_ZOOM } from "./map-source.ts";
import { Pace } from "./gpu-pace.ts";
import { AUREOLE, AUREOLE_STEP, BLUR, DETECT, DISPLAY, GLOBE, GLOBE_TILES, GROUND, SAMPLE, SHRINK, SKY, SUPERSAMPLE, VERTEX, WINDOW } from "./gpu-shaders.ts";
import { type OpticalShot, type OpticalView, WIDEST_BUILT_M } from "./shot.ts";

/** Below this height of the Sun lamps start to matter. A photo has none, so it no longer stands for the ground. */
export const GPU_LEAST_SUN_RAD = 5 * Math.PI / 180;
export const GPU_MOST_PX = 576;
/** Pieces kept on the chip, about 2 MB each, and on a phone or tablet. One picture takes only so many. */
const LAYERS = 96, FEW_LAYERS = 48, MOST_PIECES = 40;
/** Twice as many pieces as a picture may reach from its middle, which can lie anywhere in the window's fifth. */
const MOST_SPAN = WINDOW - 2;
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
/** Height tiles kept on the chip, 0.25 MB each, how many are fetched at once, and the most one picture takes: about 3 MB to download. */
const HILL_LAYERS = 64, MOST_HILLS_PENDING = 4, MOST_HILLS = 26, MOST_FIRST_HILLS = 6;
/** Hills are this many pixels coarser than the picture, and the first ones this many levels coarser again. */
const HILL_CELL_PX = 2, FIRST_HILLS_COARSER = 3;
/** Lines of sight each way that a perspective picture's photos are chosen by. */
const SIGHT_RAYS = 16;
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
  /** The speed between the latest two pictures alone. */
  step: { readonly x: number; readonly y: number };
  movedMs: number;
  /** The highest and lowest ground in the latest picture, from the level it is aimed at, m: they shift what a slanted view takes in. */
  relief: { highM: number; lowM: number };
}
export const newGpuViewState = (): GpuViewState => ({ gain: 0, stretches: [], sampled: { ground: "", count: 0 }, sampledMs: -Infinity, reading: null, place: null, speed: { x: 0, y: 0 }, step: { x: 0, y: 0 }, movedMs: 0, relief: { highM: 0, lowM: 0 } });

export interface GpuPicture {
  readonly shot: OpticalShot;
  readonly settings: OpticalShot["settings"];
  readonly seed: number;
  readonly yards?: number | undefined;
  readonly scrub?: number | undefined;
  readonly snowM?: number | undefined;
  /** MapSceneOptions.tint. */
  readonly tint?: number | undefined;
  readonly greenness?: number | undefined;
  readonly center: GeodeticPosition;
  readonly looking: OpticalView;
  /** Side of the ground shown, laid out north up; or with a frame, what the camera itself sees. */
  readonly sizeM: number;
  readonly frame?: OpticalFrame | undefined;
  /** How many views share the pieces. */
  readonly sharers?: number;
  /** Across. */
  readonly mostPx: number;
  readonly timeS: number;
  /** Of the centre, from the clouds' origin. */
  readonly anchorM: readonly [number, number];
  /** One of a stretch whose ground was asked for beforehand: no more is asked for than it shows. With its ground built, or as a photo of this zoom. */
  readonly skim?: { readonly photoZoom: number | null } | undefined;
}

/** A picture in perspective of what a sensor sees, however much of the Earth that is. */
export interface GpuSight {
  readonly shot: OpticalShot;
  readonly settings: OpticalShot["settings"];
  readonly seed: number;
  readonly sight: SensorSight;
  readonly look: SpaceLook;
  /** From the middle of the ground in view. */
  readonly looking: OpticalView;
  readonly sharers?: number;
  readonly mostPx: number;
  readonly anchorM: readonly [number, number];
  /** One of a clip's: finished as soon as its photos are there. */
  readonly running?: boolean;
}
interface Exposure {
  readonly side: number; readonly high: number; readonly rangeM: number; readonly pixelM: number; readonly dark: boolean; readonly sensor: OpticalSensor; readonly unit: number;
  readonly white: readonly number[]; readonly sun: Vector3; readonly viewZ: number; readonly linear: boolean; readonly now: number;
  /** Some of the picture is off the Earth. */
  readonly sky?: boolean;
  /** Radiance of the air itself, if no more than that is to be taken for haze. */
  readonly haze?: readonly number[];
  /** Shadows on high ground have less haze before them than the rest: they do not tell how much there is. */
  readonly hilly?: boolean;
}

interface Piece { readonly layer: number; readonly meanM: number; readonly minM: number; readonly maxM: number; readonly lampMean: readonly number[]; readonly waves: number | null; readonly groundKey: string; timeS: number; builtMs: number; usedMs: number }
interface Wish { readonly key: string; readonly id: TileId; readonly seed: number; readonly yards: number; readonly scrub: number; readonly snowM: number; readonly tint: number; readonly greenness: number; readonly windSpeedMS: number; readonly timeS: number; readonly rank: number; readonly atMs: number }
interface Program { readonly program: WebGLProgram; readonly at: (name: string) => WebGLUniformLocation | null }
interface Target { readonly texture: WebGLTexture; readonly frame: WebGLFramebuffer; width: number; height: number }

/** Whether so many new tiles of a kind may be fetched now. */
export type Spend = (count: number, of: "map" | "photos" | "hills") => boolean;

const wrap = (x: number, n: number): number => ((x % n) + n) % n;

export class GpuLive {
  /** Goes up when ground arrives. */
  revision = 0;
  /** Milliseconds of the chip's time the latest pictures took, where it can be measured. */
  chipMs: number | null = null;
  readonly pace = new Pace();
  private rounds: { readonly sync: WebGLSync; readonly sentMs: number }[] = [];
  private lookedMs = 0;
  /** When ground or a photo last went to the chip, which takes it a while. */
  private storedMs = -Infinity;
  private built = false;
  private readonly canvas = new OffscreenCanvas(GPU_MOST_PX, GPU_MOST_PX);
  private readonly gl: WebGL2RenderingContext;
  private readonly programs: Record<"ground" | "globe" | "sky" | "blur" | "shrink" | "aureole" | "sample" | "detect" | "display", Program>;
  private readonly arrays: Record<"colour" | "height" | "shape" | "made" | "lamp" | "glow" | "sky" | "block" | "photo", WebGLTexture>;
  private readonly targets: Record<"fine" | "half" | "radiance" | "small" | "smallHalf" | "tight" | "wide" | "glowing" | "sample" | "detected", Target>;
  private readonly rim: WebGLTexture;
  private readonly skyFrame: WebGLFramebuffer;
  private readonly pieces = new Map<string, Piece>();
  private readonly layers = globalThis.matchMedia?.("(pointer: coarse)").matches ? FEW_LAYERS : LAYERS;
  private readonly free = Array.from({ length: this.layers }, (_, k) => k);
  private readonly pending = new Set<string>();
  private wishes = new Map<string, Wish>();
  private readonly photos = new Map<string, { readonly layer: number; usedMs: number }>();
  private photoWishes = new Map<string, { readonly id: TileId; readonly rank: number; readonly atMs: number }>();
  private readonly photosPending = new Set<string>();
  /** How long a photo takes to come, lately. */
  private photoMs = 250;
  /** Heights for the hills of slanted photos, from the first picture that wants them. */
  private hillMap: WebGLTexture | null = null;
  private readonly hills = new Map<string, { readonly layer: number; readonly mostM: number; usedMs: number }>();
  private hillWishes = new Map<string, { readonly id: TileId; readonly rank: number; readonly atMs: number }>();
  private readonly hillsPending = new Set<string>();
  private readonly failed = new Map<string, number>();
  private readonly timer: { readonly TIME_ELAPSED_EXT: number; readonly GPU_DISJOINT_EXT: number } | null;
  private timing: WebGLQuery | null = null;
  private readonly client: ImagingClient;
  private readonly spend: Spend;
  private readonly signal: AbortSignal;
  private readonly draws = gaussianSource(7);
  /** The whole Earth by day and by night, from the first picture that needs them. */
  private world: { readonly day: WebGLTexture; readonly night: WebGLTexture } | "coming" | null = null;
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
    this.programs = { ground: build(GROUND), globe: build(GLOBE), sky: build(SKY), blur: build(BLUR), shrink: build(SHRINK), aureole: build(AUREOLE), sample: build(SAMPLE), detect: build(DETECT), display: build(DISPLAY) };
    const array = (format: number, side: number, layers = this.layers) => { const texture = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, side, side, layers); this.nearest(gl.TEXTURE_2D_ARRAY); return texture; };
    this.arrays = { colour: array(gl.RGBA8, TILE_CELLS), height: array(gl.R32F, TILE_SPAN), shape: array(gl.RGBA16F, TILE_CELLS), made: array(gl.RGBA16UI, TILE_CELLS), lamp: array(gl.RGBA8, TILE_CELLS), glow: array(gl.RGBA8, TILE_BLOCKS), sky: array(gl.R8, TILE_CELLS), block: array(gl.R32F, TILE_BLOCKS), photo: array(gl.RGBA8, TILE_CELLS, PHOTO_LAYERS) };
    this.rim = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.rim);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, TILE_SPAN, TILE_SPAN);
    this.nearest(gl.TEXTURE_2D);
    this.skyFrame = gl.createFramebuffer()!;
    const target = (): Target => ({ texture: gl.createTexture()!, frame: gl.createFramebuffer()!, width: 0, height: 0 });
    this.targets = { fine: target(), half: target(), radiance: target(), small: target(), smallHalf: target(), tight: target(), wide: target(), glowing: target(), sample: target(), detected: target() };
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
      if (looked < LOOK_MS && this.storedMs < sentMs - LOOK_MS) this.pace.took(now - sentMs);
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
    put(this.arrays.made, TILE_CELLS, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, tile.made);
    put(this.arrays.lamp, TILE_CELLS, gl.RGBA, gl.UNSIGNED_BYTE, tile.lamps);
    put(this.arrays.glow, TILE_BLOCKS, gl.RGBA, gl.UNSIGNED_BYTE, tile.glow);
    put(this.arrays.block, TILE_BLOCKS, gl.RED, gl.FLOAT, tile.blockMaxM);
    // Open sky over each cell, once and for all.
    this.from(this.programs.sky, this.rim, "heights");
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TILE_SPAN, TILE_SPAN, gl.RED, gl.FLOAT, tile.heightM);
    gl.uniform1f(this.programs.sky.at("cellM"), tileFrame(id).sizeM / TILE_CELLS);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.skyFrame);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.arrays.sky, 0, layer);
    gl.viewport(0, 0, TILE_CELLS, TILE_CELLS);
    this.fill();
    this.pieces.set(key, { layer, meanM: tile.meanM, minM: tile.minM, maxM: tile.maxM, lampMean: tile.lampMean, waves: tile.waveSlopeVariance, groundKey, timeS, builtMs: now, usedMs: Math.max(now, known?.usedMs ?? 0) });
    this.storedMs = performance.now();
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
    this.pumpHills();
    const now = performance.now(), wanted = [...this.wishes.values()].filter(wish => now - wish.atMs < 250).sort((a, b) => a.rank - b.rank);
    this.wishes = new Map(wanted.map(wish => [wish.key, wish]));
    for (const wish of wanted) {
      if (this.pending.size >= MOST_PENDING) return;
      // Ground that is only a little out of date gives way to ground that is missing.
      if (this.pieces.has(wish.key) && this.pending.size >= MOST_PENDING / 2) return;
      const { center } = tileFrame(wish.id), sideM = tileSceneSideM(tileFrame(wish.id));
      if (!this.spend(missingTiles(center, sideM, PIECE_TILES, wish.tint > 0), "map")) return; // Nothing less wanted may use up what this waits for.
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
      void fetchPhoto(id, this.signal).then(bitmap => { this.photoMs += 0.3 * (performance.now() - now - this.photoMs); if (!this.signal.aborted && !this.lost) this.storePhoto(key, bitmap); bitmap.close(); }).catch(() => {
        // Without photos a sweep waits for the map: no more is lost.
        this.failed.set(key, performance.now() + 30_000);
      }).finally(() => { this.photosPending.delete(key); });
    }
  }

  /** Starts on the most wanted heights. */
  private pumpHills(): void {
    const now = performance.now(), wanted = [...this.hillWishes].filter(([, wish]) => now - wish.atMs < 250).sort((a, b) => a[1].rank - b[1].rank);
    this.hillWishes = new Map(wanted);
    for (const [key, { id }] of wanted) {
      if (this.hillsPending.size >= MOST_HILLS_PENDING || !this.spend(1, "hills")) return;
      this.hillWishes.delete(key);
      this.hillsPending.add(key);
      void fetchHeights(id, this.signal).then(heights => { if (!this.signal.aborted && !this.lost) this.storeHills(key, heights); }).catch(() => {
        // Without heights the ground is level, as it is with the switch off.
        this.failed.set(key, performance.now() + 30_000);
        this.revision += 1;
      }).finally(() => { this.hillsPending.delete(key); });
    }
  }

  private storeHills(key: string, { heightM, mostM }: Heights): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0);
    if (!this.hillMap) {
      this.hillMap = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hillMap);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R32F, TILE_CELLS, TILE_CELLS, HILL_LAYERS);
      this.nearest(gl.TEXTURE_2D_ARRAY);
    }
    let layer = this.hills.size;
    if (layer >= HILL_LAYERS) {
      const [oldest, tile] = [...this.hills].reduce((a, b) => a[1].usedMs <= b[1].usedMs ? a : b);
      this.hills.delete(oldest);
      layer = tile.layer;
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hillMap);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, TILE_CELLS, TILE_CELLS, 1, gl.RED, gl.FLOAT, heightM);
    this.hills.set(key, { layer, mostM, usedMs: performance.now() });
    this.storedMs = performance.now();
    this.revision += 1;
  }

  /** The hills in a sensor's view, and whether they are all there. Coarse ones come first: they say how tall the rest may be, and so how much ground is in view. */
  private hillsFor({ sight, sharers }: GpuSight, middle: { readonly x: number; readonly y: number }, latitudeRad: number, pixelRad: number, finestZoom: number, now: number): { readonly whole: boolean; readonly drawn: { readonly tiles: HillTiles; readonly cells: Int32Array; readonly mostM: number } | null } {
    const none = { whole: true, drawn: null }, all = stretchesOf(sight, middle, TALLEST_M), nearM = Math.min(...all.map(item => item.nearM));
    // From afar no mountain stands a pixel high.
    if (all.length === 0 || TALLEST_M < nearM * pixelRad) return none;
    const zoom = Math.min(finestZoom, hillZoom(latitudeRad, HILL_CELL_PX * nearM * pixelRad)), keyOf = ({ z, x, y }: TileId) => `hills/${z}/${x}/${y}`;
    const ask = (ids: readonly TileId[], rank: number) => {
      const have: { readonly layer: number; readonly mostM: number }[] = [];
      let whole = true;
      for (const id of ids) {
        const key = keyOf(id), tile = this.hills.get(key);
        if (tile) { tile.usedMs = now; have.push(tile); continue; }
        if ((this.failed.get(key) ?? 0) > now) continue;
        whole = false;
        if (!this.hillsPending.has(key)) this.hillWishes.set(key, { id, rank, atMs: now });
      }
      return { have, whole };
    };
    const first = hillTiles(all, middle, zoom - FIRST_HILLS_COARSER, MOST_FIRST_HILLS);
    if (!first) return none;
    const start = ask(first.ids, 0);
    if (!start.whole) return { whole: false, drawn: null };
    // Coarse tiles are averages: the peaks stand higher.
    const tallest = Math.max(0, ...start.have.map(tile => tile.mostM)), highM = Math.min(TALLEST_M, 1.15 * tallest + 150);
    if (highM < nearM * pixelRad || tallest < 30) return none;
    const tiles = hillTiles(stretchesOf(sight, middle, highM), middle, zoom, Math.min(MOST_HILLS, Math.floor(0.8 * HILL_LAYERS / Math.max(1, sharers ?? 1)) - MOST_FIRST_HILLS)) ?? first, fine = ask(tiles.ids, 1);
    // Every tile of the window from the sharpest there is of it.
    const cells = new Int32Array(4 * HILL_WINDOW ** 2).fill(-1), n = 2 ** tiles.z;
    let mostM = 0;
    for (let row = 0; row < HILL_WINDOW; row += 1) for (let column = 0; column < HILL_WINDOW; column += 1) {
      const x = wrap(tiles.x0 + column, n), y = tiles.y0 + row, at = 4 * (row * HILL_WINDOW + column);
      cells[at + 1] = 0;
      for (let up = 0; y < n && tiles.z - up >= first.z; up += 1) {
        const tile = this.hills.get(keyOf({ z: tiles.z - up, x: x >> up, y: y >> up }));
        if (!tile) continue;
        cells.set([tile.layer, up, x & (1 << up) - 1, y & (1 << up) - 1], at);
        mostM = Math.max(mostM, tile.mostM);
        break;
      }
    }
    return { whole: fine.whole, drawn: mostM > 0 ? { tiles, cells, mostM: mostM + 1 } : null };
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
    this.storedMs = performance.now();
    this.revision += 1;
  }

  private async fetch(wish: Wish, center: GeodeticPosition, sideM: number): Promise<void> {
    const { ground, key: groundKey } = await fetchGround(center, sideM, this.signal, PIECE_TILES, wish.tint > 0);
    const tile = await this.client.groundTile({ tile: wish.id, seed: wish.seed, yards: wish.yards, scrub: wish.scrub, snowM: wish.snowM, tint: wish.tint, greenness: wish.greenness, timeS: wish.timeS, windSpeedMS: wish.windSpeedMS, ground, groundKey });
    if (!this.signal.aborted && !this.lost) this.store(wish.key, wish.id, tile, groundKey, wish.timeS);
  }

  // --- Pictures --------------------------------------------------------------------------------

  /** The view is somewhere else now: that says nothing of how fast it goes. */
  jumped(view: GpuViewState): void { view.place = null; view.speed.x = view.speed.y = 0; view.step = { x: 0, y: 0 }; view.movedMs = performance.now(); }

  /** Keeps track of how fast a view goes. Its place on the map. */
  private follow(view: GpuViewState, center: GeodeticPosition, now: number): { readonly x: number; readonly y: number } {
    const at = tilePosition(center.latitudeRad, center.longitudeRad, 0), last = view.place;
    if (last && now > last.atMs) {
      const moved = at.x !== last.x || at.y !== last.y, share = Math.min(1, (now - last.atMs) / 120), step = { x: (at.x - last.x) / (now - last.atMs), y: (at.y - last.y) / (now - last.atMs) };
      // One leap, as when the clock is set, is no speed: only a second one says that it goes on.
      const { x, y } = Math.hypot(step.x, step.y) > 4 * Math.hypot(view.step.x, view.step.y) ? view.step : step;
      view.step = step;
      if (moved) view.movedMs = now;
      view.speed.x += share * (x - view.speed.x);
      view.speed.y += share * (y - view.speed.y);
    }
    view.place = { ...at, atMs: now };
    return at;
  }

  private loadWorld(): void {
    this.world = "coming";
    const load = async (name: string): Promise<ImageBitmap> => {
      const response = await fetch(new URL(`textures/${name}`, document.baseURI), { signal: this.signal });
      if (!response.ok) throw new Error(`The Earth map did not load (HTTP ${response.status}).`);
      return createImageBitmap(await response.blob());
    };
    void Promise.all([load("earth-day-4k.webp"), load("earth-night-4k.webp")]).then(bitmaps => {
      if (this.signal.aborted || this.lost) return;
      const { gl } = this, [day, night] = bitmaps.map(bitmap => {
        const texture = gl.createTexture()!;
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap); gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        bitmap.close();
        return texture;
      });
      this.world = { day: day!, night: night! };
      this.storedMs = performance.now();
      this.revision += 1;
    }).catch((error: unknown) => { if (!this.signal.aborted) { console.warn("The Earth map for a live view did not arrive:", error); setTimeout(() => { this.world = null; }, 30_000); } });
  }

  /** Draws what a sensor sees in perspective, as `draw` does. Null until the Earth's maps are there. */
  drawSight(view: GpuViewState, picture: GpuSight): ReturnType<GpuLive["draw"]> {
    const { gl, world } = this, { sight, look, looking, seed, settings } = picture, { center } = sight, now = performance.now();
    if (world === null) this.loadWorld();
    if (world === null || world === "coming") return null;
    // A sensor can see right up to the limb; the exposure is set as for the lowest view there is a picture of.
    const [e, n, u] = looking.sensorLocalM, sensorLocalM: Vector3 = [e, n, Math.max(u, 0.09 * Math.hypot(e, n))];
    const made = prepare({ seed, cells: 1, cellM: 1, sizeM: 1 }, { ...looking, ...settings, sensorLocalM, seed }), { air, sun, view: toSensor, sensor, atmosphere } = made, rangeM = Math.hypot(e, n, u);
    const widthM = 2 * rangeM * sight.halfWide, side = Math.max(16, Math.min(picture.mostPx, GPU_MOST_PX, Math.round(widthM / (rangeM * sensor.ifovRad)))), high = Math.max(8, Math.min(2 * GPU_MOST_PX, Math.round(side * sight.halfTall / sight.halfWide))), pixelM = widthM / side;
    const at = this.follow(view, center, now), still = picture.running === true || now - view.movedMs > STILL_MS, mapM = tileSideM(center.latitudeRad, 0), metresAMs = still ? 0 : Math.hypot(view.speed.x, view.speed.y) * mapM;

    // The photos it takes: each part of the picture as sharp as it can show, or as lasts a second in view.
    const finest = still ? PHOTO_MOST_ZOOM : Math.max(PHOTO_LEAST_ZOOM, Math.min(PHOTO_MOST_ZOOM, Math.floor(Math.log2(mapM / Math.max(1, 1000 * metresAMs))))), pixelRad = 2 * sight.halfWide / side;
    const rays: { readonly x: number; readonly y: number; readonly z: number }[] = [];
    let sky = false;
    // A middle nearer the pole than photos go counts as the photos' edge.
    const middle = Math.max(-1.484, Math.min(1.484, center.latitudeRad)), from = tilePosition(middle, center.longitudeRad, 0);
    const hills = picture.shot.terrain ? this.hillsFor(picture, from, middle, pixelRad, finest, now) : null, relief = hills?.drawn ?? null;
    for (let row = 0; row <= SIGHT_RAYS; row += 1) for (let column = 0; column <= SIGHT_RAYS; column += 1) {
      // Hills bring nearer ground into view.
      for (const heightM of relief ? [0, relief.mostM / 2, relief.mostM] : [0]) {
        const ground = sightGround(sight, 2 * column / SIGHT_RAYS - 1, 2 * row / SIGHT_RAYS - 1, heightM);
        if (!ground) { sky ||= heightM === 0; continue; }
        const { latitudeRad, longitudeRad, sineElevation } = ground;
        if (Math.abs(latitudeRad) < 1.4835) rays.push({ ...tilePosition(latitudeRad, longitudeRad, 0), z: Math.min(finest, tileZoomFor(latitudeRad, 1.05 * ground.rangeM * pixelRad / Math.sqrt(Math.max(0.02, sineElevation)), PHOTO_LEAST_ZOOM, PHOTO_MOST_ZOOM)) });
      }
    }
    const most = Math.min(GLOBE_TILES - 16, Math.floor(0.7 * PHOTO_LAYERS / Math.max(1, picture.sharers ?? 1))), photoKey = (id: TileId) => `photo/${id.z}/${id.x}/${id.y}`;
    const tilesAt = (coarser: number): Map<string, TileId> => {
      const found = new Map<string, TileId>();
      for (const { x, y, z } of rays) { const zoom = Math.max(PHOTO_LEAST_ZOOM, z - coarser), count = 2 ** zoom, id = { z: zoom, x: wrap(Math.floor(x * count), count), y: Math.floor(y * count) }; found.set(photoKey(id), id); }
      return found;
    };
    let coarser = 0, wanted = tilesAt(0);
    while (wanted.size > most && coarser < 10) { coarser += 1; wanted = tilesAt(coarser); }
    // A few that each cover a lot come first, and show until the others do.
    const under = tilesAt(coarser + 3), shown = new Map<string, readonly [number, number, number, number]>();
    const ask = (ids: ReadonlyMap<string, TileId>, rank: number): boolean => {
      let whole = true;
      for (const [key, id] of ids) {
        const photo = this.photos.get(key);
        if (photo) { photo.usedMs = now; shown.set(key, [id.z, id.x, id.y, photo.layer]); continue; }
        if ((this.failed.get(key) ?? 0) > now) continue;
        whole = false;
        if (!this.photosPending.has(key)) this.photoWishes.set(key, { id, rank: rank + Math.min(0.9, Math.hypot(id.x + 0.5 - at.x * 2 ** id.z, id.y + 0.5 - at.y * 2 ** id.z) / 100), atMs: now });
      }
      return whole;
    };
    ask(under, 0);
    const whole = ask(wanted, 1), tiles = new Float32Array(GLOBE_TILES * 4), drawn = [...shown.values()].slice(0, GLOBE_TILES);
    drawn.forEach(([z, x, y, layer], k) => { tiles.set([z, from.x * 2 ** z - x, from.y * 2 ** z - y, layer], 4 * k); });
    const groundNow = `${drawn.length}|${coarser}|${still}|${relief?.tiles.z ?? 0}|${hills?.whole ?? true}`;
    if (view.sampled.ground !== groundNow) view.sampled = { ground: groundNow, count: 0 };

    const lamplit = sun[2] < Math.sin(GPU_LEAST_SUN_RAD), dark = isDark(sun), white = whiteRadiance(made, false), unit = lamplit ? Math.max(1, Math.min(1e4, 30 / Math.max(1e-9, white[1]!))) : 1;
    const timed = this.time(), { globe } = this.programs, { targets } = this, fine = side * SUPERSAMPLE, fineHigh = high * SUPERSAMPLE;
    this.into(targets.fine, fine, fineHigh);
    gl.useProgram(globe.program);
    const three = (name: string, value: readonly number[]) => gl.uniform3f(globe.at(name), value[0]!, value[1]!, value[2]!), times = (v: readonly number[], by: number) => v.map(part => part * by);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.arrays.photo); gl.uniform1i(globe.at("photoMap"), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, world.day); gl.uniform1i(globe.at("dayMap"), 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, world.night); gl.uniform1i(globe.at("nightMap"), 2);
    gl.uniform4fv(globe.at("tiles"), tiles); gl.uniform1i(globe.at("tileCount"), drawn.length);
    const body = [WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M], frame = localFrame(center), { illumination } = looking;
    const fixed = (v: Vector3) => [0, 1, 2].map(axis => v[0] * frame.east[axis]! + v[1] * frame.north[axis]! + v[2] * frame.up[axis]!);
    three("middle", [Math.cos(center.longitudeRad), Math.sin(center.longitudeRad), Math.sin(middle)]);
    three("from", sight.positionEcefM.map((value, axis) => value / body[axis]!)); three("bodyM", body);
    three("ahead", sight.ahead); three("right", times(sight.right, sight.halfWide)); three("up", times(sight.up, sight.halfTall));
    gl.uniform2f(globe.at("halfSize"), fine / 2, fineHigh / 2);
    three("sun", fixed(sun)); three("moonM", look.moonEcefM.map((value, axis) => (value - sight.positionEcefM[axis]!) / 1e6)); gl.uniformMatrix3fv(globe.at("inertial"), false, look.inertial.flat());
    three("origin", frame.originEcefM); three("east", frame.east); three("north", frame.north); gl.uniform2f(globe.at("anchorM"), ...picture.anchorM);
    const { rayleigh, aerosol } = opticalDepths(atmosphere.visibilityKm), distance = (149_597_870_700 / (illumination.sunDistanceM ?? 149_597_870_700)) ** 2;
    three("e0", times(SOLAR_BAND_IRRADIANCE_1AU, distance)); three("rayleigh", rayleigh); three("aerosol", aerosol);
    const cover = atmosphere.cloudCover;
    gl.uniform1i(globe.at("clouds"), cover <= 0 ? 0 : cover >= 1 ? 2 : 1); gl.uniform1i(globe.at("cloudSeed"), seed + 50);
    for (const [name, value] of [["moonScale", FULL_MOON_RATIO * moonPhaseFactor(illumination.moonPhaseAngleRad ?? 0)], ["unit", unit], ["waveSpread", 0.003 + 0.00512 * atmosphere.windSpeedMS], ["starLight", view.gain > 0 ? 0.3 * sensor.fullWellElectrons / view.gain : 0], ["sampleRad", pixelRad / SUPERSAMPLE], ["cloudHeightM", atmosphere.cloudHeightM], ["cloudThreshold", this.cloudsFor(cover, seed)]] as const) gl.uniform1f(globe.at(name), value);
    gl.uniform1i(globe.at("hills"), relief ? 1 : 0); gl.uniform1i(globe.at("hillMap"), 3);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D_ARRAY, relief ? this.hillMap : this.arrays.photo);
    if (relief) {
      const { tiles: { z, x0, y0 }, cells, mostM } = relief, n = 2 ** z, raised = body.map(radius => radius + mostM);
      gl.uniform4iv(globe.at("hillCells"), cells); gl.uniform4f(globe.at("hillAt"), n, from.x * n - x0, from.y * n - y0, tileSideM(middle, z) / TILE_CELLS);
      three("fromHigh", sight.positionEcefM.map((value, axis) => value / raised[axis]!)); three("highBodyM", raised); gl.uniform1f(globe.at("highM"), mostM);
    }
    this.fill();
    const developed = this.develop(view, { side, high, rangeM, pixelM, dark, sensor, unit, white, sun, viewZ: toSensor[2], linear: !picture.shot.stretch, now, sky, haze: air.path, hilly: relief !== null });
    if (timed && this.timer) gl.endQuery(this.timer.TIME_ELAPSED_EXT);
    if (!developed) return null;
    return { source: this.canvas, width: side, height: high, complete: still && whole && (hills?.whole ?? true) && (picture.running === true || view.sampled.count > SAMPLES), photo: drawn.length > 0, terrain: relief !== null };
  }

  private cloudsFor(cover: number, seed: number): number {
    const key = `${cover}|${seed}`;
    if (cover > 0 && cover < 1 && this.clouds.key !== key) this.clouds = { key, value: cloudThreshold(cover, seed + 50) };
    return this.clouds.value;
  }

  /** Asks for the ground of a picture to come. True once it is there. */
  ahead(view: GpuViewState, picture: GpuPicture): boolean { return this.paint(view, picture, true) === true; }

  /** Draws one picture; `source` then holds it in its lower left corner. Null when there is no ground to draw yet. */
  draw(view: GpuViewState, picture: GpuPicture): { readonly source: OffscreenCanvas; readonly width: number; readonly height: number; readonly complete: boolean; /** Some of it is a real satellite photo. */ readonly photo: boolean; /** With hills on it. */ readonly terrain?: boolean } | null {
    const drawn = this.paint(view, picture, false);
    return typeof drawn === "boolean" ? null : drawn;
  }

  private paint(view: GpuViewState, picture: GpuPicture, ahead: boolean): ReturnType<GpuLive["draw"]> | boolean {
    const { gl } = this, { center, sizeM, looking, seed, frame, yards = YARDS, scrub = SCRUB, snowM = 0, tint = TINT, greenness = 1 } = picture, now = performance.now();
    const made = prepare({ seed, cells: 1, cellM: sizeM, sizeM }, { ...looking, ...picture.settings, seed }), { air, sun, moon, view: toSensor, sensor, atmosphere, rangeM } = made;
    const widthM = frame?.widthM ?? sizeM, gsdM = rangeM * sensor.ifovRad / (frame ? 1 : Math.sqrt(toSensor[2])), side = Math.max(16, Math.min(picture.mostPx, GPU_MOST_PX, Math.round(widthM / gsdM))), pixelM = widthM / side;
    const high = frame ? Math.max(1, Math.min(2 * GPU_MOST_PX, Math.round(frame.heightM / pixelM))) : side;
    // Lamps, and a night that is theirs.
    const lamplit = sun[2] < Math.sin(GPU_LEAST_SUN_RAD), dark = isDark(sun);

    // Where it looks, and how fast that moves over the map.
    const at = ahead ? tilePosition(center.latitudeRad, center.longitudeRad, 0) : this.follow(view, center, now), { skim } = picture;

    const windSpeedMS = atmosphere.windSpeedMS, mapM = tileSideM(center.latitudeRad, 0);
    // The strip of level ground in a camera's own view, and what stands above or lies below that level in it: east, north, and half as far each way.
    const strip = frame ? (() => {
      const lean = Math.hypot(toSensor[0], toSensor[1]) / toSensor[2], depth = frame.heightM / toSensor[2], [rightE, rightN] = framedGround(looking.sensorLocalM, 1, 0);
      const near = Math.min(0.3 * depth, Math.max(0, view.relief.highM) * lean), far = Math.min(0.3 * depth, Math.max(0, -view.relief.lowM) * lean);
      return { rightE, rightN, awayE: -rightN, awayN: rightE, halfWide: widthM / 2 + 2 * pixelM, nearM: depth / 2 + near + 2 * pixelM, farM: depth / 2 + far + 2 * pixelM };
    })() : null;
    const keyOf = (id: TileId) => `${id.z}/${id.x}/${id.y}|${seed}|${yards}|${scrub}|${snowM}|${tint}|${greenness}|${windSpeedMS}`;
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
      if (strip) {
        // The tiles that a slanted box meets: apart along one of its sides or theirs, and they do not.
        const tileM = tileSideM(center.latitudeRad, z), { rightE, rightN, awayE, awayN, halfWide, nearM, farM } = strip, reach = (Math.abs(rightE) + Math.abs(rightN)) * tileM / 2;
        const corners = [-1, 1].flatMap(side => [-nearM, farM].map(away => [side * halfWide * rightE + away * awayE, side * halfWide * rightN + away * awayN] as const));
        const west = Math.min(...corners.map(c => c[0])), east = Math.max(...corners.map(c => c[0])), south = Math.min(...corners.map(c => c[1])), north = Math.max(...corners.map(c => c[1]));
        for (let ty = Math.max(0, Math.floor(y * n - north / tileM)); ty <= Math.min(n - 1, Math.floor(y * n - south / tileM)); ty += 1) for (let tx = Math.floor(x * n + west / tileM); tx <= Math.floor(x * n + east / tileM); tx += 1) {
          const e = (tx + 0.5 - x * n) * tileM, up = (y * n - ty - 0.5) * tileM, across = e * rightE + up * rightN, away = e * awayE + up * awayN;
          if (Math.abs(across) < halfWide + reach && away > -nearM - reach && away < farM + reach) ids.push({ z, x: wrap(tx, n), y: ty });
        }
        return { z, ids, have: ids.filter(there).length, span: 2 * Math.max(north, -south, east, -west) / tileM };
      }
      for (let ty = Math.max(0, Math.floor(y * n - up)); ty <= Math.min(n - 1, Math.floor(y * n + down)); ty += 1) for (let tx = Math.floor(x * n - across); tx <= Math.floor(x * n + across); tx += 1) ids.push({ z, x: wrap(tx, n), y: ty });
      return { z, ids, have: ids.filter(there).length, span: 2 * half };
    };
    // As fine as the picture can show, as far as there is room for the pieces.
    const room = Math.min(MOST_PIECES, Math.floor((this.layers - 4) / Math.max(1, picture.sharers ?? 1))), least = sizeM > 1.25 * WIDEST_BUILT_M ? 0 : Math.ceil(Math.log2(mapM / LARGEST_PIECE_M));
    const roomy = (z: number, most: number) => { while (z > least && ((item: ReturnType<typeof level>) => item.ids.length > most || item.span > MOST_SPAN)(level(z))) z -= 1; return z; };
    const finer = roomy(Math.max(least, tileZoomFor(center.latitudeRad, 1.05 * pixelM)), room), fit = Math.min(finer, Math.max(least, tileZoomFor(center.latitudeRad, MOVING_CELL_PX * pixelM)));
    const ask = (ids: readonly TileId[], rank: number, refresh = false) => {
      // From the middle outwards.
      const middle = (id: TileId) => Math.hypot(id.x + 0.5 - at.x * 2 ** id.z, id.y + 0.5 - at.y * 2 ** id.z);
      for (const id of ids) {
        const key = keyOf(id), piece = this.pieces.get(key);
        if (piece) {
          piece.usedMs = now;
          if (!refresh || Math.abs(picture.timeS - piece.timeS) < STALE_CLOCK_S || now - piece.builtMs < STALE_WALL_MS) continue;
        }
        this.wish({ key, id, seed, yards, scrub, snowM, tint, greenness, windSpeedMS, timeS: picture.timeS, rank: piece ? 9 : rank + Math.min(0.9, middle(id) / 100), atMs: now });
      }
    };
    const still = !skim && now - view.movedMs > STILL_MS, metresAMs = still || skim ? 0 : Math.hypot(view.speed.x, view.speed.y) * mapM;
    // A wide view is the photo and no more. Where that cannot be had, the ground is built after all.
    const photoKey = (id: TileId) => `photo/${id.z}/${id.x}/${id.y}`, photoLevel = (z: number, x = at.x, y = at.y) => level(z, x, y, id => this.photos.has(photoKey(id)));
    let sharpest = Math.max(PHOTO_LEAST_ZOOM, Math.min(PHOTO_MOST_ZOOM, tileZoomFor(center.latitudeRad, 1.05 * pixelM, PHOTO_LEAST_ZOOM)));
    if (skim?.photoZoom) sharpest = Math.min(sharpest, skim.photoZoom);
    while (frame && sharpest > PHOTO_LEAST_ZOOM && level(sharpest).span > MOST_SPAN) sharpest -= 1;
    // Seen from the side it needs its hills, and after dark its lamps.
    const wide = (skim ? skim.photoZoom !== null : !frame && !lamplit && pixelM > PHOTO_FROM_M) && !photoLevel(sharpest).ids.some(id => (this.failed.get(photoKey(id)) ?? 0) > now);
    const sweeping = metresAMs * FAST_MS > 1.5 * sizeM;
    // After dark a sweep has no photos: it goes over ground so coarse that a piece lasts a while.
    const passing = Math.max(least, Math.min(fit, Math.floor(Math.log2(mapM / Math.max(1, 1500 * metresAMs))))), coarsest = lamplit ? Math.max(0, least, fit - 5) : Math.max(0, fit - COARSER), levels = [];
    for (let z = finer; z >= coarsest; z -= 1) levels.push(level(z));
    const chosen = levels.find(item => item.have === item.ids.length) ?? levels.reduce((a, b) => b.have / b.ids.length > a.have / a.ids.length ? b : a);
    const whole = !wide && chosen.have === chosen.ids.length;
    // A sweep would be past any ground before it was built: the map tiles are better kept for where it ends.
    if (sweeping && lamplit) {
      ask(level(passing).ids, 0);
      ask(level(passing, at.x + view.speed.x * 1000, at.y + view.speed.y * 1000).ids, 1);
    }
    if (!sweeping && !wide && tileSideM(center.latitudeRad, fit) <= LARGEST_PIECE_M) {
      // At rest, straight to the finest: the step between needs map tiles of its own.
      ask(level(still ? finer : fit).ids, ahead ? 1 : 0);
      // Ground the view is about to reach.
      if (!still && !skim) ask(level(fit, at.x + view.speed.x * FAST_MS, at.y + view.speed.y * FAST_MS).ids, 2);
      if (chosen.z >= fit && !ahead) ask(chosen.ids, 1, true);
    }

    // Satellite photos lie under the ground until it is there. Each is one small file, and a far one covers a lot.
    const askPhotos = (ids: readonly TileId[], rank: number) => {
      for (const id of ids) {
        const key = photoKey(id), photo = this.photos.get(key), known = this.photoWishes.get(key);
        if (photo) photo.usedMs = now;
        else if (!this.photosPending.has(key) && (this.failed.get(key) ?? 0) <= now && (!known || known.rank >= rank || now - known.atMs > 50)) this.photoWishes.set(key, { id, rank, atMs: now });
      }
    };
    // No photo has lamps: after dark it only stands in until there is some ground.
    const photos = !lamplit || chosen.have === 0 && !sweeping;
    if (ahead) {
      if (wide) askPhotos(photoLevel(sharpest).ids, 1);
      return wide ? photoLevel(sharpest).ids.every(id => this.photos.has(photoKey(id))) : level(finer).have === level(finer).ids.length || level(fit).have === level(fit).ids.length;
    }
    const then = (z: number, ms: number) => photoLevel(z, at.x + view.speed.x * ms, at.y + view.speed.y * ms).ids;
    if (!photos) { /* None. */ } else if (skim) {
      if (!whole) askPhotos(photoLevel(sharpest).ids, 0);
    } else if (!still && (sweeping || wide || !whole)) {
      // As sharp as lasts in view for as long as a photo takes to come, and the ones it is heading for.
      const lastMs = Math.max(sweeping || wide ? 1000 : 0, this.photoMs), lasting = Math.max(PHOTO_LEAST_ZOOM, Math.min(sharpest, Math.floor(Math.log2(mapM / (lastMs * metresAMs))))), under = Math.max(PHOTO_LEAST_ZOOM, lasting - 2);
      // A coarser one, sixteen times as large, lies ready for when they come too late: it is one file that lasts a while, so it goes first.
      askPhotos(photoLevel(under).ids, -1); askPhotos(then(under, 1600), -1);
      askPhotos(photoLevel(lasting).ids, 0);
      askPhotos(then(lasting, 0.8 * lastMs), 1); askPhotos(then(lasting, 1.6 * lastMs), 2);
    } else if (!whole) {
      askPhotos(photoLevel(sharpest).ids, 0);
    } else if (!still) askPhotos(photoLevel(Math.max(PHOTO_LEAST_ZOOM, sharpest - 2), at.x + view.speed.x * FAST_MS, at.y + view.speed.y * FAST_MS).ids, 1);
    let photo: ReturnType<typeof level> | null = null;
    if (!whole && photos) for (let z = sharpest; z >= PHOTO_LEAST_ZOOM; z -= 1) {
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
    const n = 2 ** chosen.z, tx = at.x * n, ty = at.y * n, x0 = Math.floor(tx) - WINDOW / 2, y0 = Math.floor(ty) - WINDOW / 2, pages = new Float32Array(WINDOW * WINDOW * 4).fill(-1);
    const inView = new Set(chosen.ids.map(keyOf)), near: Piece[] = [];
    let topM = -Infinity, lowM = Infinity, waves: number | null = null;
    for (let row = 0; row < WINDOW; row += 1) for (let column = 0; column < WINDOW; column += 1) {
      // One piece round those in view, for the shadows that fall in from it.
      if (!frame && Math.max(Math.abs(row - WINDOW / 2 + 0.5), Math.abs(column - WINDOW / 2 + 0.5)) > 3) continue;
      const key = keyOf({ z: chosen.z, x: wrap(x0 + column, n), y: y0 + WINDOW - 1 - row }), piece = this.pieces.get(key);
      if (!piece || bare) continue;
      pages[(row * WINDOW + column) * 4] = piece.layer; pages[(row * WINDOW + column) * 4 + 1] = piece.maxM;
      topM = Math.max(topM, piece.maxM); lowM = Math.min(lowM, piece.minM);
      if (inView.has(key)) near.push(piece);
      waves ??= piece.waves;
    }
    if (near.length === 0) topM = lowM = 0;
    // The level the line of sight is aimed at, without steps from piece to piece.
    const mean = (cx: number, cy: number) => this.pieces.get(keyOf({ z: chosen.z, x: wrap(cx, n), y: cy }))?.meanM ?? near[0]?.meanM ?? 0;
    const mx = tx - 0.5, my = ty - 0.5, ix = Math.floor(mx), iy = Math.floor(my), fx = mx - ix, fy = my - iy;
    const referenceM = (mean(ix, iy) * (1 - fx) + mean(ix + 1, iy) * fx) * (1 - fy) + (mean(ix, iy + 1) * (1 - fx) + mean(ix + 1, iy + 1) * fx) * fy;
    if (near.length > 0) view.relief = { highM: Math.max(...near.map(piece => piece.maxM)) - referenceM, lowM: Math.min(...near.map(piece => piece.minM)) - referenceM };
    const lampMean = [0, 1, 2].map(band => near.reduce((sum, piece) => sum + piece.lampMean[band]!, 0) / Math.max(1, near.length));
    const cellM = tileSideM(center.latitudeRad, chosen.z) / TILE_CELLS, fine = side * SUPERSAMPLE, fineHigh = high * SUPERSAMPLE, sampleM = pixelM / SUPERSAMPLE;
    // Half floats run out near starlight: by night radiance is counted in smaller units.
    const white = whiteRadiance(made, frame !== undefined), unit = lamplit ? Math.max(1, Math.min(1e4, 30 / Math.max(1e-9, white[1]!))) : 1;

    const timed = this.time(), ended = () => { if (timed && this.timer) gl.endQuery(this.timer.TIME_ELAPSED_EXT); };
    const { ground } = this.programs, { arrays, targets } = this;
    gl.useProgram(ground.program);
    ([["colourMap", arrays.colour], ["heightMap", arrays.height], ["shapeMap", arrays.shape], ["madeMap", arrays.made], ["lampMap", arrays.lamp], ["glowMap", arrays.glow], ["skyMap", arrays.sky], ["blockMap", arrays.block], ["photoMap", arrays.photo]] as const).forEach(([name, texture], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); gl.uniform1i(ground.at(name), unit);
    });
    const three = (program: Program, name: string, value: readonly number[]) => gl.uniform3f(program.at(name), value[0]!, value[1]!, value[2]!);
    // The photos' own window, laid out the same way.
    if (photo) {
      const m = 2 ** photo.z, px = at.x * m, py = at.y * m, left = Math.floor(px) - WINDOW / 2, top = Math.floor(py) - WINDOW / 2;
      for (let row = 0; row < WINDOW; row += 1) for (let column = 0; column < WINDOW; column += 1) {
        const held = this.photos.get(photoKey({ z: photo.z, x: wrap(left + column, m), y: top + WINDOW - 1 - row }));
        if (held) pages[(row * WINDOW + column) * 4 + 2] = held.layer;
      }
      for (const id of photo.ids) { const held = this.photos.get(photoKey(id)); if (held) held.usedMs = now; }
      gl.uniform2f(ground.at("photoCentre"), (px - left) * TILE_CELLS, (top + WINDOW - py) * TILE_CELLS);
      gl.uniform1f(ground.at("photoCellM"), tileSideM(center.latitudeRad, photo.z) / TILE_CELLS);
    }
    const north = Math.max(-1.483, Math.min(1.483, center.latitudeRad));
    gl.uniform3f(ground.at("photoGlobe"), photo && sizeM > GLOBE_FROM_M ? TILE_CELLS * 2 ** photo.z / (2 * Math.PI) : 0, north, Math.log(Math.tan(Math.PI / 4 + north / 2)));
    gl.uniform4fv(ground.at("pages"), pages);
    gl.uniform2f(ground.at("centre"), (tx - x0) * TILE_CELLS, (y0 + WINDOW - ty) * TILE_CELLS);
    gl.uniform2f(ground.at("anchorM"), ...picture.anchorM);
    gl.uniform2f(ground.at("halfSize"), fine / 2, fineHigh / 2);
    const across = frame ? framedGround(looking.sensorLocalM, sampleM, 0) : [sampleM, 0], upward = frame ? framedGround(looking.sensorLocalM, 0, sampleM) : [0, sampleM];
    gl.uniform2f(ground.at("rightStep"), across[0]! / cellM, across[1]! / cellM); gl.uniform2f(ground.at("upStep"), upward[0]! / cellM, upward[1]! / cellM);
    for (const [name, value] of [["unit", unit], ["sampleM", sampleM], ["lowM", lowM - 1], ["cellM", cellM], ["referenceM", referenceM], ["topM", topM], ["cloudHeightM", atmosphere.cloudHeightM], ["waveSpread", unresolvedSlopeVariance(windSpeedMS, waves ?? 0)]] as const) gl.uniform1f(ground.at(name), value);
    three(ground, "view", toSensor); three(ground, "sun", sun); three(ground, "sunBeam", air.sunBeam); three(ground, "sky", air.sky); three(ground, "path", air.path); three(ground, "through", air.viewTransmittance); three(ground, "cloudLight", air.cloudRadiance);
    const moonlit = moon !== null && moon[2] > 0 && air.moonBeam[1]! > 0.02 * air.sky[1]!;
    three(ground, "moon", moon ?? [0, 0, -1]); three(ground, "moonBeam", air.moonBeam); three(ground, "lampMean", lampMean);
    gl.uniform1i(ground.at("moonlit"), moonlit ? 1 : 0); gl.uniform1i(ground.at("lamplit"), lamplit ? 1 : 0); gl.uniform1i(ground.at("seed"), seed);
    three(ground, "missing", [0.075, 0.085, 0.05].map((albedo, band) => albedo / Math.PI * (air.sunBeam[band]! * Math.max(0, sun[2]) + air.sky[band]!) * air.viewTransmittance[band]! + air.path[band]!));
    const cover = atmosphere.cloudCover;
    gl.uniform1i(ground.at("clouds"), cover <= 0 ? 0 : cover >= 1 ? 2 : 1); gl.uniform1f(ground.at("cloudThreshold"), this.cloudsFor(cover, seed)); gl.uniform1i(ground.at("cloudSeed"), seed + 50);
    gl.uniform1i(ground.at("shadows"), picture.settings.shadows === false ? 0 : 1);
    this.into(targets.fine, fine, fineHigh);
    // `into` may have bound its texture over the first unit.
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, arrays.colour);
    this.fill();

    const developed = this.develop(view, { side, high, rangeM, pixelM, dark, sensor, unit, white, sun, viewZ: toSensor[2], linear: !picture.shot.stretch, now });
    ended();
    if (!developed) return null;
    return { source: this.canvas, width: side, height: high, complete: still && view.sampled.count > SAMPLES && (wide ? photo?.z === sharpest && photo.have === photo.ids.length : whole && chosen.z === finer), photo: photo !== null };
  }

  /** The camera's part, from radiance in `fine` to the picture in the canvas. False while there is nothing to set the exposure from. */
  private develop(view: GpuViewState, { side, high, rangeM, pixelM, dark, sensor, unit, white, sun, viewZ, linear, now, sky = false, haze, hilly = false }: Exposure): boolean {
    const { gl } = this;
    const sigmaPx = Math.hypot(0.45 * OPTICAL_BAND_CENTRES_UM[1] * 1e-6 / sensor.apertureDiameterM * rangeM / pixelM, 0.35);
    const { blur, sample, detect, display } = this.programs, { targets } = this, fineHigh = high * SUPERSAMPLE;
    const smooth = (from: Target, to: Target, width: number, height: number, along: readonly [number, number], gather: number, sigma: number): void => {
      this.into(to, width, height);
      this.from(blur, from.texture);
      gl.uniform2i(blur.at("along"), along[0], along[1]); gl.uniform1i(blur.at("gather"), gather); gl.uniform1f(blur.at("sigma"), sigma);
      this.fill();
    };
    for (const [from, to, width, height, along] of [[targets.fine, targets.half, side, fineHigh, [1, 0]], [targets.half, targets.radiance, side, high, [0, 1]]] as const) smooth(from, to, width, height, along, SUPERSAMPLE, sigmaPx * SUPERSAMPLE);
    let seen = targets.radiance;
    if (dark) {
      const w = Math.ceil(side / AUREOLE_STEP), h = Math.ceil(high / AUREOLE_STEP);
      this.into(targets.small, w, h); this.from(this.programs.shrink, seen.texture); this.fill();
      for (const [to, sigma] of [[targets.tight, 0.9], [targets.wide, 5]] as const) { smooth(targets.small, targets.smallHalf, w, h, [1, 0], 1, sigma); smooth(targets.smallHalf, to, w, h, [0, 1], 1, sigma); }
      const { aureole } = this.programs;
      this.into(targets.glowing, side, high);
      this.from(aureole, seen.texture);
      for (const [unitAt, name] of [[1, "tight"], [2, "wide"]] as const) { gl.activeTexture(gl.TEXTURE0 + unitAt); gl.bindTexture(gl.TEXTURE_2D, targets[name].texture); gl.uniform1i(aureole.at(name), unitAt); }
      this.fill();
      seen = targets.glowing;
    }

    // Exposure and display curve follow a sample of the picture, a few times a second.
    const maxDn = 2 ** sensor.bits - 1;
    const measure = (radiance: Float32Array): void => {
      const kept: number[] = [];
      for (let index = 0; index < radiance.length; index += 4) if (radiance[index + 3]! > 0.99) kept.push(index);
      if (kept.length < 200) { if (!sky) return; kept.splice(0, kept.length, ...Array.from({ length: radiance.length / 4 }, (_, k) => k * 4)); }
      const set = detectorGain(Float32Array.from(kept, index => radiance[index + 1]! / unit), sensor, dark), dn = new Uint16Array(kept.length * 3);
      kept.forEach((index, k) => { for (let band = 0; band < 3; band += 1) { const electrons = radiance[index + band]! / unit * set.gain; dn[k * 3 + band] = Math.round(Math.min(1, Math.max(0, electrons + Math.sqrt(electrons + sensor.readNoiseElectrons ** 2) * this.draws()) / sensor.fullWellElectrons) * maxDn); } });
      view.gain = set.gain;
      view.sampled.count += 1;
      view.stretches = [...view.stretches.slice(1 - SAMPLES), opticalStretch({ ...(hilly ? { darkShare: 0.03 } : {}), width: kept.length, height: 1, bits: sensor.bits, dn, whiteBalance: dark ? [1, 1, 1] : [white[0]! / white[1]!, 1, white[2]! / white[1]!], geometry: { sunElevationRad: Math.asin(sun[2]), viewZenithRad: Math.acos(viewZ) }, radiometry: { exposureGain: set.gain / set.fixedGain }, mostHaze: haze?.map(radiance => radiance * set.gain / sensor.fullWellElectrons * maxDn) })];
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
      this.from(sample, seen.texture);
      gl.uniform2f(sample.at("size"), SAMPLE_PX, SAMPLE_PX);
      this.fill();
      if (view.stretches.length === 0) {
        const out = new Float32Array(SAMPLE_PX * SAMPLE_PX * 4);
        gl.readPixels(0, 0, SAMPLE_PX, SAMPLE_PX, gl.RGBA, gl.FLOAT, out);
        measure(out);
        if (view.stretches.length === 0) return false;
      } else {
        const buffer = gl.createBuffer()!;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer); gl.bufferData(gl.PIXEL_PACK_BUFFER, SAMPLE_PX * SAMPLE_PX * 16, gl.STREAM_READ);
        gl.readPixels(0, 0, SAMPLE_PX, SAMPLE_PX, gl.RGBA, gl.FLOAT, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        view.reading = { buffer, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)! };
      }
    }

    this.into(targets.detected, side, high);
    this.from(detect, seen.texture);
    gl.uniform1f(detect.at("gain"), view.gain / unit); gl.uniform1f(detect.at("readNoise"), sensor.readNoiseElectrons); gl.uniform1f(detect.at("fullWell"), sensor.fullWellElectrons); gl.uniform1f(detect.at("maxDn"), maxDn);
    gl.uniform1ui(detect.at("seed"), (Math.random() * 4294967296) >>> 0);
    this.fill();

    const curve = meanStretch(view.stretches), fixedGain = detectorGain(new Float32Array(1), { ...sensor, exposure: "fixed" }, false).fixedGain, regain = view.gain / fixedGain / (curve.gain ?? 1), exposure = curve.exposure / regain;
    if (this.canvas.width < side || this.canvas.height < high) { this.canvas.width = Math.max(this.canvas.width, side); this.canvas.height = Math.max(this.canvas.height, high); }
    this.into(null, side, high);
    this.from(display, targets.detected.texture);
    gl.uniform3f(display.at("low"), ...(curve.low.map(value => value * regain) as [number, number, number])); gl.uniform3f(display.at("balance"), ...(curve.scale as unknown as [number, number, number]));
    gl.uniform1f(display.at("exposure"), exposure); gl.uniform1f(display.at("white"), curve.white); gl.uniform1f(display.at("maxDn"), maxDn);
    gl.uniform1f(display.at("quiet"), Math.max(0, Math.min(1, (exposure * maxDn - 6) / 8)));
    gl.uniform1f(display.at("detail"), 0.35 + 0.65 * Math.min(1, Math.abs(Math.asin(sun[2])) * 180 / Math.PI / 6));
    gl.uniform1i(display.at("linear"), linear ? 1 : 0);
    this.fill();
    return true;
  }

  /** One finished picture, or null if its ground does not come. */
  async still(picture: GpuPicture | GpuSight, patienceMs = 12_000, view = newGpuViewState()): Promise<{ readonly picture: ImageData; /** Some of it is a real satellite photo. */ readonly photo: boolean; /** With hills on it. */ readonly terrain: boolean } | null> {
    const started = performance.now();
    try {
      while (performance.now() - started < patienceMs && !this.signal.aborted && !this.lost) {
        const drawn = "sight" in picture ? this.drawSight(view, picture) : this.draw(view, picture);
        this.pump();
        if (drawn?.complete) {
          const { source, width, height } = drawn, copy = new OffscreenCanvas(width, height), context = copy.getContext("2d")!;
          context.drawImage(source, 0, source.height - height, width, height, 0, 0, width, height);
          return { picture: context.getImageData(0, 0, width, height), photo: drawn.photo, terrain: drawn.terrain ?? false };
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
