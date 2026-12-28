// Renders synthetic imagery off the main thread. Several of these run at once for an optical
// image, each on its own band of rows (see imaging-client.ts).
import { createIau76Fk5Model, type EopTable } from "../../core/frames/earth-orientation.ts";
import { getEarthOrientationModel, setEarthOrientationModel } from "../../core/frames/frames.ts";
import { renderNei } from "../../core/imaging/nei.ts";
import { exposeOptical, opticalPart, opticalToRgba, renderOptical } from "../../core/imaging/optical.ts";
import { sarCollectionFromMission, type SarCollectionOptions, sarFromShares, type SarImage, sarShare, sarToRgba, simulateSar } from "../../core/imaging/sar.ts";
import { exposeThermal, renderThermal, type ThermalImage, thermalPart } from "../../core/imaging/thermal.ts";
import { type GroundMap, groundMapFromTiles, type GroundTiles } from "../../core/imaging/ground-map.ts";
import { type EarthMap, renderSpaceView } from "../../core/imaging/space-view.ts";
import { generateMapScene, generateScene, SCRUB, type SyntheticScene, TINT, YARDS } from "../../core/imaging/scene.ts";
import { buildGroundTile, squareMap, tileFrame, tileSceneSideM } from "../../core/imaging/ground-tile.ts";
import { NO_MAP_DATA } from "./imaging-protocol.ts";
import type { GroundTileSource, ImagingJob, ImagingRequest, ImagingResults, SarJob, SceneSource } from "./imaging-protocol.ts";

/** The latest scene; re-renders in new light reuse it, with the sky view and waves cached on it. */
let current: { key: string; scene: SyntheticScene } | null = null;

/** The last few of something by key. */
class Recent<T> {
  private readonly items = new Map<string, T>();
  private readonly most: number;
  constructor(most: number) { this.most = most; }
  get(key: string): T | undefined { const item = this.items.get(key); if (item !== undefined) { this.items.delete(key); this.items.set(key, item); } return item; }
  set(key: string, item: T): T { this.items.delete(key); this.items.set(key, item); if (this.items.size > this.most) this.items.delete(this.items.keys().next().value!); return item; }
}
const tiles = new Recent<GroundTiles>(8), maps = new Recent<GroundMap>(4), liveScenes = new Recent<SyntheticScene>(4), pieces = new Recent<GroundMap>(24);

function build(source: SceneSource): SyntheticScene {
  const { sizeM, cells, seed, center } = source;
  if (source.kind !== "map") return generateScene({ kind: source.kind, center, sizeM, cells, seed });
  const key = source.groundKey ?? "", ground = source.ground ? tiles.set(key, source.ground) : tiles.get(key);
  if (!ground) throw new Error(NO_MAP_DATA);
  // A clip or a live view of one place builds its scene again for every frame, on the same map.
  const mapKey = [key, center.latitudeRad, center.longitudeRad, sizeM].join("|"), map = maps.get(mapKey) ?? maps.set(mapKey, groundMapFromTiles(ground, center, sizeM));
  return generateMapScene(map, { sizeM, cells, seed, yards: source.yards ?? YARDS, scrub: source.scrub ?? SCRUB, snowM: source.snowM ?? 0, tint: source.tint ?? TINT, greenness: source.greenness ?? 1, timeS: source.timeS ?? 0, anchorM: source.anchorM ?? [0, 0], groundM: source.groundM ?? [0, 0] });
}

/** Built again as the traffic moves on, on the same map. */
function groundTile({ tile, ground, groundKey, ...options }: GroundTileSource): ReturnType<typeof buildGroundTile> {
  const frame = tileFrame(tile), key = `${groundKey}|${tile.z}/${tile.x}/${tile.y}`;
  let map = pieces.get(key);
  if (!map) {
    if (!ground) throw new Error(NO_MAP_DATA);
    map = pieces.set(key, squareMap(groundMapFromTiles(ground, frame.center, tileSceneSideM(frame)), frame.northScale));
  }
  return buildGroundTile(map, frame, options);
}

function liveScene(source: SceneSource): SyntheticScene {
  return liveScenes.get(source.key) ?? (source.timeS === undefined || source.kind !== "map" ? liveScenes.set(source.key, build(source)) : build(source));
}

function scene(key: string): SyntheticScene {
  if (current?.key !== key) throw new Error("The scene is no longer loaded. Press Render again.");
  return current.scene;
}

function collection({ mission, transmitterId, receiverIds, timeUnixS, systems, options }: SarJob): SarCollectionOptions {
  return { ...sarCollectionFromMission(mission, transmitterId, receiverIds, timeUnixS, systems), ...options };
}

let globe: Promise<{ day: EarthMap; night: EarthMap }> | null = null;
/** The globe's day and night maps, loaded once. */
function earthMaps(textures: string): Promise<{ day: EarthMap; night: EarthMap }> {
  const load = async (name: string): Promise<EarthMap> => {
    const response = await fetch(new URL(name, textures));
    if (!response.ok) throw new Error(`The Earth map did not load (HTTP ${response.status}).`);
    const bitmap = await createImageBitmap(await response.blob()), { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The Earth map could not be read.");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { data: context.getImageData(0, 0, width, height).data, width, height };
  };
  globe ??= Promise.all([load("earth-day-4k.webp"), load("earth-night-4k.webp")]).then(([day, night]) => ({ day, night }), error => { globe = null; throw error; });
  return globe;
}

type Done = { result: ImagingResults[keyof ImagingResults]; transfer: ArrayBufferLike[] };
function shownSar({ sigma0, width, height, pixelM }: SarImage, { minDb, maxDb }: { readonly minDb: number; readonly maxDb: number }): Done {
  const rgba = sarToRgba(sigma0, width, height, minDb, maxDb);
  return { result: { rgba, width, height, pixelM }, transfer: [rgba.buffer] };
}
const shownThermal = (image: ThermalImage): Done => ({ result: image, transfer: [image.brightnessK.buffer, image.surfaceK.buffer] });
/** Pieces joined end to end. */
function joined(parts: readonly Float32Array[]): Float32Array {
  const whole = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { whole.set(part, at); at += part.length; }
  return whole;
}
function run(job: ImagingJob): Done | Promise<Done> {
  switch (job.kind) {
    case "scene": if (current?.key !== job.source.key) { current = null; current = { key: job.source.key, scene: build(job.source) }; } return { result: null, transfer: [] };
    case "opticalPart": { const rows = opticalPart(scene(job.sceneKey), job.options, job.from, job.to); return { result: rows, transfer: [rows.buffer] }; }
    case "opticalExpose": {
      const image = exposeOptical(job.patch, job.options, joined(job.parts)), rgba = opticalToRgba(image, job.stretch);
      return { result: { ...image, rgba, stretch: job.stretch }, transfer: [image.dn.buffer, image.radiance.buffer, rgba.buffer] };
    }
    case "opticalFrame": { const image = renderOptical(scene(job.sceneKey), job.options); return { result: image, transfer: [image.dn.buffer, image.radiance.buffer] }; }
    case "liveOptical": { const image = renderOptical(liveScene(job.source), job.options); return { result: image, transfer: [image.dn.buffer, image.radiance.buffer] }; }
    case "thermalPart": { const rows = thermalPart(scene(job.sceneKey), job.options, job.from, job.to); return { result: rows, transfer: [rows.data.buffer] }; }
    case "thermalExpose": return shownThermal(exposeThermal(job.patch, job.options, { data: joined(job.parts.map(({ data }) => data)), conditions: job.parts[0]!.conditions, places: job.parts[0]!.places }));
    case "thermalFrame": return shownThermal(renderThermal(scene(job.sceneKey), job.options));
    case "liveThermal": return shownThermal(renderThermal(liveScene(job.source), job.options));
    case "groundTile": { const tile = groundTile(job.source); return { result: tile, transfer: [tile.colour.buffer, tile.heightM.buffer, tile.shape.buffer, tile.made.buffer, tile.lamps.buffer, tile.glow.buffer, tile.blockMaxM.buffer] }; }
    case "liveSar": return shownSar(simulateSar(liveScene(job.source), collection(job.job)), job);
    case "liveScene": liveScene(job.source); return { result: null, transfer: [] };
    case "liveSarShare": { const share = sarShare(liveScene(job.source), collection(job.job), job); return { result: share, transfer: share.images.map(({ data }) => data.buffer) }; }
    case "liveSarFinish": return shownSar(sarFromShares(liveScene(job.source), collection(job.job), job.shares), job);
    case "sarShare": { const share = sarShare(scene(job.sceneKey), collection(job.job), job); return { result: share, transfer: share.images.map(({ data }) => data.buffer) }; }
    case "sarFinish": { const image = sarFromShares(scene(job.sceneKey), collection(job.job), job.shares); return { result: image, transfer: [...new Set([image.sigma0, ...image.pairImages].map(item => item.buffer))] }; }
    case "space": return earthMaps(job.textures).then(maps => { const rgba = renderSpaceView(job.look, maps, job.sizePx, job.highPx); return { result: rgba, transfer: [rgba.buffer] }; });
    case "nei": return { result: renderNei(job.options), transfer: [] };
  }
}

function applyFrames(eop: EopTable | null): void {
  if (eop === null) { if (getEarthOrientationModel().eop) setEarthOrientationModel(null); }
  else if (getEarthOrientationModel().eop?.id !== eop.id) setEarthOrientationModel(createIau76Fk5Model(eop));
}

globalThis.addEventListener("message", async (event: MessageEvent<ImagingRequest>) => {
  const { id, eop, job } = event.data;
  try {
    applyFrames(eop);
    const { result, transfer } = await run(job);
    globalThis.postMessage({ id, result }, { transfer: transfer as ArrayBuffer[] });
  } catch (error) {
    globalThis.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
