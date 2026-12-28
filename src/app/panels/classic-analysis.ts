import { DEG_TO_RAD } from "../../core/constants.ts";
import { getEarthOrientationModel } from "../../core/frames/frames.ts";
import type { CoverageOptions, CoverageResult } from "../../core/access/coverage.ts";
import { dilutionOfPrecision } from "../../core/network/engineering.ts";
import { gsdAngularResolutionRad } from "../../core/sensors/footprint-fields.ts";
import { toCsv } from "../../core/export.ts";
import { stationLighting } from "../../core/environment/lighting.ts";
import { buildNetwork, crossConstellationEdges, routeNetwork, type NetworkEdge, type NetworkRoute, type NetworkTopology } from "../../core/network/network.ts";
import { liveNetworkEdges, type LiveTopologyCache } from "../../core/network/live-network.ts";
import { observeGroundStation } from "../../core/environment/observation.ts";
import type { ContactTargetKind, ContactTargetRef, SensorContactsResult } from "../../core/access/sensor-contacts.ts";
import { buildStoreForwardGraph, routeStoreForward } from "../../core/network/store-forward.ts";
import { subsolarPoint } from "../../core/environment/sun.ts";
import { readConstellationNetwork } from "./classic-design.ts";
import { renderRouteDiagram, type RouteDiagramNode } from "./route-diagram.ts";
import { openCoverageMap } from "../viewer/coverage-map.ts";
import { parseCoveragePolygon, polygonBounds } from "../coverage-polygon.ts";
import { findSmallSensors } from "../../core/access/small-sensors.ts";
import { controlLoopChartSpec, controlLoopReport } from "./control-loop-report.ts";
import { StripChart } from "./strip-chart.ts";
import type { ControlLoopComparison } from "../../core/maneuvers/control-loop.ts";
import type { Mission } from "../../core/types.ts";
import type { Vector3 } from "../../core/types.ts";
import { magnitude, subtract } from "../../core/vector.ts";
import type { AnalysisRequest, AnalysisResponse, ContactsResult, CoverageEngine } from "../analysis/analysis-protocol.ts";
import type { ClassicContext } from "../classic-context.ts";
import type { CoverageMetric, CoverageScaleStop } from "../context.ts";
import { linkBudget } from "../../core/network/link-budget.ts";
import { element, errorText, format, input, options, readNumber, select, tableRows, text, utc } from "../dom.ts";

/** Above this many satellites the live network refreshes at most four times a second. */
const LARGE_NETWORK_SATELLITES = 2000;

type CsvCell = string | number | boolean | null;
/** Reports say what time they are for, so they stay up while the clock runs on. */
type Report = { title: string; body: string; headers: readonly string[]; rows: readonly (readonly CsvCell[])[] };

export function initClassicAnalysis(context: ClassicContext): void {
  if (context.signal.aborted) return;
  const eventOptions = { signal: context.signal };
  let report: Report | null = null;
  let coverage: CoverageResult | null = null;
  let coverageVisible = true;
  // Legacy coverage colorscale: six fixed colors, thresholds read as minutes.
  const coverageScaleColors = ["rgb(0, 0, 255)", "rgb(0, 255, 255)", "rgb(0, 255, 0)", "rgb(255, 255, 0)", "rgb(255, 128, 0)", "rgb(255, 0, 0)"];
  const defaultScaleMinutes = [0, 5, 10, 30, 60, 120];
  const readCoverageScale = (): CoverageScaleStop[] => coverageScaleColors.map((color, index) => {
    const field = document.getElementById(`thresh-${index}`) as HTMLInputElement | null;
    const minutes = field ? Number(field.value) : defaultScaleMinutes[index]!;
    return { thresholdS: (Number.isFinite(minutes) ? minutes : defaultScaleMinutes[index]!) * 60, color };
  });
  let coverageScale: CoverageScaleStop[] = readCoverageScale();
  function renderColorScaleBar(): void {
    const bar = document.getElementById("colorscale-bar");
    if (!bar) return;
    bar.innerHTML = "";
    for (let index = 0; index < coverageScale.length; index += 1) {
      const segment = document.createElement("div");
      segment.style.flex = "1";
      segment.style.background = index < coverageScale.length - 1
        ? `linear-gradient(to right, ${coverageScale[index]!.color}, ${coverageScale[index + 1]!.color})`
        : coverageScale[index]!.color;
      bar.appendChild(segment);
    }
  }
  let networkTime: number | null = null;
  let edges: readonly NetworkEdge[] = [];
  let activeChain: { fromId: string; toId: string } | null = null;
  // Set once the user evaluates a route; until then the default endpoints are routed live.
  let routeChosen = false;
  let nextJobId = 0;
  let activeJob: { worker: Worker; request: AnalysisRequest } | null = null;

  function attempt(action: () => void): void {
    if (context.signal.aborted) return;
    try { action(); } catch (error) {
      const message = errorText(error);
      context.report(message);
      text("analysis-output", message);
    }
  }
  function bind(id: string, action: () => void): void {
    const node = element(id);
    node.dataset.parity = "ready";
    node.addEventListener("click", () => attempt(action), eventOptions);
  }
  function addButton(parent: HTMLElement, id: string, label: string, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.id = id;
    button.type = "button";
    button.className = "btn";
    button.textContent = label;
    parent.append(button);
    bind(id, action);
    return button;
  }
  function setReportQuietly(value: Report): void {
    report = value;
    csvButton.disabled = false;
    text("analysis-output", `${value.title}\n\n${value.body}`);
    text("results-modal-output", `${value.title}\n\n${value.body}`);
    context.report(`${value.title.split("\n")[0]} updated`);
  }
  function setReport(value: Report): void {
    report = value;
    csvButton.disabled = false;
    context.showResults(value.title, value.body);
    context.report(`${value.title.split("\n")[0]} complete`);
  }
  function clearReport(message: string): void {
    report = null;
    csvButton.disabled = true;
    text("analysis-output", message);
    text("results-modal-output", message);
    text("csv-modal-output", "");
    element("csv-modal").style.display = "none";
  }
  function showCsv(): void {
    if (!report) throw new Error("Run an analysis first");
    text("csv-modal-output", toCsv(report.headers, report.rows.map(row => row.map(value => typeof value === "boolean" ? Number(value) : value))));
    const modal = element("csv-modal");
    modal.style.display = "flex";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    const title = modal.querySelector(".window-titlebar > span");
    if (title) title.textContent = `${report.title} - CSV`;
    element("csv-modal-copy").focus();
  }
  const csvButton = addButton(element("results-actions"), "results-csv-btn", "Export CSV", showCsv);
  csvButton.disabled = true;
  const cancelButton = addButton(element("coverage-progress-container"), "cancel-analysis", "Cancel", () => cancelJob("Analysis cancelled"));
  cancelButton.disabled = true;
  element("coverage-progress-text").setAttribute("role", "status");

  function metric(): CoverageMetric {
    const value = select("coverage-metric").value;
    if (value === "maxGap") return "maxGapS";
    if (value === "mtta") return "meanTimeToAccessS";
    if (value === "ageOfData") return "ageOfDataS";
    if (value === "accessCount") return "accessCount";
    return "coverageFraction";
  }
  function clearCoverage(): void {
    coverage = null;
    context.setCoverage(null, "maxGapS");
    context.requestDraw();
  }
  function releaseJob(): void {
    const previous = activeJob;
    activeJob = null;
    previous?.worker.terminate();
    cancelButton.disabled = true;
    element("coverage-progress-container").style.display = "none";
    for (const id of ["btn-run-analysis", "btn-run-coverage"]) element(id).removeAttribute("aria-busy");
    // A control-loop run waiting behind another analysis starts once that one is done.
    if (previous && previous.request.kind !== "controlLoop") queueMicrotask(() => { if (!context.signal.aborted && !activeJob) attempt(syncControlLoop); });
  }
  function cancelJob(message: string): void {
    const kind = activeJob?.request.kind;
    releaseJob();
    if (kind === "coverage") clearCoverage();
    clearReport(message);
    context.report(message);
  }
  function windowLabel(settings: { startUnixS: number; durationS: number; stepS: number }): string {
    return `UTC ${utc(settings.startUnixS)} to ${utc(settings.startUnixS + settings.durationS)}; step ${settings.stepS} s.`;
  }
  function renderContacts(result: ContactsResult): void {
    const mission = context.getMission();
    const satellite = mission.satellites.find(asset => asset.id === result.satelliteId);
    const station = mission.stations.find(asset => asset.id === result.stationId);
    const rows = result.windows.map(window => [result.satelliteId, satellite?.name ?? result.satelliteId,
      result.stationId, station?.name ?? result.stationId, utc(window.startUnixS), utc(window.endUnixS), window.durationS,
      window.maxElevationRad / DEG_TO_RAD, utc(window.timeOfMaxElevationUnixS), window.clippedStart, window.clippedEnd,
      utc(result.options.startUnixS), utc(result.options.startUnixS + result.options.durationS), result.options.stepS,
      station ? station.position.minimumElevationRad / DEG_TO_RAD : null]);
    setReport({ title: "Geometric station contacts",
      body: `${satellite?.name ?? result.satelliteId} / ${station?.name ?? result.stationId}\n${windowLabel(result.options)}\n${result.windows.length} sampled access windows. Station elevation mask and Earth occultation only; NOT sensor-footprint contacts. Short passes may be missed. Detected transitions and maximum elevation are refined between samples (0.1 s and 0.01 s). Clipped bounds indicate access extends to the analysis boundary.\n\n${result.windows.slice(0, 300).map(window => `${utc(window.startUnixS)}${window.clippedStart ? " [clipped]" : ""} — ${utc(window.endUnixS)}${window.clippedEnd ? " [clipped]" : ""}: ${format(window.durationS)} s; max ${format(window.maxElevationRad / DEG_TO_RAD)} deg`).join("\n")}\nShowing up to 300 windows; CSV includes all.`,
      headers: ["satellite_id", "satellite_name", "station_id", "station_name", "start_utc", "end_utc", "duration_s", "sampled_max_elevation_deg", "sampled_max_elevation_utc", "clipped_start", "clipped_end", "analysis_start_utc", "analysis_end_utc", "step_s", "minimum_elevation_deg"], rows });
  }
  function renderCoverage(result: CoverageResult, engine: CoverageEngine): void {
    const selectedMetric = metric();
    coverage = result;
    coverageVisible = true;
    context.setCoverage(result, selectedMetric, coverageScale);
    context.requestDraw();
    const settings = result.options;
    setReport({ title: "Sampled coverage",
      body: `${windowLabel(settings)}\n${settings.body === "moon" ? "Lunar coverage: selenographic grid on the Moon's mean sphere (IAU Moon-fixed frame). " : ""}${result.sampleCount} time samples; ${result.cells.length} equal-area grid points, evaluated by the ${engine === "wasm" ? "WebAssembly" : "TypeScript reference"} visibility kernel. ${settings.useSensors ? `Mission sensor footprints${settings.sweep ? ", swept between samples (each sample stands for the step after it)" : ""}${settings.wholeCell ? ", whole cells (a point counts when any part of its cell is seen)" : ""}` : "Geometric visibility"}; minimum elevation ${format(settings.minimumElevationRad / DEG_TO_RAD)} deg.\nMax gap is the longest gap between consecutive accesses; a trailing gap is reported as age of data. Age of data recolors live as simulation time advances; null means never observed. Grid-point statistics are not area-weighted global coverage.\n\nLatitude deg, Longitude deg, Accesses, Coverage %, Max gap s, MTTA s, Age s, Visits\n${result.cells.slice(0, 300).map(cell => `${format(cell.latitudeRad / DEG_TO_RAD)}, ${format(cell.longitudeRad / DEG_TO_RAD)}, ${cell.accessCount}, ${format(cell.coverageFraction * 100)}, ${format(cell.maxGapS)}, ${format(cell.meanTimeToAccessS)}, ${cell.ageOfDataS === null ? "Never observed" : format(cell.ageOfDataS)}, ${cell.visits}`).join("\n")}\nShowing up to 300 cells; CSV includes all.`,
      headers: ["latitude_deg", "longitude_deg", "access_count", "coverage_fraction", "max_gap_s", "mtta_s", "age_of_data_s", "visits", "analysis_start_utc", "analysis_end_utc", "step_s", "grid_step_deg", "south_deg", "north_deg", "west_deg", "east_deg", "minimum_elevation_deg", "use_sensors", "sample_count"],
      rows: result.cells.map(cell => [cell.latitudeRad / DEG_TO_RAD, cell.longitudeRad / DEG_TO_RAD, cell.accessCount, cell.coverageFraction, cell.maxGapS, cell.meanTimeToAccessS, cell.ageOfDataS, cell.visits,
        utc(settings.startUnixS), utc(settings.startUnixS + settings.durationS), settings.stepS, settings.gridStepRad / DEG_TO_RAD,
        settings.latitudeMinRad / DEG_TO_RAD, settings.latitudeMaxRad / DEG_TO_RAD, settings.longitudeMinRad / DEG_TO_RAD, settings.longitudeMaxRad / DEG_TO_RAD,
        settings.minimumElevationRad / DEG_TO_RAD, settings.useSensors, result.sampleCount]) });
  }
  let loopChart: StripChart | null = null;
  let loopChartRender: (() => void) | null = null;
  // The control-loop comparison has no command of its own: a scenario with a `controlLoop` block
  // runs it whenever the loop or the assets it depends on change.
  let loopDoneKey = "";
  let loopRunningKey = "";
  function syncControlLoop(): void {
    const mission = context.getMission();
    if (!mission.controlLoop) {
      loopDoneKey = loopRunningKey = "";
      loopChartRender = null;
      element("control-loop-panel").style.display = "none";
      return;
    }
    const key = JSON.stringify([mission.epochUnixS, mission.satellites, mission.stations, mission.controlLoop]);
    element("control-loop-panel").style.display = "";
    if (key === loopDoneKey || (key === loopRunningKey && activeJob?.request.kind === "controlLoop")) return;
    if (activeJob) return; // another analysis is running; retried when it finishes
    loopRunningKey = key;
    text("control-loop-summary", "Flying each command path...");
    startJob({ jobId: ++nextJobId, kind: "controlLoop", mission });
  }
  function renderControlLoop(mission: Mission, result: ControlLoopComparison): void {
    const report = controlLoopReport(mission, result);
    loopDoneKey = loopRunningKey;
    // Results go to the panel and the Results box (CSV export) without opening a dialog.
    setReportQuietly({ title: report.title, body: report.body, headers: report.headers, rows: report.rows });
    element("control-loop-panel").style.display = "";
    text("control-loop-summary", report.summary);
    const full = element("control-loop-report");
    full.textContent = report.body;
    full.hidden = false;
    loopChart ??= new StripChart(element<HTMLCanvasElement>("control-loop-chart"), { stripHeight: 80, signal: context.signal, onSeek: t => context.setSimulationTime(t) });
    const chart = loopChart;
    loopChartRender = () => chart.render(controlLoopChartSpec(mission, result, context.getTimeUnixS()));
    loopChartRender();
  }
  // Keep the chart's time cursor following the simulation clock.
  const loopCursor = window.setInterval(() => { if (loopChartRender && element("control-loop-panel").offsetParent !== null) loopChartRender(); }, 500);
  context.signal.addEventListener("abort", () => window.clearInterval(loopCursor));
  function startJob(request: AnalysisRequest): void {
    const worker = new Worker(new URL("../analysis/analysis-worker.ts", import.meta.url), { type: "module" });
    const job = { worker, request };
    activeJob = job;
    cancelButton.disabled = false;
    element("coverage-progress-container").style.display = "block";
    element(request.kind === "coverage" ? "btn-run-coverage" : "btn-run-analysis").setAttribute("aria-busy", "true");
    text("coverage-progress-text", request.kind === "coverage" ? "Preparing coverage..." : request.kind === "controlLoop" ? "Flying each command path..." : "Finding contacts...");
    element("coverage-progress-bar").style.width = "0%";
    const current = (): boolean => !context.signal.aborted && activeJob === job;
    const fail = (message: string): void => {
      if (!current()) return;
      releaseJob();
      if (request.kind === "coverage") clearCoverage();
      if (request.kind === "controlLoop") text("control-loop-summary", `Control loop failed: ${message}`);
      clearReport(`Analysis failed: ${message}`);
      context.report(`Analysis failed: ${message}`);
    };
    worker.addEventListener("message", (event: MessageEvent<AnalysisResponse>) => {
      if (!current()) return;
      const response = event.data;
      if (response.jobId !== request.jobId || response.kind !== request.kind) return;
      if (response.type === "progress") {
        const { completed, total } = response.progress;
        const percent = total > 0 ? Math.min(100, Math.max(0, completed / total * 100)) : 0;
        text("coverage-progress-text", `${response.kind}: ${completed} / ${total} (${format(percent, 0)}%)`);
        element("coverage-progress-bar").style.width = `${percent}%`;
      } else if (response.type === "error") fail(response.message);
      else {
        try {
          if (response.kind === "coverage") renderCoverage(response.result, response.engine);
          else if (response.kind === "sensorContacts") renderSensorContacts(response.result);
          else if (response.kind === "controlLoop") renderControlLoop(request.kind === "controlLoop" ? request.mission : context.getMission(), response.result);
          else if (response.kind === "contacts") renderContacts(response.result);
          releaseJob();
        } catch (error) { fail(errorText(error)); }
      }
    }, eventOptions);
    worker.addEventListener("error", event => { event.preventDefault(); fail(event.message || "Analysis worker could not load."); }, eventOptions);
    worker.addEventListener("messageerror", () => fail("Analysis worker result could not be decoded."), eventOptions);
    try { worker.postMessage({ ...request, eop: getEarthOrientationModel().eop }); } catch (error) { fail(errorText(error)); }
  }

  const pickerGroups = [["satellite", "Satellites"], ["station", "Ground Targets"], ["mover", "Movers"]] as const;
  const pickerSelections = { observer: new Set<string>(), target: new Set<string>() };
  /** What each picker lists. */
  const pickerShows = { observer: "", target: "" };
  function renderPicker(role: "observer" | "target"): void {
    const mission = context.getMission();
    const picker = element(`analysis-${role}-picker`);
    const selected = pickerSelections[role];
    const pool: Record<ContactTargetKind, { id: string; name: string }[]> = role === "observer"
      ? { satellite: mission.satellites.filter(asset => asset.sensors.length > 0), station: [], mover: [] }
      : { satellite: [...mission.satellites], station: [...mission.stations], mover: [...(mission.movers ?? [])] };
    const shows = JSON.stringify(pickerGroups.map(([kind]) => pool[kind].map(asset => [asset.id, asset.name])));
    if (shows === pickerShows[role]) return;
    pickerShows[role] = shows;
    const valid = new Set(pickerGroups.flatMap(([kind]) => pool[kind].map(asset => `${kind}:${asset.id}`)));
    for (const key of [...selected]) if (!valid.has(key)) selected.delete(key);
    const updateCount = (): void => text(`analysis-${role}-count`, selected.size ? `(${selected.size})` : valid.size ? "(all)" : "");
    picker.replaceChildren();
    if (valid.size === 0) {
      const empty = document.createElement("div");
      empty.className = "analysis-picker-empty";
      empty.textContent = role === "observer" ? "No satellites with sensors" : "No objects";
      picker.append(empty);
      updateCount();
      return;
    }
    for (const [kind, label] of pickerGroups) {
      const items = pool[kind];
      if (items.length === 0) continue;
      const group = document.createElement("div");
      group.className = "analysis-picker-group";
      const header = document.createElement("label");
      header.className = "analysis-picker-group-header";
      const all = document.createElement("input");
      all.type = "checkbox";
      const groupCount = document.createElement("span");
      groupCount.className = "analysis-count";
      header.append(all, ` ${label} `, groupCount);
      const boxes = items.map(asset => {
        const row = document.createElement("label");
        row.className = "analysis-picker-item";
        row.title = asset.name;
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = selected.has(`${kind}:${asset.id}`);
        box.addEventListener("change", () => { if (box.checked) selected.add(`${kind}:${asset.id}`); else selected.delete(`${kind}:${asset.id}`); syncHeader(); updateCount(); }, eventOptions);
        row.append(box, ` ${asset.name}`);
        group.append(row);
        return box;
      });
      const syncHeader = (): void => {
        const checked = boxes.filter(box => box.checked).length;
        all.checked = checked === boxes.length;
        all.indeterminate = checked > 0 && checked < boxes.length;
        groupCount.textContent = checked ? `(${checked}/${boxes.length})` : "";
      };
      all.addEventListener("change", () => {
        items.forEach((asset, index) => { boxes[index]!.checked = all.checked; if (all.checked) selected.add(`${kind}:${asset.id}`); else selected.delete(`${kind}:${asset.id}`); });
        syncHeader();
        updateCount();
      }, eventOptions);
      group.prepend(header);
      picker.append(group);
      syncHeader();
    }
    updateCount();
  }
  function populateSelection(): void {
    const mission = context.getMission();
    const selection = context.getSelection();
    renderPicker("observer");
    renderPicker("target");
    const assets = [...mission.satellites, ...mission.stations, ...(mission.movers ?? [])];
    // Default route: Tokyo → Atlanta (else the first two ground stations). A choice the
    // user already made is kept while its asset still exists.
    const station = (pattern: RegExp, fallback: number) => mission.stations.find(item => pattern.test(item.name)) ?? mission.stations[fallback] ?? mission.stations[0];
    // Read each select's value once: the getter scans its options, so per-asset reads are O(n²).
    const assetIds = new Set(assets.map(asset => asset.id));
    const keep = (id: string, fallback: string | undefined): string | undefined => { const value = select(id).value; return assetIds.has(value) ? value : fallback; };
    const defaultFrom = station(/tokyo/i, 0)?.id;
    const defaultTo = station(/atlanta/i, 1)?.id;
    options("net-metrics-sf-source", assets, keep("net-metrics-sf-source", defaultFrom ?? selection.satelliteId ?? undefined));
    options("net-metrics-sf-dest", assets, keep("net-metrics-sf-dest", defaultTo ?? selection.stationId ?? undefined));
    if (!routeChosen) {
      const from = select("net-metrics-sf-source").value;
      const to = select("net-metrics-sf-dest").value;
      activeChain = from && to && from !== to ? { fromId: from, toId: to } : null;
    }
  }
  // Graphical Realtime Route: glyphs for each node, names on hover.
  function routeNode(id: string): RouteDiagramNode {
    const mission = context.getMission();
    const satellite = mission.satellites.find(asset => asset.id === id);
    if (satellite) return { id, name: satellite.name, kind: "satellite" };
    const station = mission.stations.find(asset => asset.id === id);
    if (station) return { id, name: station.name, kind: "station" };
    const mover = (mission.movers ?? []).find(asset => asset.id === id);
    return { id, name: mover?.name ?? id, kind: mover ? "mover" : "satellite" };
  }
  function showRouteDiagram(route: NetworkRoute | null, routeEdges: readonly NetworkEdge[], fromId: string, toId: string): void {
    const edgeBetween = (a: string, b: string): NetworkEdge | undefined => routeEdges.find(edge => (edge.fromId === a && edge.toId === b) || (edge.fromId === b && edge.toId === a));
    const nodes = route?.nodeIds.map(routeNode) ?? [];
    renderRouteDiagram(element("net-metrics-rt-summary"), {
      timeUnixS: networkTime,
      source: routeNode(fromId),
      target: routeNode(toId),
      route: route && route.edgeCount > 0 ? {
        nodes,
        hops: route.nodeIds.slice(1).map((id, index) => {
          const edge = edgeBetween(route.nodeIds[index]!, id);
          return { rangeM: edge?.rangeM ?? 0, latencyS: edge?.latencyS ?? 0, kind: edge?.kind ?? "space" };
        }),
      } : null,
      onFocus: node => context.focusAsset(node.kind === "station" ? "station" : node.kind, node.id),
    });
  }
  function renderSensorContacts(result: SensorContactsResult): void {
    const mission = context.getMission();
    const names = new Map([...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => [asset.id, asset.name]));
    const sensorNames = new Map(mission.satellites.flatMap(asset => asset.sensors.map(sensor => [sensor.id, sensor.name])));
    const kindLabel: Record<ContactTargetKind, string> = { satellite: "Sat", station: "Ground", mover: "Mover" };
    const describe = (target: ContactTargetRef): string => {
      const station = target.kind === "station" ? mission.stations.find(asset => asset.id === target.id) : undefined;
      return `${kindLabel[target.kind]} ${names.get(target.id) ?? target.id}${station ? ` (${format(station.position.latitudeRad / DEG_TO_RAD, 2)}°, ${format(station.position.longitudeRad / DEG_TO_RAD, 2)}°)` : ""}`;
    };
    const { startUnixS, durationS, stepS } = result.options;
    const rule = "=".repeat(40);
    let body = `Start: ${utc(startUnixS)}\nDuration: ${durationS / 3600} hours\nStep: ${stepS} sec\nObservers: ${result.observerIds.length}   Targets: ${result.targets.length}\n${rule}\n\n`;
    for (const target of result.targets) {
      body += `Target: ${describe(target)}\n${"-".repeat(30)}\n`;
      const windows = result.windows.filter(window => window.targetId === target.id);
      if (windows.length === 0) { body += "  No contacts found.\n\n"; continue; }
      let total = 0;
      for (const window of windows) {
        total += window.durationS;
        body += `  Sat ${names.get(window.observerId) ?? window.observerId} (${sensorNames.get(window.sensorId) ?? window.sensorId}): ${utc(window.startUnixS).slice(11, 19)}${window.clippedStart ? "*" : ""} - ${utc(window.endUnixS).slice(11, 19)}${window.clippedEnd ? "*" : ""} (${format(window.durationS / 60, 1)} min)\n`;
      }
      body += `  Total access: ${format(total / 60, 1)} min (${format(total / durationS * 100, 1)}%)\n  Passes: ${windows.length}\n\n`;
    }
    body += "* window clipped at the analysis boundary. Transitions refined to 0.1 s; access uses sensor field of view, constraints and Earth line of sight.";
    setReport({ title: `Contact Analysis Report\n${rule}`, body,
      headers: ["target_kind", "target_id", "target_name", "observer_id", "observer_name", "sensor_id", "sensor_name", "start_utc", "end_utc", "duration_s", "clipped_start", "clipped_end"],
      rows: result.windows.map(window => {
        const target = result.targets.find(item => item.id === window.targetId)!;
        return [target.kind, window.targetId, names.get(window.targetId) ?? window.targetId, window.observerId, names.get(window.observerId) ?? window.observerId, window.sensorId, sensorNames.get(window.sensorId) ?? window.sensorId, utc(window.startUnixS), utc(window.endUnixS), window.durationS, window.clippedStart, window.clippedEnd];
      }) });
  }
  // Hands this contact window to the Target Passes panel: same target, same duration and
  // step, drawing whichever orbit trails are active.
  function runPassTrails(): void {
    const parse = (key: string): { kind: string; id: string } => {
      const split = key.indexOf(":");
      return { kind: key.slice(0, split), id: key.slice(split + 1) };
    };
    const selected = [...pickerSelections.target].map(parse).find(reference => reference.kind === "station")?.id ?? context.getSelection().stationId;
    if (!selected) throw new Error("Add a ground target first");
    input("pass-days").value = String(readNumber("analysis-duration") / 24);
    input("pass-step").value = String(readNumber("analysis-step"));
    select("pass-target").value = selected;
    context.showTab("coord");
    context.runAction("target-passes");
  }

  function runContacts(): void {
    cancelJob("Preparing contact analysis...");
    context.showTab("analysis");
    const parse = (key: string): ContactTargetRef => {
      const split = key.indexOf(":");
      return { kind: key.slice(0, split) as ContactTargetKind, id: key.slice(split + 1) };
    };
    // Nothing ticked means everything: every satellite with a sensor, and every ground target.
    const mission = context.getMission();
    const observerIds = pickerSelections.observer.size ? [...pickerSelections.observer].map(key => parse(key).id) : mission.satellites.filter(asset => asset.sensors.length > 0).map(asset => asset.id);
    const targets: ContactTargetRef[] = pickerSelections.target.size ? [...pickerSelections.target].map(parse)
      : mission.stations.length ? mission.stations.map(asset => ({ kind: "station", id: asset.id })) : (mission.movers ?? []).map(asset => ({ kind: "mover", id: asset.id }));
    if (observerIds.length === 0) throw new Error("Add a sensor to a satellite first");
    if (targets.length === 0) throw new Error("Add a ground target, or tick a target");
    startJob({ jobId: ++nextJobId, kind: "sensorContacts", mission, observerIds, targets,
      options: { startUnixS: context.getTimeUnixS(), durationS: readNumber("analysis-duration") * 3600, stepS: readNumber("analysis-step") } });
  }
  const regions: Record<string, readonly [number, number, number, number]> = {
    global: [-90, 90, -180, 180], conus: [24, 50, -125, -66], europe: [35, 72, -12, 45], asia: [-10, 55, 60, 150],
  };
  function runCoverage(): void {
    cancelJob("Preparing coverage...");
    clearCoverage();
    context.showTab("analysis");
    metric();
    const region = select("coverage-region").value;
    const body = select("coverage-body").value === "moon" ? "moon" : "earth";
    if (body === "moon" && region !== "global" && region !== "custom" && region !== "polygon") throw new Error("On the Moon, use Global, Custom or Polygon");
    // A polygon runs on its bounding box, with only the grid points inside it kept.
    const polygon = region === "polygon" ? parseCoveragePolygon(element<HTMLTextAreaElement>("coverage-polygon").value) : null;
    const bounds = polygon ? polygonBounds(polygon)
      : region === "custom" ? [readNumber("coverage-lat-min"), readNumber("coverage-lat-max"), readNumber("coverage-lon-min"), readNumber("coverage-lon-max")] : regions[region];
    if (!bounds) throw new Error("Select a supported coverage region.");
    const settings: CoverageOptions = { startUnixS: context.getTimeUnixS(), durationS: readNumber("coverage-duration") * 3600,
      stepS: readNumber("coverage-step"), gridStepRad: readNumber("coverage-resolution") * DEG_TO_RAD,
      latitudeMinRad: bounds[0]! * DEG_TO_RAD, latitudeMaxRad: bounds[1]! * DEG_TO_RAD,
      longitudeMinRad: bounds[2]! * DEG_TO_RAD, longitudeMaxRad: bounds[3]! * DEG_TO_RAD,
      minimumElevationRad: readNumber("coverage-min-elev") * DEG_TO_RAD, useSensors: input("coverage-use-sensors").checked,
      sweep: input("coverage-small-sensor").checked, wholeCell: input("coverage-small-sensor").checked, ...(body === "moon" ? { body } : {}),
      ...(polygon ? { polygon: polygon.map(([lat, lon]) => [lat * DEG_TO_RAD, lon * DEG_TO_RAD] as const) } : {}) };
    startJob({ jobId: ++nextJobId, kind: "coverage", mission: context.getMission(), options: settings });
  }
  function toggleCoverage(): void {
    if (!coverage) throw new Error("Run coverage first");
    const selectedMetric = metric();
    coverageVisible = !coverageVisible;
    context.setCoverage(coverageVisible ? coverage : null, selectedMetric, coverageScale);
    context.requestDraw();
    context.report(coverageVisible ? "Coverage shown" : "Coverage hidden");
  }

  const networkPanel = element("network-constellation-panel");
  for (const section of document.querySelectorAll<HTMLElement>('#props-constellation [data-constellation-network-section="true"]')) networkPanel.append(section);
  const topology = select("prop-const-topology");
  function clearNetwork(message: string): void {
    edges = [];
    networkTime = null;
    activeChain = null;
    context.setNetworkEdges([], null);
    context.requestDraw();
    tableRows("links-table-body", []);
    text("links-count", message);
    text("net-metrics-rt-summary", message);
    for (const id of ["net-metrics-active-isl", "net-metrics-avg-length", "net-metrics-max-length", "net-metrics-avg-degree", "net-metrics-topology"]) text(id, "-");
  }
  // Show the realtime or store/forward tool section and relabel the endpoints
  // to match the selected network analysis mode (legacy updateNetworkAnalysisModeUI).
  function updateNetworkModeUI(): void {
    const storeForward = select("net-metrics-analysis-mode").value === "store_forward" || input("prop-const-store-forward-enabled").checked;
    document.getElementById("net-metrics-realtime-tools")?.classList.toggle("active", !storeForward);
    document.getElementById("net-metrics-store-forward-tools")?.classList.toggle("active", storeForward);
    text("net-metrics-endpoint-source-label", "From:");
    text("net-metrics-endpoint-dest-label", "To:");
    text("net-metrics-analysis-note", storeForward
      ? "Routes across the schedule window, storing data between links. Slow for large constellations."
      : "Routes over the links up now.");
  }
  select("net-metrics-analysis-mode").addEventListener("change", updateNetworkModeUI, eventOptions);
  input("prop-const-store-forward-enabled").addEventListener("change", updateNetworkModeUI, eventOptions);
  updateNetworkModeUI();

  // Manual links — persistent user-defined edges between any two objects.
  interface ManualLink { fromId: string; toId: string; fromName: string; toName: string; color: string; }
  const manualLinks: ManualLink[] = [];
  const objectOptions = (): { id: string; name: string }[] => {
    const mission = context.getMission();
    return [...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => ({ id: asset.id, name: asset.name }));
  };
  const ecefPosition = (id: string): Vector3 | null => {
    const mission = context.getMission();
    const snapshot = context.getSnapshot();
    const satellite = snapshot.satellites.find(asset => asset.id === id);
    if (satellite) return satellite.ecef.positionM;
    const station = snapshot.stations.find(asset => asset.id === id);
    if (station && mission.stations.some(asset => asset.id === id)) return station.ecefPositionM;
    const mover = snapshot.movers.find(asset => asset.id === id);
    return mover ? mover.ecefPositionM : null;
  };
  /** Metres matter between neighbours, not across thousands of kilometres. */
  const rangeText = (rangeM: number): string => format(rangeM / 1000, rangeM < 100_000 ? 3 : 1);
  const manualEdges = (): NetworkEdge[] => manualLinks.flatMap(link => {
    const from = ecefPosition(link.fromId);
    const to = ecefPosition(link.toId);
    if (!from || !to) return [];
    return [{ fromId: link.fromId, toId: link.toId, rangeM: magnitude(subtract(to, from)), latencyS: 0, kind: "space" as const, color: link.color }];
  });
  const refreshManualLinksTable = (): void => {
    const tbody = document.getElementById("manual-links-table-body");
    if (!tbody) return;
    tbody.replaceChildren(...manualLinks.map((link, index) => {
      const row = document.createElement("tr");
      const from = document.createElement("td"); from.textContent = link.fromName;
      const to = document.createElement("td"); to.textContent = link.toName;
      const remove = document.createElement("td");
      const button = document.createElement("button");
      button.className = "btn"; button.textContent = "×"; button.style.cssText = "padding:0 4px;color:#a00000;";
      button.addEventListener("click", () => { manualLinks.splice(index, 1); refreshManualLinksTable(); displayEdges(); }, { signal: context.signal });
      remove.append(button);
      row.append(from, to, remove);
      return row;
    }));
  };
  const populateManualLinkSelects = (): void => {
    const items = objectOptions();
    options("manual-link-from", items);
    options("manual-link-to", items, items[1]?.id ?? items[0]?.id ?? null);
  };
  const addManualLink = (): void => {
    const fromId = select("manual-link-from").value;
    const toId = select("manual-link-to").value;
    if (fromId === toId) { context.report("Choose two different objects"); return; }
    if (manualLinks.some(link => (link.fromId === fromId && link.toId === toId) || (link.fromId === toId && link.toId === fromId))) { context.report("Already linked"); return; }
    const items = objectOptions();
    const fromName = items.find(item => item.id === fromId)?.name ?? fromId;
    const toName = items.find(item => item.id === toId)?.name ?? toId;
    manualLinks.push({ fromId, toId, fromName, toName, color: input("manual-link-color").value || "#ffa500" });
    refreshManualLinksTable();
    displayEdges();
    context.report(`Added link: ${fromName} ↔ ${toName}`);
  };
  const clearManualLinks = (): void => {
    if (manualLinks.length === 0) return;
    manualLinks.length = 0;
    refreshManualLinksTable();
    displayEdges();
    context.report("Manual links cleared");
  };
  populateManualLinkSelects();
  refreshManualLinksTable();
  element("btn-add-manual-link").addEventListener("click", addManualLink, { signal: context.signal });
  element("btn-clear-manual-links").addEventListener("click", clearManualLinks, { signal: context.signal });

  const liveTopology: LiveTopologyCache = new Map();
  let lastTableRefreshMs = -Infinity;
  let lastNetworkRefreshMs = -Infinity;
  function refreshLiveNetwork(forceTable = false): void {
    lastNetworkRefreshMs = performance.now();
    const snapshot = context.getSnapshot();
    edges = liveNetworkEdges(context.getMission(), snapshot, liveTopology, { showIsl: input("links-show-isl").checked, showDownlinks: input("links-show-downlinks").checked, showMovers: input("links-show-mover").checked });
    networkTime = snapshot.timeUnixS;
    const now = performance.now();
    const updateTable = forceTable || now - lastTableRefreshMs > 250;
    if (updateTable) lastTableRefreshMs = now;
    displayEdges(updateTable);
  }
  // The realtime route the user evaluated, kept live: it is re-routed over the drawn links on
  // every refresh so handovers and link drops show up as the chain re-forms.
  const speedOfLightMps = 299792458;
  function routeChain(visible: readonly NetworkEdge[]): NetworkRoute | null {
    if (!activeChain) return null;
    const seen = new Set<string>();
    const routable: NetworkEdge[] = [];
    for (const edge of visible) {
      if (edge.fromId === edge.toId) continue;
      const key = edge.fromId < edge.toId ? `${edge.fromId}\n${edge.toId}` : `${edge.toId}\n${edge.fromId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Manual links carry no latency of their own; route them on light time like the rest.
      routable.push(edge.latencyS > 0 ? edge : { ...edge, latencyS: edge.rangeM / speedOfLightMps });
    }
    return routeNetwork(routable, activeChain.fromId, activeChain.toId);
  }
  function displayEdges(updateTable = true): void {
    const mission = context.getMission();
    const showIsl = input("links-show-isl").checked;
    const showDownlinks = input("links-show-downlinks").checked;
    const showMovers = input("links-show-mover").checked;
    const showRoute = (document.getElementById("links-show-route") as HTMLInputElement | null)?.checked ?? true;
    const moverIds = new Set((mission.movers ?? []).map(asset => asset.id));
    const autoVisible = edges.filter(edge => {
      if (edge.kind === "space") return showIsl;
      return moverIds.has(edge.fromId) || moverIds.has(edge.toId) ? showMovers : showDownlinks;
    });
    const manual = manualEdges();
    const visible = [...autoVisible, ...manual];
    const route = showRoute ? routeChain(visible) : null;
    context.setNetworkEdges(visible, networkTime, route && route.edgeCount > 0 ? route.nodeIds : null);
    context.requestDraw();
    if (!updateTable) return;
    const snapshot = context.getSnapshot();
    const names = new Map([...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => [asset.id, asset.name]));
    const stationById = new Map(mission.stations.map(asset => [asset.id, asset]));
    const satelliteById = new Map(snapshot.satellites.map(asset => [asset.id, asset]));
    if (activeChain && showRoute) {
      showRouteDiagram(route, visible, activeChain.fromId, activeChain.toId);
    }
    tableRows("links-table-body", [
      ...autoVisible.slice(0, 300).map(edge => {
        const station = stationById.get(edge.fromId) ?? stationById.get(edge.toId);
        const satellite = satelliteById.get(edge.fromId) ?? satelliteById.get(edge.toId);
        const elevation = station && satellite ? format(observeGroundStation(station.position, satellite.ecef).elevationRad / DEG_TO_RAD, 1) : "—";
        const isMover = moverIds.has(edge.fromId) || moverIds.has(edge.toId);
        return [names.get(edge.fromId) ?? edge.fromId, names.get(edge.toId) ?? edge.toId, rangeText(edge.rangeM), elevation, edge.kind === "space" ? "ISL" : isMover ? "Mover" : "Downlink"];
      }),
      ...manual.slice(0, Math.max(0, 300 - autoVisible.length)).map(edge => [names.get(edge.fromId) ?? edge.fromId, names.get(edge.toId) ?? edge.toId, rangeText(edge.rangeM), "—", "Manual"]),
    ]);
    text("links-count", `${visible.length} of ${edges.length + manual.length} links${manual.length ? `, ${manual.length} manual` : ""}${visible.length > 300 ? " (first 300 listed)" : ""}${networkTime === null ? "" : ` · ${utc(networkTime).slice(0, 19).replace("T", " ")}`}`);
  }
  function runNetwork(openResults: boolean): void {
    clearNetwork("Evaluating...");
    clearReport("Evaluating network...");
    try {
      if (select("net-metrics-analysis-mode").value === "store_forward" || input("prop-const-store-forward-enabled").checked) { runStoreForward(openResults); return; }
      const mission = context.getMission();
      const snapshot = context.getSnapshot();
      const selected = mission.satellites.find(asset => asset.id === context.getSelection().satelliteId);
      const satellites = selected?.groupId ? mission.satellites.filter(asset => asset.groupId === selected.groupId) : mission.satellites;
      const ids = new Set(satellites.map(asset => asset.id));
      const elevation = readNumber("prop-const-downlink-min-elev") * DEG_TO_RAD;
      const scopedMission = { ...mission, satellites, stations: mission.stations.map(station => ({ ...station, position: { ...station.position, minimumElevationRad: Math.max(station.position.minimumElevationRad, elevation) } })) };
      const scopedSnapshot = { ...snapshot, satellites: snapshot.satellites.filter(asset => ids.has(asset.id)) };
      const degree = readNumber("prop-const-max-isl");
      edges = buildNetwork(scopedMission, scopedSnapshot, { maxRangeM: readNumber("prop-const-link-max") * 1000, maxLinksPerSatellite: topology.value === "none" || degree === 0 ? 1 : degree, processingDelayS: 0, topology: topology.value as NetworkTopology, role: select("prop-const-role").value, maxDownlinks: readNumber("prop-const-max-downlinks") })
        .filter(edge => edge.kind === "ground" ? input("prop-const-downlinks-enabled").checked : topology.value !== "none" && degree !== 0 && edge.rangeM >= readNumber("prop-const-link-min") * 1000);
      edges = [...edges, ...crossConstellationEdges(mission, snapshot, 0)];
      const names = new Map([...satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => [asset.id, asset.name]));
      const from = select("net-metrics-sf-source").value;
      const to = select("net-metrics-sf-dest").value;
      if (!names.has(from) || !names.has(to)) throw new Error("Choose endpoints in this constellation or on the ground");
      const route = routeNetwork(edges, from, to);
      activeChain = from === to ? null : { fromId: from, toId: to };
      routeChosen = true;
      const margin = (edge: { fromId: string; toId: string; rangeM: number }): number | null => linkBudget(mission, edge.fromId, edge.toId, edge.rangeM)?.marginDb ?? null;
      const routeMargins = route ? route.nodeIds.slice(1).map((id, index) => {
        const hop = edges.find(edge => (edge.fromId === route.nodeIds[index] && edge.toId === id) || (edge.toId === route.nodeIds[index] && edge.fromId === id));
        return hop ? margin(hop) : null;
      }).filter((value): value is number => value !== null) : [];
      const routeText = route ? `${route.nodeIds.map(id => names.get(id) ?? id).join(" → ")}; ${route.edgeCount} hops; ${format(route.rangeM / 1000)} km; ${format(route.latencyS * 1000)} ms light time${routeMargins.length ? `; worst link margin ${format(Math.min(...routeMargins), 1)} dB` : ""}.${from === to ? " Identical endpoints: zero-hop route, not a link." : ""}` : "No route at this snapshot under the selected geometry and link constraints.";
      networkTime = snapshot.timeUnixS;
      displayEdges();
      const space = edges.filter(edge => edge.kind === "space");
      const totalRange = space.reduce((sum, edge) => sum + edge.rangeM, 0);
      text("net-metrics-active-isl", String(space.length));
      text("net-metrics-avg-length", format(space.length ? totalRange / space.length / 1000 : 0));
      text("net-metrics-max-length", format(space.reduce((max, edge) => Math.max(max, edge.rangeM), 0) / 1000));
      text("net-metrics-avg-degree", format(satellites.length ? space.length * 2 / satellites.length : 0));
      text("net-metrics-topology", topology.value);
      // The live diagram (drawn by displayEdges) follows the drawn links; identical endpoints have none.
      if (!activeChain) text("net-metrics-rt-summary", `${utc(snapshot.timeUnixS)}\n${routeText}`);
      const result: Report = { title: "Geometric network snapshot",
        body: `UTC ${utc(snapshot.timeUnixS)}\n${edges.length} bidirectional links. ${routeText}\n\n${element("net-metrics-analysis-note").textContent}`,
        headers: ["snapshot_utc", "from_id", "from_name", "to_id", "to_name", "kind", "range_m", "light_time_s", "link_margin_db"],
        rows: edges.map(edge => [utc(snapshot.timeUnixS), edge.fromId, names.get(edge.fromId) ?? edge.fromId, edge.toId, names.get(edge.toId) ?? edge.toId, edge.kind, edge.rangeM, edge.latencyS, margin(edge)]) };
      if (openResults) setReport(result);
      else { report = result; csvButton.disabled = false; text("analysis-output", `${result.title}\n${result.body}`); }
    } catch (error) { clearNetwork(errorText(error)); throw error; }
  }

  function runStoreForward(openResults: boolean): void {
    const mission = context.getMission();
    const snapshot = context.getSnapshot();
    const selected = mission.satellites.find(asset => asset.id === context.getSelection().satelliteId);
    const from = select("net-metrics-sf-source").value;
    const to = select("net-metrics-sf-dest").value;
    const group = mission.groups.find(item => item.id === selected?.groupId)
      ?? mission.groups.find(item => mission.satellites.some(sat => sat.groupId === item.id && sat.id === from))
      ?? mission.groups[0];
    if (!group) throw new Error("Add a constellation first");
    const effectiveGroup = { ...group, network: readConstellationNetwork() };
    const graph = buildStoreForwardGraph(mission, effectiveGroup, snapshot.timeUnixS);
    if (!graph.satellites.length) throw new Error(`Constellation ${group.name} has no satellites to route through.`);
    const names = new Map([...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => [asset.id, asset.name]));
    const label = (id: string) => names.get(id) ?? id;
    const route = routeStoreForward(graph, mission, effectiveGroup, from, to);
    const eventLines = route.events.map(event => event.type === "wait"
      ? `T+${format(event.timeS)}s wait at ${label(event.fromId)}`
      : `T+${format(event.timeS)}s ${label(event.fromId)} -> ${label(event.toId)} (${event.type})`);
    const routeText = route.reachable
      ? `${label(from)} -> ${label(to)}: ${route.hops} hops, delivery at T+${format(route.latencyS)}s.${eventLines.length ? `\n${eventLines.join("\n")}` : ""}`
      : `No store-forward route from ${label(from)} to ${label(to)} within the ${format(graph.stepCount * graph.stepS)}s window.`;
    text("net-metrics-sf-summary", `${utc(snapshot.timeUnixS)}\n${routeText}`);
    const matrixSats = graph.satellites.slice(0, 10);
    const matrixHeader = ["satellite", ...matrixSats.map(sat => sat.name)];
    const matrixRows = matrixSats.map(source => [source.name, ...matrixSats.map(dest => {
      if (source.id === dest.id) return "-";
      const leg = routeStoreForward(graph, mission, effectiveGroup, source.id, dest.id);
      return leg.reachable ? `${format(leg.latencyS)}s/${leg.hops}h` : "x";
    })]);
    text("net-metrics-sf-matrix", [matrixHeader.join("\t"), ...matrixRows.map(row => row.join("\t"))].join("\n"));
    const result: Report = { title: "Store-forward route",
      body: `UTC ${utc(snapshot.timeUnixS)}\nConstellation ${group.name}; window ${format(graph.stepCount * graph.stepS)}s in ${format(graph.stepS)}s steps; objective ${effectiveGroup.network.storeForward.objective}.\n${routeText}`,
      headers: ["event", "time_s", "from_id", "from_name", "to_id", "to_name"],
      rows: route.events.map(event => [event.type, event.timeS, event.fromId, label(event.fromId), event.toId, label(event.toId)]) };
    if (openResults) setReport(result);
    else { report = result; csvButton.disabled = false; text("analysis-output", `${result.title}\n${result.body}`); }
  }

  function runAccess(): void {
    cancelJob("Preparing access report...");
    context.showTab("analysis");
    const mission = context.getMission();
    const snapshot = context.getSnapshot();
    const rule = "=".repeat(40);
    if (!mission.stations.length) { text("analysis-output", "Add a ground target first"); return; }
    const rows = mission.stations.flatMap(station => snapshot.satellites.map(satellite => {
      const observed = observeGroundStation(station.position, satellite.ecef);
      return [utc(snapshot.timeUnixS), station.id, station.name, satellite.id, observed.visible, observed.rangeM, observed.elevationRad / DEG_TO_RAD, station.position.minimumElevationRad / DEG_TO_RAD];
    }));
    const lines = mission.stations.map(station => `${station.name}: ${snapshot.satellites.filter(satellite => observeGroundStation(station.position, satellite.ecef).visible).length}/${snapshot.satellites.length} satellites in view`);
    report = { title: `Access Report\n${rule}`, body: `UTC ${utc(snapshot.timeUnixS)}\n\n${lines.join("\n")}`,
      headers: ["snapshot_utc", "station_id", "station_name", "satellite_id", "visible", "range_m", "elevation_deg", "minimum_elevation_deg"], rows };
    csvButton.disabled = false;
    text("analysis-output", `${report.title}\n\n${report.body}\n`);
    context.report("Access report ready");
  }
  function runLighting(): void {
    cancelJob("Preparing lighting report...");
    context.showTab("analysis");
    const mission = context.getMission();
    const snapshot = context.getSnapshot();
    const rule = "=".repeat(40);
    const subsolar = subsolarPoint(snapshot.timeUnixS);
    const results = mission.stations.map(station => ({ station, lighting: stationLighting(station.position, snapshot.timeUnixS) }));
    const lines = results.map(({ station, lighting }) => `${station.name}: ${lighting.daylight ? "Daylight" : "Night"} (${format(lighting.subsolarDistanceRad / DEG_TO_RAD, 1)}° from subsolar)`);
    const header = `UTC ${utc(snapshot.timeUnixS)}\nCurrent sun position: ${format(subsolar.latitudeRad / DEG_TO_RAD, 1)}° lat, ${format(subsolar.longitudeRad / DEG_TO_RAD, 1)}° lon`;
    report = { title: `Lighting Times Report\n${rule}`, body: `${header}\n\n${lines.join("\n")}`,
      headers: ["snapshot_utc", "station_id", "station_name", "daylight", "sun_elevation_deg", "subsolar_distance_deg"],
      rows: results.map(({ station, lighting }) => [utc(snapshot.timeUnixS), station.id, station.name, lighting.daylight, lighting.sunElevationRad / DEG_TO_RAD, lighting.subsolarDistanceRad / DEG_TO_RAD]) };
    csvButton.disabled = false;
    text("analysis-output", `Lighting Times Report\n${rule}\n\n${header}\n\n${lines.join("\n")}\n`);
    context.report("Lighting report ready");
  }
  function runDop(): void {
    cancelJob("Preparing DOP...");
    const mission = context.getMission();
    const snapshot = context.getSnapshot();
    const station = mission.stations.find(asset => asset.id === context.getSelection().stationId);
    if (!station) throw new Error("Select a ground target first");
    const directions: Vector3[] = [];
    for (const satellite of snapshot.satellites) {
      const observed = observeGroundStation(station.position, satellite.ecef);
      if (!observed.visible) continue;
      const azimuth = observed.azimuthRad ?? 0;
      const cosine = Math.cos(observed.elevationRad);
      directions.push([cosine * Math.sin(azimuth), cosine * Math.cos(azimuth), Math.sin(observed.elevationRad)]);
    }
    const dop = dilutionOfPrecision(directions);
    setReport({ title: "Geometric DOP",
      body: `${station.name}; UTC ${utc(snapshot.timeUnixS)}\n${directions.length} satellites above the station elevation mask. Equal unit range errors; dimensionless geometry only, not accuracy.\n${dop ? `HDOP ${format(dop.hdop)}; VDOP ${format(dop.vdop)}; PDOP ${format(dop.pdop)}; TDOP ${format(dop.tdop)}; GDOP ${format(dop.gdop)}` : "DOP unavailable: at least four satellites with nonsingular geometry are required."}`,
      headers: ["snapshot_utc", "station_id", "visible_satellites", "hdop", "vdop", "pdop", "tdop", "gdop"],
      rows: [[utc(snapshot.timeUnixS), station.id, directions.length, dop?.hdop ?? null, dop?.vdop ?? null, dop?.pdop ?? null, dop?.tdop ?? null, dop?.gdop ?? null]] });
  }
  function runGsd(): void {
    cancelJob("Preparing nadir GSD...");
    const snapshot = context.getSnapshot();
    const satellite = snapshot.satellites.find(asset => asset.id === context.getSelection().satelliteId);
    if (!satellite) throw new Error("Select a satellite first");
    const usePixelParams = input("prop-sensor-adv-gsd-use-pixels").checked;
    const pixels = readNumber("prop-sensor-adv-gsd-pixels");
    if (usePixelParams && !Number.isInteger(pixels)) throw new Error("Pixel count must be an integer.");
    const angularResolutionRad = gsdAngularResolutionRad({ enabled: true, usePixelParams, wavelengthNm: readNumber("prop-sensor-adv-gsd-wavelength"), focalLengthMm: readNumber("prop-sensor-adv-gsd-focal"), mirrorDiameterMm: readNumber("prop-sensor-adv-gsd-mirror"), sensorWidthMm: readNumber("prop-sensor-adv-gsd-width"), pixelCountX: pixels, resolutionDeg: 1, colorScale: "rdylgn", minGsd: 0, maxGsd: 1, steps: 0 });
    if (!Number.isFinite(angularResolutionRad)) throw new Error(usePixelParams ? "Focal length, sensor width and pixel count must be positive." : "Wavelength and mirror diameter must be positive.");
    const heightM = satellite.subSatellite.heightM;
    const gsd = heightM * angularResolutionRad;
    const model = usePixelParams ? "pixel IFOV (sensor width / pixels / focal length)" : "Rayleigh diffraction limit (1.22 λ / D)";
    setReport({ title: "Nadir GSD",
      body: `UTC ${utc(snapshot.timeUnixS)}\n${format(gsd, 6)} m at ${format(heightM / 1000)} km WGS84 ellipsoid height, from the ${model}. Nadir value; enable the GSD footprint in the sensor's Advanced panel for off-nadir resolution.`,
      headers: ["snapshot_utc", "satellite_id", "height_m", "angular_resolution_rad", "model", "nadir_gsd_m"], rows: [[utc(snapshot.timeUnixS), satellite.id, heightM, angularResolutionRad, usePixelParams ? "pixel" : "diffraction", gsd]] });
  }
  input("prop-sensor-adv-gsd-use-pixels").addEventListener("change", () => {
    element("prop-sensor-adv-gsd-panel").style.display = input("prop-sensor-adv-gsd-use-pixels").checked ? "block" : "none";
  }, eventOptions);

  bind("btn-run-analysis", runContacts);
  bind("btn-pass-trails", runPassTrails);
  bind("btn-run-coverage", runCoverage);
  bind("btn-toggle-coverage", toggleCoverage);
  const clearAllCoverage = (): void => { cancelJob("Coverage cleared"); clearCoverage(); };
  bind("btn-clear-coverage", clearAllCoverage);
  for (const [name, action] of [["run-contact", runContacts], ["run-coverage", runCoverage], ["run-access", runAccess], ["run-lighting", runLighting], ["toggle-coverage", toggleCoverage], ["clear-coverage", clearAllCoverage], ["run-network", () => runNetwork(true)], ["run-dop", runDop], ["run-gsd", runGsd]] as const) context.registerAction(name, () => attempt(action));
  attempt(syncControlLoop);
  for (const id of ["coverage-region", "coverage-duration", "coverage-step", "coverage-lat-min", "coverage-lat-max", "coverage-lon-min", "coverage-lon-max", "coverage-polygon", "coverage-resolution", "coverage-min-elev", "coverage-use-sensors", "coverage-small-sensor"]) {
    element(id).addEventListener("change", () => {
      element("coverage-custom-bounds").style.display = select("coverage-region").value === "custom" ? "block" : "none";
      element("coverage-polygon-bounds").style.display = select("coverage-region").value === "polygon" ? "block" : "none";
      if (activeJob?.request.kind === "coverage") cancelJob("Settings changed; analysis cancelled");
      clearCoverage();
      clearReport("Settings changed. Run again.");
    }, eventOptions);
  }
  select("coverage-metric").addEventListener("change", () => attempt(() => {
    if (activeJob?.request.kind === "coverage") cancelJob("Settings changed; analysis cancelled");
    context.setCoverage(null, "maxGapS");
    context.requestDraw();
    const selectedMetric = metric();
    context.setCoverage(coverageVisible ? coverage : null, selectedMetric, coverageScale);
    context.requestDraw();
  }), eventOptions);
  for (let index = 0; index < coverageScaleColors.length; index += 1) document.getElementById(`thresh-${index}`)?.addEventListener("change", () => attempt(() => {
    coverageScale = readCoverageScale();
    renderColorScaleBar();
    context.setCoverage(coverageVisible ? coverage : null, metric(), coverageScale);
    context.requestDraw();
  }), eventOptions);
  renderColorScaleBar();
  bind("btn-open-coverage-map", () => {
    if (!coverage) throw new Error("Run coverage first");
    openCoverageMap(coverage, metric(), coverageScale, context.getTimeUnixS());
  });
  let foldOn = false;
  const foldLegend = document.getElementById("fold-legend");
  if (foldLegend) foldLegend.style.display = "none";
  // Folds lie on the body chosen for coverage, and follow it when it changes.
  const foldBody = (): "earth" | "moon" => select("coverage-body").value === "moon" ? "moon" : "earth";
  bind("btn-toggle-fold", () => {
    foldOn = !foldOn;
    const count = context.setFoldEnabled(foldOn, foldBody());
    element("btn-toggle-fold").textContent = foldOn ? "Hide Folds" : "Show Folds";
    if (foldLegend) foldLegend.style.display = foldOn ? "flex" : "none";
    context.report(foldOn ? `Folds shown (${count} points)` : "Folds hidden");
  });
  element("coverage-body").addEventListener("change", () => { if (foldOn) context.setFoldEnabled(true, foldBody()); }, eventOptions);
  for (const id of ["analysis-duration", "analysis-step"]) element(id).addEventListener("change", () => {
    if (activeJob?.request.kind === "contacts" || activeJob?.request.kind === "sensorContacts") cancelJob("Settings changed; analysis cancelled");
    clearReport("Settings changed. Run again.");
  }, eventOptions);
  networkPanel.addEventListener("change", event => {
    if (!(event.target instanceof Element) || !event.target.matches("input, select")) return;
    attempt(() => runNetwork(false));
  }, eventOptions);
  for (const id of ["links-show-isl", "links-show-downlinks", "links-show-mover", "links-show-route", "links-show-lengths"]) document.getElementById(id)?.addEventListener("change", () => attempt(() => refreshLiveNetwork(true)), eventOptions);
  // Small Sensor: one option for sweep + whole cells, a question when the scenario seems to need
  // it, and a "?" explanation that names the sensor that prompted the question.
  const updateSmallSensorNote = (): void => {
    let findings: ReturnType<typeof findSmallSensors> = [];
    try {
      if (input("coverage-use-sensors").checked) findings = findSmallSensors(context.getMission(), readNumber("coverage-step"), readNumber("coverage-resolution") * DEG_TO_RAD);
    } catch { findings = []; }
    element("coverage-small-sensors").hidden = findings.length === 0 || input("coverage-small-sensor").checked;
    const detail = element("coverage-small-sensors-detail");
    detail.hidden = findings.length === 0;
    if (detail.hidden) return;
    const first = findings[0]!;
    const km = (value: number): string => format(value, value < 100 ? 1 : 0);
    const size = first.steppedOver && first.narrowerThanCell ? `${km(first.alongTrackKm)} × ${km(first.acrossTrackKm)} km`
      : first.steppedOver ? `${km(first.alongTrackKm)} km along track` : `${km(first.acrossTrackKm)} km across track`;
    const why = [
      first.steppedOver ? `samples are ${km(first.stepTravelKm)} km apart` : "",
      first.narrowerThanCell ? `grid points ${km(first.cellKm)} km apart` : "",
    ].filter(Boolean).join(", ");
    const others = findings.length > 1 ? ` ${findings.length - 1} more like it.` : "";
    detail.textContent = `${first.satelliteName} ${first.sensorName} sees ${size}; ${why}.${others}`;
  };
  bind("btn-coverage-small-sensors", () => {
    const box = input("coverage-small-sensor");
    if (!box.checked) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
    context.report("Small sensor on. Run coverage again.");
  });
  bind("btn-coverage-small-sensors-help", () => {
    const help = element("coverage-small-sensors-help");
    help.hidden = !help.hidden;
    element("btn-coverage-small-sensors-help").setAttribute("aria-expanded", String(!help.hidden));
  });
  for (const id of ["coverage-step", "coverage-resolution", "coverage-use-sensors", "coverage-small-sensor"]) element(id).addEventListener("change", updateSmallSensorNote, eventOptions);
  updateSmallSensorNote();
  const unsubscribe = context.subscribe(event => {
    if (context.signal.aborted) return;
    if (event === "mission") {
      cancelJob("Scenario changed. Run again.");
      clearCoverage();
      liveTopology.clear();
      if (activeChain) {
        const mission = context.getMission();
        const ids = new Set([...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => asset.id));
        if (!ids.has(activeChain.fromId) || !ids.has(activeChain.toId)) activeChain = null;
      }
      attempt(() => refreshLiveNetwork(true));
      populateSelection();
      attempt(syncControlLoop);
      updateSmallSensorNote();
    } else if (event === "selection") {
      attempt(() => refreshLiveNetwork(true));
      populateSelection();
    } else {
      // With thousands of satellites a refresh takes most of a frame, so it runs a few times a
      // second instead of every frame (links still follow the clock).
      const large = context.getMission().satellites.length > LARGE_NETWORK_SATELLITES;
      if (networkTime !== context.getTimeUnixS() && (!large || performance.now() - lastNetworkRefreshMs > 250)) attempt(() => refreshLiveNetwork());
    }
  });
  context.signal.addEventListener("abort", () => { releaseJob(); unsubscribe(); clearCoverage(); clearNetwork(""); clearReport(""); }, { once: true });
  populateSelection();
  attempt(() => refreshLiveNetwork(true));
}
