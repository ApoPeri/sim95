import type { EopTable } from "../../core/frames/earth-orientation.ts";
import type { GroundTiles, TileId } from "../../core/imaging/ground-map.ts";
import type { GroundTile, GroundTileOptions } from "../../core/imaging/ground-tile.ts";
import type { NeiImage, NeiRenderOptions } from "../../core/imaging/nei.ts";
import type { OpticalImage, OpticalPatch, OpticalRenderOptions } from "../../core/imaging/optical.ts";
import type { SarCollectionOptions, SarImage, SarReceiver, SarShare, SarTransmitter } from "../../core/imaging/sar.ts";
import type { SpaceLook } from "../../core/imaging/space-view.ts";
import type { ThermalImage, ThermalRenderOptions, ThermalRows } from "../../core/imaging/thermal.ts";
import type { SceneKind } from "../../core/imaging/scene.ts";
import type { GeodeticPosition, Mission } from "../../core/types.ts";

/** How to build a scene. Scenes are deterministic, so every worker builds its own copy. */
export interface SceneSource {
  /** Names the scene: the same key is the same scene. */
  readonly key: string;
  readonly kind: SceneKind | "map";
  readonly center: GeodeticPosition;
  readonly sizeM: number;
  readonly cells: number;
  readonly seed: number;
  /** For kind "map": MapSceneOptions.yards. */
  readonly yards?: number;
  /** For kind "map": MapSceneOptions.scrub. */
  readonly scrub?: number;
  /** For kind "map": MapSceneOptions.snowM. */
  readonly snowM?: number;
  /** For kind "map": MapSceneOptions.tint. */
  readonly tint?: number;
  /** For kind "map": MapSceneOptions.greenness. */
  readonly greenness?: number;
  /** For kind "map": the tiles, and a name for them, so a worker that has them is not sent them again. */
  readonly ground?: GroundTiles;
  readonly groundKey?: string;
  /** Kind "map" in a clip: the time, which moves the traffic, and the centre's place on the clip's ground. */
  readonly timeS?: number;
  readonly anchorM?: readonly [number, number];
  /** For kind "map": MapSceneOptions.groundM. */
  readonly groundM?: readonly [number, number];
}

/** A piece of real ground for the graphics chip. */
export interface GroundTileSource extends GroundTileOptions {
  readonly tile: TileId;
  readonly ground?: GroundTiles;
  readonly groundKey: string;
}

/** Platform tracks are functions and cannot be posted: the worker makes them from the mission. */
export interface SarJob {
  readonly mission: Mission;
  readonly transmitterId: string;
  readonly receiverIds: readonly string[];
  readonly timeUnixS: number;
  readonly systems: { readonly transmitter: Partial<SarTransmitter>; readonly receiver: Partial<SarReceiver> };
  readonly options: Omit<SarCollectionOptions, "timeUnixS" | "transmitter" | "transmitterSystem" | "receivers">;
}

export type ImagingJob =
  /** Keeps the scene for later jobs that name its key. */
  | { readonly kind: "scene"; readonly source: SceneSource }
  | { readonly kind: "opticalPart"; readonly sceneKey: string; readonly options: OpticalRenderOptions; readonly from: number; readonly to: number }
  | { readonly kind: "opticalExpose"; readonly patch: OpticalPatch; readonly options: OpticalRenderOptions; /** The picture's rows, in order. */ readonly parts: readonly Float32Array[]; readonly stretch: "linear" | "auto" }
  /** A whole image in one worker: clips render many at once. */
  | { readonly kind: "opticalFrame"; readonly sceneKey: string; readonly options: OpticalRenderOptions }
  | { readonly kind: "thermalPart"; readonly sceneKey: string; readonly options: ThermalRenderOptions; readonly from: number; readonly to: number }
  | { readonly kind: "thermalExpose"; readonly patch: OpticalPatch; readonly options: ThermalRenderOptions; readonly parts: readonly ThermalRows[] }
  | { readonly kind: "thermalFrame"; readonly sceneKey: string; readonly options: ThermalRenderOptions }
  | { readonly kind: "liveThermal"; readonly source: SceneSource; readonly options: ThermalRenderOptions }
  /** Live views: the scene comes along, and is kept only if it can serve again. */
  | { readonly kind: "liveOptical"; readonly source: SceneSource; readonly options: OpticalRenderOptions }
  | { readonly kind: "groundTile"; readonly source: GroundTileSource }
  | { readonly kind: "liveSar"; readonly source: SceneSource; readonly job: SarJob; readonly minDb: number; readonly maxDb: number }
  /** Only builds a live scene, for a worker about to help with it. */
  | { readonly kind: "liveScene"; readonly source: SceneSource }
  | { readonly kind: "liveSarShare"; readonly source: SceneSource; readonly job: SarJob; readonly part: number; readonly parts: number }
  | { readonly kind: "liveSarFinish"; readonly source: SceneSource; readonly job: SarJob; readonly shares: readonly SarShare[]; readonly minDb: number; readonly maxDb: number }
  | { readonly kind: "sarShare"; readonly sceneKey: string; readonly job: SarJob; readonly part: number; readonly parts: number }
  | { readonly kind: "sarFinish"; readonly sceneKey: string; readonly job: SarJob; readonly shares: readonly SarShare[] }
  /** A sensor that points off the Earth. `textures` is where the globe's maps are. */
  | { readonly kind: "space"; readonly look: SpaceLook; readonly sizePx: number; readonly highPx: number; readonly textures: string }
  | { readonly kind: "nei"; readonly options: NeiRenderOptions };

/** A photo, and its display bytes in the stretch they were asked for. */
export type ShownOptical = OpticalImage & { readonly rgba: Uint8ClampedArray; readonly stretch: "linear" | "auto" };

/** A radar picture as it is shown. */
export interface LiveSarPicture { readonly rgba: Uint8ClampedArray; readonly width: number; readonly height: number; readonly pixelM: number }

export interface ImagingResults {
  scene: null;
  opticalPart: Float32Array;
  opticalExpose: ShownOptical;
  opticalFrame: OpticalImage;
  liveOptical: OpticalImage;
  thermalPart: ThermalRows;
  thermalExpose: ThermalImage;
  thermalFrame: ThermalImage;
  liveThermal: ThermalImage;
  groundTile: GroundTile;
  liveSar: LiveSarPicture;
  liveScene: null;
  liveSarShare: SarShare;
  liveSarFinish: LiveSarPicture;
  sarShare: SarShare;
  sarFinish: SarImage;
  space: Uint8ClampedArray;
  nei: NeiImage;
}

/** What a worker answers when it was not sent the tiles and does not have them. */
export const NO_MAP_DATA = "The scene's map data is missing.";

export interface ImagingRequest { readonly id: number; readonly eop: EopTable | null; readonly job: ImagingJob }
export type ImagingResponse = { readonly id: number; readonly result: ImagingResults[keyof ImagingResults] } | { readonly id: number; readonly error: string };
