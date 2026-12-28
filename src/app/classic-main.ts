import "./classic.css";
import "./classic-chrome.css";
import { SimulationClock, startOfCurrentDayUnixS } from "../core/frames/clock.ts";
import { DEG_TO_RAD } from "../core/constants.ts";
import { earthOrientationVersion } from "../core/frames/frames.ts";
import type { CoverageResult } from "../core/access/coverage.ts";
import { SCENARIO_LIBRARY, scenarioText } from "./scenario-library.ts";
import { createDefaultMission, MAX_MISSION_JSON_LENGTH, parseMission, serializeMission, simulateMission, validateMission } from "../core/scenario/mission.ts";
import type { NetworkEdge } from "../core/network/network.ts";
import { observeGroundStation } from "../core/environment/observation.ts";
import { formatTle } from "../core/propagation/sgp4.ts";
import type { Mission, MissionSnapshot, SatelliteAsset } from "../core/types.ts";
import { applyStudyCase, resolveStudyCases, withParameters, MAP_THEMES, STUDY_DISPLAY_KEYS, studyBase, studyCaseBaseline, type MapTheme, type StudyDisplayKey, type StudyView } from "../core/study/study.ts";
import { initClassicAnalysis } from "./panels/classic-analysis.ts";
import { initClassicBus } from "./panels/classic-bus.ts";
import { initClassicManeuvers } from "./panels/classic-maneuvers.ts";
import { initManeuverTimeline } from "./panels/maneuver-timeline-view.ts";
import type { ClassicContext } from "./classic-context.ts";
import { initClassicCinematic } from "./panels/classic-cinematic.ts";
import { initCinematicLook } from "./panels/classic-cinematic-look.ts";
import { CINEMATIC_FORMAT } from "../core/view/cinematic-script.ts";
import { initDesktop } from "./desktop.ts";
import { initDetailLevel } from "./detail-level.ts";
import { FRAMES_PREFERENCE_KEY, initClassicFrames } from "./panels/classic-frames.ts";
import { initStories } from "./stories.ts";
import { initClassicPasses } from "./panels/classic-passes.ts";
import { initClassicImaging } from "./panels/classic-imaging.ts";
import { initClassicDesign } from "./panels/classic-design.ts";
import { createClassicShell } from "./classic-shell.ts";
import { initClassicRepl } from "./panels/classic-repl.ts";
import { initClassicSweep } from "./panels/classic-sweep.ts";
import { initClassicReport } from "./panels/classic-report.ts";
import { initClassicTle } from "./panels/classic-tle.ts";
import { TLE_CONSTELLATIONS } from "./tle-catalog.ts";
import { planFlights, unplannedFlights } from "./flight-plans.ts";
import { satelliteEdits } from "./satellite-edits.ts";
import { initClassicView } from "./panels/classic-view.ts";
import { initSatelliteMenu } from "./panels/satellite-menu.ts";
import { parseEmbedOptions, type EmbedOptions } from "./embed/embed-options.ts";
import { checkSchema } from "../core/scenario/schema-check.ts";
import scenarioSchemaText from "../../schema/scenario.schema.json?raw";
import { enterEmbedLayout, initEmbed, postEmbedError, showEmbedError } from "./embed/embed.ts";
import { shareScene } from "./panels/classic-share.ts";
import { decodeInlineScenario, inlineScenarioFromHash } from "./embed/embed-link.ts";
import { initClassicEmbed } from "./panels/classic-embed.ts";
import type { CoverageMetric, CoverageScaleStop, Selection, WorkbenchEvent } from "./context.ts";
import { download, element, errorText, input, readNumber, select, utc } from "./dom.ts";
import { MissionStore, sameValue } from "./mission-store.ts";
import { orbitEditSink } from "./orbit-edits.ts";
import { viewEditSink } from "./view-edits.ts";
import type { OrbitViewer } from "./viewer/viewer.ts";
import { SENSOR_DISPLAY_LIMIT } from "./viewer/render-limits.ts";

const events = new AbortController();
const shell = createClassicShell(events.signal);
initDetailLevel(shell.registerAction, message => shell.report(message));
const store = new MissionStore(createDefaultMission());
const clock = new SimulationClock(store.mission.epochUnixS);
const listeners = new Set<(event: WorkbenchEvent) => void>();
let selection: Selection = { kind: "satellite", satelliteId: store.mission.satellites[0]?.id ?? null, stationId: store.mission.stations[0]?.id ?? null, moverId: store.mission.movers[0]?.id ?? null, sensorId: null };
let viewer: OrbitViewer | undefined;
/** The constellation last chosen in the tree, until a single asset is selected. */
let handleGroupId: string | null = null;
/** Values the active study case replaced, so the base scenario can be recovered and saved. */
let studyBaseline: Readonly<Record<string, unknown>> = {};
/** Each stored mission's baseline, so undo and redo restore the right one. */
const studyBaselines = new WeakMap<Mission, Readonly<Record<string, unknown>>>();
/** Study parameters a reader set, applied over the active case; never saved into the file. */
let studyParameters: Readonly<Record<string, unknown>> = {};
const studyParameterSets = new WeakMap<Mission, Readonly<Record<string, unknown>>>();
let view: ReturnType<typeof initClassicView> | undefined;
let cinematic: ReturnType<typeof initClassicCinematic> | undefined;
let cinematicLook: ReturnType<typeof initCinematicLook> | undefined;
/** A video is being recorded: it, not the screen, says when frames are drawn and what time they show. */
let recording = false;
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
let savedMission = store.mission;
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
  const dirty = unsaved();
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
  element("playback-state").textContent = !clock.running ? "Paused" : rate < 0 ? "Reverse" : "Playing";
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
  viewerError.textContent = `3D view unavailable: ${errorText(error)} Telemetry, editing and analysis still work.`;
  viewerError.hidden = false;
}
function changed(message: string, resetTime = false): void {
  clock.pause();
  if (demoLayers && (resetTime || store.mission.satellites.length > SENSOR_DISPLAY_LIMIT)) setDemoLayers(false);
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
/** Shows the base scenario or a case, with study parameters applied over it. */
function showStudy(caseId: string | null, parameters: Readonly<Record<string, unknown>>): void {
  const base = studyBase(store.mission, studyBaseline);
  const item = caseId === null ? null : resolveStudyCases(base.cases, base.parameters).find(entry => entry.id === caseId);
  if (item === undefined) throw new RangeError(`Unknown case: ${caseId}`);
  const shown = withParameters(base, item, parameters);
  const previous = { studyBaseline, studyParameters };
  const settings = Object.entries(parameters).map(([id, value]) => `${base.parameters?.find(entry => entry.id === id)?.label ?? id} = ${typeof value === "string" ? value : JSON.stringify(value)}`);
  // Record the baseline first: committing notifies listeners, which read the base back.
  try {
    studyBaseline = shown ? studyCaseBaseline(base, shown) : {};
    studyParameters = parameters;
    const mission = shown ? applyStudyCase(base, shown) : base;
    context.commitMission(item ? { ...mission, activeCase: item.id } : mission, `${item ? `Showing case: ${item.name}` : "Showing the base scenario"}${settings.length ? ` (${settings.join(", ")})` : ""}`);
  } catch (error) {
    ({ studyBaseline, studyParameters } = previous);
    throw error;
  }
}
const context: ClassicContext = {
  signal: events.signal,
  edits: satelliteEdits({ signal: events.signal, getMission: () => store.mission, commitMission: (mission, message) => context.commitMission(mission, message), report: shell.report }),
  report: shell.report, showResults: shell.showResults, registerAction: shell.registerAction, runAction: shell.runAction, showTab: shell.showTab,
  getMission: () => store.mission,
  getSnapshot: snapshot,
  getTimeUnixS: () => clock.timeUnixS,
  getSelection: () => selection,
  commitMission(mission, message, settings) {
    validateForEditor(mission);
    simulateMission(mission, settings?.resetTime ? mission.epochUnixS : clock.timeUnixS);
    store.commit(mission, settings?.coalesce ? { coalesce: settings.coalesce } : undefined);
    studyBaselines.set(store.mission, studyBaseline);
    studyParameterSets.set(store.mission, studyParameters);
    changed(message, settings?.resetTime);
  },
  selectAsset(kind, id) {
    handleGroupId = null;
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
    const ran = clock.running;
    clock.step(timeUnixS - clock.timeUnixS);
    if (ran) updatePlayback();
    forceTelemetry = true;
  },
  clockRunning: () => clock.running,
  resumeClock() { clock.play(); updatePlayback(); },
  getStudyBase: () => studyBase(store.mission, studyBaseline),
  selectStudyCase(caseId) {
    showStudy(caseId, studyParameters);
  },
  getStudyParameters: () => studyParameters,
  setStudyParameter(id, value) {
    const { [id]: _previous, ...rest } = studyParameters;
    showStudy(store.mission.activeCase ?? null, value === null ? rest : { ...rest, [id]: value });
  },
  applyStudyView(next: StudyView) {
    for (const [key, on] of Object.entries(next.display ?? {}) as [StudyDisplayKey, boolean][]) setDisplay(key, on);
    if (next.theme) setMapTheme(next.theme);
    if (next.tab) shell.showTab(next.tab);
    if (next.selectedId) {
      const kind = assetKind(next.selectedId);
      if (kind) context.selectAsset(kind, next.selectedId);
    }
    clockAction(() => {
      if (next.startOffsetS !== undefined) clock.step(store.mission.epochUnixS + next.startOffsetS - clock.timeUnixS);
      if (next.timeRate !== undefined && next.timeRate !== 0) { rate = next.timeRate; clock.rate = Math.abs(rate); }
      if (next.playing) clock.play(); else if (next.playing === false) clock.pause();
    });
    if (next.follow === "earth") viewer?.focusEarth();
    else if (next.follow === "moon") context.focusAsset("moon", null);
    else if (next.follow) {
      const kind = assetKind(next.follow);
      if (kind) context.focusAsset(kind, next.follow);
    } else if (next.camera) viewer?.applyCamera(next.camera);
  },
  captureStudyView() {
    const camera = viewer?.captureCamera();
    const follow = viewer?.followedId() ?? null;
    const display = Object.fromEntries(STUDY_DISPLAY_KEYS.map(key => [key, displayState(key)]).filter(([, value]) => value !== undefined));
    const selectedId = selection.kind === "station" ? selection.stationId : selection.kind === "mover" ? selection.moverId : selection.satelliteId;
    const tab = document.querySelector<HTMLElement>(".panel-tab.active")?.dataset.tab;
    return {
      startOffsetS: Math.round((clock.timeUnixS - store.mission.epochUnixS) * 1000) / 1000,
      timeRate: rate, playing: clock.running,
      ...(selectedId ? { selectedId } : {}),
      ...(follow ? { follow } : camera ? { camera } : {}),
      display, ...(tab ? { tab } : {}),
      ...(mapThemeState() !== "natural" ? { theme: mapThemeState() } : {}),
    };
  },
  focusAsset(kind, id) {
    // Choosing a constellation in the tree puts the orbit handles in constellation mode.
    handleGroupId = kind === "constellation" ? id : null;
    viewer?.focusOn(kind === "constellation" ? "earth" : kind, kind === "constellation" || kind === "moon" ? null : id);
  },
  setCoverage(result, metric, scale) {
    coverage = result;
    coverageMetric = metric;
    coverageScale = scale;
    try { viewer?.setCoverage(result, metric, scale); } catch (error) { failViewer(error); }
    forceTelemetry = true;
  },
  setFoldEnabled(enabled, body) {
    foldEnabled = enabled;
    let count = 0;
    try { count = viewer?.setFoldEnabled(enabled, body) ?? 0; } catch (error) { failViewer(error); }
    forceTelemetry = true;
    return count;
  },
  setNetworkEdges(edges, timeUnixS, chain = null) { networkEdges = edges; networkTime = timeUnixS; networkChain = chain; forceTelemetry = true; },
  getRfFootprintStats() { return viewer?.rfFootprintStats() ?? null; },
  viewCentre() {
    const bounds = element("canvas-container").getBoundingClientRect();
    return viewer?.pickBodyAt(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2) ?? null;
  },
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
      orbitHandleGroupId: handleGroupId && store.mission.groups.some(group => group.id === handleGroupId) ? handleGroupId : null,
      showOrbits: false, showGroundTrack: false,
      showFootprints: input("show-sensors").checked, showLinks: true, showLinkLengths: input("links-show-lengths").checked,
      ...view?.renderOptions(),
      ...cinematicLook?.renderOptions(),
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
  shell.report(`Paused: ${errorText(error)}`);
}
function clockAction(action: () => void): void {
  try {
    action();
    failed = false;
    previousWallMs = null;
    forceTelemetry = true;
    updatePlayback();
    if (!recording) draw(performance.now());
  } catch (error) { failSimulation(error); }
}
function play(direction = Math.sign(rate) || 1): void {
  rate = direction * (Math.abs(rate) || 10);
  clock.rate = Math.abs(rate);
  clock.play();
}
function advance(wallMs: number): void {
  if (previousWallMs !== null && clock.running) {
    const deltaS = Math.max(0, (wallMs - previousWallMs) / 1000);
    if (rate < 0) { clock.step(-deltaS * clock.rate); clock.play(); }
    else clock.advance(deltaS);
  }
  previousWallMs = wallMs;
  draw(wallMs);
}
function animate(wallMs: number): void {
  if (disposed) return;
  try {
    if (recording) { /* the recorder draws */ }
    else if (!document.hidden && !failed) advance(wallMs);
    else previousWallMs = null;
  } catch (error) { failSimulation(error); }
  animationId = requestAnimationFrame(animate);
}

// URL options (?scenario=, ?embed=1, ...): read before anything draws so the layout is right.
const { options: urlOptions, problems: urlProblems } = parseEmbedOptions(location.search);
// A scenario packed into the link itself (#scenario=..., from File > Embed) wins
// over a scenario= file URL.
const inlineScenario = inlineScenarioFromHash(location.hash);
// Fetch the linked scenario while the 3D view loads; it opens once the view is ready.
const urlScenario = inlineScenario !== null ? unpackScenario(inlineScenario)
  : urlOptions.scenario === undefined ? null : fetchScenario(new URL(urlOptions.scenario, location.href));
urlScenario?.catch(() => { /* reported when the scenario would open */ });
async function fetchScenario(url: URL): Promise<{ readonly label: string; readonly text: string; readonly mission: Mission }> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Scenario not loaded: ${url.href} answered ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_MISSION_JSON_LENGTH) throw new RangeError("Scenario file exceeds the 50 MB limit");
  const label = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  try { return { label, text, mission: parseMission(text) }; } catch (error) { throw new Error(`Scenario not loaded from ${url.href}: ${errorText(error)}`); }
}
async function unpackScenario(packed: string): Promise<{ readonly label: string; readonly text: string; readonly mission: Mission }> {
  const text = await decodeInlineScenario(packed, MAX_MISSION_JSON_LENGTH);
  try { const mission = parseMission(text); return { label: mission.name, text, mission }; } catch (error) { throw new Error(`Scenario in the link not loaded: ${errorText(error)}`); }
}
if (urlOptions.embed) enterEmbedLayout(urlOptions);
initDesktop(shell, events.signal);
// The close-up and its trails are for the built-in demo, not linked studies or imports.
let demoLayers = false;
function setDemoLayers(on: boolean): void {
  demoLayers = on;
  input("coord-show-eci-trail").checked = on;
  input("coord-trail-scope").value = on ? "all" : "selected";
}
const startDemo = !urlScenario && !urlOptions.embed && !urlOptions.cinematic && !urlOptions.follow && !urlOptions.selectedId;
if (startDemo) {
  setDemoLayers(true);
  try {
    if (!localStorage.getItem("sim95.welcomeDismissed") && !localStorage.getItem(FRAMES_PREFERENCE_KEY)) shell.runAction("getting-started");
  } catch { /* Help > Getting Started remains available. */ }
}
const tleImporter = initClassicTle(context, shell.openModal);
initClassicDesign(context);
initClassicBus(context);
initClassicManeuvers(context, () => viewer);
initManeuverTimeline(context, () => viewer);
const orbitEdits = orbitEditSink(context, message => shell.report(message));
const viewEdits = viewEditSink(context, message => shell.report(message));
// Right-click a waypoint knob of the selected mover to delete it or add one after it.
const waypointIndex = (): number => Number(element("context-menu").dataset.waypointIndex);
shell.registerAction("waypoint-delete", () => { try { viewer?.deleteWaypoint(waypointIndex()); } catch (error) { shell.report(errorText(error)); } });
shell.registerAction("waypoint-insert", () => { try { viewer?.insertWaypoint(waypointIndex()); } catch (error) { shell.report(errorText(error)); } });
// "Draw on globe" by the coverage region: the next drag on the Earth or the Moon sets a custom region.
shell.registerAction("coverage-draw-region", () => {
  if (!viewer) { shell.report("The 3D view is unavailable"); return; }
  const body = (element("coverage-body") as HTMLSelectElement).value === "moon" ? "moon" : "earth";
  viewer.armRegionDraw(body);
  shell.report(`Drawing a coverage region on the ${body === "moon" ? "Moon" : "Earth"}`);
});
shell.registerAction("coverage-draw-polygon", () => {
  if (!viewer) { shell.report("The 3D view is unavailable"); return; }
  const body = (element("coverage-body") as HTMLSelectElement).value === "moon" ? "moon" : "earth";
  viewer.armRegionDraw(body, "polygon");
  shell.report(`Drawing a coverage polygon on the ${body === "moon" ? "Moon" : "Earth"}`);
});
// Right-click a constellation (or satellite) in the tree for its orbit handles.
const showOrbitHandles = (): void => {
  const box = input("show-orbit-handles");
  if (!box.checked) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
  forceTelemetry = true;
};
shell.registerAction("orbit-handles-group", () => {
  const menu = element("context-menu");
  const group = store.mission.groups.find(item => item.id === menu.dataset.targetId);
  if (!group) return;
  handleGroupId = group.id;
  showOrbitHandles();
  shell.report(`Orbit handles: all of ${group.name}`);
});
initClassicAnalysis(context);
initClassicRepl(context, {
  get: () => serializeMission(fileMission(store.mission)),
  async set(content) {
    const next = parseMission(content), { revision } = store;
    await planAhead(next, next.name);
    if (disposed) return;
    if (store.revision !== revision) throw new Error("The scenario was changed meanwhile. Get it again.");
    replaceScenario(next, "Scenario changed by the AI assistant", next.epochUnixS !== store.mission.epochUnixS);
    planCases();
  },
});
initClassicReport(context);
view = initClassicView(context, () => viewer);
initSatelliteMenu(context, () => viewer);
// Right-click Earth or the Moon in the view (not a satellite, and not after a right-drag pan)
// to add a satellite, ground station or mover there.
{
  let rightDown: { x: number; y: number } | null = null;
  element("canvas-container").addEventListener("pointerdown", event => { if (event.button === 2) rightDown = { x: event.clientX, y: event.clientY }; });
  element("canvas-container").addEventListener("contextmenu", event => {
    // Not event.defaultPrevented: the camera controls prevent the browser's menu everywhere on the canvas.
    if (document.body.classList.contains("embed") || viewer?.pickSatelliteAt(event.clientX, event.clientY)) return;
    const dragged = rightDown !== null && Math.hypot(event.clientX - rightDown.x, event.clientY - rightDown.y) > 5;
    rightDown = null;
    if (dragged) { event.preventDefault(); return; }
    const waypoint = viewer?.pickWaypointAt(event.clientX, event.clientY) ?? null;
    if (waypoint) {
      event.preventDefault();
      shell.openContextMenu("waypoint", waypoint.moverId, event.clientX, event.clientY);
      element("context-menu").dataset.waypointIndex = String(waypoint.index);
      return;
    }
    const hit = viewer?.pickBodyAt(event.clientX, event.clientY) ?? null;
    if (!hit) return;
    event.preventDefault();
    shell.openContextMenu(hit.body, "", event.clientX, event.clientY, hit);
  });
}
cinematic = initClassicCinematic(context, () => viewer, async path => {
  const { label, text, mission } = await fetchScenario(new URL(path, location.href));
  if (!disposed) await planAhead(mission, label);
  if (!disposed) openScenario(mission, `${label} opened`, store.revision, text);
});
cinematicLook = initCinematicLook(context, {
  viewer: () => viewer,
  rewindScript: () => cinematic?.rewind() ?? null,
  trailsPending: () => view?.trailsPending() ?? false,
  frame: wallMs => { if (failed) throw new Error("the simulation stopped with an error"); advance(wallMs); },
  setRecording(on) { recording = on; previousWallMs = null; forceTelemetry = true; },
});
initClassicPasses(context);
initClassicImaging(context, shell.openModal);
initClassicSweep(context, shell.openModal);
initClassicFrames(context, message => {
  // Every Earth-fixed result depends on the frames: rebuild the snapshot, trails and overlays.
  cached = undefined;
  try { viewer?.setMission(store.mission); } catch (error) { failViewer(error); }
  emit("mission");
  view?.refresh(true);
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
  if (!store[action]()) return;
  studyBaseline = studyBaselines.get(store.mission) ?? {};
  studyParameters = studyParameterSets.get(store.mission) ?? {};
  changed(action === "undo" ? "Undone" : "Redone", previousEpoch !== store.mission.epochUnixS);
});
/** What a file holds: the base scenario's values, with the active case named but not applied. */
function fileMission(mission: Mission): Mission {
  const base = studyBase(mission, studyBaseline);
  return mission.activeCase ? { ...base, activeCase: mission.activeCase } : base;
}
const unsaved = (): boolean => !sameValue(store.mission, savedMission);
// Closing or reloading the tab asks first, as New and Open do. An embedded view has nothing to lose.
window.addEventListener("beforeunload", event => { if (!document.body.classList.contains("embed") && unsaved()) event.preventDefault(); }, { signal: events.signal });
/** Downloads the scenario in a file named after it. */
function save(): void {
  const filename = `${store.mission.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "scenario"}.json`;
  download(filename, serializeMission(fileMission(store.mission)), "application/json");
  savedMission = store.mission;
  updateTitle();
  shell.report(`Saved ${filename}`);
}
shell.registerAction("exit", () => {
  if (unsaved() && !confirm("Discard unsaved changes?")) return;
  window.close();
  // Browsers only close a window a script opened.
  shell.report("You can close this tab");
});
shell.registerAction("export", () => {
  // A TLE describes an Earth orbit, so Moon-centred satellites are left out.
  const satellites = store.mission.satellites.filter(satellite => satellite.centralBody !== "moon");
  const leftOut = store.mission.satellites.length - satellites.length;
  if (satellites.length === 0) { shell.report(leftOut ? "A TLE cannot describe a lunar orbit: nothing to export" : "No satellites to export"); return; }
  const text = satellites.map((satellite, index) => {
    const tle = satellite.tle ?? formatTle(satellite.orbit, 10000 + index, undefined, (satellite.propagator ?? "j2") === "j2" ? "j2" : "keplerian");
    return `${satellite.name || `SAT-${index}`}\n${tle.line1}\n${tle.line2}\n`;
  }).join("");
  download("satellites.tle", text, "text/plain");
  const approximate = satellites.filter(satellite => !satellite.tle && (satellite.propagator ?? "j2") !== "j2").length;
  shell.report(`Exported ${satellites.length} satellites to TLE${leftOut ? `, left out ${leftOut} in lunar orbit` : ""}${approximate ? `; ${approximate} not flown with J2 are approximate` : ""}`);
});
shell.registerAction("import-catalog", () => tleImporter.open("catalog"));
shell.registerAction("import-file", () => tleImporter.open("file"));
shell.registerAction("import-paste", () => tleImporter.open("paste"));
{
  const importMenu = document.getElementById("import-menu");
  if (importMenu) {
    for (const def of TLE_CONSTELLATIONS.filter(item => item.menuShortcut)) {
      const item = document.createElement("div");
      item.className = "menu-dropdown-item";
      item.dataset.action = `import-preset:${def.id}`;
      item.title = def.description;
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.textContent = def.name;
      item.addEventListener("keydown", event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        item.click();
      }, { signal: events.signal });
      importMenu.append(item);
      shell.registerAction(item.dataset.action, () => tleImporter.open("catalog", def.id));
    }
  }
}
shell.registerAction("save", () => save());
// File > Embed…: an <iframe> snippet that carries the scenario and the view as seen now.
{
  const embedDialog = initClassicEmbed({
    scenarioText: playing => serializeMission({ ...fileMission(store.mission), view: { ...context.captureStudyView(), playing } }),
    name: () => store.mission.name,
    parameters: () => studyParameters,
    hasParameters: () => (store.mission.parameters ?? []).length > 0,
    playing: () => clock.running,
    report: shell.report,
  }, events.signal);
  shell.registerAction("embed-view", () => embedDialog.open());
  shell.registerAction("share", () => void shareScene({
    scenarioText: () => serializeMission({ ...fileMission(store.mission), view: context.captureStudyView() }),
    parameters: () => studyParameters,
    report: shell.report,
  }));
  // A share link pasted over this page's own address changes only the fragment, which loads nothing by itself.
  window.addEventListener("hashchange", () => { if (inlineScenarioFromHash(location.hash) !== null) location.reload(); }, { signal: events.signal });
  if (document.getElementById("btn-embed-view")) shell.bind("btn-embed-view", () => embedDialog.open());
}
shell.registerAction("saveas", () => {
  const name = prompt("Scenario name:", store.mission.name)?.trim();
  if (!name) return;
  if (name !== store.mission.name) context.commitMission({ ...store.mission, name }, `Renamed to ${name}`);
  save();
});
shell.registerAction("open", () => fileInput.click());
shell.registerAction("new", () => {
  if (unsaved() && !confirm("Discard unsaved changes?")) return;
  context.commitMission({ version: 1, name: "New Scenario", epochUnixS: startOfCurrentDayUnixS(), groups: [], satellites: [], stations: [], movers: [] }, "New scenario", { resetTime: true });
  savedMission = store.mission;
  updateTitle();
});
/** Fields in a scenario file that the simulator does not know (it drops them), for the status bar. */
function ignoredFields(text: string): string | null {
  try {
    const unknown = checkSchema(JSON.parse(text), JSON.parse(scenarioSchemaText) as Record<string, unknown>).filter(problem => problem.severity === "unknown");
    if (unknown.length === 0) return null;
    return `${unknown.length} unknown field${unknown.length === 1 ? "" : "s"} ignored: ${unknown.slice(0, 3).map(problem => problem.path).join(", ")}${unknown.length > 3 ? ", …" : ""} (prefix custom fields with x-)`;
  } catch { return null; }
}
/** Opens a scenario (File → Open or the Scenarios menu); unsaved edits stay reachable through Undo. */
/** The case a file names as active; its own values are the base, so opening it applies the case. */
const activeCase = (mission: Mission) => mission.activeCase ? resolveStudyCases(mission.cases, mission.parameters).find(item => item.id === mission.activeCase) : undefined;
/** Plans a scenario's low-thrust flights before openScenario needs them, away from the page. */
async function planAhead(next: Mission, name: string): Promise<void> {
  const active = activeCase(next), flights = unplannedFlights(active ? applyStudyCase(next, active) : next);
  if (flights.size === 0) return;
  shell.report(`Opening ${name}…`);
  await planFlights(flights);
}
/**
 * Plans the low-thrust flights of an opened scenario's cases in the background, so that a case
 * chosen later shows at once. No more than the plans kept have room for.
 */
function planCases(): void {
  const base = studyBase(store.mission, studyBaseline), flights = new Map<string, SatelliteAsset>();
  if (!base.satellites.some(satellite => satellite.maneuvers?.length)) return;
  for (const item of resolveStudyCases(base.cases, base.parameters)) {
    try { for (const [key, satellite] of unplannedFlights(applyStudyCase(base, item))) if (flights.size < 10) flights.set(key, satellite); } catch { /* choosing it says what is wrong */ }
  }
  void planFlights(flights, 1);
}
/** Puts a scenario in the open one's place, with its active case applied; Undo takes it back. */
function replaceScenario(next: Mission, message: string, resetTime: boolean): void {
  const active = activeCase(next);
  const previous = { studyBaseline, studyParameters };
  studyBaseline = active ? studyCaseBaseline(next, active) : {};
  studyParameters = {};
  try { context.commitMission(active ? applyStudyCase(next, active) : next, message, { resetTime }); } catch (error) { ({ studyBaseline, studyParameters } = previous); throw error; }
}
function openScenario(next: Mission, message: string, revision = store.revision, text?: string): boolean {
  if ((store.revision !== revision || unsaved()) && !confirm("Discard unsaved changes?")) return false;
  replaceScenario(next, message, true);
  savedMission = store.mission;
  updateTitle();
  if (next.view) {
    try { context.applyStudyView(next.view); } catch (error) { shell.report(`Saved view not applied: ${errorText(error)}`); }
  }
  planCases();
  const ignored = text === undefined ? null : ignoredFields(text);
  if (ignored) { shell.report(ignored); console.warn(`${next.name}: ${ignored}`); }
  return true;
}
const DISPLAY_CONTROLS: Record<StudyDisplayKey, { checkbox: string } | { menu: string }> = {
  trails: { checkbox: "show-trails" }, names: { checkbox: "show-names" }, sensors: { checkbox: "show-sensors" },
  satellites: { checkbox: "show-satellites" }, model: { checkbox: "show-model" }, rings: { checkbox: "show-rings" },
  clouds: { checkbox: "show-clouds" }, grid: { checkbox: "show-grid" }, haze: { checkbox: "show-haze" }, glow: { checkbox: "show-glow" },
  eciAxes: { menu: "view-eci" }, ecefAxes: { menu: "view-ecef" }, moon: { menu: "view-moon" },
  lagrangePoints: { menu: "view-lagrange" }, earthMoonRotating: { menu: "view-em-rotating" },
  isl: { checkbox: "links-show-isl" }, downlinks: { checkbox: "links-show-downlinks" }, moverLinks: { checkbox: "links-show-mover" },
  route: { checkbox: "links-show-route" }, linkLengths: { checkbox: "links-show-lengths" },
};
function displayState(key: StudyDisplayKey): boolean | undefined {
  const control = DISPLAY_CONTROLS[key];
  if ("checkbox" in control) return document.getElementById(control.checkbox) instanceof HTMLInputElement ? input(control.checkbox).checked : undefined;
  const item = document.querySelector<HTMLElement>(`[data-action="${control.menu}"]`);
  return item?.hasAttribute("aria-checked") ? item.getAttribute("aria-checked") === "true" : undefined;
}
function setDisplay(key: StudyDisplayKey, on: boolean): void {
  if (displayState(key) === undefined || displayState(key) === on) return;
  const control = DISPLAY_CONTROLS[key];
  if ("menu" in control) { shell.runAction(control.menu); return; }
  const box = input(control.checkbox);
  box.checked = on;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}
function mapThemeState(): MapTheme {
  const select = document.getElementById("map-theme");
  return select instanceof HTMLSelectElement && (MAP_THEMES as readonly string[]).includes(select.value) ? select.value as MapTheme : "natural";
}
function setMapTheme(theme: MapTheme): void {
  const select = document.getElementById("map-theme");
  if (!(select instanceof HTMLSelectElement) || select.value === theme) return;
  select.value = theme;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function assetKind(id: string): "satellite" | "station" | "mover" | null {
  return store.mission.satellites.some(item => item.id === id) ? "satellite" : store.mission.stations.some(item => item.id === id) ? "station"
    : (store.mission.movers ?? []).some(item => item.id === id) ? "mover" : null;
}
fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  const generation = ++importGeneration;
  const revision = store.revision;
  try {
    if (file.size > MAX_MISSION_JSON_LENGTH) throw new RangeError("Scenario file exceeds the 50 MB limit");
    const text = await file.text();
    // A cinematic script opened as a file plays, opening the scenario it directs.
    if (isCinematicText(text)) {
      if (disposed || generation !== importGeneration) return;
      await cinematic?.play(text, file.name).catch(error => { throw new Error(`Cinematic not loaded: ${errorText(error)}`); });
      return;
    }
    const next = parseMission(text);
    if (!disposed && generation === importGeneration) await planAhead(next, next.name);
    if (disposed || generation !== importGeneration) return;
    openScenario(next, "Scenario opened", revision, text);
  } catch (error) { if (!disposed) shell.report(`Import rejected: ${errorText(error)}`); }
  finally { fileInput.value = ""; }
}, { signal: events.signal });
// Scenarios menu: the default demo plus every scenario file in examples/.
shell.registerAction("scenario-default", () => {
  importGeneration += 1;
  if (!openScenario(createDefaultMission(), "Default demo opened")) return;
  setDemoLayers(true);
  viewer?.focusEarth();
  view?.refresh();
});
/** What Getting Started shows of a scenario once it is open. The Scenarios menu opens the same files plain. */
const showStory = initStories(context);
const STARTERS: Readonly<Record<string, () => void>> = {
  "free-return.json": () => {},
  "leo-imaging-passes.json": () => {
    select("pass-target").value = "evanston";
    input("pass-days").value = "1";
    shell.showTab("coord");
    shell.runAction("target-passes");
    context.focusAsset("station", "evanston");
  },
  "synthetic-imagery.json": () => shell.runAction("image-target"),
};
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
    const open = async (then?: () => void): Promise<void> => {
      const generation = ++importGeneration;
      try {
        const text = await scenarioText(scenario.file), mission = parseMission(text);
        // Another one may have been chosen meanwhile.
        const current = (): boolean => !disposed && generation === importGeneration;
        if (current()) await planAhead(mission, scenario.name);
        if (!current()) return;
        if (openScenario(mission, `${scenario.name} opened`, store.revision, text)) then?.();
      } catch (error) { if (!disposed) shell.report(`Scenario not opened: ${errorText(error)}`); }
    };
    shell.registerAction(item.dataset.action, () => void open());
    const start = STARTERS[scenario.file];
    if (start) shell.registerAction(`start:${scenario.file}`, () => void open(() => { start(); showStory(scenario.file); }));
  }
}
document.addEventListener("visibilitychange", () => {
  if (recording) return; // a recording goes on without being watched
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
  const { OrbitViewer } = await import("./viewer/viewer.ts");
  if (!disposed) {
    viewer = new OrbitViewer(element("canvas-container"), failViewer, id => {
      context.selectAsset("satellite", id);
      context.focusAsset("satellite", id);
      shell.showTab("properties");
    }, (id, offset) => {
      try {
        const mission = store.mission;
        const satellites = mission.satellites.map(asset => asset.id === id && asset.bus ? { ...asset, bus: { ...asset.bus, attitudeOffset: offset } } : asset);
        context.commitMission({ ...mission, satellites }, `Attitude offset set: azimuth ${(offset.azimuthRad / DEG_TO_RAD).toFixed(1)}°, elevation ${(offset.elevationRad / DEG_TO_RAD).toFixed(1)}°`);
      } catch (error) { shell.report(errorText(error)); }
    }, edit => orbitEdits.push(edit), edit => viewEdits.push(edit));
    (window as unknown as { __viewer?: OrbitViewer }).__viewer = viewer;
    viewer.setMission(store.mission);
    if (startDemo && !store.revision) viewer.focusEarth();
    viewer.setCoverage(coverage, coverageMetric, coverageScale);
    view.refresh();
    forceTelemetry = true;
  }
} catch (error) { if (!disposed) failViewer(error); }
function isCinematicText(text: string): boolean {
  try { const value: unknown = JSON.parse(text); return typeof value === "object" && value !== null && (value as { format?: unknown }).format === CINEMATIC_FORMAT; } catch { return false; }
}
/** Plays a cinematic script from a URL (resolved against this page) or given whole. */
async function playCinematic(source: { readonly url: string } | { readonly script: unknown }): Promise<void> {
  if (!cinematic) throw new Error("Cinematics are unavailable");
  if ("script" in source) { await cinematic.play(source.script, "the host page"); return; }
  const url = new URL(source.url, location.href);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cinematic not loaded: ${url.href} answered ${response.status}`);
  const text = await response.text();
  if (text.length > 2_000_000) throw new RangeError("Cinematic not loaded: script files are limited to 2 MB");
  if (disposed) return;
  try { await cinematic.play(text, url.pathname.slice(url.pathname.lastIndexOf("/") + 1)); } catch (error) { throw new Error(`Cinematic not loaded from ${url.href}: ${errorText(error)}`); }
}
/** Opens the scenario a link names and applies its options; in an embed, hands control to the host page. */
async function startFromUrl(options: EmbedOptions): Promise<void> {
  if (urlProblems.length > 0) shell.report(`Link options ignored: ${urlProblems.join("; ")}`);
  if (urlScenario) {
    const { label, text, mission } = await urlScenario;
    if (!disposed) await planAhead(mission, label);
    if (disposed) return;
    openScenario(mission, `${label} opened`, store.revision, text);
  }
  if (options.caseId !== undefined) {
    context.selectStudyCase(options.caseId);
    // Choosing the case in the link is how the file is being opened, not an edit to it.
    savedMission = store.mission;
    updateTitle();
  }
  if (options.parameters) {
    // Each parameter on its own, so one bad value does not stop the others.
    const problems: string[] = [];
    for (const [id, value] of Object.entries(options.parameters)) {
      try { context.setStudyParameter(id, value); } catch (error) { problems.push(errorText(error)); }
    }
    if (problems.length > 0) {
      const message = `Parameters not applied: ${problems.join("; ")}`;
      shell.report(message);
      if (options.embed) postEmbedError(options, message);
    }
    savedMission = store.mission;
    updateTitle();
  }
  const overrides: StudyView = {
    ...(options.startOffsetS !== undefined ? { startOffsetS: options.startOffsetS } : {}),
    ...(options.timeRate !== undefined ? { timeRate: options.timeRate } : {}),
    ...(options.playing !== undefined ? { playing: options.playing } : {}),
    ...(options.follow !== undefined ? { follow: options.follow } : {}),
    ...(options.selectedId !== undefined ? { selectedId: options.selectedId } : {}),
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
  };
  if (Object.keys(overrides).length > 0) context.applyStudyView(overrides);
  if (options.cinematic !== undefined) {
    try { await playCinematic({ url: options.cinematic }); } catch (error) {
      const message = errorText(error);
      shell.report(message);
      if (options.embed) { showEmbedError(message); postEmbedError(options, message); }
    }
  }
  if (!options.embed) return;
  initEmbed({
    mission: () => store.mission,
    timeOffsetS: () => clock.timeUnixS - store.mission.epochUnixS,
    // While a cinematic plays it owns the clock, so play and pause act on it instead.
    playing: () => { const playing = cinematic?.state(); return playing ? !playing.paused : clock.running; },
    play: () => { if (cinematic?.state()) cinematic.resume(); else clockAction(() => play()); },
    pause: () => { if (cinematic?.state()) cinematic.pause(); clockAction(() => clock.pause()); },
    seek: offsetS => clockAction(() => clock.step(store.mission.epochUnixS + offsetS - clock.timeUnixS)),
    setRate: next => clockAction(() => { rate = next; clock.rate = Math.abs(rate); }),
    selectCase: caseId => context.selectStudyCase(caseId),
    parameterValues: () => context.getStudyParameters(),
    setParameter: (id, value) => context.setStudyParameter(id, value),
    applyView: next => context.applyStudyView(next),
    subscribe: listener => {
      const stopMission = context.subscribe(event => { if (event === "mission") listener(); });
      const stopCinematic = cinematic?.subscribe(listener);
      return () => { stopMission(); stopCinematic?.(); };
    },
    cinematic: () => cinematic?.state() ?? null,
    playCinematic,
    stopCinematic: () => cinematic?.stop(),
  }, options, events.signal);
}
if (!disposed && (location.search.length > 1 || inlineScenario !== null)) {
  try { await startFromUrl(urlOptions); } catch (error) {
    const message = errorText(error);
    shell.report(message);
    if (urlOptions.embed) { showEmbedError(message); postEmbedError(urlOptions, message); }
  }
}
