import { prepareCinematic, type PreparedCinematic } from "../../core/view/cinematic-scenario.ts";
import type { LayerSpec } from "../../core/view/cinematic-script.ts";
import { evaluateCinematic, resolveCameraShot, type CameraPose } from "../../core/view/cinematic-timeline.ts";
import type { MissionSnapshot, Vector3 } from "../../core/types.ts";
import cinematicGuide from "../../../docs/cinematic-scripts.md?raw";
import { interpolateCamera } from "../viewer/camera-path.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, text } from "../dom.ts";
import { toRenderCoordinates } from "../viewer/render-frame.ts";
import type { CameraView, OrbitViewer } from "../viewer/viewer.ts";

const layerCheckboxes: Readonly<Record<Exclude<keyof LayerSpec, "links" | "folds">, readonly string[]>> = {
  names: ["show-names"],
  sensors: ["show-sensors"],
  satellites: ["show-satellites"],
  trails: ["show-trails"],
};
const linkCheckboxes = ["links-show-isl", "links-show-downlinks", "links-show-mover"];

function renderView(pose: CameraPose): CameraView {
  const up: Vector3 = [pose.up[0], pose.up[2], -pose.up[1]];
  return { position: toRenderCoordinates(pose.positionM), target: toRenderCoordinates(pose.targetM), up };
}

function setCheckbox(id: string, value: boolean): void {
  const box = input(id);
  if (box.checked === value) return;
  box.checked = value;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}

export function initClassicCinematic(context: ClassicContext, getViewer: () => OrbitViewer | undefined): { tick(wallMs: number): void } {
  const eventOptions = { signal: context.signal };
  const caption = element("cinematic-caption");
  const stopButton = element<HTMLButtonElement>("btn-cinematic-stop");
  let active: { prepared: PreparedCinematic; startUnixS: number; startWallMs: number | null; appliedLayers: LayerSpec; appliedSelection: string | undefined } | null = null;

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

  const start = (source: string, origin: string): void => {
    try {
      const prepared = prepareCinematic(source, context.getMission());
      if (active) stop();
      if (prepared.replacesScenario) context.commitMission(prepared.mission, `Loaded scenario for "${prepared.script.title}"`, { resetTime: true });
      const viewer = getViewer();
      if (!viewer) throw new Error("The 3D view is unavailable, so the cinematic cannot drive the camera.");
      viewer.setCameraPlayback(true);
      active = { prepared, startUnixS: prepared.replacesScenario ? prepared.mission.epochUnixS : context.getTimeUnixS(), startWallMs: null, appliedLayers: {}, appliedSelection: undefined };
      stopButton.disabled = false;
      const message = `Playing "${prepared.script.title}" from ${origin} (${prepared.script.timeline.durationS} s${prepared.script.timeline.loop ? ", looping" : ""}).`;
      status(message);
      context.report(message);
      context.requestDraw();
    } catch (error) {
      const message = `Cinematic not loaded: ${errorText(error)}`;
      status(message);
      context.report(message);
    }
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
    tick(wallMs: number): void {
      if (!active || context.signal.aborted) return;
      const viewer = getViewer();
      if (!viewer?.captureCamera()) { stop("Cinematic stopped: the 3D view is unavailable."); return; }
      active.startWallMs ??= wallMs;
      const { script } = active.prepared;
      const mission = context.getMission();
      try {
        const frame = evaluateCinematic(script, active.startUnixS, (wallMs - active.startWallMs) / 1000);
        context.setSimulationTime(frame.simTimeUnixS);
        const snapshot = context.getSnapshot();
        active.appliedLayers = applyLayers(frame.layers, active.appliedLayers);
        if (frame.selection !== undefined && frame.selection !== active.appliedSelection) {
          selectObject(frame.selection, snapshot);
          active.appliedSelection = frame.selection;
        }
        const to = renderView(resolveCameraShot(frame.camera.to.shot, frame.camera.to.elapsedS, mission, snapshot));
        const view = frame.camera.from ? interpolateCamera(renderView(resolveCameraShot(frame.camera.from.shot, frame.camera.from.elapsedS, mission, snapshot)), to, frame.camera.fraction) : to;
        viewer.applyCamera(view);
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
