import { DEG_TO_RAD } from "../../core/constants.ts";
import { toCsv } from "../../core/export.ts";
import { analyzeTargetPasses, type PassTrackKind, type TargetPassAnalysis } from "../../core/access/target-passes.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, format, input, options, readNumber, select, text, utc } from "../dom.ts";
import type { PassOverlay } from "../viewer/viewer.ts";

const trackLabels: Readonly<Record<PassTrackKind, string>> = { groundTrack: "ground track", ecef: "ECEF trail", eci: "inertial trail" };
// The drawn trails follow the Orbit Trails checkboxes, so passes record whatever is active.
const trailCheckboxes: readonly (readonly [string, PassTrackKind])[] = [["coord-show-ground-track", "groundTrack"], ["coord-show-ecef-trail", "ecef"], ["coord-show-eci-trail", "eci"]];

export function initClassicPasses(context: ClassicContext): void {
  if (context.signal.aborted) return;
  const eventOptions = { signal: context.signal };
  let analysis: TargetPassAnalysis | null = null;

  const status = (message: string): void => text("pass-status", message);
  const targetName = (id: string): string => context.getMission().stations.find(station => station.id === id)?.name ?? id;
  const satelliteName = (id: string): string => context.getMission().satellites.find(satellite => satellite.id === id)?.name ?? id;

  const populate = (): void => {
    const stations = context.getMission().stations;
    const previous = select("pass-target").value;
    options("pass-target", stations, stations.some(station => station.id === previous) ? previous : context.getSelection().stationId);
  };

  const clear = (message = "Passes cleared."): void => {
    analysis = null;
    context.setTargetPasses(null);
    context.requestDraw();
    status(message);
  };

  const drawWindowS = (): number | null => {
    const value = select("pass-draw").value;
    return value === "all" ? null : Number(value);
  };

  const activeTrails = (): readonly PassTrackKind[] => {
    const active = trailCheckboxes.filter(([id]) => input(id).checked).map(([, kind]) => kind);
    return active.length > 0 ? active : ["groundTrack"];
  };

  const overlayFor = (result: TargetPassAnalysis, kinds: readonly PassTrackKind[]): PassOverlay => ({
    kinds,
    windowS: drawWindowS(),
    footprintEcefM: result.footprintEcefM,
    passes: result.passes.map(pass => ({
      satelliteId: pass.satelliteId, startUnixS: pass.startUnixS, endUnixS: pass.endUnixS, tracks: pass.tracks, apex: pass.apex,
      label: `${satelliteName(pass.satelliteId)}\n${utc(pass.startUnixS).slice(11, 16)}–${utc(pass.endUnixS).slice(11, 16)} · ${format(pass.maxElevationRad / DEG_TO_RAD, 0)}° max`,
    })),
  });

  // An explicit run starts at the current clock; re-running after a settings change keeps
  // the same window, so toggling a trail does not walk the analysis forward.
  const highest = ({ passes }: TargetPassAnalysis) => passes.reduce((best, pass) => pass.maxElevationRad > best.maxElevationRad ? pass : best);
  const findPasses = (startUnixS = context.getTimeUnixS()): void => {
    const stationId = select("pass-target").value;
    if (!stationId) throw new Error("Add a ground target first");
    const kinds = activeTrails();
    const durationS = readNumber("pass-days") * 86400;
    const result = analyzeTargetPasses(context.getMission(), stationId, { startUnixS, durationS, stepS: readNumber("pass-step"), tracks: kinds });
    analysis = result;
    context.setTargetPasses(overlayFor(result, kinds));
    // The run is a simulation of the whole window, so it leaves the clock at its end with
    // every pass recorded, the same way finishing a contact run does.
    context.setSimulationTime(startUnixS + durationS);
    context.requestDraw();
    const trails = kinds.map(kind => trackLabels[kind]).join(" + ");
    const windowText = `${utc(startUnixS).slice(0, 16)} to ${utc(startUnixS + durationS).slice(0, 16)}`;
    if (result.passes.length === 0) {
      status(`No passes over ${targetName(stationId)} in ${windowText}`);
      return;
    }
    const best = highest(result);
    const satellites = new Set(result.passes.map(pass => pass.satelliteId)).size;
    status([
      `${result.passes.length} passes over ${targetName(stationId)} from ${satellites} satellites`,
      `${windowText} · ${trails} cropped to each pass`,
      `Best: ${satelliteName(best.satelliteId)} at ${utc(best.timeOfMaxElevationUnixS).slice(11, 19)}, ${format(best.maxElevationRad / DEG_TO_RAD, 1)}° max elevation`,
    ].join("\n"));
  };

  const exportCsv = (): void => {
    if (!analysis) throw new Error("Find passes first");
    const rows = analysis.passes.map(pass => [
      utc(pass.startUnixS), utc(pass.endUnixS), pass.durationS, pass.satelliteId, satelliteName(pass.satelliteId),
      analysis!.stationId, targetName(analysis!.stationId), pass.maxElevationRad / DEG_TO_RAD, utc(pass.timeOfMaxElevationUnixS),
      pass.clippedStart, pass.clippedEnd,
    ]);
    context.showResults(`Passes over ${targetName(analysis.stationId)}`, toCsv(
      ["start_utc", "end_utc", "duration_s", "satellite_id", "satellite_name", "target_id", "target_name", "max_elevation_deg", "max_elevation_utc", "clipped_start", "clipped_end"],
      rows.map(row => row.map(value => typeof value === "boolean" ? Number(value) : value)),
    ));
  };

  const attempt = (action: () => void): void => {
    try { action(); } catch (error) { status(errorText(error)); context.report(errorText(error)); }
  };
  for (const [id, action] of [["btn-pass-show", () => findPasses()], ["btn-pass-clear", () => clear()], ["btn-pass-csv", exportCsv]] as const) {
    const node = element(id);
    node.dataset.parity = "ready";
    node.addEventListener("click", () => attempt(action), eventOptions);
  }
  // Re-running is cheap and keeps the drawn trail honest when the window or trail changes.
  context.registerAction("target-passes", () => attempt(() => findPasses()));
  /** Plays the highest of the passes found, from two minutes before its middle. */
  context.registerAction("best-pass", () => attempt(() => {
    if (!analysis) findPasses();
    if (!analysis?.passes.length) return;
    const best = highest(analysis);
    context.applyStudyView({ startOffsetS: best.timeOfMaxElevationUnixS - 120 - context.getMission().epochUnixS, timeRate: 10, playing: true, selectedId: best.satelliteId, follow: analysis.stationId });
  }));
  for (const id of ["pass-target", "pass-days", "pass-step", "pass-draw", ...trailCheckboxes.map(([id]) => id)]) {
    element(id).addEventListener("change", () => { if (analysis) attempt(() => findPasses(analysis!.options.startUnixS)); }, eventOptions);
  }
  input("pass-days").addEventListener("input", () => { if (analysis) clear("Window changed. Find passes again."); }, eventOptions);
  const unsubscribe = context.subscribe(event => {
    if (context.signal.aborted) return;
    if (event === "mission") {
      populate();
      if (analysis) clear("Scenario changed. Find passes again.");
    } else if (event === "selection") populate();
  });
  context.signal.addEventListener("abort", () => { unsubscribe(); context.setTargetPasses(null); }, { once: true });
  populate();
}
