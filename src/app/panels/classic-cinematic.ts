import { needsScenarioFile, prepareParsedCinematic, type PreparedCinematic } from "../../core/view/cinematic-scenario.ts";
import { parseCinematicScript } from "../../core/view/cinematic-script.ts";
import type { LayerSpec } from "../../core/view/cinematic-script.ts";
import { evaluateCinematic, keepCameraClear, resolveCameraShot, type CameraPose } from "../../core/view/cinematic-timeline.ts";
import type { MissionSnapshot, Vector3 } from "../../core/types.ts";
import cinematicGuide from "../../../docs/cinematic-scripts.md?raw";
import { interpolateCamera, turnCamera } from "../viewer/camera-path.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, text } from "../dom.ts";
import { toRenderCoordinates } from "../viewer/render-frame.ts";
import type { CameraView, OrbitViewer } from "../viewer/viewer.ts";
import type { SkyGridFrame } from "../viewer/sky-grid.ts";

const layerCheckboxes: Readonly<Record<Exclude<keyof LayerSpec, "links" | "folds">, readonly string[]>> = {
  names: ["show-names"],
  sensors: ["show-sensors"],
  satellites: ["show-satellites"],
  trails: ["show-trails"],
  filmLight: ["cinematic-film-light"],
  lunarTerrain: ["cinematic-lunar-terrain"],
  music: ["cinematic-music"],
};
const linkCheckboxes = ["links-show-isl", "links-show-downlinks", "links-show-mover"];

/** A direction from ECI into render axes: (x, y, z) → (x, z, −y). */
function renderDirection(vector: Vector3): Vector3 {
  return [vector[0], vector[2], -vector[1]];
}

/** A pose as a view still in ECI metres, for blending before it is cleared and rendered. */
function metresView(pose: CameraPose): CameraView {
  return { position: pose.positionM, target: pose.targetM, up: pose.up, fovDeg: pose.fovDeg };
}

function renderView(view: CameraView): CameraView {
  return { ...view, position: toRenderCoordinates(view.position), target: toRenderCoordinates(view.target), up: renderDirection(view.up) };
}

function renderSkyGrid(pose: CameraPose): SkyGridFrame | null {
  return pose.sky ? { origin: toRenderCoordinates(pose.sky.originM), east: renderDirection(pose.sky.east), north: renderDirection(pose.sky.north), up: renderDirection(pose.sky.up) } : null;
}

/** What is playing, for the embed's host page. */
export interface CinematicState {
  readonly title: string;
  /** Playback position, seconds into the script. */
  readonly t: number;
  readonly durationS: number;
  readonly loop: boolean;
  readonly paused: boolean;
}

export interface CinematicPlayer {
  tick(wallMs: number): void;
  /**
   * Plays a script (JSON text or a parsed object), first opening the scenario file it names when
   * the open scenario is not the one it directs; rejects with the script error when it cannot.
   */
  play(source: string | unknown, origin: string): Promise<void>;
  stop(message?: string): void;
  pause(): void;
  resume(): void;
  /** Goes back to the start of the script that is playing and lets it run; its length in seconds, or null when none plays. */
  rewind(): number | null;
  state(): CinematicState | null;
  /** Called whenever a cinematic starts, pauses, resumes or ends. */
  subscribe(listener: () => void): () => void;
}

function setCheckbox(id: string, value: boolean): void {
  const box = input(id);
  if (box.checked === value) return;
  box.checked = value;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Opens a scenario file by URL relative to the simulator page, as the scenario= link option does. */
export type OpenScenarioFile = (path: string) => Promise<void>;

export function initClassicCinematic(context: ClassicContext, getViewer: () => OrbitViewer | undefined, openScenarioFile: OpenScenarioFile): CinematicPlayer {
  const eventOptions = { signal: context.signal };
  const caption = element("cinematic-caption");
  const stopButton = element<HTMLButtonElement>("btn-cinematic-stop");
  let active: {
    prepared: PreparedCinematic; startUnixS: number; startWallMs: number | null; appliedLayers: LayerSpec; appliedSelection: string | undefined;
    /** Wall time playback was paused at, or null while it runs. */
    pausedAtMs: number | null; pauseRequested: boolean; scriptTimeS: number;
  } | null = null;
  const listeners = new Set<() => void>();
  const changed = (): void => { for (const listener of [...listeners]) listener(); };

  const status = (message: string): void => text("cinematic-status", message);

  const stop = (message = "Cinematic stopped."): void => {
    if (!active) return;
    active = null;
    getViewer()?.setCameraPlayback(false);
    caption.hidden = true;
    stopButton.disabled = true;
    status(message);
    context.report(message);
    context.requestDraw();
    changed();
  };

  const applyLayers = (layers: LayerSpec, applied: LayerSpec): LayerSpec => {
    for (const [layer, ids] of Object.entries(layerCheckboxes) as [keyof typeof layerCheckboxes, readonly string[]][]) {
      const value = layers[layer];
      if (value !== undefined && value !== applied[layer]) ids.forEach(id => setCheckbox(id, value));
    }
    if (layers.links !== undefined && layers.links !== applied.links) linkCheckboxes.forEach(id => setCheckbox(id, layers.links!));
    if (layers.folds !== undefined && layers.folds !== applied.folds) {
      const foldButton = element("btn-toggle-fold");
      if ((foldButton.textContent?.trim() === "Hide Folds") !== layers.folds) foldButton.click();
    }
    return { ...applied, ...layers };
  };

  const selectObject = (id: string, snapshot: MissionSnapshot): void => {
    const kind = snapshot.satellites.some(item => item.id === id) ? "satellite" : snapshot.stations.some(item => item.id === id) ? "station" : "mover";
    context.selectAsset(kind, id);
  };

  let loading = 0;
  const play = async (source: string | unknown, origin: string): Promise<void> => {
    const script = parseCinematicScript(source);
    if (needsScenarioFile(script, context.getMission())) {
      const generation = ++loading;
      status(`Opening ${script.scenarioFile} for "${script.title}"...`);
      await openScenarioFile(script.scenarioFile!);
      // A newer script started while this one's scenario was loading.
      if (generation !== loading) return;
    }
    const prepared = prepareParsedCinematic(script, context.getMission());
    if (active) stop();
    if (prepared.replacesScenario) context.commitMission(prepared.mission, `Loaded scenario for "${prepared.script.title}"`, { resetTime: true });
    const viewer = getViewer();
    if (!viewer) throw new Error("The 3D view is unavailable, so the cinematic cannot drive the camera.");
    viewer.setCameraPlayback(true);
    active = {
      prepared, startUnixS: prepared.replacesScenario ? prepared.mission.epochUnixS : context.getTimeUnixS(), startWallMs: null,
      appliedLayers: {}, appliedSelection: undefined, pausedAtMs: null, pauseRequested: false, scriptTimeS: 0,
    };
    stopButton.disabled = false;
    const message = `Playing "${prepared.script.title}" from ${origin} (${prepared.script.timeline.durationS} s${prepared.script.timeline.loop ? ", looping" : ""}).`;
    status(message);
    context.report(message);
    context.requestDraw();
    changed();
  };
  const start = (source: string, origin: string): void => {
    play(source, origin).catch(error => {
      const message = `Cinematic not loaded: ${errorText(error)}`;
      status(message);
      context.report(message);
    });
  };

  const fileInput = input("cinematic-file");
  context.registerAction("cinematic-load", () => fileInput.click());
  element("btn-cinematic-load").addEventListener("click", () => fileInput.click(), eventOptions);
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    if (file.size > 2_000_000) { status("Cinematic not loaded: script files are limited to 2 MB."); return; }
    void file.text().then(source => start(source, file.name), error => status(`Cinematic not loaded: ${errorText(error)}`));
  }, eventOptions);
  element("btn-cinematic-paste").addEventListener("click", () => {
    const area = element("cinematic-paste-area");
    area.style.display = area.style.display === "none" ? "block" : "none";
    if (area.style.display === "block") element<HTMLTextAreaElement>("cinematic-source").focus();
  }, eventOptions);
  element("btn-cinematic-run").addEventListener("click", () => start(element<HTMLTextAreaElement>("cinematic-source").value, "pasted script"), eventOptions);
  stopButton.addEventListener("click", () => stop(), eventOptions);
  element("btn-cinematic-guide").addEventListener("click", () => {
    void navigator.clipboard.writeText(cinematicGuide).then(
      () => status("Format guide copied. Paste it into a language model along with a description of the video you want."),
      error => status(`Could not copy the guide: ${errorText(error)}`),
    );
  }, eventOptions);
  document.addEventListener("keydown", event => { if (event.key === "Escape") stop(); }, eventOptions);
  context.signal.addEventListener("abort", () => stop(), { once: true });

  return {
    play,
    stop: message => stop(message),
    pause(): void {
      if (!active || active.pausedAtMs !== null) return;
      active.pauseRequested = true;
      changed();
    },
    resume(): void {
      if (!active) return;
      if (active.pausedAtMs !== null && active.startWallMs !== null) active.startWallMs += performance.now() - active.pausedAtMs;
      active.pausedAtMs = null;
      active.pauseRequested = false;
      context.requestDraw();
      changed();
    },
    rewind(): number | null {
      if (!active) return null;
      Object.assign(active, { startWallMs: null, appliedLayers: {}, appliedSelection: undefined, pausedAtMs: null, pauseRequested: false, scriptTimeS: 0 });
      changed();
      return active.prepared.script.timeline.durationS;
    },
    state(): CinematicState | null {
      if (!active) return null;
      const { title, timeline } = active.prepared.script;
      return { title, t: Math.round(active.scriptTimeS * 1000) / 1000, durationS: timeline.durationS, loop: timeline.loop, paused: active.pausedAtMs !== null || active.pauseRequested };
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tick(wallMs: number): void {
      if (!active || context.signal.aborted) return;
      const viewer = getViewer();
      if (!viewer?.captureCamera()) { stop("Cinematic stopped: the 3D view is unavailable."); return; }
      active.startWallMs ??= wallMs;
      if (active.pauseRequested) { active.pauseRequested = false; active.pausedAtMs = wallMs; }
      if (active.pausedAtMs !== null) return;
      const { script } = active.prepared;
      const mission = context.getMission();
      try {
        const frame = evaluateCinematic(script, active.startUnixS, (wallMs - active.startWallMs) / 1000);
        active.scriptTimeS = frame.scriptTimeS;
        context.setSimulationTime(frame.simTimeUnixS);
        const snapshot = context.getSnapshot();
        active.appliedLayers = applyLayers(frame.layers, active.appliedLayers);
        if (frame.selection !== undefined && frame.selection !== active.appliedSelection) {
          selectObject(frame.selection, snapshot);
          active.appliedSelection = frame.selection;
        }
        const toPose = resolveCameraShot(frame.camera.to.shot, frame.camera.to.elapsedS, mission, snapshot);
        const to = metresView(toPose);
        const fromShot = frame.camera.from?.shot;
        // Two ground shots from one observer: turn and zoom in place rather than fly between them.
        const inPlace = fromShot?.type === "ground" && frame.camera.to.shot.type === "ground" && fromShot.from === frame.camera.to.shot.from;
        const from = frame.camera.from ? metresView(resolveCameraShot(frame.camera.from.shot, frame.camera.from.elapsedS, mission, snapshot)) : null;
        const view = from ? (inPlace ? turnCamera(from, to, frame.camera.fraction) : interpolateCamera(from, to, frame.camera.fraction)) : to;
        // Each shot is clear of the Earth and the Moon, but the arc between two may not be.
        viewer.applyCamera(renderView({ ...view, position: keepCameraClear(view.position, snapshot.timeUnixS) }));
        // The sky grid belongs to the observer: shown while the camera is there, not while it flies in.
        viewer.setSkyGrid(!from || inPlace ? renderSkyGrid(toPose) : null);
        caption.hidden = frame.caption === null;
        caption.textContent = frame.caption ?? "";
        context.requestDraw();
        if (frame.finished) stop(`Finished "${script.title}".`);
      } catch (error) {
        stop(`Cinematic stopped: ${errorText(error)}`);
      }
    },
  };
}
