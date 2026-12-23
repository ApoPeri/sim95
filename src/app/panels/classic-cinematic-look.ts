import type { MusicPlayer } from "../cinematic/music.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, text } from "../dom.ts";
import type { OrbitViewer, ViewerOptions } from "../viewer/viewer.ts";

export interface CinematicLookHost {
  viewer(): OrbitViewer | undefined;
  /** Sends a playing script back to its start; its length in seconds, or null when none plays. */
  rewindScript(): number | null;
  trailsPending(): boolean;
  /** Moves the simulation to page time `wallMs` and draws it. */
  frame(wallMs: number): void;
  /** Hands drawing to the recorder, and back. */
  setRecording(on: boolean): void;
}

/**
 * The Camera Editor's optional extras: film light, lunar terrain, music, and recording to video.
 * All are off until chosen, and their code is loaded only then.
 */
export function initCinematicLook(context: ClassicContext, host: CinematicLookHost): { renderOptions(): Partial<ViewerOptions> } {
  const { signal } = context;
  const film = input("cinematic-film-light"), terrain = input("cinematic-lunar-terrain"), music = input("cinematic-music");
  const recordButton = element<HTMLButtonElement>("btn-record-video");
  const look = (message: string): void => text("cinematic-look-status", message);

  film.addEventListener("change", () => { terrain.disabled = !film.checked; context.requestDraw(); }, { signal });
  terrain.addEventListener("change", () => context.requestDraw(), { signal });
  const watch = setInterval(() => {
    if (!film.checked) { if (!music.checked) look(""); return; }
    const viewer = host.viewer(), state = viewer?.filmState;
    if (!state) return;
    look(viewer!.mapThemeName !== "natural" ? "Film light needs the natural map."
      : !state.loaded ? "Loading film light..."
      : terrain.checked && state.terrain === "working" ? "Raising the lunar terrain..."
      : terrain.checked && state.terrain === "failed" ? "The lunar terrain could not be prepared."
      : state.resolution < 1 ? `Drawing at ${Math.round(state.resolution * 100)}% resolution to keep moving. Recordings use 100%.` : "");
  }, 500);

  let player: Promise<MusicPlayer> | null = null, recording: AbortController | null = null;
  const playMusic = (): void => {
    if (!music.checked && !player) return;
    player ??= import("../cinematic/music.ts").then(module => new module.MusicPlayer());
    // While recording, the music goes into the file instead.
    void player.then(it => it.set(music.checked && !recording)).catch((error: unknown) => { music.checked = false; context.report(`Music unavailable: ${errorText(error)}`); });
  };
  music.addEventListener("change", playMusic, { signal });

  const record = async (): Promise<void> => {
    const viewer = host.viewer();
    if (!viewer) throw new Error("the 3D view is unavailable");
    const [width, height] = element<HTMLSelectElement>("record-size").value.split("x").map(Number) as [number, number];
    const abort = recording = new AbortController();
    const stop = (): void => abort.abort(new DOMException("Stopped", "AbortError"));
    signal.addEventListener("abort", stop, { once: true });
    recordButton.textContent = "Stop Recording";
    if (music.checked) playMusic();
    try {
      const { recordVideo } = await import("../cinematic/recorder.ts");
      abort.signal.throwIfAborted();
      const scriptS = host.rewindScript(), asked = Number(input("record-length").value);
      const durationS = scriptS ?? Math.min(600, Math.max(0.5, Number.isFinite(asked) ? asked : 10));
      const startedMs = performance.now();
      host.setRecording(true);
      const blob = await recordVideo({
        viewer, container: element("canvas-container"), caption: element("cinematic-caption"), frame: host.frame,
        busy: () => {
          const state = viewer.filmState;
          return host.trailsPending() || (film.checked && viewer.mapThemeName === "natural" && (!state.loaded || (terrain.checked && state.terrain !== "ready" && state.terrain !== "failed")));
        },
      }, {
        width, height, durationS, fps: Number(element<HTMLSelectElement>("record-fps").value), blur: Number(element<HTMLSelectElement>("record-blur").value),
        music: music.checked, signal: abort.signal,
        progress(message, share) {
          const spentS = (performance.now() - startedMs) / 1000, leftS = share > 0.02 ? spentS / share - spentS : null;
          text("record-status", `${message}${leftS === null ? "" : `, about ${leftS < 90 ? `${Math.ceil(leftS)} s` : `${Math.ceil(leftS / 60)} min`} left`}`);
        },
      });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url;
      link.download = `${context.getMission().name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").toLowerCase() || "sim95"}-${height}p.mp4`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const message = `Saved ${link.download}: ${width} × ${height}, ${durationS} s, ${(blob.size / 1e6).toFixed(1)} MB.`;
      text("record-status", message);
      context.report(message);
    } finally {
      signal.removeEventListener("abort", stop);
      host.setRecording(false);
      recording = null;
      recordButton.textContent = "Record...";
      playMusic();
    }
  };
  recordButton.addEventListener("click", () => {
    if (recording) { recording.abort(new DOMException("Stopped", "AbortError")); return; }
    record().catch((error: unknown) => {
      const message = error instanceof DOMException && error.name === "AbortError" ? "Recording stopped. Nothing was saved." : `Not recorded: ${errorText(error)}`;
      text("record-status", message);
      if (!signal.aborted) context.report(message);
    });
  }, { signal });
  signal.addEventListener("abort", () => { clearInterval(watch); void player?.then(it => it.dispose()); }, { once: true });

  return { renderOptions: () => ({ filmLight: film.checked, lunarTerrain: film.checked && terrain.checked }) };
}
