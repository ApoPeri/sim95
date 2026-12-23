import { SENSOR_DISPLAY_LIMIT } from "../viewer/render-limits.ts";
import { computeRpoTrail, type RpoFrame } from "../../core/maneuvers/rpo.ts";
import { trailSampleTimes } from "../../core/view/view-trails.ts";
import { trailPeriodS, trailPoint } from "../../core/view/trail-cache.ts";
import { parseCoveragePolygon } from "../coverage-polygon.ts";
import { polygonRegion } from "../viewer/region-handles.ts";
import { MAX_TRAILED_SATELLITES, TRAIL_MAX_S, TrailSet, type TrailLengths } from "../viewer/trail-set.ts";
import type { Mission, SatelliteAsset, Vector3 } from "../../core/types.ts";
import { cameraPathDuration, sampleCameraPath, type CameraKeyframe } from "../viewer/camera-path.ts";
import type { ClassicContext } from "../classic-context.ts";
import type { OrbitViewer, ViewerOptions } from "../viewer/viewer.ts";
import { SKY_MODES, type SkyMode } from "../viewer/sky-dome.ts";
import { MAP_THEMES, type MapTheme } from "../../core/study/study.ts";

/** Longest trail length or lead the inputs accept, in orbits (the 30-day cap applies too). */
const TRAIL_MAX_REVS = 1000;

export function initClassicView(context: ClassicContext, getViewer: () => OrbitViewer | undefined): {
  renderOptions(): Partial<ViewerOptions>;
  /** Follows a changed mission or selection. `recompute`: the reference frames changed too, so every cached trail is wrong. */
  refresh(recompute?: boolean): void;
  tick(wallMs: number): void;
  /** Trails on show are still being worked out. */
  trailsPending(): boolean;
} {
  const input = (id: string): HTMLInputElement | null => document.getElementById(id) as HTMLInputElement | null;
  const checked = (id: string, fallback = false): boolean => input(id)?.checked ?? fallback;
  const mark = (element: HTMLElement): void => { element.dataset.parity = "ready"; };
  const bind = (id: string, event: string, action: () => void): void => {
    const element = document.getElementById(id);
    if (!element) return;
    mark(element);
    element.addEventListener(event, action, { signal: context.signal });
  };
  const register = (name: string, action: () => void): void => {
    context.registerAction(name, action);
    document.querySelectorAll<HTMLElement>(`[data-action="${name}"]`).forEach(mark);
  };
  const menuCheck = (action: string, label: string, value: boolean): void => {
    const item = document.querySelector<HTMLElement>(`[data-action="${action}"]`);
    if (!item) return;
    // The check mark is drawn from aria-checked (classic-chrome.css).
    item.textContent = label;
    item.setAttribute("role", "menuitemcheckbox");
    item.setAttribute("aria-checked", String(value));
  };
  const skyMode = (): SkyMode => {
    const value = (document.getElementById("sky-mode") as HTMLSelectElement | null)?.value;
    return (SKY_MODES as readonly string[]).includes(value ?? "") ? value as SkyMode : "auto";
  };
  const mapTheme = (): MapTheme => {
    const value = (document.getElementById("map-theme") as HTMLSelectElement | null)?.value;
    return (MAP_THEMES as readonly string[]).includes(value ?? "") ? value as MapTheme : "natural";
  };
  const reportError = (error: unknown): void => context.report(error instanceof Error ? error.message : String(error));
  let showEciAxes = false;
  let showEcefAxes = false;
  let showMoon = true;
  let showLagrangePoints = false;
  let earthMoonRotating = false;
  // Trails are brought up to date every frame from cached cells (see trail-set.ts), for the
  // selected satellite or, with "All satellites", every one.
  const trailSet = new TrailSet();
  let lastTrailWallMs = Number.NEGATIVE_INFINITY;
  let trailError = "";
  let frames: CameraKeyframe[] = [];
  let nextFrameId = 1;
  let playing = false;
  let playbackStartWallMs: number | undefined;
  let currentWallMs: number | undefined;
  let draggedFrameId: number | undefined;

  const trailVisible = (): boolean => checked("coord-show-eci-trail") || checked("coord-show-ecef-trail") || checked("coord-show-ground-track") || checked("coord-show-moon-trail");
  const syncTrails = (): void => {
    const toolbar = input("show-trails");
    const active = trailVisible();
    if (toolbar) toolbar.checked = active;
    menuCheck("view-trails", "Trails", active);
  };
  // Each trail kind's length behind the vehicle, in orbits of each satellite; the lead is shared.
  const revs = (id: string, fallback: number): number => {
    const value = input(id)?.valueAsNumber ?? fallback;
    if (!Number.isFinite(value) || value < 0 || value > TRAIL_MAX_REVS) throw new RangeError(`Trail length: 0 to ${TRAIL_MAX_REVS} orbits`);
    return value;
  };
  const trailLengths = (): TrailLengths => {
    const step = input("coord-trail-step")?.valueAsNumber ?? 30;
    if (!Number.isFinite(step) || step < 1 || step > 3600) throw new RangeError("Trail step: 1 to 3600 s");
    return {
      eci: checked("coord-show-eci-trail") ? revs("coord-eci-trail-revs", 1) : null,
      ecef: checked("coord-show-ecef-trail") ? revs("coord-ecef-trail-revs", 0.25) : null,
      ground: checked("coord-show-ground-track") ? revs("coord-ground-track-revs", 1) : null,
      moon: checked("coord-show-moon-trail") ? revs("coord-moon-trail-revs", 1) : null,
      lead: revs("coord-trail-lead-revs", 0),
      stepS: step,
    };
  };
  let trailNotice = "";
  const trailSatellites = (mission: Mission): SatelliteAsset[] => {
    const selectedId = context.getSelection().satelliteId;
    const selected = mission.satellites.filter(satellite => satellite.id === selectedId);
    if (input("coord-trail-scope")?.value !== "all") return selected;
    // Every satellite, the selected one first so its trail fills in first.
    return [...selected, ...mission.satellites.filter(satellite => satellite.id !== selectedId)];
  };
  /** Brings the trails up to the current time; cheap when nothing new has come into the window. */
  const updateTrails = (): void => {
    if (!trailVisible()) { trailSet.clear(); return; }
    const mission = context.getMission();
    try {
      const satellites = trailSatellites(mission);
      trailSet.update(mission, satellites, context.getTimeUnixS(), trailLengths());
      trailError = "";
      const notices = [
        satellites.length > MAX_TRAILED_SATELLITES ? `Trails are drawn for the first ${MAX_TRAILED_SATELLITES} of ${satellites.length} satellites.` : "",
        trailSet.shortenedToRevs !== null ? `Trails shortened to ${trailSet.shortenedToRevs} orbits each to stay within the point budget.` : "",
      ].filter(Boolean).join(" ");
      if (notices && notices !== trailNotice) context.report(notices);
      trailNotice = notices;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== trailError) context.report(message);
      trailError = message;
      trailSet.clear();
    }
  };
  const rebuildTrails = (): void => {
    trailSet.clear();
    updateTrails();
  };
  const changeTrails = (): void => {
    syncTrails();
    rebuildTrails();
    context.requestDraw();
  };
  // The toolbar, View menu, a scenario's saved view and cinematic layers all switch trails here:
  // on means the Earth-fixed (ECEF) trail alone; ECI and the ground track are opt-in on the
  // Trails tab. Off clears all three.
  const toolbarTrails = (): void => {
    const on = checked("show-trails");
    for (const [id, value] of [["coord-show-ecef-trail", on], ["coord-show-eci-trail", false], ["coord-show-ground-track", false], ["coord-show-moon-trail", false]] as const) {
      const control = input(id);
      if (control) control.checked = value;
    }
    changeTrails();
  };
  for (const id of ["show-orbit-handles", "show-names", "show-satellites", "show-sensors", "show-clouds", "show-grid", "show-haze", "show-glow", "sky-mode", "map-theme"]) bind(id, "change", () => context.requestDraw());
  const syncModelToggles = (): void => {
    const rings = document.getElementById("show-rings") as HTMLInputElement | null;
    const model = document.getElementById("show-model") as HTMLInputElement | null;
    if (rings && model) rings.disabled = !model.checked;
    context.requestDraw();
  };
  for (const id of ["show-model", "show-rings"]) bind(id, "change", syncModelToggles);
  syncModelToggles();
  const sensorsControl = input("show-sensors");
  const sensorsTitle = "Sensor wireframes use model pointing and Earth-ray intersections. Rays missing Earth have illustrative lengths, not a sensor range limit.";
  if (sensorsControl) sensorsControl.title = sensorsTitle;
  // Large constellations: switch sensor display off once when the mission grows past the
  // limit, but leave the toggle usable — ticking it draws every sensor (slower).
  let wasLarge = context.getMission().satellites.length > SENSOR_DISPLAY_LIMIT;
  const syncSensorLimit = (): void => {
    const count = context.getMission().satellites.length;
    const large = count > SENSOR_DISPLAY_LIMIT;
    if (sensorsControl) sensorsControl.title = large ? `${sensorsTitle} ${count} satellites: may slow the view.` : sensorsTitle;
    if (large && !wasLarge && sensorsControl?.checked) {
      sensorsControl.checked = false;
      context.requestDraw();
    }
    wasLarge = large;
  };
  if (wasLarge && sensorsControl) sensorsControl.checked = false;
  syncSensorLimit();
  const unsubscribeSensorLimit = context.subscribe(event => {
    if (event === "mission") syncSensorLimit();
    // A new selection swaps the trail at once rather than on the next throttled refresh.
    if (event === "selection" && trailVisible()) {
      updateTrails();
      context.requestDraw();
    }
  });
  context.signal.addEventListener("abort", unsubscribeSensorLimit);
  bind("show-trails", "change", toolbarTrails);
  for (const id of ["coord-show-eci-trail", "coord-show-ecef-trail", "coord-show-ground-track", "coord-show-moon-trail"]) bind(id, "change", changeTrails);

  // RPO relative-motion trail — deputy's position relative to the chief, anchored at the chief.
  let rpoPoints: readonly Vector3[] | null = null;
  let rpoDirty = true;
  const rpoSelect = (id: string): HTMLSelectElement | null => document.getElementById(id) as HTMLSelectElement | null;
  const rpoConfig = (): { chief: SatelliteAsset; deputy: SatelliteAsset; frame: RpoFrame } | null => {
    const mission = context.getMission();
    const chief = mission.satellites.find(asset => asset.id === rpoSelect("coord-rpo-chief")?.value);
    const deputy = mission.satellites.find(asset => asset.id === rpoSelect("coord-rpo-deputy")?.value);
    if (!chief || !deputy || chief.id === deputy.id) return null;
    const frame = (rpoSelect("coord-rpo-frame")?.value || "RTN") as RpoFrame;
    return { chief, deputy, frame };
  };
  const rebuildRpo = (): void => {
    rpoDirty = false;
    const config = rpoConfig();
    const frameDef = document.getElementById("coord-rpo-frame-def");
    if (!checked("coord-rpo-enabled") || !config) {
      rpoPoints = null;
      if (frameDef) frameDef.textContent = "Choose two satellites";
      return;
    }
    const { chief, deputy, frame } = config;
    const time = context.getTimeUnixS();
    try {
      // One chief orbit behind (the ECI trail length), plus the lead.
      const lengths = trailLengths();
      const periodS = trailPeriodS(chief, trailPoint(chief, time));
      const window = { startOffsetS: -Math.min(TRAIL_MAX_S, revs("coord-eci-trail-revs", 1) * periodS), endOffsetS: Math.min(TRAIL_MAX_S, lengths.lead * periodS), stepS: lengths.stepS };
      const trail = computeRpoTrail(chief, deputy, time, trailSampleTimes(time, window), frame);
      rpoPoints = trail?.points ?? null;
      trailError = "";
    } catch (error) {
      rpoPoints = null;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== trailError) context.report(message);
      trailError = message;
    }
    if (frameDef) frameDef.textContent = [
      `Chief: ${chief.name} (ID ${chief.id})`,
      `Deputy: ${deputy.name} (ID ${deputy.id})`,
      "Origin: chief current position",
      `Frame: ${frame}`,
      frame === "ECI" ? "Axes: inertial X/Y/Z." : "Axes: X = radial, Y = along-track, Z = cross-track.",
    ].join("\n");
  };
  const populateRpo = (): void => {
    const mission = context.getMission();
    for (const id of ["coord-rpo-chief", "coord-rpo-deputy"]) {
      const select = rpoSelect(id);
      if (!select) continue;
      const previous = select.value;
      select.replaceChildren(...mission.satellites.map(asset => {
        const option = document.createElement("option");
        option.value = asset.id;
        option.textContent = asset.name;
        return option;
      }));
      if (mission.satellites.some(asset => asset.id === previous)) select.value = previous;
      else if (mission.satellites.length > 0) select.value = mission.satellites[id === "coord-rpo-deputy" ? Math.min(1, mission.satellites.length - 1) : 0]!.id;
    }
  };
  const changeRpo = (): void => { rpoDirty = true; rebuildRpo(); context.requestDraw(); };
  populateRpo();
  for (const id of ["coord-rpo-chief", "coord-rpo-deputy", "coord-rpo-frame", "coord-rpo-enabled"]) bind(id, "change", changeRpo);
  // Lengths reuse the cached cells: no need to clear them.
  for (const id of ["coord-eci-trail-revs", "coord-ecef-trail-revs", "coord-ground-track-revs", "coord-moon-trail-revs", "coord-trail-lead-revs", "coord-trail-step"]) {
    bind(id, "input", () => { updateTrails(); context.requestDraw(); });
  }
  bind("coord-trail-scope", "change", changeTrails);
  register("view-eci", () => {
    showEciAxes = !showEciAxes;
    menuCheck("view-eci", "ECI Axes", showEciAxes);
    context.requestDraw();
  });
  register("view-ecef", () => {
    showEcefAxes = !showEcefAxes;
    menuCheck("view-ecef", "ECEF Axes", showEcefAxes);
    context.requestDraw();
  });
  register("view-moon", () => {
    showMoon = !showMoon;
    menuCheck("view-moon", "Moon", showMoon);
    context.requestDraw();
  });
  register("view-lagrange", () => {
    showLagrangePoints = !showLagrangePoints;
    menuCheck("view-lagrange", "Lagrange Points", showLagrangePoints);
    context.requestDraw();
  });
  register("view-em-rotating", () => {
    earthMoonRotating = !earthMoonRotating;
    menuCheck("view-em-rotating", "Rotating Earth–Moon Frame", earthMoonRotating);
    context.report(earthMoonRotating ? "Rotating Earth–Moon frame" : "Inertial (ECI) frame");
    context.requestDraw();
  });
  register("view-trails", () => {
    const toolbar = input("show-trails");
    if (toolbar) toolbar.checked = !toolbar.checked;
    toolbarTrails();
  });

  const cameraStatus = (): void => {
    const status = document.getElementById("camera-cinematic-status");
    if (status) status.textContent = `${playing ? "Playing. " : ""}${frames.length} keyframe${frames.length === 1 ? "" : "s"}, not saved with the scenario`;
    const play = document.getElementById("btn-camera-play") as HTMLButtonElement | null;
    const stop = document.getElementById("btn-camera-stop") as HTMLButtonElement | null;
    if (play) { play.disabled = playing; play.textContent = playing ? "Playing" : "Play"; }
    if (stop) stop.disabled = !playing;
  };
  const stopCamera = (): void => {
    playing = false;
    playbackStartWallMs = undefined;
    getViewer()?.setCameraPlayback(false);
    cameraStatus();
    context.requestDraw();
  };
  const requireViewer = (): OrbitViewer | undefined => {
    const viewer = getViewer();
    if (!viewer?.captureCamera()) {
      context.report("The 3D view is unavailable");
      return undefined;
    }
    return viewer;
  };
  const renderFrames = (): void => {
    const list = document.getElementById("camera-keyframe-list");
    if (!list) return;
    list.replaceChildren();
    if (frames.length === 0) list.textContent = "No keyframes";
    frames.forEach((frame, index) => {
      const row = document.createElement("div");
      row.draggable = true;
      row.dataset.keyframeId = String(frame.id);
      row.style.cssText = "display:grid;grid-template-columns:1fr 70px 55px auto auto;gap:4px;align-items:center;padding:2px;";
      const label = document.createElement("input");
      label.value = frame.label;
      label.setAttribute("aria-label", `Keyframe ${index + 1} label`);
      const time = document.createElement("input");
      time.type = "number";
      time.step = "0.1";
      time.value = String(frame.timeS);
      time.title = "Seconds from the start of the shot";
      time.setAttribute("aria-label", `Keyframe ${index + 1} time seconds`);
      const speed = document.createElement("input");
      speed.type = "number";
      speed.min = "0.01";
      speed.max = "1000";
      speed.step = "0.1";
      speed.value = String(frame.speedToNext);
      speed.title = "Speed to next keyframe";
      speed.setAttribute("aria-label", `Keyframe ${index + 1} speed to next`);
      for (const control of [label, time, speed]) {
        control.style.width = "100%";
        mark(control);
        control.addEventListener("change", () => {
          const updated = frames.map((entry) => entry.id === frame.id ? { ...entry, label: label.value.trim().slice(0, 120) || `View ${index + 1}`, timeS: time.valueAsNumber, speedToNext: speed.valueAsNumber } : entry);
          try {
            cameraPathDuration(updated, checked("camera-cinematic-loop", true));
            stopCamera();
            frames = updated;
          } catch (error) { reportError(error); }
          renderFrames();
        }, { signal: context.signal });
      }
      const go = document.createElement("button");
      go.className = "btn";
      go.textContent = "Go";
      mark(go);
      go.addEventListener("click", () => {
        const viewer = requireViewer();
        if (!viewer) return;
        stopCamera();
        viewer.applyCamera(frame);
        context.requestDraw();
      }, { signal: context.signal });
      const remove = document.createElement("button");
      remove.className = "btn";
      remove.textContent = "Del";
      mark(remove);
      remove.addEventListener("click", () => {
        stopCamera();
        frames = frames.filter((entry) => entry.id !== frame.id);
        renderFrames();
      }, { signal: context.signal });
      row.addEventListener("dragstart", (event) => { draggedFrameId = frame.id; event.dataTransfer?.setData("text/plain", String(frame.id)); }, { signal: context.signal });
      row.addEventListener("dragend", () => { draggedFrameId = undefined; }, { signal: context.signal });
      row.addEventListener("dragover", (event) => event.preventDefault(), { signal: context.signal });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const moved = frames.find((entry) => entry.id === draggedFrameId);
        if (!moved || moved.id === frame.id) return;
        const updated = frames.filter((entry) => entry.id !== moved.id);
        updated.splice(updated.findIndex((entry) => entry.id === frame.id), 0, moved);
        try {
          cameraPathDuration(updated, checked("camera-cinematic-loop", true));
          stopCamera();
          frames = updated;
          renderFrames();
        } catch (error) { reportError(error); }
      }, { signal: context.signal });
      row.append(label, time, speed, go, remove);
      list.append(row);
    });
    cameraStatus();
  };
  const openDrawer = (): void => {
    document.getElementById("camera-drawer")?.classList.add("open");
    renderFrames();
  };
  const captureCamera = (): void => {
    const view = requireViewer()?.captureCamera();
    if (!view) return;
    if (frames.length >= 100) { context.report("100 keyframes at most"); return; }
    stopCamera();
    const id = nextFrameId++;
    frames.push({ ...view, id, label: `View ${id}`, timeS: context.getTimeUnixS() - context.getMission().epochUnixS, speedToNext: 1 });
    openDrawer();
    context.report(`Captured View ${id}`);
  };
  const playCamera = (): void => {
    const viewer = requireViewer();
    if (!viewer) return;
    try { cameraPathDuration(frames, checked("camera-cinematic-loop", true)); }
    catch (error) { reportError(error); return; }
    playing = true;
    playbackStartWallMs = currentWallMs;
    viewer.setCameraPlayback(true);
    viewer.applyCamera(frames[0]!);
    openDrawer();
    cameraStatus();
    context.requestDraw();
  };
  const clearCamera = (): void => {
    stopCamera();
    frames = [];
    renderFrames();
    context.report("Keyframes cleared");
  };
  for (const [name, action] of [["camera-editor", openDrawer], ["camera-capture", captureCamera], ["camera-play", () => { openDrawer(); playCamera(); }], ["camera-stop", stopCamera], ["camera-clear", clearCamera]] as const) register(name, action);
  bind("btn-camera-capture", "click", captureCamera);
  bind("btn-camera-play", "click", playCamera);
  bind("btn-camera-stop", "click", stopCamera);
  bind("btn-camera-clear", "click", clearCamera);
  bind("camera-cinematic-loop", "change", () => { stopCamera(); });
  bind("camera-drawer-close", "click", () => document.getElementById("camera-drawer")?.classList.remove("open"));
  register("view-reset", () => { stopCamera(); requireViewer()?.resetView(); context.requestDraw(); });
  register("view-fit", () => { stopCamera(); requireViewer()?.fitScene(); context.requestDraw(); });
  register("view-earth", () => { stopCamera(); requireViewer()?.focusEarth(); context.requestDraw(); });
  register("view-focus-moon", () => { stopCamera(); requireViewer()?.focusOn("moon", null); context.requestDraw(); });
  // Ground-to-space: stand at the selected ground station (or mover) and look up, following the
  // selected satellite. Choosing it again, Escape, Reset View or Focus Earth return to orbit.
  const toggleGroundView = (): void => {
    const viewer = requireViewer();
    if (!viewer) return;
    if (viewer.groundViewState()) { viewer.exitGroundView(); context.requestDraw(); return; }
    const mission = context.getMission();
    const selection = context.getSelection();
    const stations = mission.stations;
    const movers = mission.movers ?? [];
    const site = selection.kind === "mover" && selection.moverId && movers.some(item => item.id === selection.moverId) ? { kind: "mover" as const, id: selection.moverId }
      : selection.stationId && stations.some(item => item.id === selection.stationId) ? { kind: "station" as const, id: selection.stationId }
      : stations[0] ? { kind: "station" as const, id: stations[0].id }
      : movers[0] ? { kind: "mover" as const, id: movers[0].id } : null;
    if (!site) { context.report("Add a ground target or mover first"); return; }
    stopCamera();
    const trackId = selection.satelliteId && mission.satellites.some(item => item.id === selection.satelliteId) ? selection.satelliteId : null;
    if (!viewer.enterGroundView(site.kind, site.id, trackId)) { context.report("Stop the camera playback first"); return; }
    context.requestDraw();
  };
  register("view-ground", toggleGroundView);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && getViewer()?.groundViewState()) { getViewer()?.exitGroundView(); context.requestDraw(); }
  }, { signal: context.signal });
  bind("btn-camera-fullscreen", "click", () => {
    const pane = document.getElementById("viewport-pane");
    if (!pane?.requestFullscreen) { context.report("Fullscreen is unavailable in this browser."); return; }
    const operation = document.fullscreenElement ? document.exitFullscreen() : pane.requestFullscreen();
    void operation.catch(reportError);
  });
  document.addEventListener("fullscreenchange", () => {
    const active = document.fullscreenElement !== null;
    document.body.classList.toggle("camera-fullscreen", active);
    const button = document.getElementById("btn-camera-fullscreen");
    button?.classList.toggle("active", active);
    button?.setAttribute("aria-label", active ? "Exit Fullscreen" : "Camera Fullscreen");
    context.requestDraw();
  }, { signal: context.signal });
  context.signal.addEventListener("abort", () => {
    getViewer()?.setCameraPlayback(false);
    playing = false;
    document.body.classList.remove("camera-fullscreen");
  }, { once: true });

  const refresh = (recompute = false): void => {
    if (context.signal.aborted) return;
    syncTrails();
    // Trails of satellites that still fly the same path are kept: clearing them on every edit made
    // them blink through a drag, while they filled in again.
    if (recompute) trailSet.clear();
    updateTrails();
    cameraStatus();
  };
  menuCheck("view-eci", "ECI Axes", showEciAxes);
  menuCheck("view-ecef", "ECEF Axes", showEcefAxes);
  menuCheck("view-moon", "Moon", showMoon);
  menuCheck("view-lagrange", "Lagrange Points", showLagrangePoints);
  menuCheck("view-em-rotating", "Rotating Earth–Moon Frame", earthMoonRotating);
  renderFrames();
  refresh();
  return {
    trailsPending: () => trailVisible() && !trailSet.complete,
    renderOptions: () => ({
      showOrbits: false,
      showGroundTrack: false,
      showSatellites: checked("show-satellites", true),
      showModel: checked("show-model"),
      showAttitudeRings: checked("show-model") && checked("show-rings"),
      showOrbitHandles: checked("show-orbit-handles"),
      showNames: checked("show-names", true),
      showSensors: checked("show-sensors", true),
      showClouds: checked("show-clouds"),
      showGrid: checked("show-grid"),
      skyMode: skyMode(),
      atmosphereEffects: checked("show-haze", true),
      glow: checked("show-glow"),
      mapTheme: mapTheme(),
      showFootprints: checked("show-sensors", true),
      showEciAxes,
      showEcefAxes,
      showMoon,
      showLagrangePoints,
      earthMoonRotating,
      showEciTrail: checked("coord-show-eci-trail"),
      showEcefTrail: checked("coord-show-ecef-trail"),
      showTrailGroundTrack: checked("coord-show-ground-track"),
      showMoonTrail: checked("coord-show-moon-trail"),
      trails: trailSet.spans,
      trailEnds: trailSet.ends,
      rpoTrail: rpoPoints ?? [],
      coverageRegion: customCoverageRegion(),
    }),
    refresh,
    tick: (wallMs: number): void => {
      if (context.signal.aborted || !Number.isFinite(wallMs)) return;
      currentWallMs = wallMs;
      if (trailVisible()) {
        updateTrails();
        // Keep drawing while a long trail is still filling in.
        if (!trailSet.complete) context.requestDraw();
      }
      if (checked("coord-rpo-enabled") && (rpoDirty || wallMs - lastTrailWallMs >= 250 || wallMs < lastTrailWallMs)) {
        lastTrailWallMs = wallMs;
        rebuildRpo();
        context.requestDraw();
      }
      if (!playing) return;
      const viewer = getViewer();
      if (!viewer?.captureCamera()) { stopCamera(); context.report("Camera playback stopped: 3D view unavailable"); return; }
      playbackStartWallMs ??= wallMs;
      try {
        const sample = sampleCameraPath(frames, Math.max(0, wallMs - playbackStartWallMs) / 1000, checked("camera-cinematic-loop", true));
        viewer.applyCamera(sample.view);
        if (sample.finished) stopCamera();
        context.requestDraw();
      } catch (error) { stopCamera(); reportError(error); }
    },
  };
}

/** The coverage panel's custom region, when one is chosen and its bounds make sense. */
function customCoverageRegion(): NonNullable<ViewerOptions["coverageRegion"]> | null {
  const region = document.getElementById("coverage-region") as HTMLSelectElement | null;
  if (region?.value === "polygon") {
    const body = (document.getElementById("coverage-body") as HTMLSelectElement | null)?.value === "moon" ? "moon" : "earth";
    try {
      return polygonRegion(body, parseCoveragePolygon((document.getElementById("coverage-polygon") as HTMLTextAreaElement | null)?.value ?? ""));
    } catch { return null; }
  }
  if (region?.value !== "custom") return null;
  const value = (id: string): number => Number((document.getElementById(id) as HTMLInputElement | null)?.value);
  const [latMinDeg, latMaxDeg, lonMinDeg, lonMaxDeg] = [value("coverage-lat-min"), value("coverage-lat-max"), value("coverage-lon-min"), value("coverage-lon-max")];
  if (![latMinDeg, latMaxDeg, lonMinDeg, lonMaxDeg].every(Number.isFinite) || latMinDeg >= latMaxDeg || lonMinDeg === lonMaxDeg) return null;
  // West greater than east is a box over the ±180° meridian, as coverage reads it.
  const body = (document.getElementById("coverage-body") as HTMLSelectElement | null)?.value === "moon" ? "moon" : "earth";
  return { body, latMinDeg: Math.max(-90, latMinDeg), latMaxDeg: Math.min(90, latMaxDeg), lonMinDeg: Math.max(-180, lonMinDeg), lonMaxDeg: Math.min(180, lonMaxDeg) };
}
