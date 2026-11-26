import "./classic.css";
import { SimulationClock, startOfCurrentDayUnixS } from "../core/clock.ts";
import { DEG_TO_RAD } from "../core/constants.ts";
import { earthOrientationVersion } from "../core/frames.ts";
import type { CoverageResult } from "../core/coverage.ts";
import { SCENARIO_LIBRARY } from "./scenario-library.ts";
import { createDefaultMission, MAX_MISSION_JSON_LENGTH, parseMission, serializeMission, simulateMission, validateMission } from "../core/mission.ts";
import type { NetworkEdge } from "../core/network.ts";
import { observeGroundStation } from "../core/observation.ts";
import { formatTle } from "../core/sgp4.ts";
import type { Mission, MissionSnapshot } from "../core/types.ts";
import { initClassicAnalysis } from "./classic-analysis.ts";
import { initClassicBus } from "./classic-bus.ts";
import { initClassicManeuvers } from "./classic-maneuvers.ts";
import { initManeuverTimeline } from "./maneuver-timeline-view.ts";
import type { ClassicContext } from "./classic-context.ts";
import { initClassicCinematic } from "./classic-cinematic.ts";
import { initClassicFrames } from "./classic-frames.ts";
import { initClassicPasses } from "./classic-passes.ts";
import { initClassicDesign } from "./classic-design.ts";
import { createClassicShell } from "./classic-shell.ts";
import { initClassicRepl } from "./classic-repl.ts";
import { initClassicTle } from "./classic-tle.ts";
import { initClassicView } from "./classic-view.ts";
import type { CoverageMetric, CoverageScaleStop, Selection, WorkbenchEvent } from "./context.ts";
import { download, element, errorText, input, readNumber, utc } from "./dom.ts";
import { MissionStore } from "./mission-store.ts";
import type { OrbitViewer } from "./viewer.ts";

const events = new AbortController();
const shell = createClassicShell(events.signal);
const store = new MissionStore(createDefaultMission());
const clock = new SimulationClock(store.mission.epochUnixS);
const listeners = new Set<(event: WorkbenchEvent) => void>();
let selection: Selection = { kind: "satellite", satelliteId: store.mission.satellites[0]?.id ?? null, stationId: store.mission.stations[0]?.id ?? null, moverId: store.mission.movers[0]?.id ?? null, sensorId: null };
let viewer: OrbitViewer | undefined;
let view: ReturnType<typeof initClassicView> | undefined;
let cinematic: ReturnType<typeof initClassicCinematic> | undefined;
let cached: MissionSnapshot | undefined;
let cachedRevision = -1;
let cachedFrames = -1;
let rate = 10;
let previousWallMs: number | null = null;
let lastTelemetryMs = -Infinity;
let lastNotifiedTime = clock.timeUnixS;
let forceTelemetry = true;
let failed = false;
let disposed = false;
let animationId = 0;
let coverage: CoverageResult | null = null;
let coverageMetric: CoverageMetric = "coverageFraction";
let coverageScale: readonly CoverageScaleStop[] | undefined;
let foldEnabled = false;
let networkEdges: readonly NetworkEdge[] = [];
let networkTime: number | null = null;
let networkChain: readonly string[] | null = null;
let savedMission = serializeMission(store.mission);
let importGeneration = 0;
clock.rate = rate;

const viewerError = document.createElement("p");
viewerError.id = "viewer-error";
viewerError.hidden = true;
viewerError.setAttribute("role", "alert");
element("canvas-container").append(viewerError);
const fileInput = document.createElement("input");
fileInput.id = "scenario-file";
fileInput.type = "file";
fileInput.accept = ".json,application/json";
fileInput.hidden = true;
fileInput.setAttribute("aria-label", "Open scenario JSON");
document.body.append(fileInput);

const emit = (event: WorkbenchEvent): void => { for (const listener of listeners) listener(event); };
function snapshot(): MissionSnapshot {
  if (!cached || cachedRevision !== store.revision || cached.timeUnixS !== clock.timeUnixS || cachedFrames !== earthOrientationVersion()) {
    cached = simulateMission(store.mission, clock.timeUnixS);
    cachedRevision = store.revision;
    cachedFrames = earthOrientationVersion();
  }
  return cached;
}
function normalizeSelection(): void {
  const satellite = store.mission.satellites.find(asset => asset.id === selection.satelliteId) ?? store.mission.satellites[0];
  const station = store.mission.stations.find(asset => asset.id === selection.stationId) ?? store.mission.stations[0];
  const mover = (store.mission.movers ?? []).find(asset => asset.id === selection.moverId) ?? store.mission.movers[0];
  const fallback = satellite ? "satellite" : station ? "station" : mover ? "mover" : selection.kind;
  selection = {
    kind: selection.kind === "satellite" && !satellite ? fallback : selection.kind === "station" && !station ? fallback : selection.kind === "mover" && !mover ? fallback : selection.kind,
    satelliteId: satellite?.id ?? null, stationId: station?.id ?? null, moverId: mover?.id ?? null,
    sensorId: satellite?.sensors.find(sensor => sensor.id === selection.sensorId)?.id ?? null,
  };
}
function updateTitle(): void {
  const dirty = serializeMission(store.mission) !== savedMission;
  const title = `Old Reliable - [${store.mission.name}${dirty ? " *" : ""}]`;
  document.title = title;
  document.querySelector<HTMLElement>("#main-window > .window-titlebar .title")!.textContent = title;
  for (const name of ["undo", "redo"] as const) {
    const enabled = name === "undo" ? store.canUndo : store.canRedo;
    for (const item of document.querySelectorAll<HTMLElement>(`[data-action="${name}"]`)) {
      item.classList.toggle("disabled", !enabled);
      item.setAttribute("aria-disabled", String(!enabled));
    }
  }
}
function updatePlayback(): void {
  element("btn-pause").classList.toggle("paused", !clock.running);
  for (const id of ["btn-play", "btn-reverse", "btn-pause"]) {
    const active = id === "btn-pause" ? !clock.running : clock.running && (id === "btn-reverse" ? rate < 0 : rate > 0);
    element(id).setAttribute("aria-pressed", String(active));
  }
  input("time-rate").value = String(rate);
  element("speed-display").textContent = `${rate}x`;
  element("sim-time").dataset.running = String(clock.running);
}
function failViewer(error: unknown): void {
  viewer?.dispose();
  viewer = undefined;
  viewerError.textContent = `3D view unavailable: ${errorText(error)} Telemetry, editing and analysis remain available.`;
  viewerError.hidden = false;
}
function changed(message: string, resetTime = false): void {
  clock.pause();
  if (resetTime) {
    clock.reset(store.mission.epochUnixS);
    viewer?.frameNextScenario();
  }
  failed = false;
  cached = undefined;
  previousWallMs = null;
  normalizeSelection();
  updateTitle();
  updatePlayback();
  try { viewer?.setMission(store.mission); } catch (error) { failViewer(error); }
  emit("mission");
  view?.refresh();
  forceTelemetry = true;
  shell.report(message);
}
function validateForEditor(mission: Mission): void {
  validateMission(mission);
  for (const seconds of [mission.epochUnixS, ...mission.satellites.map(satellite => satellite.orbit.epochUnixS)]) {
    const year = new Date(seconds * 1000).getUTCFullYear();
    if (!Number.isFinite(year) || year < 1 || year > 9999) throw new RangeError("The browser editor supports UTC years 0001–9999");
  }
}
const context: ClassicContext = {
  signal: events.signal,
  report: shell.report, showResults: shell.showResults, registerAction: shell.registerAction, runAction: shell.runAction, showTab: shell.showTab,
  getMission: () => store.mission,
  getSnapshot: snapshot,
  getTimeUnixS: () => clock.timeUnixS,
  getSelection: () => selection,
  commitMission(mission, message, settings) {
    validateForEditor(mission);
    simulateMission(mission, settings?.resetTime ? mission.epochUnixS : clock.timeUnixS);
    store.commit(mission);
    changed(message, settings?.resetTime);
  },
  selectAsset(kind, id) {
    const assets = kind === "satellite" ? store.mission.satellites : kind === "mover" ? (store.mission.movers ?? []) : store.mission.stations;
    if (!assets.some(asset => asset.id === id)) throw new RangeError("Unknown asset selection");
    selection = kind === "satellite" ? { ...selection, kind, satelliteId: id, sensorId: null }
      : kind === "mover" ? { ...selection, kind, moverId: id, sensorId: null }
      : { ...selection, kind, stationId: id, sensorId: null };
    emit("selection");
    view?.refresh();
    forceTelemetry = true;
  },
  selectSensor(id) {
    const satellite = store.mission.satellites.find(asset => asset.id === selection.satelliteId);
    if (id !== null && !satellite?.sensors.some(sensor => sensor.id === id)) throw new RangeError("Unknown sensor selection");
    selection = { ...selection, sensorId: id };
    emit("selection");
    forceTelemetry = true;
  },
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  requestDraw() { forceTelemetry = true; },
  setTargetPasses(overlay) {
    try { viewer?.setTargetPasses(overlay); } catch (error) { failViewer(error); }
    forceTelemetry = true;
  },
  setSimulationTime(timeUnixS) {
    clock.step(timeUnixS - clock.timeUnixS);
    forceTelemetry = true;
  },
  focusAsset(kind, id) {
    viewer?.focusOn(kind === "constellation" ? "earth" : kind, kind === "constellation" ? null : id);
  },
  setCoverage(result, metric, scale) {
    coverage = result;
    coverageMetric = metric;
    coverageScale = scale;
    try { viewer?.setCoverage(result, metric, scale); } catch (error) { failViewer(error); }
    forceTelemetry = true;
  },
  setFoldEnabled(enabled) {
    foldEnabled = enabled;
    let count = 0;
    try { count = viewer?.setFoldEnabled(enabled) ?? 0; } catch (error) { failViewer(error); }
    forceTelemetry = true;
    return count;
  },
  setNetworkEdges(edges, timeUnixS, chain = null) { networkEdges = edges; networkTime = timeUnixS; networkChain = chain; forceTelemetry = true; },
  getRfFootprintStats() { return viewer?.rfFootprintStats() ?? null; },
  getFieldFootprintStats(kind) { return viewer?.fieldFootprintStats(kind) ?? null; },
};

function updateTelemetry(value: MissionSnapshot): void {
  const time = element("sim-time");
  const iso = utc(value.timeUnixS);
  time.textContent = `${iso.slice(0, -1).replace("T", " ")} UTC`;
  time.setAttribute("datetime", iso);
  const satellite = value.satellites.find(asset => asset.id === selection.satelliteId);
  const station = store.mission.stations.find(asset => asset.id === selection.stationId);
  const viewport = element("canvas-container");
  viewport.dataset.eci = satellite ? JSON.stringify(satellite.eci) : "";
  viewport.dataset.ecef = satellite ? JSON.stringify(satellite.ecef) : "";
  if (satellite && station) {
    const observation = observeGroundStation(station.position, satellite.ecef);
    viewport.dataset.observation = JSON.stringify(observation);
  } else viewport.dataset.observation = "";
  if (lastNotifiedTime !== value.timeUnixS) { lastNotifiedTime = value.timeUnixS; emit("time"); }
}
function draw(wallMs: number): void {
  cinematic?.tick(wallMs);
  const value = snapshot();
  if (forceTelemetry || wallMs - lastTelemetryMs >= 100) {
    updateTelemetry(value);
    lastTelemetryMs = wallMs;
    forceTelemetry = false;
  }
  try {
    view?.tick(wallMs);
    viewer?.render(value, "ECI", {
      selectedSatelliteId: selection.satelliteId, selectedStationId: selection.stationId, selectedMoverId: selection.moverId,
      showOrbits: false, showGroundTrack: false,
      showFootprints: input("show-sensors").checked, showLinks: true,
      ...view?.renderOptions(),
      networkEdges: networkTime === null ? [] : networkEdges,
      networkChain: networkTime === null ? null : networkChain,
    });
    viewer?.updateCoverageAge(value.timeUnixS);
    if (foldEnabled) viewer?.updateFold(value, readNumber("coverage-min-elev") * DEG_TO_RAD, input("coverage-use-sensors").checked);
  } catch (error) { failViewer(error); }
}
function failSimulation(error: unknown): void {
  failed = true;
  clock.pause();
  previousWallMs = null;
  updatePlayback();
  shell.report(`Simulation paused: ${errorText(error)}. Reset or apply valid inputs to recover.`);
}
function clockAction(action: () => void): void {
  try {
    action();
    failed = false;
    previousWallMs = null;
    forceTelemetry = true;
    updatePlayback();
    draw(performance.now());
  } catch (error) { failSimulation(error); }
}
function play(direction = Math.sign(rate) || 1): void {
  rate = direction * (Math.abs(rate) || 10);
  clock.rate = Math.abs(rate);
  clock.play();
}
function animate(wallMs: number): void {
  if (disposed) return;
  try {
    if (!document.hidden && !failed) {
      if (previousWallMs !== null && clock.running) {
        const deltaS = Math.max(0, (wallMs - previousWallMs) / 1000);
        if (rate < 0) { clock.step(-deltaS * clock.rate); clock.play(); }
        else clock.advance(deltaS);
      }
      previousWallMs = wallMs;
      draw(wallMs);
    } else previousWallMs = null;
  } catch (error) { failSimulation(error); }
  animationId = requestAnimationFrame(animate);
}

initClassicTle(context);
initClassicDesign(context);
initClassicBus(context);
initClassicManeuvers(context, () => viewer);
initManeuverTimeline(context, () => viewer);
initClassicAnalysis(context);
initClassicRepl(context);
view = initClassicView(context, () => viewer);
cinematic = initClassicCinematic(context, () => viewer);
initClassicPasses(context);
initClassicFrames(context, message => {
  // Every Earth-fixed result depends on the frames: rebuild the snapshot, trails and overlays.
  cached = undefined;
  try { viewer?.setMission(store.mission); } catch (error) { failViewer(error); }
  emit("mission");
  view?.refresh();
  forceTelemetry = true;
  shell.report(message);
});
for (const [id, action] of [
  ["btn-play", () => play(1)], ["btn-reverse", () => play(-1)], ["btn-pause", () => clock.pause()],
  ["btn-reset", () => clock.reset(store.mission.epochUnixS)],
  ["btn-speed-up", () => { rate = Math.min(36000, Math.max(-3600, (rate || 1) * 10)); clock.rate = Math.abs(rate); }],
  ["btn-speed-down", () => { rate = (rate || 1) / 10; if (Math.abs(rate) < 0.001) rate = Math.sign(rate) * 0.001; clock.rate = Math.abs(rate); }],
] as const) shell.bind(id, () => clockAction(action));
shell.registerAction("toggle-play", () => clockAction(() => clock.running ? clock.pause() : play()));
input("time-rate").addEventListener("change", () => clockAction(() => {
  rate = readNumber("time-rate");
  if (rate === 0) clock.pause();
  else clock.rate = Math.abs(rate);
}), { signal: events.signal });

const editMenu = document.querySelectorAll<HTMLElement>('[data-menu="edit"] .menu-dropdown-item');
editMenu[0]!.dataset.action = "undo";
editMenu[1]!.dataset.action = "redo";
for (const action of ["undo", "redo"] as const) shell.registerAction(action, () => {
  const previousEpoch = store.mission.epochUnixS;
  if (store[action]()) changed(action === "undo" ? "Undone" : "Redone", previousEpoch !== store.mission.epochUnixS);
});
function save(filename: string): void {
  const content = serializeMission(store.mission);
  download(filename, content, "application/json");
  savedMission = content;
  updateTitle();
  shell.report(filename === "scenario.json" ? "Scenario saved" : `Saved as: ${filename}`);
}
shell.registerAction("exit", () => {
  if (confirm("Exit application?")) window.close();
});
shell.registerAction("export", () => {
  const satellites = store.mission.satellites;
  if (satellites.length === 0) { alert("No satellites to export."); return; }
  const text = satellites.map((satellite, index) => {
    const tle = satellite.tle ?? formatTle(satellite.orbit, 10000 + index);
    return `${satellite.name || `SAT-${index}`}\n${tle.line1}\n${tle.line2}\n`;
  }).join("");
  download("satellites.tle", text, "text/plain");
  shell.report(`Exported ${satellites.length} satellites to TLE`);
});
shell.registerAction("import", () => shell.openModal("tle-import-modal"));
shell.registerAction("save", () => save("scenario.json"));
shell.registerAction("saveas", () => {
  const filename = prompt("Save scenario as:", "my_scenario.json")?.trim();
  if (filename) save(filename.endsWith(".json") ? filename : `${filename}.json`);
});
shell.registerAction("open", () => fileInput.click());
shell.registerAction("new", () => {
  if (!confirm("Create new scenario? Current scenario will be lost.")) return;
  context.commitMission({ version: 1, name: "New Scenario", epochUnixS: startOfCurrentDayUnixS(), groups: [], satellites: [], stations: [], movers: [] }, "New scenario created", { resetTime: true });
});
shell.bind("btn-clear-all", () => {
  if (!confirm("Clear all scenario objects? This can be undone.")) return;
  context.commitMission({ ...store.mission, groups: [], satellites: [], stations: [] }, "All objects cleared");
});
/** Opens a scenario (File → Open or the Scenarios menu); unsaved edits stay reachable through Undo. */
function openScenario(next: Mission, message: string, revision = store.revision): void {
  if ((store.revision !== revision || serializeMission(store.mission) !== savedMission) && !confirm("Open this scenario? Unsaved changes remain available through Undo.")) return;
  context.commitMission(next, message, { resetTime: true });
  savedMission = serializeMission(store.mission);
  updateTitle();
}
fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  const generation = ++importGeneration;
  const revision = store.revision;
  try {
    if (file.size > MAX_MISSION_JSON_LENGTH) throw new RangeError("Scenario file exceeds the 50 MB limit");
    const next = parseMission(await file.text());
    if (disposed || generation !== importGeneration) return;
    openScenario(next, "Scenario opened", revision);
  } catch (error) { if (!disposed) shell.report(`Import rejected: ${errorText(error)}`); }
  finally { fileInput.value = ""; }
}, { signal: events.signal });
// Scenarios menu: the default demo plus every scenario file in examples/.
shell.registerAction("scenario-default", () => openScenario(createDefaultMission(), "Default demo opened"));
{
  const menu = document.getElementById("scenarios-menu")!;
  for (const scenario of SCENARIO_LIBRARY) {
    const item = document.createElement("div");
    item.className = "menu-dropdown-item";
    item.dataset.action = `scenario:${scenario.file}`;
    item.title = `examples/${scenario.file}`;
    item.tabIndex = 0;
    item.setAttribute("role", "button");
    item.textContent = scenario.name;
    item.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      item.click();
    }, { signal: events.signal });
    menu.append(item);
    shell.registerAction(item.dataset.action, () => {
      try { openScenario(parseMission(scenario.text), `${scenario.name} opened`); }
      catch (error) { shell.report(`Scenario rejected: ${errorText(error)}`); }
    });
  }
}
document.addEventListener("visibilitychange", () => {
  clock.pause();
  previousWallMs = null;
  updatePlayback();
  shell.report(document.hidden ? "Paused · tab hidden" : "Paused · press Play to resume");
}, { signal: events.signal });
function dispose(): void {
  if (disposed) return;
  disposed = true;
  clock.pause();
  cancelAnimationFrame(animationId);
  events.abort();
  listeners.clear();
  viewer?.dispose();
  viewer = undefined;
}
window.addEventListener("pagehide", event => {
  clock.pause();
  previousWallMs = null;
  updatePlayback();
  if (!event.persisted) dispose();
}, { signal: events.signal });
if (import.meta.hot) import.meta.hot.dispose(dispose);
updateTitle();
play();
updatePlayback();
shell.showTab("properties");
try { draw(performance.now()); } catch (error) { failSimulation(error); }
animationId = requestAnimationFrame(animate);
try {
  const { OrbitViewer } = await import("./viewer.ts");
  if (!disposed) {
    viewer = new OrbitViewer(element("canvas-container"), failViewer, id => { context.selectAsset("satellite", id); context.focusAsset("satellite", id); }, (id, offset) => {
      try {
        const mission = store.mission;
        const satellites = mission.satellites.map(asset => asset.id === id && asset.bus ? { ...asset, bus: { ...asset.bus, attitudeOffset: offset } } : asset);
        context.commitMission({ ...mission, satellites }, `Attitude offset set: azimuth ${(offset.azimuthRad / DEG_TO_RAD).toFixed(1)}°, elevation ${(offset.elevationRad / DEG_TO_RAD).toFixed(1)}°`);
      } catch (error) { shell.report(errorText(error)); }
    });
    (window as unknown as { __viewer?: OrbitViewer }).__viewer = viewer;
    viewer.setMission(store.mission);
    viewer.setCoverage(coverage, coverageMetric, coverageScale);
    view.refresh();
    forceTelemetry = true;
  }
} catch (error) { if (!disposed) failViewer(error); }
